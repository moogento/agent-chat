import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../agent-chat.mjs';
import { createMailbox } from '../lib/mailbox.mjs';
import {
  APP_ADAPTERS,
  launchSpawn,
  listSpawns,
  normalizeApp,
  readSpawnRecord,
  resolveLaunchOptions,
  stopSpawn,
} from '../lib/spawn.mjs';
import { classifyFallbackFailure } from '../lib/spawn-runner.mjs';
import { handleAntigravityHook } from '../hooks/antigravity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cliPath = path.join(root, 'agent-chat.mjs');
const tempDirs = [];

function mktemp(prefix = 'agent-chat-spawn-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeBin(dir, name, jsBody) {
  if (process.platform === 'win32') {
    const script = path.join(dir, `${name}.mjs`);
    const cmd = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(script, `${jsBody}\n`);
    fs.writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${jsBody}\n`, { mode: 0o755 });
  return file;
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app adapters build expected CLI arguments and normalize aliases', () => {
  assert.equal(normalizeApp('agy'), 'antigravity');
  assert.equal(normalizeApp('Antigravity'), 'antigravity');
  assert.equal(normalizeApp('claude-code'), 'claude');
  assert.equal(normalizeApp('codex-cli'), 'codex');
  assert.equal(normalizeApp('open-code'), 'opencode');
  assert.throws(() => normalizeApp('unknown-app'), /Unsupported app/);

  assert.deepEqual(
    APP_ADAPTERS.antigravity.buildArgs({ prompt: 'do work', model: 'gemini-4-neon-high', effort: 'high', mode: 'auto' }),
    ['-p', 'do work', '--model', 'gemini-4-neon-high', '--effort', 'high', '--mode', 'auto'],
  );
  assert.deepEqual(
    APP_ADAPTERS.antigravity.buildArgs({ prompt: 'do work', model: null, effort: null, mode: null }),
    ['-p', 'do work'],
  );
  assert.deepEqual(
    APP_ADAPTERS.claude.buildArgs({ prompt: 'do work', model: 'claude-sonnet-4-5', effort: 'medium', mode: 'acceptEdits' }),
    ['-p', 'do work', '--model', 'claude-sonnet-4-5', '--effort', 'medium', '--permission-mode', 'acceptEdits'],
  );
  assert.deepEqual(
    APP_ADAPTERS.codex.buildArgs({ prompt: 'do work', model: 'o3', effort: 'high', mode: 'workspace-write', workdir: '/tmp/repo' }),
    ['exec', '-C', '/tmp/repo', '-m', 'o3', '-c', 'model_reasoning_effort="high"', '-s', 'workspace-write', 'do work'],
  );
  assert.deepEqual(
    APP_ADAPTERS.opencode.buildArgs({ prompt: 'do work', model: 'anthropic/claude-sonnet', effort: 'high' }),
    ['run', '-m', 'anthropic/claude-sonnet', '--variant', 'high', 'do work'],
  );
});

test('resolveLaunchOptions falls back cleanly to config or app defaults and rejects flag injection', () => {
  const emptyConfig = { maxConcurrent: 8, apps: { antigravity: {}, claude: {}, codex: {}, opencode: {} } };
  const defaults = resolveLaunchOptions('antigravity', { model: 'default', effort: 'auto' }, { config: emptyConfig });
  assert.equal(defaults.appliedModel, null);
  assert.equal(defaults.appliedEffort, null);
  assert.deepEqual(defaults.fallbacks, []);

  // Unsupported effort on claude falls back to configured defaultEffort or null.
  const claudeConfig = { maxConcurrent: 8, apps: { claude: { defaultModel: 'sonnet', defaultEffort: 'medium' } } };
  const fallback = resolveLaunchOptions('claude', { effort: 'xhigh', mode: 'bogus-mode' }, { config: claudeConfig });
  assert.equal(fallback.appliedModel, 'sonnet');
  assert.equal(fallback.requestedEffort, 'xhigh');
  assert.equal(fallback.appliedEffort, 'medium');
  assert.equal(fallback.appliedMode, null);
  assert.equal(fallback.fallbacks.length, 2);
  assert.match(fallback.fallbacks[0], /effort "xhigh" is not supported by claude/);
  assert.match(fallback.fallbacks[1], /mode "bogus-mode" is not supported by claude/);

  // Flag injection is rejected.
  assert.throws(() => resolveLaunchOptions('antigravity', { model: '--dangerously-skip-permissions' }, { config: emptyConfig }), /cannot start with "-"/);
  assert.throws(() => resolveLaunchOptions('antigravity', { effort: 'high\n--evil' }, { config: emptyConfig }), /control characters/);
});

test('classifyFallbackFailure distinguishes effort rejection from model rejection', () => {
  const effortOnly = classifyFallbackFailure({
    output: 'Error: invalid effort "xhigh" for selected model',
    appliedModel: 'gemini-4-neon',
    appliedEffort: 'xhigh',
  });
  assert.deepEqual(effortOnly, {
    nextModel: 'gemini-4-neon',
    nextEffort: null,
    reason: 'CLI rejected effort "xhigh"; retried with app default effort',
  });

  const modelRejected = classifyFallbackFailure({
    output: 'Error: model "nonexistent-model" not found',
    appliedModel: 'nonexistent-model',
    appliedEffort: 'high',
  });
  assert.deepEqual(modelRejected, {
    nextModel: null,
    nextEffort: null,
    reason: 'CLI rejected model "nonexistent-model" / effort "high"; retried with app defaults',
  });

  assert.equal(classifyFallbackFailure({ output: 'network timeout', appliedModel: 'foo', appliedEffort: 'high' }), null);
  assert.equal(classifyFallbackFailure({ output: 'model not found', appliedModel: null, appliedEffort: null }), null);
});

test('dynamic fallback retries once with defaults when CLI rejects requested model or effort', async () => {
  const base = mktemp();
  const home = path.join(base, 'mailbox');
  const workdir = path.join(base, 'repo');
  fs.mkdirSync(workdir, { recursive: true });

  const fakeAgy = makeFakeBin(base, 'fake-agy', `
    const args = process.argv.slice(2);
    const modelIdx = args.indexOf('--model');
    const effortIdx = args.indexOf('--effort');
    const model = modelIdx >= 0 ? args[modelIdx + 1] : null;
    const effort = effortIdx >= 0 ? args[effortIdx + 1] : null;
    if (model === 'bad-model') {
      process.stderr.write('Error: model "bad-model" not found\\n');
      process.exit(1);
    }
    if (effort === 'max') {
      process.stderr.write('Error: unsupported effort "max"\\n');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ok: true, model, effort, spawnId: process.env.AGENT_CHAT_SPAWN_ID }) + '\\n');
  `);

  const mailbox = createMailbox({ home, cwd: workdir });
  const room = mailbox.resolveRoom('fallback-test');
  const requester = mailbox.claimIdentity(room, 'codex-repo-planner', 'codex', 'req-session-1');

  // Case 1: invalid model -> falls back to app defaults (model=null, effort=null)
  const env = { ...process.env, AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN: fakeAgy };
  const { record: rec1 } = launchSpawn({
    mailbox,
    requester,
    app: 'antigravity',
    prompt: 'Do part 1',
    title: 'part-1',
    model: 'bad-model',
    effort: 'high',
    env,
  });

  const done1 = await waitFor(() => {
    const r = readSpawnRecord(home, rec1.id);
    return r && r.status !== 'running' ? r : null;
  });
  assert.equal(done1.status, 'completed');
  assert.equal(done1.requestedModel, 'bad-model');
  assert.equal(done1.appliedModel, null);
  assert.equal(done1.appliedEffort, null);
  assert.equal(done1.fallbackApplied, true);
  assert.match(done1.fallbackReason, /retried with app defaults/);

  // Case 2: valid model + rejected effort -> drops effort only, keeps model
  const { record: rec2 } = launchSpawn({
    mailbox,
    requester,
    app: 'antigravity',
    prompt: 'Do part 2',
    title: 'part-2',
    model: 'gemini-4-neon-medium',
    effort: 'max',
    env,
  });

  const done2 = await waitFor(() => {
    const r = readSpawnRecord(home, rec2.id);
    return r && r.status !== 'running' ? r : null;
  });
  assert.equal(done2.status, 'completed');
  assert.equal(done2.appliedModel, 'gemini-4-neon-medium');
  assert.equal(done2.appliedEffort, null);
  assert.equal(done2.fallbackApplied, true);
  assert.match(done2.fallbackReason, /retried with app default effort/);
});

test('codex MCP session can spin up 5 antigravity sessions for plan parts and receive all 5 reports', async () => {
  const base = mktemp();
  const home = path.join(base, 'mailbox');
  const workdir = path.join(base, 'repo');
  fs.mkdirSync(workdir, { recursive: true });

  const fakeAgy = makeFakeBin(base, 'fake-agy', `
    const args = process.argv.slice(2);
    const pIdx = args.indexOf('-p');
    const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
    const modelIdx = args.indexOf('--model');
    const effortIdx = args.indexOf('--effort');
    const model = modelIdx >= 0 ? args[modelIdx + 1] : 'default';
    const effort = effortIdx >= 0 ? args[effortIdx + 1] : 'default';
    // Verify coordination prompt includes room and requester.
    if (!prompt.includes('plan-room') || !prompt.includes('codex-repo-lead')) {
      process.stderr.write('Missing coordination header\\n');
      process.exit(2);
    }
    const partMatch = prompt.match(/Part (\\d+)/);
    const part = partMatch ? partMatch[1] : '?';
    process.stdout.write(\`Completed Part \${part} with model=\${model} effort=\${effort}\\n\`);
  `);

  const prevBin = process.env.AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN;
  process.env.AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN = fakeAgy;
  const mailbox = createMailbox({ home, cwd: workdir });
  const server = createServer({ mailbox, roomSpec: 'plan-room', nameSpec: 'lead', sessionId: 'codex-lead-1', slotTools: false });

  try {
    await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex', version: '1.0' } } }, { respond: () => {} });
    const toolNames = server.tools.map(t => t.name);
    assert.ok(toolNames.includes('chat_spawn'));
    assert.ok(toolNames.includes('chat_spawns'));
    assert.ok(toolNames.includes('chat_spawn_stop'));

    // Spin up 5 Antigravity sessions with mixed explicit model/effort and defaults.
    const specs = [
      { title: 'part-1', model: 'gemini-4-neon-high', effort: 'high', prompt: 'Work on Part 1 of the plan' },
      { title: 'part-2', model: 'gemini-4-neon-medium', effort: 'medium', prompt: 'Work on Part 2 of the plan' },
      { title: 'part-3', effort: 'low', prompt: 'Work on Part 3 of the plan' },
      { title: 'part-4', model: 'default', effort: 'default', prompt: 'Work on Part 4 of the plan' },
      { title: 'part-5', prompt: 'Work on Part 5 of the plan' },
    ];

    const spawnIds = [];
    for (const spec of specs) {
      const text = await server.callTool('chat_spawn', { app: 'antigravity', ...spec });
      const match = text.match(/Spawned (spawn-[a-z0-9-]+) in antigravity/);
      assert.ok(match, text);
      spawnIds.push(match[1]);
    }
    assert.equal(spawnIds.length, 5);

    // Wait for all 5 to complete.
    await waitFor(() => {
      const records = listSpawns(home, { app: 'antigravity' });
      return records.length === 5 && records.every(r => r.status === 'completed');
    });

    const listText = await server.callTool('chat_spawns', { app: 'antigravity', status: 'completed' });
    for (const id of spawnIds) assert.ok(listText.includes(id), `Expected ${id} in list`);

    const detailText = await server.callTool('chat_spawns', { spawn_id: spawnIds[0], tail_lines: 10 });
    assert.match(detailText, /Completed Part 1 with model=gemini-4-neon-high effort=high/);

    // Codex reads its inbox and receives all 5 completion reports.
    const inbox = await server.callTool('chat_read', {});
    for (let i = 1; i <= 5; i++) {
      assert.match(inbox, new RegExp(`Completed Part ${i}`), `Missing Part ${i} report in inbox:\n${inbox}`);
    }
  } finally {
    await server.stop();
    if (prevBin === undefined) delete process.env.AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN;
    else process.env.AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN = prevBin;
  }
});

