const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });
const PORT = 3847;

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// C--Users-rohit-Desktop-myProject  →  C:\Users\rohit\Desktop\myProject
function decodeProjectPath(folderName) {
  const match = folderName.match(/^([A-Z])--(.+)$/);
  if (!match) return folderName;
  return match[1] + ':\\' + match[2].replace(/--/g, '\\');
}

function readSessionFiles() {
  const sessions = [];
  try {
    const files = fs.readdirSync(SESSIONS_DIR);
    for (const file of files) {
      if (!/^\d+\.json$/.test(file)) continue;
      try {
        const raw = fs.readFileSync(path.join(SESSIONS_DIR, file), 'utf8');
        sessions.push(JSON.parse(raw));
      } catch (_) {}
    }
  } catch (_) {}
  return sessions;
}

function readProjects() {
  const projects = [];
  try {
    for (const dir of fs.readdirSync(PROJECTS_DIR)) {
      const full = path.join(PROJECTS_DIR, dir);
      try {
        const stat = fs.statSync(full);
        if (!stat.isDirectory()) continue;
        const jsonls = fs.readdirSync(full).filter(f => f.endsWith('.jsonl'));
        projects.push({
          id: dir,
          path: decodeProjectPath(dir),
          name: path.basename(decodeProjectPath(dir)),
          lastActive: stat.mtimeMs,
          sessionCount: jsonls.length,
        });
      } catch (_) {}
    }
  } catch (_) {}
  return projects.sort((a, b) => b.lastActive - a.lastActive);
}

// Track prev CPU times for delta calculation
const prevCpu = {};
const prevCpuTs = {};

async function getProcessStats(pids) {
  if (!pids.length) return {};
  return new Promise(resolve => {
    const list = pids.join(',');
    const script = `$ids=@(${list});$p=$ids|%{Get-Process -Id $_ -EA SilentlyContinue};$p|Select-Object Id,CPU,WorkingSet|ConvertTo-Json -Compress`;
    exec(`powershell -NoProfile -NonInteractive -Command "${script}"`, { timeout: 6000 }, (err, stdout) => {
      const stats = {};
      if (!err && stdout && stdout.trim()) {
        try {
          let data = JSON.parse(stdout.trim());
          if (!Array.isArray(data)) data = [data];
          const now = Date.now();
          for (const p of data) {
            if (!p || !p.Id) continue;
            const id = p.Id;
            const curCpu = p.CPU || 0;
            const elapsed = prevCpuTs[id] ? (now - prevCpuTs[id]) / 1000 : 1;
            const delta = prevCpu[id] !== undefined ? (curCpu - prevCpu[id]) : 0;
            const pct = elapsed > 0 ? Math.min(100, Math.max(0, Math.round((delta / elapsed) * 100))) : 0;
            prevCpu[id] = curCpu;
            prevCpuTs[id] = now;
            stats[id] = {
              cpu: pct,
              ram: Math.round((p.WorkingSet || 0) / 1024 / 1024),
              alive: true,
            };
          }
        } catch (_) {}
      }
      resolve(stats);
    });
  });
}

