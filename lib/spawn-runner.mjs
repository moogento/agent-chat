#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMailbox, LIMITS } from './mailbox.mjs';
import { APP_ADAPTERS, readLogTail, readSpawnRecord, writeSpawnRecord } from './spawn.mjs';

const DEFAULT_FALLBACK_WINDOW_MS = 30_000;
const CAPTURE_LIMIT = 16 * 1024;
const REPORT_EXCERPT_CHARS = 1500;

export const EFFORT_ERROR_RE = /\b(?:invalid|unknown|unsupported|unrecognized|not supported)\b[^\n]{0,80}\b(?:effort|reasoning_effort|variant)\b|\b(?:effort|reasoning_effort|variant)\b[^\n]{0,80}\b(?:invalid|unknown|unsupported|unrecognized|not supported|must be|expected)\b|--(?:effort|variant)\b[^\n]{0,60}\b(?:invalid|unknown|unsupported|must be|expected)\b|flag provided but not defined:[^\n]*(?:effort|variant)/i;

export const MODEL_ERROR_RE = /\b(?:invalid|unknown|unsupported|unrecognized|not found|unavailable|does not exist)\b[^\n]{0,80}\bmodel\b|\bmodel\b[^\n]{0,80}\b(?:not found|invalid|unknown|unsupported|unavailable|does not exist|not available)\b|--model\b[^\n]{0,60}\b(?:invalid|unknown|unsupported|not found)\b|flag provided but not defined:[^\n]*model/i;

export function classifyFallbackFailure({ output, appliedModel, appliedEffort }) {
  if (!appliedModel && !appliedEffort) return null;
  const text = String(output || '');
  if (appliedEffort && EFFORT_ERROR_RE.test(text)) {
    return {
      nextModel: appliedModel,
      nextEffort: null,
      reason: `CLI rejected effort "${appliedEffort}"; retried with app default effort`,
    };
  }
  if (MODEL_ERROR_RE.test(text) || EFFORT_ERROR_RE.test(text)) {
    const parts = [];
    if (appliedModel) parts.push(`model "${appliedModel}"`);
    if (appliedEffort) parts.push(`effort "${appliedEffort}"`);
    return {
      nextModel: null,
      nextEffort: null,
      reason: `CLI rejected ${parts.join(' / ')}; retried with app defaults`,
    };
  }
  return null;
}

function runAttempt({ bin, args, cwd, env, logStream, onSpawn, onSignalRef }) {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let captured = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      onSignalRef.child = null;
      resolve({ ...result, elapsedMs: Date.now() - startedAt, output: captured });
    };
    let child;
    try {
      const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
      const command = isWinBatch ? (env.ComSpec || 'cmd.exe') : bin;
      const commandArgs = isWinBatch ? ['/d', '/c', bin, ...args] : args;
      child = spawn(command, commandArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const msg = `${error.message || error}\n`;
      logStream.write(msg);
      return finish({ code: null, signal: null, error: String(error.message || error) });
    }
    onSignalRef.child = child;
    onSpawn?.(child.pid ?? null);
    const appendChunk = chunk => {
      logStream.write(chunk);
      if (captured.length < CAPTURE_LIMIT) {
        captured += chunk.toString('utf8').slice(0, CAPTURE_LIMIT - captured.length);
      }
    };
    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);
    child.on('error', error => {
      const msg = `${error.message || error}\n`;
      logStream.write(msg);
      finish({ code: null, signal: null, error: String(error.message || error) });
    });
    child.on('close', (code, signal) => finish({ code, signal, error: null }));
  });
}

function workerAlreadyReported(mailbox, room, record) {
  try {
    const result = mailbox.inspectNotifications({ room, limit: 100, maxBytes: LIMITS.scanBytes });
    const startedAt = record.startedAt || 0;
    return result.messages.some(msg => {
      const ts = Date.parse(msg.ts);
      if (Number.isFinite(ts) && ts + 1000 < startedAt) return false;
      const toMatches = record.requester?.sessionId
        ? msg.toSessionId === record.requester.sessionId || msg.to === record.requester.name
        : msg.to === record.requester?.name;
      return toMatches && typeof msg.text === 'string' && msg.text.includes(record.id);
    });
  } catch {
    return false;
  }
}

