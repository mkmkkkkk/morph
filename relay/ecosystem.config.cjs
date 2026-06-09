const path = require('path');
const os = require('os');
const rootDir = path.resolve(__dirname);
const workerDir = path.resolve(__dirname, '..', 'worker');

// WezTerm cli reads WEZTERM_UNIX_SOCKET to find the live GUI mux socket.
// PM2's god daemon inherits launchd env (no WezTerm vars), so we point cli
// at the symlink WezTerm GUI itself maintains across restarts.
const wezSock = path.join(os.homedir(), '.local/share/wezterm/default-org.wezfurlong.wezterm');

module.exports = {
  apps: [
    {
      name: 'morph-relay',
      script: 'index.js',
      cwd: rootDir,
      restart_delay: 3000,
      max_restarts: 20,
      watch: false,
      env: {
        WEZTERM_UNIX_SOCKET: wezSock,
      },
    },
    {
      name: 'morph-worker-mac',
      script: 'index.js',
      cwd: workerDir,
      restart_delay: 3000,
      max_restarts: 20,
      watch: false,
    },
    {
      // L13 availability: probes morph-relay /health and auto-restarts + alerts on
      // a wedged-but-alive relay (which PM2's exit-only autorestart can't catch).
      name: 'morph-relay-watchdog',
      script: 'relay-watchdog.js',
      cwd: rootDir,
      restart_delay: 5000,
      max_restarts: 50,
      watch: false,
    },
  ]
};
