import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

// Read one host-assigned title. No thread enumeration, transcript inspection,
// subscription, resumption, or inference from the user's first message.
export function codexThreadTitle(threadId, { env = process.env, launch = spawn, timeoutMs = 1200 } = {}) {
  if (typeof threadId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(threadId)) return Promise.resolve(null);
  const binary = env.AGENT_CHAT_CODEX_BIN || 'codex';
  if (binary !== 'codex' && !path.isAbsolute(binary)) return Promise.resolve(null);
  // Do not inherit provider keys, broker tokens or the hook payload.
  const childEnv = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'CODEX_HOME', 'SystemRoot', 'USERPROFILE', 'LOCALAPPDATA']) {
    if (env[key]) childEnv[key] = env[key];
  }
  return new Promise(resolve => {
    let child;
    try {
      child = launch(binary, ['app-server', '--listen', 'stdio://'], {
        cwd: os.homedir(), env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
      });
    } catch { resolve(null); return; }
    let done = false, initialized = false, buffer = '', total = 0;
    const finish = (title = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      resolve(title);
    };
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      finish();
    }, timeoutMs);
    const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    child.once('error', () => finish());
    child.once('close', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('error', () => finish());
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (done) return;
      total += Buffer.byteLength(chunk);
      if (total > 256 * 1024) return finish();
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n')) >= 0;) {
        let message;
        try { message = JSON.parse(buffer.slice(0, end)); } catch { return finish(); }
        buffer = buffer.slice(end + 1);
        if (!message || typeof message !== 'object' || 'method' in message) continue;
        if (!initialized && message.id === 1) {
          if (!message.result || message.error) return finish();
          initialized = true;
          send({ method: 'initialized' });
          send({ id: 2, method: 'thread/read', params: { threadId, includeTurns: false } });
        } else if (initialized && message.id === 2) {
          const thread = message.result?.thread;
          if (message.error || thread?.id !== threadId || typeof thread.name !== 'string') return finish();
          return finish(thread.name);
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-chat', title: 'Agent Chat', version: '1' } } });
  });
}
