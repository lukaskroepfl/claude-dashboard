#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const PORT = Number(process.env.PORT || 7777);

function listClaudePids() {
  let out;
  try {
    out = execSync('ps -axo pid,lstart,tty,command', { encoding: 'utf8' });
  } catch {
    return [];
  }
  const lines = out.split('\n').slice(1);
  const pids = [];
  for (const line of lines) {
    const m = line.match(/^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const startStr = m[2];
    const tty = m[3] === '??' ? '' : m[3];
    const cmd = m[4].trim();
    if (!/^claude(\s|$)/.test(cmd)) continue;
    if (/Claude Helper|Claude\.app|ShipIt|Squirrel/.test(cmd)) continue;
    pids.push({ pid, startStr, tty, cmd, startTime: new Date(startStr).getTime() });
  }
  return pids;
}

function batchCwd(pids) {
  if (!pids.length) return new Map();
  const map = new Map();
  try {
    const out = execSync(`lsof -a -d cwd -p ${pids.map(p => p.pid).join(',')} -Fpn`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let curPid = null;
    for (const raw of out.split('\n')) {
      if (!raw) continue;
      const tag = raw[0];
      const val = raw.slice(1);
      if (tag === 'p') curPid = Number(val);
      else if (tag === 'n' && curPid != null) map.set(curPid, val);
    }
  } catch {}
  return map;
}

function encodeCwd(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function getRepoGroup(cwd) {
  // Prefer the basename of the git repository root, with worktree suffix if applicable.
  try {
    const root = execSync(`git -C "${cwd}" rev-parse --show-toplevel 2>/dev/null`, { encoding: 'utf8' }).trim();
    if (root) {
      const name = path.basename(root);
      if (cwd.includes('/.claude/worktrees/')) return name + ' (worktrees)';
      return name || '(root)';
    }
  } catch {}
  // Fallback: use the path component just under the home directory.
  const home = os.homedir();
  if (cwd.startsWith(home + '/')) {
    const rest = cwd.slice(home.length + 1).split('/');
    return rest[1] || rest[0] || cwd;
  }
  return cwd;
}

function listJsonls(cwd) {
  const dir = path.join(PROJECTS_DIR, encodeCwd(cwd));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => {
      const full = path.join(dir, f);
      const stat = fs.statSync(full);
      return { file: full, mtime: stat.mtimeMs, size: stat.size };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

function readTail(file, bytes = 192 * 1024) {
  const stat = fs.statSync(file);
  const size = Math.min(stat.size, bytes);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, stat.size - size);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function parseTail(file) {
  const text = readTail(file);
  const lines = text.split('\n');
  // Drop a possibly truncated first line
  if (lines.length > 1) lines.shift();
  const entries = [];
  for (const line of lines) {
    if (!line) continue;
    try { entries.push(JSON.parse(line)); } catch {}
  }
  return entries;
}

function trim(s, n) {
  if (!s) return s;
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Token rates per million (rough $; tweak as you wish)
const PRICE_PER_M = {
  opus:   { in: 15, out: 75, cache_read: 1.5, cache_write: 18.75 },
  sonnet: { in: 3,  out: 15, cache_read: 0.3, cache_write: 3.75 },
  haiku:  { in: 0.8, out: 4, cache_read: 0.08, cache_write: 1.0 },
};
function modelKey(m) {
  if (!m) return 'sonnet';
  if (/opus/.test(m)) return 'opus';
  if (/haiku/.test(m)) return 'haiku';
  return 'sonnet';
}
function costFor(usage, model) {
  const p = PRICE_PER_M[modelKey(model)];
  const inT = (usage.input_tokens || 0) - (usage.cache_creation_input_tokens || 0) - (usage.cache_read_input_tokens || 0);
  return (
    (Math.max(0, inT) * p.in +
     (usage.output_tokens || 0) * p.out +
     (usage.cache_read_input_tokens || 0) * p.cache_read +
     (usage.cache_creation_input_tokens || 0) * p.cache_write) / 1_000_000
  );
}

function summarize(file) {
  const stat = fs.statSync(file);
  const entries = parseTail(file);
  let model = null, branch = null, version = null;
  let lastUserText = null, lastAssistantText = null;
  let lastEvent = null;
  let lastEventTime = stat.mtimeMs;
  let activeTool = null;
  let promptCount = 0;
  let firstTime = null, lastTime = null;

  // Tokens (cumulative within this tail; for whole-session totals, parse the full file — we only see the tail)
  let tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  let cost = 0;

  // Activity timeline (12 buckets of 30min over last 6h)
  const NOW = Date.now();
  const BUCKETS = 12;
  const BUCKET_MS = 30 * 60 * 1000;
  const timeline = new Array(BUCKETS).fill(0);
  const bucketIdxFor = ts => {
    const ageMs = NOW - ts;
    if (ageMs < 0 || ageMs >= BUCKETS * BUCKET_MS) return -1;
    return BUCKETS - 1 - Math.floor(ageMs / BUCKET_MS);
  };

  // Tail of recent chat (max 6 entries, alternating user/assistant text)
  const chat = [];
  const pushChat = (role, text, ts) => {
    if (!text) return;
    chat.push({ role, text: trim(text, 600), ts });
    if (chat.length > 12) chat.shift();
  };

  for (const e of entries) {
    if (e.gitBranch) branch = e.gitBranch;
    if (e.version) version = e.version;
    const ts = e.timestamp ? Date.parse(e.timestamp) : null;
    if (ts) { if (!firstTime) firstTime = ts; lastTime = ts; }
    if (ts) {
      const bi = bucketIdxFor(ts);
      if (bi >= 0) timeline[bi]++;
    }

    if (e.type === 'assistant') {
      if (e.message?.model) model = e.message.model;
      const u = e.message?.usage;
      if (u) {
        tokens.input += u.input_tokens || 0;
        tokens.output += u.output_tokens || 0;
        tokens.cache_read += u.cache_read_input_tokens || 0;
        tokens.cache_write += u.cache_creation_input_tokens || 0;
        cost += costFor(u, e.message.model);
      }
      const content = e.message?.content || [];
      for (const c of content) {
        if (c.type === 'text' && c.text) {
          lastAssistantText = c.text;
          pushChat('assistant', c.text, ts);
          lastEvent = 'assistant-text';
          if (ts) lastEventTime = ts;
          activeTool = null;
        } else if (c.type === 'tool_use') {
          lastEvent = 'tool-use';
          activeTool = c.name;
          if (ts) lastEventTime = ts;
        }
      }
    } else if (e.type === 'user') {
      const content = e.message?.content;
      if (typeof content === 'string') {
        if (!content.startsWith('<') && !content.startsWith('[Request')) {
          lastUserText = content;
          pushChat('user', content, ts);
          lastEvent = 'user-text';
          promptCount++;
          if (ts) lastEventTime = ts;
        }
      } else if (Array.isArray(content)) {
        for (const c of content) {
          if (c.type === 'tool_result') {
            lastEvent = 'tool-result';
            activeTool = null;
            if (ts) lastEventTime = ts;
          } else if (c.type === 'text' && c.text) {
            const t = c.text;
            if (!t.startsWith('<') && !t.startsWith('[Request')) {
              lastUserText = t;
              pushChat('user', t, ts);
              lastEvent = 'user-text';
              promptCount++;
              if (ts) lastEventTime = ts;
            }
          }
        }
      }
    }
  }

  return {
    sessionId: path.basename(file, '.jsonl'),
    file,
    mtime: stat.mtimeMs,
    branch,
    version,
    model,
    lastUserText: trim(lastUserText, 280),
    lastAssistantText: trim(lastAssistantText, 320),
    lastEvent,
    lastEventTime,
    activeTool,
    promptCount,
    firstTime,
    lastTime,
    tokens,
    cost,
    timeline,
    chat,
  };
}

// ---------- caches ----------
const cache = new Map(); // key -> { value, expiresAt }
function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && hit.expiresAt > now) return hit.value;
  let value;
  try { value = fn(); } catch { value = null; }
  cache.set(key, { value, expiresAt: now + ttlMs });
  return value;
}
function asyncCached(key, ttlMs, fn) {
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && hit.expiresAt > now) return hit.value;
  // Mark stale so concurrent calls return last value while we recompute in background
  if (hit) {
    hit.expiresAt = now + 5000;
  }
  Promise.resolve().then(() => {
    try {
      const v = fn();
      cache.set(key, { value: v, expiresAt: Date.now() + ttlMs });
    } catch {
      cache.set(key, { value: null, expiresAt: Date.now() + ttlMs });
    }
  });
  return hit ? hit.value : null;
}

function findRepoRoot(cwd) {
  return cached('root:' + cwd, 60_000, () => {
    try {
      const r = execSync(`git -C "${cwd}" rev-parse --show-toplevel 2>/dev/null`, { encoding: 'utf8' }).trim();
      return r || null;
    } catch { return null; }
  });
}

function getGitStatus(cwd) {
  const root = findRepoRoot(cwd);
  if (!root) return null;
  return cached('git:' + root, 8_000, () => {
    try {
      const branch = execSync(`git -C "${root}" rev-parse --abbrev-ref HEAD 2>/dev/null`, { encoding: 'utf8' }).trim();
      const porcelain = execSync(`git -C "${root}" status --porcelain=v1 2>/dev/null`, { encoding: 'utf8' });
      const lines = porcelain.split('\n').filter(Boolean);
      let staged = 0, unstaged = 0, untracked = 0;
      for (const l of lines) {
        const x = l[0], y = l[1];
        if (x === '?' && y === '?') untracked++;
        else { if (x !== ' ' && x !== '?') staged++; if (y !== ' ' && y !== '?') unstaged++; }
      }
      let ahead = 0, behind = 0;
      try {
        const upstream = execSync(`git -C "${root}" rev-parse --abbrev-ref --symbolic-full-name @{u} 2>/dev/null`, { encoding: 'utf8' }).trim();
        if (upstream) {
          const out = execSync(`git -C "${root}" rev-list --left-right --count HEAD...${upstream} 2>/dev/null`, { encoding: 'utf8' }).trim();
          const m = out.match(/^(\d+)\s+(\d+)$/);
          if (m) { ahead = +m[1]; behind = +m[2]; }
        }
      } catch {}
      const files = lines.slice(0, 20).map(l => ({ status: l.slice(0, 2), path: l.slice(3) }));
      return { root, branch, staged, unstaged, untracked, ahead, behind, files };
    } catch { return null; }
  });
}

function getPRInfo(cwd, branch) {
  const root = findRepoRoot(cwd);
  if (!root || !branch || branch === 'HEAD') return null;
  return asyncCached('pr:' + root + ':' + branch, 5 * 60_000, () => {
    try {
      const out = execSync(`gh pr list --head "${branch}" --state all --limit 1 --json number,title,state,url,isDraft,reviewDecision 2>/dev/null`, {
        encoding: 'utf8', cwd: root, timeout: 10_000,
      });
      const arr = JSON.parse(out);
      return arr[0] || null;
    } catch { return null; }
  });
}

function getTermLayout() {
  return cached('term-layout', 2500, () => {
    const map = {};
    try {
      const SEP = '|';
      const script = `
set out to ""
if application "iTerm" is running then
  tell application "iTerm"
    set wi to 0
    repeat with w in windows
      set wi to wi + 1
      set ti to 0
      repeat with t in tabs of w
        set ti to ti + 1
        set si to 0
        repeat with s in sessions of t
          set si to si + 1
          try
            set out to out & (tty of s) & "${SEP}iTerm${SEP}" & wi & "${SEP}" & ti & "${SEP}" & si & linefeed
          end try
        end repeat
      end repeat
    end repeat
  end tell
end if
if application "Terminal" is running then
  tell application "Terminal"
    set wi to 0
    repeat with w in windows
      set wi to wi + 1
      set ti to 0
      repeat with t in tabs of w
        set ti to ti + 1
        try
          set out to out & (tty of t) & "${SEP}Terminal${SEP}" & wi & "${SEP}" & ti & "${SEP}1" & linefeed
        end try
      end repeat
    end repeat
  end tell
end if
return out
`;
      const r = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 3000 });
      if (r.status !== 0) return map;
      for (const line of r.stdout.split('\n')) {
        const [tty, app, win, tab, sess] = line.split(SEP);
        if (!tty) continue;
        const ttyShort = tty.replace(/^\/dev\//, '');
        map[ttyShort] = { app, window: +win, tab: +tab, session: +sess };
      }
    } catch {}
    return map;
  });
}

function getMyOpenPRs(cwd) {
  const root = findRepoRoot(cwd);
  if (!root) return null;
  return asyncCached('mypr:' + root, 5 * 60_000, () => {
    try {
      const out = execSync(`gh pr list --author @me --state open --limit 30 --json number,title,url,isDraft,headRefName,reviewDecision,updatedAt 2>/dev/null`, {
        encoding: 'utf8', cwd: root, timeout: 15_000,
      });
      return JSON.parse(out);
    } catch { return null; }
  });
}

function deriveStatus(s) {
  if (!s) return 'unknown';
  if (!s.lastEvent) return 'idle';
  const age = Date.now() - s.lastEventTime;
  if (s.lastEvent === 'assistant-text' && age < 15_000) return 'replied';
  if (age < 15_000) return 'working';
  return 'awaiting-user';
}

function buildState() {
  const pids = listClaudePids();
  pids.sort((a, b) => b.startTime - a.startTime); // newest first
  const cwdMap = batchCwd(pids);

  // Collect candidate jsonls per cwd, then assign newest jsonl to newest PID.
  const cwdToFiles = new Map();
  const sessions = [];

  for (const p of pids) {
    const cwd = cwdMap.get(p.pid) || null;
    if (!cwd) {
      sessions.push({ pid: p.pid, tty: p.tty, cmd: p.cmd, startTime: p.startTime, cwd: null, group: 'unknown' });
      continue;
    }
    if (!cwdToFiles.has(cwd)) cwdToFiles.set(cwd, listJsonls(cwd).slice());
    const files = cwdToFiles.get(cwd);
    const file = files.shift() || null;
    let summary = null;
    if (file) {
      try { summary = summarize(file.file); } catch {}
    }
    sessions.push({
      pid: p.pid,
      tty: p.tty,
      cmd: p.cmd,
      startTime: p.startTime,
      cwd,
      group: getRepoGroup(cwd),
      ...(summary || {}),
    });
  }

  const layout = getTermLayout();
  for (const s of sessions) {
    s.status = deriveStatus(s);
    if (s.cwd) {
      s.git = getGitStatus(s.cwd);
      if (s.branch || (s.git && s.git.branch)) {
        s.pr = getPRInfo(s.cwd, s.branch || s.git.branch);
      }
      s.myPRs = getMyOpenPRs(s.cwd);
    }
    if (s.tty) {
      const lay = layout[s.tty];
      if (lay) {
        s.term = lay;
        s.windowKey = lay.app + ':' + lay.window;
      }
    }
  }

  const groupMap = new Map();
  for (const s of sessions) {
    if (!groupMap.has(s.group)) groupMap.set(s.group, []);
    groupMap.get(s.group).push(s);
  }
  const groups = [...groupMap.entries()]
    .map(([name, items]) => ({
      name,
      items: items.sort((a, b) => (b.lastEventTime || b.startTime) - (a.lastEventTime || a.startTime)),
    }))
    .sort((a, b) => {
      const bMax = Math.max(...b.items.map(s => s.lastEventTime || s.startTime));
      const aMax = Math.max(...a.items.map(s => s.lastEventTime || s.startTime));
      return bMax - aMax;
    });

  return { groups, generatedAt: Date.now(), totalSessions: sessions.length };
}

const html = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Claude sessions</title>
<script>
  (function () {
    var t = localStorage.getItem('cd-theme') ||
      (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    document.documentElement.setAttribute('data-theme', t);
  })();
</script>
<style>
  :root {
    --bg: #0e1116;
    --panel: #161b22;
    --panel-2: #1c2230;
    --border: #2a3140;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
    --green: #3fb950;
    --yellow: #d29922;
    --orange: #f0883e;
    --red: #f85149;
    --purple: #bc8cff;
    --blue: #58a6ff;
    --header-bg: rgba(14,17,22,.92);
    --working-glow: rgba(63,185,80,.55);
    --working-shadow: rgba(63,185,80,.15);
    --replied-glow: rgba(88,166,255,.5);
    --awaiting-glow: rgba(248,81,73,.6);
  }
  html[data-theme="light"] {
    --bg: #f6f8fa;
    --panel: #ffffff;
    --panel-2: #eef1f4;
    --border: #d0d7de;
    --text: #1f2328;
    --muted: #59636e;
    --accent: #0969da;
    --green: #1a7f37;
    --yellow: #9a6700;
    --orange: #bc4c00;
    --red: #cf222e;
    --purple: #8250df;
    --blue: #0969da;
    --header-bg: rgba(246,248,250,.92);
    --working-glow: rgba(26,127,55,.55);
    --working-shadow: rgba(26,127,55,.12);
    --replied-glow: rgba(9,105,218,.5);
    --awaiting-glow: rgba(207,34,46,.55);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font: 13px/1.45 -apple-system, "SF Pro Text", "Segoe UI", system-ui, sans-serif; }
  header { display: flex; align-items: center; gap: 16px; padding: 12px 18px; border-bottom: 1px solid var(--border); position: sticky; top: 0; background: var(--header-bg); backdrop-filter: blur(8px); z-index: 10; }
  .theme-toggle { background: transparent; border: 1px solid var(--border); color: var(--muted); padding: 3px 9px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 11px; }
  .theme-toggle:hover { color: var(--text); border-color: var(--text); }
  header h1 { font-size: 14px; font-weight: 600; margin: 0; letter-spacing: .2px; }
  header .stats { color: var(--muted); font-size: 12px; }
  header .stats b { color: var(--text); font-weight: 600; }
  header .right { margin-left: auto; display: flex; gap: 12px; align-items: center; color: var(--muted); font-size: 12px; }
  header label { display: flex; gap: 6px; align-items: center; cursor: pointer; }
  main { padding: 14px 18px 32px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 10px; align-items: start; }
  .repo-chip { font-size: 10px; text-transform: uppercase; letter-spacing: .6px; padding: 1px 7px; border-radius: 10px; background: var(--panel-2); color: var(--text); white-space: nowrap; border-left: 3px solid var(--repo-color, var(--accent)); }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 11px 12px 11px 18px; display: flex; flex-direction: column; gap: 7px; min-width: 0; transition: border-color .15s, transform .12s, box-shadow .15s; position: relative; cursor: pointer; user-select: none; overflow: hidden; }
  .card:hover { border-color: var(--text); transform: translateY(-1px); }
  .card:active { transform: translateY(0); }
  .card.focusing { box-shadow: 0 0 0 2px var(--accent); }
  .card.focus-fail { box-shadow: 0 0 0 2px var(--red); }
  .card::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 8px; background: var(--status-color, var(--border)); }
  .card.s-working::before { background: var(--green); }
  .card.s-replied::before { background: var(--blue); }
  .card.s-awaiting-user::before { background: var(--red); }
  .card.s-idle::before { background: var(--muted); }
  .card.s-idle-long::before { background: var(--border); }
  .card.s-awaiting-user::before { animation: pulse-strip 2s infinite; }
  @keyframes pulse-strip { 0%,100% { opacity: 1; } 50% { opacity: .4; } }
  .card.s-working { border-color: var(--working-glow); box-shadow: 0 0 0 1px var(--working-shadow) inset; }
  .card.s-replied { border-color: var(--replied-glow); }
  .card.s-awaiting-user { border-color: var(--awaiting-glow); }
  .card.s-idle-long { opacity: .65; }
  .row { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .badge { display: inline-flex; align-items: center; gap: 5px; font-size: 10px; padding: 3px 8px; border-radius: 10px; background: var(--panel-2); color: var(--muted); white-space: nowrap; font-weight: 600; text-transform: uppercase; letter-spacing: .4px; margin-left: auto; }
  .badge .age { font-weight: 400; opacity: .8; text-transform: none; letter-spacing: 0; }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); flex: 0 0 auto; }
  .s-working .badge { background: color-mix(in srgb, var(--green) 18%, var(--panel-2)); color: var(--green); }
  .s-working .dot { background: var(--green); animation: pulse 1.2s infinite; }
  .s-replied .badge { background: color-mix(in srgb, var(--blue) 16%, var(--panel-2)); color: var(--blue); }
  .s-replied .dot { background: var(--blue); }
  .s-awaiting-user .badge { background: color-mix(in srgb, var(--red) 22%, var(--panel-2)); color: var(--red); }
  .s-awaiting-user .dot { background: var(--red); animation: pulse 1.6s infinite; }
  .s-idle .dot { background: var(--muted); }
  .s-idle-long .dot { background: var(--border); }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
  .title { font-weight: 600; font-size: 13px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { color: var(--muted); font-size: 11px; display: flex; flex-wrap: wrap; gap: 4px 10px; }
  .meta code { color: var(--text); background: var(--panel-2); padding: 1px 5px; border-radius: 4px; font-size: 10.5px; }
  .msg { background: var(--panel-2); border-radius: 6px; padding: 5px 9px; color: var(--text); font-size: 12px; display: flex; align-items: baseline; gap: 6px; min-width: 0; }
  .msg.user { border-left: 2px solid var(--purple); }
  .msg.asst { border-left: 2px solid var(--blue); }
  .msg .tag { font-size: 9.5px; color: var(--muted); text-transform: uppercase; letter-spacing: .5px; flex: 0 0 auto; font-weight: 600; }
  .msg .body { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .empty { color: var(--muted); padding: 60px 0; text-align: center; }
  .footer-meta { color: var(--muted); font-size: 11px; display: flex; gap: 10px; flex-wrap: wrap; }
  .tool { color: var(--orange); }
  .branch { color: var(--green); }

  /* filter bar */
  .filter-bar { display: flex; gap: 8px; align-items: center; padding: 8px 18px; border-bottom: 1px solid var(--border); flex-wrap: wrap; background: var(--bg); position: sticky; top: 47px; z-index: 9; }
  .filter-bar input[type="text"] { background: var(--panel); border: 1px solid var(--border); color: var(--text); padding: 5px 10px; border-radius: 6px; font: inherit; font-size: 12px; min-width: 220px; }
  .filter-bar input[type="text"]:focus { outline: none; border-color: var(--accent); }
  .pill-btn { background: var(--panel); border: 1px solid var(--border); color: var(--muted); padding: 4px 10px; border-radius: 12px; font: inherit; font-size: 11px; cursor: pointer; text-transform: uppercase; letter-spacing: .4px; font-weight: 600; }
  .pill-btn.active { background: var(--accent); color: var(--bg); border-color: var(--accent); }
  .pill-btn:hover:not(.active) { color: var(--text); border-color: var(--text); }
  .totals { margin-left: auto; color: var(--muted); font-size: 11px; }
  .totals b { color: var(--text); }

  /* card actions */
  .card-actions { display: flex; gap: 4px; opacity: 0; transition: opacity .15s; }
  .card:hover .card-actions { opacity: 1; }
  .icon-btn { background: transparent; border: 1px solid transparent; color: var(--muted); padding: 2px 6px; border-radius: 4px; font: inherit; font-size: 11px; cursor: pointer; }
  .icon-btn:hover { color: var(--text); border-color: var(--border); background: var(--panel-2); }
  .icon-btn.danger:hover { color: var(--red); border-color: var(--red); }
  .pinned .repo-chip::after { content: ' 📌'; }
  .muted { opacity: .35; }

  /* git / pr badges */
  .gitbadge { display: inline-flex; gap: 2px; align-items: center; font-size: 10.5px; color: var(--muted); }
  .gitbadge .num { color: var(--text); font-weight: 600; }
  .gitbadge .sym { font-size: 9px; }
  .pr-link { color: var(--accent); text-decoration: none; font-size: 10.5px; padding: 1px 6px; border: 1px solid var(--border); border-radius: 10px; }
  .pr-link:hover { border-color: var(--accent); }
  .pr-link.draft { color: var(--muted); }
  .pr-link.merged { color: var(--purple); }
  .pr-link.closed { color: var(--red); }

  /* activity timeline */
  .spark { display: inline-flex; align-items: flex-end; gap: 1.5px; height: 14px; }
  .spark .b { width: 3px; min-height: 1px; background: var(--accent); border-radius: 1px; opacity: .7; }
  .s-awaiting-user .spark .b { background: var(--red); }
  .s-working .spark .b { background: var(--green); }

  /* expanded panel */
  .card.expanded { grid-column: span 2; }
  .panel { display: none; padding-top: 6px; border-top: 1px dashed var(--border); margin-top: 4px; }
  .card.expanded .panel { display: flex; flex-direction: column; gap: 8px; }
  .panel h4 { margin: 4px 0 2px; font-size: 10.5px; text-transform: uppercase; letter-spacing: .6px; color: var(--muted); font-weight: 600; }
  .chat { display: flex; flex-direction: column; gap: 4px; max-height: 320px; overflow-y: auto; }
  .chat .turn { font-size: 12px; padding: 5px 8px; border-radius: 5px; background: var(--panel-2); white-space: pre-wrap; }
  .chat .turn.user { border-left: 2px solid var(--purple); }
  .chat .turn.assistant { border-left: 2px solid var(--blue); }
  .chat .turn .who { font-size: 9.5px; color: var(--muted); margin-bottom: 2px; text-transform: uppercase; letter-spacing: .5px; font-weight: 600; }
  .pr-list { display: flex; flex-direction: column; gap: 3px; max-height: 220px; overflow-y: auto; }
  .pr-row { display: flex; gap: 8px; align-items: baseline; padding: 4px 8px; border: 1px solid var(--border); border-radius: 5px; text-decoration: none; color: var(--text); background: var(--panel-2); }
  .pr-row:hover { border-color: var(--accent); }
  .pr-row.draft { opacity: .7; }
  .pr-row .prn { color: var(--accent); font-weight: 600; font-size: 11px; flex: 0 0 auto; font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  .pr-row .prt { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
  .pr-row .prh { color: var(--muted); font-size: 10.5px; flex: 0 0 auto; font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  .files-list { display: flex; flex-direction: column; gap: 1px; font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 11px; max-height: 150px; overflow-y: auto; }
  .files-list .f { display: flex; gap: 6px; padding: 1px 0; }
  .files-list .f .st { color: var(--orange); width: 22px; flex: 0 0 auto; }
  .files-list .f.added .st { color: var(--green); }
  .files-list .f.deleted .st { color: var(--red); }
  .send-row { display: flex; gap: 6px; }
  .send-row input { flex: 1; background: var(--panel-2); border: 1px solid var(--border); color: var(--text); padding: 4px 8px; border-radius: 4px; font: inherit; font-size: 12px; }
  .send-row input:focus { outline: none; border-color: var(--accent); }
  .send-row button { background: var(--accent); border: 0; color: var(--bg); padding: 4px 12px; border-radius: 4px; font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; }
  .send-row button:hover { opacity: .85; }
  .tokens { color: var(--muted); font-size: 10.5px; }
  .tokens b { color: var(--text); }
</style>
</head>
<body>
<header>
  <h1>Claude sessions</h1>
  <div class="stats" id="stats"></div>
  <div class="right">
    <button class="theme-toggle" id="theme" title="Toggle light/dark"></button>
    <label><input type="checkbox" id="auto" checked> auto-refresh</label>
    <span id="updated"></span>
  </div>
</header>
<div class="filter-bar">
  <input type="text" id="q" placeholder="Filter by repo, branch, prompt…" autocomplete="off">
  <button class="pill-btn" data-status="" data-active="1">all</button>
  <button class="pill-btn" data-status="awaiting-user">waiting on you</button>
  <button class="pill-btn" data-status="working">running</button>
  <button class="pill-btn" data-status="idle">idle</button>
  <button class="pill-btn" id="hideMuted">hide muted</button>
  <span class="totals" id="totals"></span>
</div>
<main id="main"><div class="empty">Loading…</div></main>
<script>
  const REFRESH_MS = 3000;
  const STATUS_LABEL = {
    'working': 'running',
    'replied': 'replied',
    'awaiting-user': 'waiting on you',
    'idle': 'idle',
    'idle-long': 'idle',
    'unknown': '—',
  };
  const MODEL_SHORT = m => {
    if (!m) return '';
    if (m.includes('opus')) return 'opus';
    if (m.includes('sonnet')) return 'sonnet';
    if (m.includes('haiku')) return 'haiku';
    return m;
  };
  function ago(ts) {
    if (!ts) return '';
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return s + 's ago';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }
  function shortPath(p) {
    if (!p) return '';
    return p.replace(/^\/Users\/[^/]+/, '~');
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function repoColor(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
    const hue = Math.abs(h) % 360;
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    return 'hsl(' + hue + ', ' + (isLight ? '55%, 48%' : '60%, 65%') + ')';
  }
  function spark(timeline) {
    if (!timeline || !timeline.length) return '';
    const max = Math.max(1, ...timeline);
    return '<span class="spark">' + timeline.map(v => {
      const h = Math.max(1, Math.round((v / max) * 14));
      const op = v ? 1 : 0.15;
      return '<span class="b" style="height:' + h + 'px;opacity:' + op + '"></span>';
    }).join('') + '</span>';
  }
  function gitBadges(g) {
    if (!g) return '';
    const parts = [];
    if (g.staged)   parts.push('<span class="gitbadge"><span class="num">' + g.staged + '</span><span class="sym">●</span></span>');
    if (g.unstaged) parts.push('<span class="gitbadge"><span class="num">' + g.unstaged + '</span><span class="sym">✎</span></span>');
    if (g.untracked) parts.push('<span class="gitbadge"><span class="num">' + g.untracked + '</span><span class="sym">?</span></span>');
    if (g.ahead)    parts.push('<span class="gitbadge"><span class="num">' + g.ahead + '</span><span class="sym">↑</span></span>');
    if (g.behind)   parts.push('<span class="gitbadge"><span class="num">' + g.behind + '</span><span class="sym">↓</span></span>');
    return parts.join(' ');
  }
  function prBadge(pr) {
    if (!pr) return '';
    let cls = 'pr-link';
    if (pr.isDraft) cls += ' draft';
    else if (pr.state === 'MERGED') cls += ' merged';
    else if (pr.state === 'CLOSED') cls += ' closed';
    const label = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : (pr.isDraft ? 'draft' : 'open');
    return '<a class="' + cls + '" href="' + escapeHtml(pr.url) + '" target="_blank" rel="noopener" data-stop="1" title="' + escapeHtml(pr.title || '') + '">PR #' + pr.number + ' · ' + label + '</a>';
  }
  function fmtCost(c) { if (!c || c < 0.01) return '<$0.01'; return '$' + c.toFixed(2); }
  function fmtTokens(t) {
    if (!t) return '';
    const total = (t.input || 0) + (t.output || 0) + (t.cache_read || 0) + (t.cache_write || 0);
    if (!total) return '';
    if (total < 1000) return total + ' tok';
    if (total < 1_000_000) return (total / 1000).toFixed(1) + 'K';
    return (total / 1_000_000).toFixed(2) + 'M';
  }
  function renderCard(s, prefs) {
    const cls = 's-' + (s.status || 'unknown');
    const title = shortPath(s.cwd || s.cmd || ('PID ' + s.pid));
    const branch = s.branch && s.branch !== 'HEAD' ? '<span class="branch">' + escapeHtml(s.branch) + '</span>' : '';
    const tool = s.activeTool && (s.status === 'working' || s.status === 'replied')
      ? '<span class="tool">' + escapeHtml(s.activeTool) + '</span>' : '';
    const model = s.model ? '<code>' + escapeHtml(MODEL_SHORT(s.model)) + '</code>' : '';
    let termEl = '';
    if (s.term) {
      const app = s.term.app === 'iTerm' ? 'iTerm' : 'Term';
      const split = s.term.session > 1 ? ('.' + s.term.session) : '';
      termEl = '<code title="' + app + ' window ' + s.term.window + ', tab ' + s.term.tab + (split ? ', pane ' + s.term.session : '') + '">' + app + ' w' + s.term.window + '·t' + s.term.tab + split + '</code>';
    }
    const meta = [
      'PID <code>' + s.pid + '</code>',
      termEl || (s.tty ? '<code>' + escapeHtml(s.tty) + '</code>' : ''),
      branch,
      model,
      tool,
      s.promptCount ? (s.promptCount + ' prompts') : '',
      'started ' + ago(s.startTime),
    ].filter(Boolean).join(' · ');
    const userMsg = s.lastUserText
      ? '<div class="msg user"><span class="tag">YOU</span><span class="body">' + escapeHtml(s.lastUserText) + '</span></div>' : '';
    const asstMsg = s.lastAssistantText
      ? '<div class="msg asst"><span class="tag">CLAUDE</span><span class="body">' + escapeHtml(s.lastAssistantText) + '</span></div>' : '';
    const color = repoColor(s.group || '');
    const chip = '<span class="repo-chip" style="--repo-color:' + color + '">' + escapeHtml(s.group || '?') + '</span>';
    const ageStr = s.lastEventTime ? '<span class="age">' + ago(s.lastEventTime) + '</span>' : '';
    const pinned = prefs.pinned.has(s.pid);
    const muted = prefs.muted.has(s.pid);
    const expanded = prefs.expanded.has(s.pid);
    const classes = [cls, pinned && 'pinned', muted && 'muted', expanded && 'expanded'].filter(Boolean).join(' ');

    const sparkEl = spark(s.timeline);
    const gitEls = gitBadges(s.git);
    const prEl = prBadge(s.pr);
    const tokensEl = s.cost ? '<span class="tokens"><b>' + fmtCost(s.cost) + '</b> · ' + fmtTokens(s.tokens) + '</span>' : '';
    const myPRsCount = (s.myPRs && s.myPRs.length) || 0;
    // Hide the "my PRs" pill when it's already the same as the current-branch PR
    const showMyPRsBadge = myPRsCount > (s.pr ? 1 : 0) || (myPRsCount && !s.pr);
    const myPRsEl = showMyPRsBadge
      ? '<a class="pr-link" data-stop="1" data-act="expand" title="Show all my open PRs">my PRs · ' + myPRsCount + '</a>'
      : '';
    const subRow = (gitEls || prEl || sparkEl || tokensEl || myPRsEl)
      ? '<div class="row" style="gap:8px;flex-wrap:wrap">' + sparkEl + gitEls + prEl + myPRsEl + tokensEl + '</div>'
      : '';

    let panel = '';
    if (expanded) {
      const turns = (s.chat || []).map(t =>
        '<div class="turn ' + (t.role === 'user' ? 'user' : 'assistant') + '">' +
          '<div class="who">' + (t.role === 'user' ? 'YOU' : 'CLAUDE') + (t.ts ? ' · ' + ago(t.ts) : '') + '</div>' +
          escapeHtml(t.text) +
        '</div>'
      ).join('');
      const filesList = s.git && s.git.files && s.git.files.length
        ? '<div class="files-list">' + s.git.files.map(f => {
            let cls = 'f';
            if (/^A/.test(f.status) || f.status === '??') cls += ' added';
            else if (/^D/.test(f.status)) cls += ' deleted';
            return '<div class="' + cls + '"><span class="st">' + escapeHtml(f.status) + '</span><span>' + escapeHtml(f.path) + '</span></div>';
          }).join('') + '</div>'
        : '<div class="tokens">working tree clean</div>';
      const prList = (s.myPRs && s.myPRs.length)
        ? '<div class="pr-list">' + s.myPRs.map(pr => {
            let cls = 'pr-row';
            if (pr.isDraft) cls += ' draft';
            const review = pr.reviewDecision === 'APPROVED' ? ' ✓'
              : pr.reviewDecision === 'CHANGES_REQUESTED' ? ' ⚑'
              : '';
            return '<a class="' + cls + '" href="' + escapeHtml(pr.url) + '" target="_blank" rel="noopener" data-stop="1">' +
              '<span class="prn">#' + pr.number + '</span>' +
              '<span class="prt">' + escapeHtml(pr.title || '') + '</span>' +
              '<span class="prh">' + escapeHtml(pr.headRefName || '') + (pr.isDraft ? ' · draft' : '') + review + '</span>' +
            '</a>';
          }).join('') + '</div>'
        : '<div class="tokens">no open PRs authored by you</div>';
      panel =
        '<div class="panel">' +
          (turns ? '<h4>recent chat</h4><div class="chat">' + turns + '</div>' : '') +
          '<h4>my open PRs</h4>' + prList +
          '<h4>working tree</h4>' + filesList +
          '<div class="send-row" data-stop="1">' +
            '<input type="text" placeholder="send a prompt to this session…" data-send-input="1">' +
            '<button data-send-btn="1">send ⏎</button>' +
          '</div>' +
        '</div>';
    }

    return '<div class="card ' + classes + '" data-pid="' + s.pid + '" data-tty="' + escapeHtml(s.tty || '') + '" title="Click to focus terminal · double-click to expand" style="--repo-color:' + color + '">' +
      '<div class="row">' + chip +
        '<span class="card-actions" data-stop="1">' +
          '<button class="icon-btn" data-act="pin" title="Pin">' + (pinned ? '📌' : '📍') + '</button>' +
          '<button class="icon-btn" data-act="mute" title="Mute">' + (muted ? '🔇' : '🔈') + '</button>' +
          '<button class="icon-btn" data-act="expand" title="Expand">' + (expanded ? '▴' : '▾') + '</button>' +
          '<button class="icon-btn danger" data-act="kill" title="Kill PID">✕</button>' +
        '</span>' +
        '<span class="badge"><span class="dot"></span>' + STATUS_LABEL[s.status] + (ageStr ? ' ' + ageStr : '') + '</span>' +
      '</div>' +
      '<div class="row"><span class="title" title="' + escapeHtml(s.cwd || '') + '">' + escapeHtml(title) + '</span></div>' +
      '<div class="meta">' + meta + '</div>' +
      (subRow || '') +
      userMsg + asstMsg +
      panel +
    '</div>';
  }
  // ---- prefs (persisted) ----
  const prefs = {
    pinned: new Set(JSON.parse(localStorage.getItem('cd-pinned') || '[]')),
    muted: new Set(JSON.parse(localStorage.getItem('cd-muted') || '[]')),
    expanded: new Set(JSON.parse(localStorage.getItem('cd-expanded') || '[]')),
    statusFilter: localStorage.getItem('cd-statusFilter') || '',
    hideMuted: localStorage.getItem('cd-hideMuted') === '1',
    query: '',
  };
  function savePrefs() {
    localStorage.setItem('cd-pinned', JSON.stringify([...prefs.pinned]));
    localStorage.setItem('cd-muted', JSON.stringify([...prefs.muted]));
    localStorage.setItem('cd-expanded', JSON.stringify([...prefs.expanded]));
    localStorage.setItem('cd-statusFilter', prefs.statusFilter);
    localStorage.setItem('cd-hideMuted', prefs.hideMuted ? '1' : '0');
  }
  let lastState = null;

  function matchesQuery(s, q) {
    if (!q) return true;
    const hay = [s.group, s.cwd, s.branch, s.lastUserText, s.lastAssistantText, s.activeTool, s.model]
      .filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q.toLowerCase());
  }

  function render(state) {
    lastState = state;
    const main = document.getElementById('main');
    const allCards = [];
    for (const g of state.groups) for (const s of g.items) allCards.push(s);

    // Filter
    let visible = allCards.filter(s => {
      if (prefs.statusFilter && s.status !== prefs.statusFilter) return false;
      if (prefs.hideMuted && prefs.muted.has(s.pid)) return false;
      if (!matchesQuery(s, prefs.query)) return false;
      return true;
    });

    if (!visible.length) {
      main.innerHTML = '<div class="empty">' + (allCards.length ? 'No matches.' : 'No running Claude sessions found.') + '</div>';
      updateStats(state, allCards);
      return;
    }
    const statusOrder = { working: 0, replied: 1, 'awaiting-user': 2, idle: 3, 'idle-long': 4, unknown: 5 };
    visible.sort((a, b) => {
      // pinned first
      const pa = prefs.pinned.has(a.pid) ? 0 : 1;
      const pb = prefs.pinned.has(b.pid) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const sa = statusOrder[a.status] ?? 9, sb = statusOrder[b.status] ?? 9;
      if (sa !== sb) return sa - sb;
      if (a.group !== b.group) return a.group.localeCompare(b.group);
      // keep sessions from the same terminal window together
      if (a.windowKey && b.windowKey && a.windowKey !== b.windowKey) return a.windowKey.localeCompare(b.windowKey);
      return (b.lastEventTime || b.startTime) - (a.lastEventTime || a.startTime);
    });
    main.innerHTML = '<div class="grid">' + visible.map(s => renderCard(s, prefs)).join('') + '</div>';
    document.getElementById('updated').textContent = 'updated ' + new Date(state.generatedAt).toLocaleTimeString();
    updateStats(state, allCards);
  }

  function updateStats(state, allCards) {
    const totals = allCards.reduce((acc, s) => { acc[s.status] = (acc[s.status]||0)+1; return acc; }, {});
    document.getElementById('stats').innerHTML =
      '<b>' + state.totalSessions + '</b> sessions · ' +
      '<b>' + state.groups.length + '</b> repos' +
      (totals.working ? ' · ' + totals.working + ' running' : '') +
      (totals['awaiting-user'] ? ' · ' + totals['awaiting-user'] + ' awaiting you' : '');
    const totalCost = allCards.reduce((a, s) => a + (s.cost || 0), 0);
    const totalTokens = allCards.reduce((a, s) => a + ((s.tokens && (s.tokens.input + s.tokens.output + s.tokens.cache_read + s.tokens.cache_write)) || 0), 0);
    const fmtCost = c => c < 0.01 ? '<$0.01' : '$' + c.toFixed(2);
    const fmtTok = t => t < 1000 ? t : t < 1_000_000 ? (t/1000).toFixed(1)+'K' : (t/1_000_000).toFixed(2)+'M';
    document.getElementById('totals').innerHTML = totalCost ? '<b>' + fmtCost(totalCost) + '</b> · ' + fmtTok(totalTokens) + ' tokens (visible tail)' : '';
  }
  async function tick() {
    try {
      const res = await fetch('/api/sessions', { cache: 'no-store' });
      render(await res.json());
    } catch (e) {
      document.getElementById('updated').textContent = 'error: ' + e.message;
    }
  }
  let timer = null;
  function loop() {
    if (timer) clearInterval(timer);
    if (document.getElementById('auto').checked) timer = setInterval(tick, REFRESH_MS);
  }
  document.getElementById('auto').addEventListener('change', loop);

  // --- filter bar ---
  const qEl = document.getElementById('q');
  qEl.addEventListener('input', () => {
    prefs.query = qEl.value;
    if (lastState) render(lastState);
  });
  document.querySelectorAll('.filter-bar .pill-btn[data-status]').forEach(btn => {
    if (btn.dataset.status === prefs.statusFilter) btn.classList.add('active');
    if (!prefs.statusFilter && btn.dataset.status === '') btn.classList.add('active');
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-bar .pill-btn[data-status]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      prefs.statusFilter = btn.dataset.status;
      savePrefs();
      if (lastState) render(lastState);
    });
  });
  const hideMutedBtn = document.getElementById('hideMuted');
  if (prefs.hideMuted) hideMutedBtn.classList.add('active');
  hideMutedBtn.addEventListener('click', () => {
    prefs.hideMuted = !prefs.hideMuted;
    hideMutedBtn.classList.toggle('active');
    savePrefs();
    if (lastState) render(lastState);
  });

  async function postJSON(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return r.json();
  }

  document.getElementById('main').addEventListener('click', async (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    const pid = Number(card.dataset.pid);
    const tty = card.dataset.tty;

    // action buttons
    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.dataset.act;
      if (act === 'pin') {
        prefs.pinned.has(pid) ? prefs.pinned.delete(pid) : prefs.pinned.add(pid);
      } else if (act === 'mute') {
        prefs.muted.has(pid) ? prefs.muted.delete(pid) : prefs.muted.add(pid);
      } else if (act === 'expand') {
        prefs.expanded.has(pid) ? prefs.expanded.delete(pid) : prefs.expanded.add(pid);
      } else if (act === 'kill') {
        if (!confirm('Kill PID ' + pid + ' (' + (card.querySelector('.title')?.textContent || '') + ')?')) return;
        const r = await postJSON('/api/kill', { pid });
        if (!r.ok) alert('Failed to kill: ' + (r.error || 'unknown'));
      }
      savePrefs();
      if (lastState) render(lastState);
      return;
    }

    // send button
    const sendBtn = e.target.closest('[data-send-btn]');
    if (sendBtn) {
      e.stopPropagation();
      const input = card.querySelector('[data-send-input]');
      const text = (input?.value || '').trim();
      if (!text || !tty) return;
      const r = await postJSON('/api/send', { tty, text });
      if (r.ok) input.value = '';
      else alert('Send failed: ' + (r.error || 'unknown'));
      return;
    }

    // ignore clicks on stop-zones (links, action row, send row)
    if (e.target.closest('[data-stop]')) return;

    // default click → focus terminal
    if (!tty) return;
    card.classList.add('focusing');
    try {
      const j = await postJSON('/api/focus', { tty });
      if (!j.ok) {
        card.classList.remove('focusing');
        card.classList.add('focus-fail');
        setTimeout(() => card.classList.remove('focus-fail'), 1500);
      } else {
        setTimeout(() => card.classList.remove('focusing'), 600);
      }
    } catch {
      card.classList.remove('focusing');
      card.classList.add('focus-fail');
      setTimeout(() => card.classList.remove('focus-fail'), 1500);
    }
  });

  // double-click to expand
  document.getElementById('main').addEventListener('dblclick', (e) => {
    const card = e.target.closest('.card');
    if (!card || e.target.closest('[data-stop]') || e.target.closest('[data-act]')) return;
    const pid = Number(card.dataset.pid);
    prefs.expanded.has(pid) ? prefs.expanded.delete(pid) : prefs.expanded.add(pid);
    savePrefs();
    if (lastState) render(lastState);
  });

  // Enter key in send input
  document.getElementById('main').addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const input = e.target.closest('[data-send-input]');
    if (!input) return;
    e.preventDefault();
    const card = input.closest('.card');
    const tty = card?.dataset.tty;
    const text = input.value.trim();
    if (!text || !tty) return;
    const r = await postJSON('/api/send', { tty, text });
    if (r.ok) input.value = '';
    else alert('Send failed: ' + (r.error || 'unknown'));
  });

  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    document.getElementById('theme').textContent = t === 'light' ? '◐ dark' : '◑ light';
  }
  function initTheme() {
    const stored = localStorage.getItem('cd-theme');
    const sys = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    applyTheme(stored || sys);
  }
  document.getElementById('theme').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    localStorage.setItem('cd-theme', next);
    applyTheme(next);
  });
  initTheme();

  tick(); loop();