async function getRecentFiles(cwd) {
  if (!cwd) return [];
  return new Promise(resolve => {
    const escaped = cwd.replace(/"/g, '""');
    const script = `Get-ChildItem -Path "${escaped}" -File -Depth 1 -EA SilentlyContinue | Where-Object {$_.LastWriteTime -gt (Get-Date).AddMinutes(-15)} | Sort-Object LastWriteTime -Desc | Select-Object -First 4 Name | ConvertTo-Json -Compress`;
    exec(`powershell -NoProfile -NonInteractive -Command "${script}"`, { timeout: 4000 }, (err, stdout) => {
      if (!err && stdout && stdout.trim()) {
        try {
          let f = JSON.parse(stdout.trim());
          if (!Array.isArray(f)) f = [f];
          resolve(f.map(x => (x && x.Name) || x).filter(Boolean));
        } catch (_) { resolve([]); }
      } else {
        resolve([]);
      }
    });
  });
}

function enrichSessions(sessions, stats) {
  return sessions.map(s => ({
    pid: s.pid,
    name: s.name || `Session ${s.pid}`,
    cwd: s.cwd || '',
    status: s.status || 'idle',
    version: s.version || '',
    kind: s.kind || 'interactive',
    startedAt: s.startedAt || 0,
    uptime: Math.round((Date.now() - (s.startedAt || Date.now())) / 1000),
    cpu: (stats[s.pid] || {}).cpu || 0,
    ram: (stats[s.pid] || {}).ram || 0,
    alive: !!(stats[s.pid] || {}).alive,
  }));
}

// REST: initial data load (includes recent files)
app.get('/api/data', async (req, res) => {
  const sessions = readSessionFiles();
  const projects = readProjects();
  const pids = sessions.map(s => s.pid).filter(Boolean);
  const stats = await getProcessStats(pids);

  const enriched = enrichSessions(sessions, stats);

  // Attach recent file activity
  await Promise.all(enriched.filter(s => s.alive).map(async s => {
    s.recentFiles = await getRecentFiles(s.cwd);
  }));

  res.json({ sessions: enriched, projects });
});

// REST: kill a session
app.post('/api/kill/:pid', (req, res) => {
  const pid = parseInt(req.params.pid);
  if (!pid) return res.status(400).json({ error: 'bad pid' });
  exec(`taskkill /PID ${pid} /F /T`, err => {
    if (!err) {
      // clean up session files
      try { fs.unlinkSync(path.join(SESSIONS_DIR, `${pid}.json`)); } catch (_) {}
      try {
        fs.readdirSync(SESSIONS_DIR)
          .filter(f => f.startsWith(`${pid}.`) && f.endsWith('.key'))
          .forEach(f => { try { fs.unlinkSync(path.join(SESSIONS_DIR, f)); } catch (_) {} });
      } catch (_) {}
    }
    res.json({ success: !err, error: err ? err.message : null });
  });
});

// REST: launch claude in a directory
app.post('/api/launch', (req, res) => {
  const { cwd, resume } = req.body;
  if (!cwd) return res.status(400).json({ error: 'no directory' });

  const flag = resume ? '--continue' : '';
  // Use cmd /c start "" /D "path" to open a new window
  const cwdQ = cwd.replace(/"/g, '\\"');
  const wtCmd   = `wt new-tab --title "Claude" -d "${cwdQ}" cmd /k "claude ${flag}"`;
  const cmdFall = `cmd /c start "" /D "${cwdQ}" cmd /k "claude ${flag}"`;

  exec(wtCmd, err => {
    if (err) {
      exec(cmdFall, err2 => {
        res.json({ success: !err2, terminal: 'cmd', error: err2 ? err2.message : null });
      });
    } else {
      res.json({ success: true, terminal: 'wt' });
    }
  });
});

// WebSocket: push live stats every 3 s
const wsClients = new Set();
wss.on('connection', ws => {
  wsClients.add(ws);
  ws.on('close', () => wsClients.delete(ws));
  ws.on('error', () => ws.terminate());
});

setInterval(async () => {
  if (!wsClients.size) return;
  const sessions = readSessionFiles();
  const pids = sessions.map(s => s.pid).filter(Boolean);
  const stats = await getProcessStats(pids);
  const payload = JSON.stringify({
    type: 'update',
    sessions: enrichSessions(sessions, stats),
    ts: Date.now(),
  });
  for (const ws of wsClients) {
    if (ws.readyState === 1) ws.send(payload);
  }
}, 3000);

server.listen(PORT, '127.0.0.1', () => {
  console.log('\n  ⬡  Claude Command Center');
  console.log(`  →  http://localhost:${PORT}\n`);
  exec(`start http://localhost:${PORT}`);
});