test('worker direct chat_send with spawnId avoids duplicate runner completion message', async () => {
  const base = mktemp();
  const home = path.join(base, 'mailbox');
  const workdir = path.join(base, 'repo');
  fs.mkdirSync(workdir, { recursive: true });

  const mailboxPath = path.join(root, 'lib', 'mailbox.mjs');
  const fakeWorker = makeFakeBin(base, 'fake-worker', `
    import(${JSON.stringify(pathToFileURL(mailboxPath).href)}).then(({ createMailbox }) => {
      const mb = createMailbox({ home: process.env.AGENT_CHAT_HOME, cwd: process.cwd() });
      const room = mb.resolveRoom(process.env.AGENT_CHAT_ROOM);
      mb.appendMessage(
        room,
        'antigravity-repo-part1',
        process.env.AGENT_CHAT_SPAWN_REQUESTER,
        'Direct worker report for ' + process.env.AGENT_CHAT_SPAWN_ID + ': all tests green.',
        'worker-session-1',
        process.env.AGENT_CHAT_SPAWN_REQUESTER_SESSION,
      );
    });
  `);

  const mailbox = createMailbox({ home, cwd: workdir });
  const room = mailbox.resolveRoom('direct-report-room');
  const requester = mailbox.claimIdentity(room, 'codex-repo-lead', 'codex', 'req-direct-1');

  const { record } = launchSpawn({
    mailbox,
    requester,
    app: 'antigravity',
    prompt: 'Do work and send direct report',
    env: { ...process.env, AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN: fakeWorker },
  });

  await waitFor(() => {
    const r = readSpawnRecord(home, record.id);
    return r && r.status === 'completed';
  });

  const unread = mailbox.takeUnread(requester);
  const matching = unread.messages.filter(m => m.text.includes(record.id));
  assert.equal(matching.length, 1, `Expected 1 report, got ${matching.length}: ${JSON.stringify(matching)}`);
  assert.match(matching[0].text, /Direct worker report/);
});