</script>
</body>
</html>`;

function focusTerminal(tty) {
  if (!tty) return { ok: false, error: 'no tty' };
  const ttyPath = '/dev/' + String(tty).replace(/^\/dev\//, '');
  const escTty = ttyPath.replace(/"/g, '\\"');
  const script = `
set targetTty to "${escTty}"
set found to false

if application "iTerm" is running then
  set targetSessionName to ""
  -- First: locate the target without activating
  tell application "iTerm"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          try
            if tty of s is targetTty then
              try
                set targetSessionName to name of s
              end try
              set found to true
              exit repeat
            end if
          end try
        end repeat
        if found then exit repeat
      end repeat
      if found then exit repeat
    end repeat
  end tell
  -- Only when target is in iTerm: activate + select + raise
  if found then
    tell application "iTerm"
      activate
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            try
              if tty of s is targetTty then
                try
                  if miniaturized of w then set miniaturized of w to false
                end try
                tell s to select
                tell t to select
                tell w to select
              end if
            end try
          end repeat
        end repeat
      end repeat
    end tell
    delay 0.08
    try
      tell application "System Events"
        tell process "iTerm2"
          set frontmost to true
          repeat with sw in windows
            try
              if (targetSessionName is not "") and ((name of sw) contains targetSessionName) then
                perform action "AXRaise" of sw
                exit repeat
              end if
            end try
          end repeat
        end tell
      end tell
    end try
  end if
