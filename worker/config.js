// worker/config.js — Worker environment configuration
import { homedir } from 'os';

export const config = {
  relayUrl: process.env.RELAY_URL || 'http://localhost:3001',
  workerToken: process.env.WORKER_TOKEN || '',
  workerId: process.env.WORKER_ID || `mac-${homedir().split('/').pop()}`,
  workerType: process.env.WORKER_TYPE || 'mac',
  workDir: process.env.WORK_DIR || process.env.DEFAULT_CWD || homedir(),
  maxSessions: parseInt(process.env.MAX_SESSIONS) || 10,
  socketPath: process.env.SOCKET_PATH || '/v1/updates',
};