test('concurrency limit is enforced and chat_spawn_stop terminates a running session', async () => {
  const base = mktemp();
  const home = path.join(base, 'mailbox');
  const workdir = path.join(base, 'repo');
  fs.mkdirSync(workdir, { recursive: true });

  const slowBin = makeFakeBin(base, 'slow-agy', `
    process.stdout.write('working...\\n');
    setTimeout(() => {}, 60000);
  `);

  const mailbox = createMailbox({ home, cwd: workdir });
  const room = mailbox.resolveRoom('stop-room');
  const requester = mailbox.claimIdentity(room, 'codex-repo-lead', 'codex', 'req-stop-1');
  const env = { ...process.env, AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN: slowBin, AGENT_CHAT_SPAWN_MAX_CONCURRENT: '1' };

  const { record } = launchSpawn({
    mailbox,
    requester,
    app: 'antigravity',
    prompt: 'Long running task',
    env,
  });

  // Wait until childPid is recorded.
  await waitFor(() => {
    const r = readSpawnRecord(home, record.id);
    return r && r.childPid ? r : null;
  });

  // Second concurrent spawn must be refused by limit=1.
  assert.throws(() => launchSpawn({
    mailbox,
    requester,
    app: 'antigravity',
    prompt: 'Blocked task',
    env,
  }), /Concurrent spawn limit reached/);

  const stopped = stopSpawn(home, record.id, { stoppedBy: requester.name });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.record.status, 'stopped');

  const finalRecord = await waitFor(() => {
    const r = readSpawnRecord(home, record.id);
    return r && r.status === 'stopped' && r.childPid === null ? r : null;
  });
  assert.equal(finalRecord.status, 'stopped');
});