end if

if not found and application "Terminal" is running then
  set targetWinName to ""
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        try
          if tty of t is targetTty then
            set selected of t to true
            try
              set targetWinName to name of w
            end try
            set found to true
            exit repeat
          end if
        end try
      end repeat
      if found then exit repeat
    end repeat
    if found then activate
  end tell
  if found then
    -- Strip trailing " — 213×74" size suffix that varies between Terminal and System Events
    set prefixKey to targetWinName
    try
      set dashPos to offset of " — " in targetWinName
      if dashPos > 0 then
        -- Use cwd-basename + " — " as a stable, unique-per-window key
        set prefixKey to (text 1 thru (dashPos + 2) of targetWinName)
      end if
    end try
    delay 0.05
    try
      tell application "System Events"
        tell process "Terminal"
          set frontmost to true
          set matched to false
          -- First try exact match on full name
          repeat with sw in windows
            try
              if (name of sw) is targetWinName then
                perform action "AXRaise" of sw
                set matched to true
                exit repeat
              end if
            end try
          end repeat
          -- Fallback: starts-with the cwd-basename prefix
          if not matched then
            repeat with sw in windows
              try
                if (prefixKey is not "") and ((name of sw) starts with prefixKey) then
                  perform action "AXRaise" of sw
                  exit repeat
                end if
              end try
            end repeat
          end if
        end tell
      end tell
    end try
  end if
