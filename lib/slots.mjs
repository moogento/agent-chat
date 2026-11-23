import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { safeName } from './mailbox.mjs';

const ADMIN_ACTIONS = ['start', 'stop', 'block', 'open'];
const SLOT_ACTIONS = ['status', ...ADMIN_ACTIONS, 'smoke', 'run'];
const slotSchema = { type: 'integer', minimum: 1, maximum: 3 };
const OUTPUT_LIMIT = 64 * 1024;
const CONFIG_LIMIT = 4096;
export const SLOT_HELP = `agent-chat slots [--as HANDLE] status [PROVIDER]
agent-chat slots [--as HANDLE] start|stop PROVIDER [SLOT]
agent-chat slots [--as HANDLE] block|open|smoke PROVIDER SLOT
agent-chat slots [--as HANDLE] run PROVIDER SLOT -- COMMAND [ARG ...]
agent-chat slots [--as HANDLE] test -- TEST_ARGUMENTS

Use slots status to see configured providers. SLOT is 1, 2, or 3. Omit SLOT from start or stop only for providers with host controls enabled. For worktree testing, use slots test -- --help.`;

export const SLOT_TOOL_NAMES = new Set(['chat_slots', 'chat_slot_admin', 'chat_slot_smoke']);

function providersFor(config, actions) {
  return [...config.providers].filter(([, available]) => actions.some(action => available.has(action)))
    .map(([provider]) => provider);
}

export function slotToolsFor(config) {
  const tools = [];
  const status = providersFor(config, ['status']);
  const admin = providersFor(config, ADMIN_ACTIONS);
  const smoke = providersFor(config, ['smoke']);
  if (status.length) {
    tools.push({ name: 'chat_slots', description: 'View Docker test slot availability and ownership. No slot is acquired.',
      inputSchema: { type: 'object', properties: { provider: { type: 'string', enum: status } }, additionalProperties: false } });
  }
  if (admin.length) {
    const actions = ADMIN_ACTIONS.filter(action => providersFor(config, [action]).length > 0);
    const hostControls = config.providerWide.size ? ` Host-level start or stop may be available for ${[...config.providerWide].join(', ')}.` : '';
    tools.push({ name: 'chat_slot_admin', description: `Manage Docker test slots with user authorization.${hostControls}`,
      inputSchema: { type: 'object', properties: { action: { type: 'string', enum: actions }, provider: { type: 'string', enum: admin }, slot: slotSchema }, required: ['action', 'provider'], additionalProperties: false } });
  }
  if (smoke.length) {
    tools.push({ name: 'chat_slot_smoke', description: 'Temporarily claim a Docker test slot, run the configured smoke test, then release it.',
      inputSchema: { type: 'object', properties: { provider: { type: 'string', enum: smoke }, slot: slotSchema }, required: ['provider', 'slot'], additionalProperties: false } });
  }
  return tools;
}

function assertTrustedDirectories(directory, uid) {
  for (;;) {
    const info = fs.lstatSync(directory);
    const stickyRoot = info.uid === 0 && (info.mode & 0o1000) !== 0;
    if (!info.isDirectory() || ![0, uid].includes(info.uid) || ((info.mode & 0o022) !== 0 && !stickyRoot)) {
      throw new Error(`Untrusted Agent Chat slots directory: ${directory}`);
    }
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

function assertTrustedFile(info, uid, label) {
  if (!info.isFile() || info.uid !== uid || (info.mode & 0o022) !== 0) {
    throw new Error(`${label} must be a regular file owned by the current user and writable only by that user`);
  }
}

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 });
}

