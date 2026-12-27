import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pidAlive } from './mailbox.mjs';

export const SPAWN_APPS = Object.freeze(['antigravity', 'claude', 'codex', 'opencode']);
export const SPAWN_STATUSES = Object.freeze(['running', 'completed', 'failed', 'stopped']);
export const SPAWN_TOOL_NAMES = new Set(['chat_spawn', 'chat_spawns', 'chat_spawn_stop']);

export const SPAWN_LIMITS = Object.freeze({
  promptChars: 32768,
  titleChars: 80,
  modelChars: 128,
  effortChars: 32,
  modeChars: 40,
  configBytes: 16384,
  defaultMaxConcurrent: 8,
  hardMaxConcurrent: 20,
  maxTailLines: 200,
  defaultTailLines: 30,
  maxRecordFiles: 200,
});

export const SPAWN_HELP = `agent-chat spawn --app APP [--model MODEL] [--effort EFFORT] [--mode MODE] [--title TITLE] [--workdir DIR] [--room ROOM] [--no-report] [--cleanup] [--archive] PROMPT
agent-chat spawns [--id ID] [--app APP] [--status STATUS] [--tail N]
agent-chat spawn-stop ID

APP is one of: ${SPAWN_APPS.join(', ')}. Model, effort, and mode fall back to app defaults when omitted or unsupported.`;

const APP_ALIASES = Object.freeze({
  antigravity: 'antigravity',
  agy: 'antigravity',
  'anti-gravity': 'antigravity',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  opencode: 'opencode',
  'open-code': 'opencode',
});

export const APP_ADAPTERS = Object.freeze({
  antigravity: Object.freeze({
    id: 'antigravity',
    label: 'Antigravity',
    defaultBin: 'agy',
    binEnv: 'AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN',
    efforts: Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
    modes: Object.freeze(['auto', 'accept-edits', 'plan']),
    buildArgs({ prompt, model, effort, mode }) {
      const args = ['-p', prompt];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (mode) args.push('--mode', mode);
      return args;
    },
  }),
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    defaultBin: 'claude',
    binEnv: 'AGENT_CHAT_SPAWN_CLAUDE_BIN',
    efforts: Object.freeze(['low', 'medium', 'high', 'max']),
    modes: Object.freeze(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']),
    buildArgs({ prompt, model, effort, mode }) {
      const args = ['-p', prompt];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (mode) args.push('--permission-mode', mode);
      return args;
    },
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    defaultBin: 'codex',
    binEnv: 'AGENT_CHAT_SPAWN_CODEX_BIN',
    efforts: Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']),
    modes: Object.freeze(['read-only', 'workspace-write', 'danger-full-access']),
    buildArgs({ prompt, model, effort, mode, workdir }) {
      const args = ['exec', '-C', workdir];
      if (model) args.push('-m', model);
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      if (mode) args.push('-s', mode);
      args.push(prompt);
      return args;
    },
  }),
  opencode: Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    defaultBin: 'opencode',
    binEnv: 'AGENT_CHAT_SPAWN_OPENCODE_BIN',
    efforts: Object.freeze(['low', 'medium', 'high', 'max']),
    modes: Object.freeze([]),
    buildArgs({ prompt, model, effort }) {
      const args = ['run'];
      if (model) args.push('-m', model);
      if (effort) args.push('--variant', effort);
      args.push(prompt);
      return args;
    },
  }),
});

