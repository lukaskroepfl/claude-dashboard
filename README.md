# claude-dashboard

A single-file, zero-dependency dashboard for watching multiple Claude Code sessions across repos on macOS.

Tiles show what each session is doing right now (running / replied / waiting on you / idle), the last prompt and Claude's last reply, git status, open PRs you authored on the repo, token usage + rough cost, an activity sparkline, and which iTerm/Terminal window the session lives in. Click a tile to focus that terminal; expand it to scroll the recent chat, see the working tree, list your open PRs, and send a prompt back to the session.

## Requirements

- macOS (uses AppleScript to talk to iTerm and Terminal.app)
- Node.js 18+ (uses only the standard library — no `npm install`)
- Optional: [`gh`](https://cli.github.com/) on `PATH` and authenticated, for PR badges

## Run

```sh
node server.js
# then open http://localhost:7777
```

Override the port with `PORT=8080 node server.js`.

For the click-to-focus and send-prompt features to work, the process running `server.js` needs Accessibility permission to control iTerm/Terminal. The simplest way is to launch `node server.js` from inside iTerm or Terminal so it inherits the host app's grant. A backgrounded process detached from any terminal (e.g. `nohup … & disown`) won't have it, and those two features silently no-op; everything else still works.

## What's on a tile

- **Repo name** (color-coded), **status pill** (red pulses when claude is waiting on you), **left-edge color strip** by status
- **Path · PID · iTerm w·t · branch · model · prompt count · uptime**
- **Activity sparkline** — events per 30 min over the last 6 h
- **Git badges** — staged ●, unstaged ✎, untracked ?, ahead ↑, behind ↓
- **Current branch's PR** + **my open PRs · N** on this repo
- **`$cost · tokens`** for the visible tail
- **Last prompt** and **last reply**, one line each

Hover a tile to see action buttons: 📌 pin, 🔈 mute, ▾ expand, ✕ kill.

Click anywhere on a tile to focus the matching terminal session (switches macOS Spaces if needed). Double-click toggles the expanded panel.

## Filter bar

Text filter across repo/branch/prompt/reply/tool/model, plus status pills (`all`, `waiting on you`, `running`, `idle`) and a `hide muted` toggle. All preferences persist in `localStorage`.

## How it works

- `ps` lists running `claude` PIDs, `lsof -d cwd` resolves each one's working directory
- Each session's `.jsonl` under `~/.claude/projects/<encoded-cwd>/` is matched to its PID by mtime
- The tail of each jsonl is parsed for last user/assistant text, tool use, token usage, and event timestamps for the sparkline
- An AppleScript enumerates iTerm and Terminal.app to map each tty → window/tab/pane
- `git status`, `git rev-list HEAD…@{u}`, and `gh pr list` are run per repo with short caches (8s for git, 5min for PRs)
- Click handlers POST to small endpoints that run AppleScript to focus a tty, write text into a session, or send `SIGTERM` to a PID

## Endpoints

- `GET  /` — the HTML dashboard
- `GET  /api/sessions` — JSON state (groups, sessions, git, PRs, tokens, timeline, chat tail)
- `POST /api/focus` — `{tty}` → activate the matching iTerm or Terminal tab/pane
- `POST /api/send`  — `{tty, text}` → write `text` (plus ENTER) to that session's stdin
- `POST /api/kill`  — `{pid, signal?}` → kill the PID (default `SIGTERM`)

## License

MIT — see `LICENSE`.