function gitRoot(cwd) {
  return fs.realpathSync(git(cwd, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
}

function loadProviders(config) {
  const legacy = config.providers === undefined;
  const configured = legacy ? { fly: SLOT_ACTIONS, hetzner: SLOT_ACTIONS } : config.providers;
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) {
    throw new Error('Agent Chat slots providers must map provider IDs to action arrays');
  }
  const providers = new Map();
  for (const [provider, actions] of Object.entries(configured)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(provider) || !Array.isArray(actions) || !actions.length
      || new Set(actions).size !== actions.length || actions.some(action => !SLOT_ACTIONS.includes(action))) {
      throw new Error('Agent Chat slots requires lowercase provider IDs and distinct supported actions');
    }
    providers.set(provider, new Set(actions));
  }
  const wide = config.providerWide === undefined ? (legacy ? ['fly'] : []) : config.providerWide;
  if (!Array.isArray(wide) || new Set(wide).size !== wide.length
    || wide.some(provider => !['start', 'stop'].some(action => providers.get(provider)?.has(action)))) {
    throw new Error('Agent Chat slots providerWide must list providers with start or stop enabled');
  }
  const worktreeTests = config.worktreeTests === undefined ? [] : config.worktreeTests;
  if (!Array.isArray(worktreeTests) || new Set(worktreeTests).size !== worktreeTests.length
    || worktreeTests.some(provider => !providers.get(provider)?.has('status')
      && (provider === 'local' || !providers.get(provider)?.has('run')))) {
    throw new Error('Agent Chat worktreeTests must list eligible providers with status or remote run enabled');
  }
  return { providers, providerWide: new Set(wide), worktreeTests };
}

export function loadSlotConfig() {
  if (!process.getuid || process.env.AGENT_CHAT_BROKER_URL) return null;
  const uid = process.getuid();
  const directory = path.join(fs.realpathSync(os.homedir()), '.config', 'agent-chat');
  const filename = path.join(directory, 'slots.json');
  let fd;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  let config;
  try {
    assertTrustedDirectories(directory, uid);
    const info = fs.fstatSync(fd);
    assertTrustedFile(info, uid, 'Agent Chat slots config');
    if (info.size > CONFIG_LIMIT) throw new Error('Agent Chat slots config exceeds 4096 bytes');
    const bytes = Buffer.alloc(CONFIG_LIMIT + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, null);
    if (count > CONFIG_LIMIT) throw new Error('Agent Chat slots config exceeds 4096 bytes');
    config = JSON.parse(bytes.toString('utf8', 0, count));
  } finally {
    fs.closeSync(fd);
  }

  if (!config || typeof config.project !== 'string' || !path.isAbsolute(config.project)) {
    throw new Error('Agent Chat slots config requires absolute project and adapter paths');
  }

  const { providers, providerWide, worktreeTests } = loadProviders(config);
  if (providers.size > 0 && (typeof config.adapter !== 'string' || !path.isAbsolute(config.adapter))) {
    throw new Error('Agent Chat slots config requires absolute project and adapter paths');
  }
  const project = fs.realpathSync(config.project);
  if (gitRoot(project) !== project) throw new Error('Agent Chat slots project must be the root of a Git checkout');

  let adapter;
  if (providers.size) {
    adapter = fs.realpathSync(config.adapter);
    assertTrustedDirectories(path.dirname(adapter), uid);
    assertTrustedFile(fs.lstatSync(adapter), uid, 'Agent Chat slots adapter');
  }

  const worktrees = new Set(git(project, ['worktree', 'list', '--porcelain', '-z']).split('\0')
    .filter(entry => entry.startsWith('worktree ')).map(entry => path.resolve(entry.slice('worktree '.length))));
  worktrees.add(project);
  return { adapter, worktrees, providers, providerWide, worktreeTests };
}

export function requireSlotScope(config, ...paths) {
  if (!config) throw new Error('Agent Chat slots require local opt-in through ~/.config/agent-chat/slots.json');
  for (const location of new Set(paths)) {
    let allowed = false;
    if (typeof location === 'string' && path.isAbsolute(location)) {
      try { allowed = config.worktrees.has(gitRoot(location)); } catch { /* An unrelated directory has no scope. */ }
    }
    if (!allowed) throw new Error('Agent Chat slots are available only in the configured project and its directory rooms');
  }
  return config;
}

export function slotToolArgs(config, name, args) {
  const action = name === 'chat_slots' ? 'status' : name === 'chat_slot_smoke' ? 'smoke' : args.action;
  const argv = [action];
  if (args.provider !== undefined) argv.push(args.provider);
  if (args.slot !== undefined) argv.push(String(args.slot));
  validateSlotArgs(config, argv);
  return argv;
}

