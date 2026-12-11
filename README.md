# Claude Command Center

A local dashboard to manage all your Claude Code sessions in one place.

## Features

- **Live session cards** — see every running `claude` process with status (BUSY / IDLE / STOPPED), CPU, RAM, and uptime
- **Real-time updates** — WebSocket pushes stats every 3 seconds, no page refresh needed
- **Recent file activity** — shows files modified in the last 15 minutes per session, so you can see what Claude is working on
- **Launch controls** — open a new terminal or resume the last conversation in any project directory
- **Kill / restart** — terminate any session directly from the dashboard
- **Project history** — every project directory you've used with Claude Code, sorted by last active, with Resume and New buttons
- **Matrix rain background** — because why not

## Usage

Double-click `start.bat` or run:

```
npm install
node server.js
```

Dashboard opens automatically at [http://localhost:3847](http://localhost:3847).

## How it works

Reads `~/.claude/sessions/*.json` (live session files Claude Code writes) and `~/.claude/projects/` (conversation history by directory). Matches PIDs to running processes via PowerShell to get CPU/RAM stats. Launches new sessions by opening a `cmd` window with `claude --continue` in the target directory.

## Requirements

- Node.js 18+
- Windows (uses PowerShell + `taskkill` for process management)
- Claude Code installed (`npm i -g @anthropic-ai/claude-code`)