function cleanExcerpt(text) {
  return String(text || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .trim();
}

function postLifecycleReport(home, record) {
  if (!record.reportBack || !record.requester?.name || !record.room?.label) return;
  try {
    const mailbox = createMailbox({ home, cwd: record.workdir || process.cwd() });
    const room = mailbox.resolveRoom(record.room.label);
    if (record.status === 'completed' && workerAlreadyReported(mailbox, room, record)) return;

    const shortId = record.id.slice(-8);
    const from = `spawn-${record.app}-${shortId}`;
    const header = [
      `Spawn ${record.id} (${record.app}${record.title ? `, "${record.title}"` : ''}) ${record.status}`,
      record.exitCode !== null && record.exitCode !== undefined ? `exit=${record.exitCode}` : null,
      record.appliedModel ? `model=${record.appliedModel}` : 'model=default',
      record.appliedEffort ? `effort=${record.appliedEffort}` : 'effort=default',
    ].filter(Boolean).join(' | ');

    const parts = [header];
    if (record.fallbackReason) parts.push(`Fallback: ${record.fallbackReason}`);
    if (record.error) parts.push(`Error: ${record.error}`);
    const tail = cleanExcerpt(readLogTail(record.logFile, 40));
    if (tail) {
      const excerpt = tail.length > REPORT_EXCERPT_CHARS ? `...\n${tail.slice(-REPORT_EXCERPT_CHARS)}` : tail;
      parts.push(`Output:\n${excerpt}`);
    }
    const text = parts.join('\n').slice(0, LIMITS.textBytes - 128);
    mailbox.appendMessage(
      room,
      from,
      record.requester.name,
      text,
      record.id,
      record.requester.sessionId || undefined,
    );
  } catch {
    // Lifecycle reporting is best-effort and must not crash the runner on exit.
  }
}

export async function runSpawnWorker(home, spawnId, { env = process.env } = {}) {
  const initial = readSpawnRecord(home, spawnId);
  if (!initial) throw new Error(`Spawn record not found: ${spawnId}`);
  const adapter = APP_ADAPTERS[initial.app];
  if (!adapter) throw new Error(`Unsupported spawn app: ${initial.app}`);

  const fallbackWindowMs = (() => {
    const raw = Number(env.AGENT_CHAT_SPAWN_FALLBACK_WINDOW_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_FALLBACK_WINDOW_MS;
  })();

  let record = { ...initial, runnerPid: process.pid };
  writeSpawnRecord(home, record);

  const logDir = path.dirname(record.logFile);
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logStream = fs.createWriteStream(record.logFile, { flags: 'a', mode: 0o600 });

  let stopRequested = false;
  const signalRef = { child: null };
  const handleStop = () => {
    stopRequested = true;
    try { signalRef.child?.kill('SIGTERM'); } catch { /* ignore */ }
  };
  process.on('SIGTERM', handleStop);
  process.on('SIGINT', handleStop);

  const childEnv = {
    ...env,
    AGENT_CHAT_HOME: home,
    AGENT_CHAT_ROOM: record.room.label,
    AGENT_CHAT_SPAWN_ID: record.id,
    AGENT_CHAT_SPAWN_REQUESTER: record.requester.name,
    ...(record.requester.sessionId ? { AGENT_CHAT_SPAWN_REQUESTER_SESSION: record.requester.sessionId } : {}),
    ...(record.title && record.app !== 'antigravity' ? { AGENT_CHAT_NAME: record.title } : {}),
  };
  delete childEnv.AGENT_CHAT_SESSION;
  delete childEnv.AGENT_CHAT_SESSION_ID;

  let appliedModel = record.appliedModel ?? null;
  let appliedEffort = record.appliedEffort ?? null;
  const appliedMode = record.appliedMode ?? null;
  const fallbacks = Array.isArray(record.fallbacks) ? [...record.fallbacks] : [];

  const updateChildPid = pid => {
    const latest = readSpawnRecord(home, spawnId) || record;
    record = { ...latest, runnerPid: process.pid, childPid: pid };
    writeSpawnRecord(home, record);
  };

  try {
    let args = adapter.buildArgs({
      prompt: record.effectivePrompt,
      model: appliedModel,
      effort: appliedEffort,
      mode: appliedMode,
      workdir: record.workdir,
    });
    let result = await runAttempt({
      bin: record.bin,
      args,
      cwd: record.workdir,
      env: childEnv,
      logStream,
      onSpawn: updateChildPid,
      onSignalRef: signalRef,
    });

    const latestBeforeRetry = readSpawnRecord(home, spawnId);
    if (!stopRequested && latestBeforeRetry?.status !== 'stopped' && result.code !== 0 && result.elapsedMs <= fallbackWindowMs) {
      const fallback = classifyFallbackFailure({ output: result.output, appliedModel, appliedEffort });
      if (fallback) {
        appliedModel = fallback.nextModel;
        appliedEffort = fallback.nextEffort;
        fallbacks.push(fallback.reason);
        logStream.write(`\n[agent-chat spawn] ${fallback.reason}\n`);
        args = adapter.buildArgs({
          prompt: record.effectivePrompt,
          model: appliedModel,
          effort: appliedEffort,
          mode: appliedMode,
          workdir: record.workdir,
        });
        result = await runAttempt({
          bin: record.bin,
          args,
          cwd: record.workdir,
          env: childEnv,
          logStream,
          onSpawn: updateChildPid,
          onSignalRef: signalRef,
        });
      }
    }

    await new Promise(resolve => logStream.end(resolve));

    const latest = readSpawnRecord(home, spawnId) || record;
    const wasStopped = stopRequested || latest.status === 'stopped' || result.signal === 'SIGTERM' || result.signal === 'SIGINT';
    const finalStatus = wasStopped ? 'stopped' : result.code === 0 ? 'completed' : 'failed';
    const finalRecord = {
      ...latest,
      status: finalStatus,
      appliedModel,
      appliedEffort,
      fallbacks,
      fallbackApplied: fallbacks.length > 0,
      fallbackReason: fallbacks.length ? fallbacks.join('; ') : null,
      childPid: null,
      runnerPid: null,
      exitCode: result.code,
      signal: result.signal,
      error: result.error || (finalStatus === 'failed' && !result.error ? `Process exited with code ${result.code}` : latest.error || null),
      finishedAt: latest.finishedAt || Date.now(),
    };
    postLifecycleReport(home, finalRecord);
    writeSpawnRecord(home, finalRecord);
    return finalRecord;
  } finally {
    process.off('SIGTERM', handleStop);
    process.off('SIGINT', handleStop);
  }
}

const invokedScript = (() => {
  if (!process.argv[1]) return null;
  try { return fs.realpathSync(process.argv[1]); } catch { return null; }
})();
if (invokedScript === fileURLToPath(import.meta.url)) {
  const [home, spawnId] = process.argv.slice(2);
  if (!home || !spawnId) {
    process.stderr.write('Usage: spawn-runner.mjs <home> <spawnId>\n');
    process.exit(1);
  }
  runSpawnWorker(home, spawnId).catch(error => {
    process.stderr.write(`agent-chat spawn-runner: ${error.message || error}\n`);
    process.exitCode = 1;
  });
}