function validateSlotArgs(config, argv) {
  const [action, provider, slot, separator, ...command] = argv;
  const usage = () => { throw new Error('Invalid slots command. See agent-chat slots --help.'); };
  if (action === 'test') {
    if (provider !== '--' || argv.length < 3) usage();
    if (!config.worktreeTests.length) throw new Error('No Docker worktree test providers are enabled.');
    return;
  }
  if (!SLOT_ACTIONS.includes(action)) usage();
  if (provider !== undefined && !config.providers.get(provider)?.has(action)) {
    throw new Error(`Docker test slot action ${action} is unavailable for provider ${provider}`);
  }
  if (action === 'status') {
    if (argv.length > 2) usage();
    return;
  }
  if (provider === undefined || (slot !== undefined && !['1', '2', '3'].includes(slot))) usage();
  if (action === 'run') {
    if (slot === undefined || separator !== '--' || !command[0]) usage();
    return;
  }
  if (argv.length > 3) usage();
  if (['start', 'stop'].includes(action) && (config.providerWide.has(provider) || slot !== undefined)) return;
  if (['block', 'open', 'smoke'].includes(action) && slot !== undefined) return;
  usage();
}

function parseSlotCli(args) {
  const argv = [];
  let owner;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      argv.push(...args.slice(i));
      break;
    }
    if (arg === '--as') {
      if (owner !== undefined || !args[i + 1] || args[i + 1].startsWith('-')) throw new Error('Pass one handle to --as');
      owner = args[++i];
      if (safeName(owner) !== owner) throw new Error('Invalid --as handle');
    } else {
      argv.push(arg);
    }
  }
  return { owner: owner ?? 'local-user', argv };
}

function invoke(config, owner, argv, options) {
  const providers = argv[0] === 'status' && argv.length === 1 ? providersFor(config, ['status']) : [...config.providers.keys()];
  const testProviders = argv[0] === 'test' ? config.worktreeTests : [];
  const env = { ...process.env, AGENT_CHAT_SLOT_PROVIDERS: providers.join(','),
    AGENT_CHAT_SLOT_TEST_PROVIDERS: testProviders.join(',') };
  return spawn('python3', ['-E', '-s', '-u', config.adapter, '--owner', owner, ...argv], { ...options, env });
}

function childResult(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

export async function slotCli(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(SLOT_HELP);
    return;
  }
  const { owner, argv } = parseSlotCli(args);
  const cwd = process.cwd();
  const config = loadSlotConfig();
  if (argv.length === 1 && argv[0] === 'status' && (!config || !providersFor(config, ['status']).length)) {
    console.log('No Docker test slot status is configured for this checkout.');
    return;
  }
  requireSlotScope(config, cwd);
  validateSlotArgs(config, argv);
  const child = invoke(config, owner, argv, { cwd, stdio: 'inherit' });
  let forwarded;
  const forward = signal => {
    if (forwarded === undefined) {
      forwarded = signal;
      child.kill(signal);
    }
  };
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  try {
    const { code, signal } = await childResult(child);
    process.exitCode = code ?? 128 + (os.constants.signals[signal || forwarded] ?? 0);
  } finally {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
  }
}

export async function runSlotTool(config, owner, cwd, argv, signal) {
  if (signal?.aborted) throw new Error('Slot operation cancelled');
  const child = invoke(config, owner, argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = () => { child.kill('SIGTERM'); };
  signal?.addEventListener('abort', stop, { once: true });
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  const collect = chunk => {
    const remaining = OUTPUT_LIMIT - bytes;
    if (chunk.length > remaining) truncated = true;
    if (remaining <= 0) return;
    const kept = chunk.subarray(0, remaining);
    chunks.push(kept);
    bytes += kept.length;
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  try {
    const { code, signal: exitSignal } = await childResult(child);
    const limit = truncated ? '\n[Slot output truncated at 64 KiB]' : '';
    const result = Buffer.concat(chunks).toString('utf8').trimEnd() + limit;
    if (signal?.aborted) throw new Error(`Slot operation cancelled${result ? `\n${result}` : ''}`);
    if (code !== 0) throw new Error(`Slot operation exited with ${exitSignal || code}${result ? `\n${result}` : ''}`);
    return result || 'Slot operation completed.';
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