test('broker mode omits spawn tools and Antigravity PreToolUse preserves workdir', async () => {
  const base = mktemp();
  const home = path.join(base, 'mailbox');
  const workdir = path.join(base, 'repo');
  const otherDir = path.join(base, 'other-repo');
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  const mailbox = createMailbox({ home, cwd: workdir });
  const brokerServer = createServer({ mailbox, slotTools: false, spawnTools: false, multiSession: false });
  assert.ok(!brokerServer.tools.some(t => t.name === 'chat_spawn'));
  await brokerServer.stop();

  const hookResult = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-123',
    cwd: workdir,
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'agent-chat',
        ToolName: 'chat_spawn',
        Arguments: { app: 'codex', prompt: 'Review diff', workdir: otherDir },
      },
    },
  });
  assert.equal(hookResult.decision, 'allow');
  assert.equal(hookResult.overwrite.Arguments.conversation_id, 'ag-conv-123');
  assert.equal(hookResult.overwrite.Arguments.cwd, fs.realpathSync.native(workdir));
  assert.equal(hookResult.overwrite.Arguments.workdir, otherDir);
});

test('CLI spawn and spawns commands work end-to-end', async () => {
  const base = mktemp();
  const home = path.join(base, 'mailbox');
  const workdir = path.join(base, 'repo');
  fs.mkdirSync(workdir, { recursive: true });

  const fakeAgy = makeFakeBin(base, 'fake-agy', `
    process.stdout.write('cli-spawn-ok\\n');
  `);

  const env = {
    ...process.env,
    AGENT_CHAT_HOME: home,
    AGENT_CHAT_ROOM: 'cli-spawn-room',
    AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN: fakeAgy,
  };
  const launched = spawnSync(process.execPath, [cliPath, 'spawn', '--app', 'antigravity', '--title', 'cli-check', 'Say hello'], {
    cwd: workdir,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(launched.status, 0, launched.stderr || launched.stdout);
  const match = launched.stdout.match(/Spawned (spawn-[a-z0-9-]+) in antigravity/);
  assert.ok(match, launched.stdout);

  await waitFor(() => {
    const r = readSpawnRecord(home, match[1]);
    return r && r.status === 'completed';
  });

  const inspected = spawnSync(process.execPath, [cliPath, 'spawns', '--id', match[1], '--tail', '10'], {
    cwd: workdir,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(inspected.status, 0, inspected.stderr || inspected.stdout);
  assert.match(inspected.stdout, /cli-spawn-ok/);
});

test('spawned workers do not inherit parent AGENT_CHAT_SESSION or AGENT_CHAT_SESSION_ID', async () => {
  const base = mktemp();
  const home = path.join(base, 'mailbox');
  const workdir = path.join(base, 'repo');
  fs.mkdirSync(workdir, { recursive: true });

  const envCheckBin = makeFakeBin(base, 'env-check-agy', `
    process.stdout.write(JSON.stringify({
      session: process.env.AGENT_CHAT_SESSION ?? null,
      sessionId: process.env.AGENT_CHAT_SESSION_ID ?? null,
      spawnId: process.env.AGENT_CHAT_SPAWN_ID ?? null,
    }) + '\\n');
  `);

  const mailbox = createMailbox({ home, cwd: workdir });
  const room = mailbox.resolveRoom('env-isolation-room');
  const requester = mailbox.claimIdentity(room, 'codex-repo-lead', 'codex', 'parent-session-fixed');

  const { record } = launchSpawn({
    mailbox,
    requester,
    app: 'antigravity',
    prompt: 'Check env',
    env: {
      ...process.env,
      AGENT_CHAT_SESSION: 'parent-session-fixed',
      AGENT_CHAT_SESSION_ID: 'parent-session-fixed',
      AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN: envCheckBin,
    },
  });

  const done = await waitFor(() => {
    const r = readSpawnRecord(home, record.id);
    return r && r.status !== 'running' ? r : null;
  });
  assert.equal(done.status, 'completed');
  const parsed = JSON.parse(fs.readFileSync(done.logFile, 'utf8').trim());
  assert.equal(parsed.session, null);
  assert.equal(parsed.sessionId, null);
  assert.equal(parsed.spawnId, record.id);
});

test('chat_spawn and CLI spawn support cleanup and archive lifecycle options', async () => {
  const base = mktemp();
  const home = path.join(base, 'mailbox');
  const workdir = path.join(base, 'repo');
  fs.mkdirSync(workdir, { recursive: true });

  const echoPromptBin = makeFakeBin(base, 'echo-prompt-agy', `
    const idx = process.argv.indexOf('-p');
    process.stdout.write((idx >= 0 ? process.argv[idx + 1] : '') + '\\n');
  `);

  const mailbox = createMailbox({ home, cwd: workdir });
  const server = createServer({ mailbox, output: () => {}, sessionId: 'spawn-lifecycle-lead', roomSpec: 'lifecycle-room', nameSpec: 'lead', slotTools: false });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } });

  const prevBin = process.env.AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN;
  process.env.AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN = echoPromptBin;
  try {
    const out = await server.callTool('chat_spawn', {
      app: 'antigravity',
      prompt: 'Run final verification',
      title: 'verifier',
      cleanup: true,
      archive: true,
    });
    assert.match(out, /lifecycle: cleanup, archive/);
    const match = out.match(/Spawned (spawn-[a-z0-9-]+) in antigravity/);
    assert.ok(match, out);

    const done = await waitFor(() => {
      const r = readSpawnRecord(home, match[1]);
      return r && r.status === 'completed' ? r : null;
    });
    assert.equal(done.cleanup, true);
    assert.equal(done.archive, true);
    assert.match(done.effectivePrompt, /end-of-task cleanup/);
    assert.match(done.effectivePrompt, /ConversationService\/UpdateConversation/);
  } finally {
    if (prevBin === undefined) delete process.env.AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN;
    else process.env.AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN = prevBin;
    await server.stop();
  }

  const env = {
    ...process.env,
    AGENT_CHAT_HOME: home,
    AGENT_CHAT_ROOM: 'lifecycle-room',
    AGENT_CHAT_SPAWN_ANTIGRAVITY_BIN: echoPromptBin,
  };
  const cliLaunched = spawnSync(process.execPath, [cliPath, 'spawn', '--app', 'antigravity', '--no-report', '--cleanup', '--archive', 'Wrap up task'], {
    cwd: workdir,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(cliLaunched.status, 0, cliLaunched.stderr || cliLaunched.stdout);
  assert.match(cliLaunched.stdout, /lifecycle: cleanup, archive/);
  const cliMatch = cliLaunched.stdout.match(/Spawned (spawn-[a-z0-9-]+) in antigravity/);
  assert.ok(cliMatch, cliLaunched.stdout);
  const cliRecord = readSpawnRecord(home, cliMatch[1]);
  assert.equal(cliRecord.reportBack, false);
  assert.equal(cliRecord.cleanup, true);
  assert.equal(cliRecord.archive, true);
  assert.match(cliRecord.effectivePrompt, /end-of-task cleanup/);
  assert.match(cliRecord.effectivePrompt, /archive this conversation/);
});