export function spawnToolsFor() {
  return [
    {
      name: 'chat_spawn',
      description: 'Spin up a background agent session in a specific local app (antigravity, claude, codex, opencode) with optional model and effort, falling back to app defaults when omitted, unsupported, or rejected. Returns immediately; the worker joins the room and reports back when done.',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', enum: [...SPAWN_APPS], description: 'Target app to launch (antigravity, claude, codex, or opencode)' },
          prompt: { type: 'string', maxLength: SPAWN_LIMITS.promptChars, description: 'Task instructions for the spawned session' },
          title: { type: 'string', maxLength: SPAWN_LIMITS.titleChars, description: 'Optional short task title for tracking and handle naming' },
          model: { type: 'string', maxLength: SPAWN_LIMITS.modelChars, description: 'Optional model ID or alias; omit or pass "default" to use the app default' },
          effort: { type: 'string', maxLength: SPAWN_LIMITS.effortChars, description: 'Optional reasoning effort (for example low, medium, high, xhigh, max); falls back to default when omitted or unsupported' },
          mode: { type: 'string', maxLength: SPAWN_LIMITS.modeChars, description: 'Optional app execution or permission mode (for example auto, accept-edits, plan for antigravity); falls back to default when unsupported' },
          workdir: { type: 'string', maxLength: 4096, description: 'Optional absolute workspace directory for the spawned session; defaults to your current workspace' },
          room: { type: 'string', maxLength: 256, description: 'Optional room for the spawned session to join and report into; defaults to your current room' },
          report_back: { type: 'boolean', description: 'When true (default), includes coordination instructions to report back to you via chat_send and sends a lifecycle notice on exit' },
          cleanup: { type: 'boolean', description: 'When true, instructs the spawned session to perform end-of-task cleanup (release locks, open waits, temporary slots/worktrees, confirm clean state) before finishing' },
          archive: { type: 'boolean', description: 'When true, instructs the spawned session to archive its conversation after finishing (and after cleanup when cleanup is also set), where supported by its client' },
        },
        required: ['app', 'prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'chat_spawns',
      description: 'List or inspect spawned agent sessions, including status, requested vs applied model/effort, fallback notes, and optional log tail.',
      inputSchema: {
        type: 'object',
        properties: {
          spawn_id: { type: 'string', maxLength: 80, description: 'Inspect one specific spawn ID in detail' },
          app: { type: 'string', enum: [...SPAWN_APPS], description: 'Filter by app' },
          status: { type: 'string', enum: [...SPAWN_STATUSES], description: 'Filter by status' },
          tail_lines: { type: 'integer', minimum: 1, maximum: SPAWN_LIMITS.maxTailLines, description: 'Include the last N lines of the output log when inspecting a spawn_id' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'chat_spawn_stop',
      description: 'Stop a running spawned agent session by spawn_id.',
      inputSchema: {
        type: 'object',
        properties: {
          spawn_id: { type: 'string', maxLength: 80, description: 'Spawn ID to stop' },
        },
        required: ['spawn_id'],
        additionalProperties: false,
      },
    },
  ];
}

const oneLine = value => String(value).replace(/[\x00-\x1f\x7f]/g, ' ');
const hasControlChars = value => /[\x00-\x1f\x7f]/.test(value);
const isDefaultToken = value => {
  if (value === undefined || value === null) return true;
  const trimmed = String(value).trim().toLowerCase();
  return !trimmed || trimmed === 'default' || trimmed === 'auto';
};

export function normalizeApp(value) {
  if (typeof value !== 'string') throw new Error(`app must be one of: ${SPAWN_APPS.join(', ')}`);
  const normalized = APP_ALIASES[value.trim().toLowerCase()];
  if (!normalized) throw new Error(`Unsupported app "${oneLine(value)}". Supported apps: ${SPAWN_APPS.join(', ')}`);
  return normalized;
}

export function safeSpawnId(value) {
  if (typeof value !== 'string' || !/^spawn-[a-z0-9][a-z0-9-]{3,70}$/.test(value)) {
    throw new Error('Invalid spawn_id');
  }
  return value;
}

function assertNotSymlink(targetPath, label) {
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) throw new Error(`${label} cannot be a symlink`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function spawnsDir(home) {
  return path.join(home, 'spawns');
}

function ensureSpawnsDir(home) {
  const dir = spawnsDir(home);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir, 'Spawns directory');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function readSpawnRecord(home, spawnId) {
  const id = safeSpawnId(spawnId);
  const file = path.join(spawnsDir(home), `${id}.json`);
  assertNotSymlink(file, 'Spawn record');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function writeSpawnRecord(home, record) {
  const dir = ensureSpawnsDir(home);
  const id = safeSpawnId(record.id);
  const file = path.join(dir, `${id}.json`);
  assertNotSymlink(file, 'Spawn record');
  const tmp = path.join(dir, `.${id}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

function assertTrustedFile(filename) {
  if (!process.getuid) return;
  const uid = process.getuid();
  const info = fs.lstatSync(filename);
  if (!info.isFile() || info.uid !== uid || (info.mode & 0o022) !== 0) {
    throw new Error(`Spawn config ${filename} must be a regular file owned by the current user and not group/world writable`);
  }
  if (info.size > SPAWN_LIMITS.configBytes) {
    throw new Error(`Spawn config ${filename} exceeds ${SPAWN_LIMITS.configBytes} bytes`);
  }
}

export function loadSpawnConfig(env = process.env) {
  const configPath = env.AGENT_CHAT_SPAWN_CONFIG
    ? path.resolve(env.AGENT_CHAT_SPAWN_CONFIG)
    : path.join(os.homedir(), '.config', 'agent-chat', 'spawn.json');
  let raw = {};
  if (fs.existsSync(configPath)) {
    assertTrustedFile(configPath);
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Spawn config ${configPath} must be a JSON object`);
    }
    raw = parsed;
  }
  const envMax = env.AGENT_CHAT_SPAWN_MAX_CONCURRENT;
  const configuredMax = envMax !== undefined && envMax.trim() !== ''
    ? Number(envMax)
    : raw.maxConcurrent !== undefined ? Number(raw.maxConcurrent) : SPAWN_LIMITS.defaultMaxConcurrent;
  const maxConcurrent = Number.isSafeInteger(configuredMax) && configuredMax >= 1 && configuredMax <= SPAWN_LIMITS.hardMaxConcurrent
    ? configuredMax
    : SPAWN_LIMITS.defaultMaxConcurrent;
  const apps = {};
  for (const appId of SPAWN_APPS) {
    const entry = raw.apps && typeof raw.apps === 'object' && !Array.isArray(raw.apps) ? raw.apps[appId] : undefined;
    apps[appId] = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
  }
  return { maxConcurrent, apps };
}

function isExecutable(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAppBinary(appId, { config = loadSpawnConfig(), env = process.env } = {}) {
  const adapter = APP_ADAPTERS[appId];
  const appConfig = config.apps?.[appId] || {};
  if (appConfig.enabled === false) {
    throw new Error(`Spawning "${appId}" is disabled in Agent Chat spawn config`);
  }
  const explicit = env[adapter.binEnv]?.trim() || (typeof appConfig.bin === 'string' ? appConfig.bin.trim() : '');
  if (explicit) {
    if (hasControlChars(explicit)) throw new Error(`Invalid executable path for ${appId}`);
    if (path.isAbsolute(explicit) || explicit.includes(path.sep)) {
      const resolved = path.resolve(explicit);
      if (!isExecutable(resolved)) throw new Error(`${adapter.label} binary not found or not executable: ${resolved}`);
      return resolved;
    }
  }
  const candidateName = explicit || adapter.defaultBin;
  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const fallbackDirs = process.platform === 'win32'
    ? []
    : [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const extensions = process.platform === 'win32' && !path.extname(candidateName)
    ? ['.exe', '.cmd', '.bat', '']
    : [''];
  const seen = new Set();
  for (const dir of [...pathDirs, ...fallbackDirs]) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const ext of extensions) {
      const full = path.join(dir, `${candidateName}${ext}`);
      if (isExecutable(full)) return full;
    }
  }
  throw new Error(`${adapter.label} CLI ("${candidateName}") was not found in PATH or ~/.local/bin. Install it or set ${adapter.binEnv}.`);
}

function cleanValue(value, label, maxLen) {
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) throw new Error(`${label} exceeds ${maxLen} characters`);
  if (hasControlChars(trimmed)) throw new Error(`${label} cannot contain control characters`);
  if (trimmed.startsWith('-')) throw new Error(`${label} cannot start with "-"`);
  return trimmed;
}

export function resolveLaunchOptions(appId, { model, effort, mode } = {}, { config = loadSpawnConfig() } = {}) {
  const adapter = APP_ADAPTERS[appId];
  const appConfig = config.apps?.[appId] || {};
  const fallbacks = [];

  const requestedModel = isDefaultToken(model) ? null : cleanValue(model, 'model', SPAWN_LIMITS.modelChars);
  let appliedModel = requestedModel;
  if (!appliedModel && typeof appConfig.defaultModel === 'string' && !isDefaultToken(appConfig.defaultModel)) {
    appliedModel = cleanValue(appConfig.defaultModel, 'defaultModel', SPAWN_LIMITS.modelChars);
  }

  const configDefaultEffort = typeof appConfig.defaultEffort === 'string' && !isDefaultToken(appConfig.defaultEffort)
    ? appConfig.defaultEffort.trim().toLowerCase()
    : null;
  const validConfigEffort = configDefaultEffort && adapter.efforts.includes(configDefaultEffort) ? configDefaultEffort : null;

  const requestedEffort = isDefaultToken(effort) ? null : cleanValue(effort, 'effort', SPAWN_LIMITS.effortChars).toLowerCase();
  let appliedEffort = null;
  if (requestedEffort) {
    if (adapter.efforts.includes(requestedEffort)) {
      appliedEffort = requestedEffort;
    } else {
      appliedEffort = validConfigEffort;
      const supported = adapter.efforts.length ? adapter.efforts.join(', ') : 'none';
      fallbacks.push(`effort "${requestedEffort}" is not supported by ${appId} (supported: ${supported}); fell back to ${appliedEffort || 'app default'}`);
    }
  } else {
    appliedEffort = validConfigEffort;
  }

  const configDefaultMode = typeof appConfig.defaultMode === 'string' && !isDefaultToken(appConfig.defaultMode)
    ? appConfig.defaultMode.trim()
    : null;
  const validConfigMode = configDefaultMode && adapter.modes.includes(configDefaultMode) ? configDefaultMode : null;

  const requestedMode = isDefaultToken(mode) ? null : cleanValue(mode, 'mode', SPAWN_LIMITS.modeChars);
  let appliedMode = null;
  if (requestedMode) {
    if (adapter.modes.includes(requestedMode)) {
      appliedMode = requestedMode;
    } else {
      appliedMode = validConfigMode;
      const supported = adapter.modes.length ? adapter.modes.join(', ') : 'none';
      fallbacks.push(`mode "${requestedMode}" is not supported by ${appId} (supported: ${supported}); fell back to ${appliedMode || 'app default'}`);
    }
  } else {
    appliedMode = validConfigMode;
  }

  return {
    requestedModel,
    appliedModel,
    requestedEffort,
    appliedEffort,
    requestedMode,
    appliedMode,
    fallbacks,
  };
}

export function buildCoordinatedPrompt({ spawnId, prompt, requesterName, requesterSessionId, roomLabel, title, reportBack, cleanup = false, archive = false }) {
  if (!reportBack && !cleanup && !archive) return prompt;
  const joinHint = title
    ? `chat_join(room: "${roomLabel}", name: "${title}")`
    : `chat_join(room: "${roomLabel}")`;
  const lines = [
    '[Agent Chat Spawned Task]',
    `Spawn ID: ${spawnId}`,
    `Assigned by: ${requesterName}${requesterSessionId ? ` (session ${requesterSessionId})` : ''}`,
    `Room: ${roomLabel}`,
  ];
  if (title) lines.push(`Title: ${title}`);
  const steps = [];
  if (reportBack) {
    steps.push(`Call ${joinHint} and chat_who to connect to the shared room.`);
    steps.push('Complete the assigned task below.');
    steps.push(`When finished or blocked, report back to ${requesterName} using chat_send(to: "${requesterName}", text: "...") including Spawn ID ${spawnId}, what changed, verification results, and any open risks or blockers.`);
  } else {
    steps.push('Complete the assigned task below.');
  }
  if (cleanup) {
    steps.push('Before finishing, perform end-of-task cleanup: release any held agent-chat locks (chat_unlock), cancel any open reply watch (chat_cancel_wait), release temporary test slots, worktrees, or scratch resources you created, and confirm clean repository state. Never discard uncommitted work or open blockers.');
  }
  if (archive) {
    const after = [reportBack ? 'reporting back' : null, cleanup ? 'completing cleanup' : null].filter(Boolean).join(' and ');
    steps.push(`After ${after || 'completing the task'}, set chat_status(task: "", availability: "away", mine: "archived") and archive this conversation if your client supports it (for Antigravity, call ConversationService/UpdateConversation with annotations {"archived": true} on your own ANTIGRAVITY_CONVERSATION_ID), then stop without starting new work. If blocked, report the blocker and do not archive.`);
  }
  lines.push(
    '',
    'Coordination instructions:',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    'Task:',
    prompt,
  );
  return lines.join('\n');
}

function resolveWorkdir(workdir, fallbackCwd) {
  const candidate = workdir !== undefined ? workdir : fallbackCwd;
  if (typeof candidate !== 'string' || !candidate.trim() || hasControlChars(candidate) || !path.isAbsolute(candidate)) {
    throw new Error('workdir must be an absolute directory path without control characters');
  }
  const resolved = path.resolve(candidate);
  let stat;
  try { stat = fs.statSync(resolved); } catch { throw new Error(`workdir does not exist: ${resolved}`); }
  if (!stat.isDirectory()) throw new Error(`workdir is not a directory: ${resolved}`);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

function reconcileRecord(home, record) {
  if (!record || record.status !== 'running') return record;
  const alive = (record.runnerPid && pidAlive(record.runnerPid)) || (record.childPid && pidAlive(record.childPid));
  if (alive) return record;
  // Re-read once in case the runner finished writing just before exiting.
  const latest = readSpawnRecord(home, record.id);
  if (latest && latest.status !== 'running') return latest;
  const updated = {
    ...(latest || record),
    status: 'failed',
    finishedAt: Date.now(),
    error: (latest || record).error || 'Spawn runner exited unexpectedly',
  };
  try { writeSpawnRecord(home, updated); } catch { /* best-effort reconcile */ }
  return updated;
}

export function listSpawns(home, { app, status, roomId } = {}) {
  const dir = spawnsDir(home);
  if (!fs.existsSync(dir)) return [];
  assertNotSymlink(dir, 'Spawns directory');
  const records = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const id = entry.name.slice(0, -5);
    let record;
    try { record = readSpawnRecord(home, id); } catch { continue; }
    if (!record) continue;
    record = reconcileRecord(home, record);
    if (app && record.app !== app) continue;
    if (status && record.status !== status) continue;
    if (roomId && record.room?.id !== roomId) continue;
    records.push(record);
  }
  records.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return records;
}

function pruneOldSpawns(home) {
  const records = listSpawns(home);
  const completed = records.filter(item => item.status !== 'running');
  if (completed.length <= SPAWN_LIMITS.maxRecordFiles) return;
  for (const stale of completed.slice(SPAWN_LIMITS.maxRecordFiles)) {
    try { fs.unlinkSync(path.join(spawnsDir(home), `${stale.id}.json`)); } catch { /* ignore */ }
    try { fs.unlinkSync(path.join(spawnsDir(home), `${stale.id}.log`)); } catch { /* ignore */ }
  }
}

export function readLogTail(logPath, lines = SPAWN_LIMITS.defaultTailLines) {
  if (!logPath || !fs.existsSync(logPath)) return '';
  assertNotSymlink(logPath, 'Spawn log');
  const maxBytes = 32 * 1024;
  const fd = fs.openSync(logPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.size) return '';
    const start = Math.max(0, stat.size - maxBytes);
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    const allLines = text.split(/\r?\n/);
    return allLines.slice(-Math.max(1, Math.min(lines, SPAWN_LIMITS.maxTailLines))).join('\n').trim();
  } finally {
    fs.closeSync(fd);
  }
}

function withSpawnLock(home, fn) {
  const dir = ensureSpawnsDir(home);
  const lockFile = path.join(dir, '.spawn.lock');
  assertNotSymlink(lockFile, 'Spawn lock');
  const deadline = Date.now() + 5000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const stat = fs.lstatSync(lockFile);
        const ownerPid = Number(fs.readFileSync(lockFile, 'utf8').trim());
        const stale = (Date.now() - stat.mtimeMs > 15_000) || (Number.isSafeInteger(ownerPid) && ownerPid > 0 && !pidAlive(ownerPid));
        if (stale) {
          try { fs.unlinkSync(lockFile); } catch { /* raced with another cleaner */ }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for Agent Chat spawn lock');
      const waitUntil = Date.now() + 15;
      while (Date.now() < waitUntil) { /* brief synchronous spin */ }
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

export function launchSpawn({
  mailbox,
  requester,
  app,
  prompt,
  title,
  model,
  effort,
  mode,
  workdir,
  room,
  reportBack = true,
  cleanup = false,
  archive = false,
  env = process.env,
  spawnChild = spawn,
}) {
  if (env.AGENT_CHAT_BROKER_URL) {
    throw new Error('Spawning local app sessions is unavailable in broker mode');
  }
  const appId = normalizeApp(app);
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
  if (prompt.length > SPAWN_LIMITS.promptChars) throw new Error(`prompt exceeds ${SPAWN_LIMITS.promptChars} characters`);
  const cleanTitle = title !== undefined && String(title).trim() !== ''
    ? cleanValue(title, 'title', SPAWN_LIMITS.titleChars)
    : null;
  const targetWorkdir = resolveWorkdir(workdir, requester?.cwd || mailbox.cwd);
  const targetRoom = room !== undefined && String(room).trim() !== ''
    ? mailbox.resolveRoom(room)
    : requester?.room || mailbox.resolveRoom(targetWorkdir);

  const config = loadSpawnConfig(env);
  const bin = resolveAppBinary(appId, { config, env });
  const launch = resolveLaunchOptions(appId, { model, effort, mode }, { config });

  const spawnId = `spawn-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = ensureSpawnsDir(mailbox.home);
  const logFile = path.join(dir, `${spawnId}.log`);
  const effectivePrompt = buildCoordinatedPrompt({
    spawnId,
    prompt: prompt.trim(),
    requesterName: requester?.name || 'human',
    requesterSessionId: requester?.sessionId || null,
    roomLabel: targetRoom.label,
    title: cleanTitle,
    reportBack: reportBack !== false,
    cleanup: Boolean(cleanup),
    archive: Boolean(archive),
  });

  const record = {
    version: 1,
    id: spawnId,
    app: appId,
    bin,
    title: cleanTitle,
    status: 'running',
    workdir: targetWorkdir,
    room: { id: targetRoom.id, label: targetRoom.label },
    requester: {
      name: requester?.name || 'human',
      sessionId: requester?.sessionId || null,
    },
    reportBack: reportBack !== false,
    cleanup: Boolean(cleanup),
    archive: Boolean(archive),
    requestedModel: launch.requestedModel,
    appliedModel: launch.appliedModel,
    requestedEffort: launch.requestedEffort,
    appliedEffort: launch.appliedEffort,
    requestedMode: launch.requestedMode,
    appliedMode: launch.appliedMode,
    fallbacks: launch.fallbacks,
    fallbackApplied: launch.fallbacks.length > 0,
    fallbackReason: launch.fallbacks.length ? launch.fallbacks.join('; ') : null,
    promptPreview: oneLine(prompt.trim()).slice(0, 160),
    effectivePrompt,
    logFile,
    runnerPid: process.pid,
    childPid: null,
    startedAt: Date.now(),
    finishedAt: null,
    exitCode: null,
    signal: null,
    error: null,
  };

  const recordFile = withSpawnLock(mailbox.home, () => {
    const running = listSpawns(mailbox.home, { status: 'running' });
    if (running.length >= config.maxConcurrent) {
      throw new Error(`Concurrent spawn limit reached (${running.length}/${config.maxConcurrent}). Wait for a session to finish or stop one with chat_spawn_stop.`);
    }
    return writeSpawnRecord(mailbox.home, record);
  });

  const runnerScript = fileURLToPath(new URL('./spawn-runner.mjs', import.meta.url));
  const runnerEnv = {
    ...env,
    AGENT_CHAT_HOME: mailbox.home,
    AGENT_CHAT_ROOM: targetRoom.label,
    AGENT_CHAT_SPAWN_ID: spawnId,
    AGENT_CHAT_SPAWN_REQUESTER: record.requester.name,
    ...(record.requester.sessionId ? { AGENT_CHAT_SPAWN_REQUESTER_SESSION: record.requester.sessionId } : {}),
  };
  delete runnerEnv.AGENT_CHAT_SESSION;
  delete runnerEnv.AGENT_CHAT_SESSION_ID;

  let runner;
  try {
    runner = spawnChild(process.execPath, [runnerScript, mailbox.home, spawnId], {
      detached: true,
      stdio: 'ignore',
      cwd: targetWorkdir,
      env: runnerEnv,
    });
  } catch (error) {
    writeSpawnRecord(mailbox.home, { ...record, status: 'failed', runnerPid: null, finishedAt: Date.now(), error: String(error.message || error) });
    throw error;
  }
  runner.unref?.();

  record.runnerPid = runner.pid ?? null;
  writeSpawnRecord(mailbox.home, record);
  pruneOldSpawns(mailbox.home);

  return { record, recordFile };
}

export function stopSpawn(home, spawnId, { stoppedBy = 'human' } = {}) {
  const id = safeSpawnId(spawnId);
  const existing = readSpawnRecord(home, id);
  if (!existing) throw new Error(`Spawn not found: ${id}`);
  const record = reconcileRecord(home, existing);
  if (record.status !== 'running') {
    return { stopped: false, record };
  }
  const updated = {
    ...record,
    status: 'stopped',
    stoppedBy,
    finishedAt: Date.now(),
  };
  writeSpawnRecord(home, updated);
  const pids = [record.childPid, record.runnerPid].filter(pid => Number.isSafeInteger(pid) && pid > 0);
  for (const pid of pids) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
    }
  }
  return { stopped: true, record: updated };
}

export function formatSpawnSummary(record, { includeLog = false, tailLines = SPAWN_LIMITS.defaultTailLines } = {}) {
  const modelText = record.appliedModel
    ? (record.requestedModel && record.requestedModel !== record.appliedModel
      ? `${record.appliedModel} (requested: ${record.requestedModel})`
      : record.appliedModel)
    : (record.requestedModel ? `default (requested: ${record.requestedModel})` : 'default');
  const effortText = record.appliedEffort
    ? (record.requestedEffort && record.requestedEffort !== record.appliedEffort
      ? `${record.appliedEffort} (requested: ${record.requestedEffort})`
      : record.appliedEffort)
    : (record.requestedEffort ? `default (requested: ${record.requestedEffort})` : 'default');
  const lines = [
    `- ${record.id} [${record.status}] app=${record.app}${record.title ? ` title="${oneLine(record.title)}"` : ''} model=${oneLine(modelText)} effort=${oneLine(effortText)}${record.appliedMode ? ` mode=${oneLine(record.appliedMode)}` : ''}`,
    `  room: ${oneLine(record.room?.label || '(unknown)')}, workdir: ${oneLine(record.workdir || '(unknown)')}, requester: ${oneLine(record.requester?.name || 'human')}`,
  ];
  const timing = [`started: ${new Date(record.startedAt).toISOString()}`];
  if (record.finishedAt) timing.push(`finished: ${new Date(record.finishedAt).toISOString()}`);
  if (record.exitCode !== null && record.exitCode !== undefined) timing.push(`exit: ${record.exitCode}`);
  if (record.signal) timing.push(`signal: ${record.signal}`);
  lines.push(`  ${timing.join(', ')}`);
  const lifecycle = [record.cleanup ? 'cleanup' : null, record.archive ? 'archive' : null].filter(Boolean);
  if (lifecycle.length) lines.push(`  lifecycle: ${lifecycle.join(', ')}`);
  if (record.fallbackReason) lines.push(`  fallback: ${oneLine(record.fallbackReason)}`);
  if (record.error) lines.push(`  error: ${oneLine(record.error)}`);
  if (includeLog) {
    const tail = readLogTail(record.logFile, tailLines);
    lines.push(`  log (${record.logFile}):`);
    lines.push(tail ? tail.split('\n').map(line => `    ${line}`).join('\n') : '    (empty)');
  }
  return lines.join('\n');
}