end if

return found
`;
  try {
    const r = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return { ok: false, error: (r.stderr || '').trim() };
    return { ok: r.stdout.trim() === 'true', tty: ttyPath };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function killPid(pid, signal = 'TERM') {
  if (!pid || !Number.isInteger(pid)) return { ok: false, error: 'bad pid' };
  try {
    process.kill(pid, signal);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function sendToTty(tty, text) {
  if (!tty) return { ok: false, error: 'no tty' };
  if (typeof text !== 'string') return { ok: false, error: 'no text' };
  const ttyPath = '/dev/' + String(tty).replace(/^\/dev\//, '');
  const escTty = ttyPath.replace(/"/g, '\\"');
  const escText = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = `
set targetTty to "${escTty}"
set msg to "${escText}"
set sent to false
if application "iTerm" is running then
  tell application "iTerm"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          try
            if tty of s is targetTty then
              tell s to write text msg
              set sent to true
              exit repeat
            end if
          end try
        end repeat
        if sent then exit repeat
      end repeat
      if sent then exit repeat
    end repeat
  end tell
end if
if not sent and application "Terminal" is running then
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        try
          if tty of t is targetTty then
            do script msg in t
            set sent to true
            exit repeat
          end if
        end try
      end repeat
      if sent then exit repeat
    end repeat
  end tell
end if
return sent
`;
  try {
    const r = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return { ok: false, error: (r.stderr || '').trim() };
    return { ok: r.stdout.trim() === 'true' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => (data += c));
    req.on('end', () => resolve(data));
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/api/sessions') {
    try {
      const state = buildState();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(state));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message, stack: e.stack }));
    }
    return;
  }
  if (req.url === '/api/focus' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const { tty } = JSON.parse(body || '{}');
      const result = focusTerminal(tty);
      res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }
  if (req.url === '/api/kill' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const { pid, signal } = JSON.parse(body || '{}');
      const result = killPid(Number(pid), signal || 'TERM');
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }
  if (req.url === '/api/send' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const { tty, text } = JSON.parse(body || '{}');
      const result = sendToTty(tty, text);
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  if (req.url === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`claude-dashboard listening on http://localhost:${PORT}`);
});
