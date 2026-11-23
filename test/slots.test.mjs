import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from '../agent-chat.mjs';
import { createMailbox } from '../lib/mailbox.mjs';

const cli = fileURLToPath(new URL('../agent-chat.mjs', import.meta.url));
const driver = `import json, os, pathlib, signal, sys, time
cwd = pathlib.Path.cwd()
if sys.argv[3] == 'status' and (cwd / 'show-providers').exists():
    print(os.environ['AGENT_CHAT_SLOT_PROVIDERS'])
elif sys.argv[3] == 'test':
    print(json.dumps({'args': sys.argv[4:], 'providers': os.environ['AGENT_CHAT_SLOT_TEST_PROVIDERS']}))
elif sys.argv[3] == 'run':
    print(json.dumps({'cwd': os.getcwd(), 'args': sys.argv[1:], 'stdin': input()}))
    sys.exit(17)
elif sys.argv[3] == 'smoke':
    def cleanup(sig, frame):
        time.sleep(0.1)
        (cwd / 'cleanup').write_text(str(sig))
        sys.exit(128 + sig)
    signal.signal(signal.SIGTERM, cleanup)
    (cwd / 'started').touch()
    if (cwd / 'hold').exists():
        time.sleep(10)
    print('a' * (70 * 1024))
else:
    print(json.dumps(sys.argv[1:]))
`;

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-slots-')));
  const prevHome = process.env.HOME;
  const prevBroker = process.env.AGENT_CHAT_BROKER_URL;
  process.env.HOME = dir;
  delete process.env.AGENT_CHAT_BROKER_URL;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevBroker === undefined) delete process.env.AGENT_CHAT_BROKER_URL;
    else process.env.AGENT_CHAT_BROKER_URL = prevBroker;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git', ['-C', project, ...args], { stdio: 'ignore' });
  git('init');
  git('-c', 'user.name=Slots test', '-c', 'user.email=slots@example.test', 'commit', '--allow-empty', '-m', 'test');
  const child = path.join(project, 'subdirectory');
  fs.mkdirSync(child);
  const worktree = path.join(dir, 'linked-project');
  git('worktree', 'add', '--detach', worktree);
  const adapter = path.join(dir, 'adapter.py');
  fs.writeFileSync(adapter, driver, { mode: 0o600 });
  const config = path.join(dir, '.config', 'agent-chat', 'slots.json');
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  fs.writeFileSync(config, JSON.stringify({ project, adapter }), { mode: 0o600 });
  return { dir, project, worktree, child, adapter, config, mailbox: createMailbox({ cwd: project, home: path.join(dir, 'mailbox') }) };
}

function run(cwd, args, options = {}) {
  return spawnSync(process.execPath, [cli, 'slots', ...args], { cwd, encoding: 'utf8', ...options });
}

test('slots CLI accepts worktrees and preserves forwarded argv, cwd, stdin and exit status', t => {
  const { child, worktree, dir } = fixture(t);
  const runResult = run(child, ['run', 'hetzner', '3', '--as', 'test-user', '--', 'check', '--as', 'literal', 'a b'], { input: 'stdin works\n' });
  assert.equal(runResult.status, 17, runResult.stderr);
  assert.deepEqual(JSON.parse(runResult.stdout), {
    cwd: child,
    args: ['--owner', 'test-user', 'run', 'hetzner', '3', '--', 'check', '--as', 'literal', 'a b'],
    stdin: 'stdin works',
  });
  const status = run(worktree, ['status', 'fly']);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), ['--owner', 'local-user', 'status', 'fly']);
  assert.match(run(dir, ['status']).stderr, /only in the configured project/);
  assert.match(run(child, ['run', 'fly', '1', 'invalid']).stderr, /Invalid slots command/);
  assert.match(run(child, ['status'], { env: { ...process.env, AGENT_CHAT_BROKER_URL: 'https://example.test/' } }).stderr, /unavailable in broker mode/);
});

test('slots ignores untrusted config and adapter files', async t => {
  const { project, config, adapter, mailbox } = fixture(t);
  const server = createServer({ mailbox });
  t.after(() => server.stop());
  fs.chmodSync(config, 0o622);
  assert.match(run(project, ['status']).stderr, /writable only by that user/);
  assert.equal(server.tools.some(tool => tool.name === 'chat_slots'), false);
  await assert.rejects(server.callTool('chat_slots'), /writable only by that user/);
  fs.chmodSync(config, 0o600);
  fs.chmodSync(adapter, 0o620);
  assert.match(run(project, ['status']).stderr, /slots adapter must be a regular file owned/);
  fs.chmodSync(adapter, 0o600);
  fs.writeFileSync(config, JSON.stringify({ project: '.', adapter }));
  assert.match(run(project, ['status']).stderr, /requires absolute project and adapter paths/);
  fs.renameSync(config, `${config}.real`);
  fs.symlinkSync(`${config}.real`, config);
  assert.notEqual(run(project, ['status']).status, 0);
});

test('worktree testing is opt-in and only sends enabled test providers to the adapter', t => {
  const { project, worktree, config, adapter } = fixture(t);
  const args = ['test', '--', '--module', 'Sample', 'phpunit', '--filter', 'SampleTest'];
  assert.match(run(worktree, args).stderr, /No Docker worktree test providers are enabled/);
  fs.writeFileSync(config, JSON.stringify({ project, adapter, worktreeTests: ['local', 'hetzner'], providers: {
    local: ['status'], fly: ['status', 'run'], hetzner: ['run'],
  } }));
  const enabled = run(worktree, args, { env: { ...process.env, AGENT_CHAT_SLOT_TEST_PROVIDERS: 'fly' } });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.deepEqual(JSON.parse(enabled.stdout), { args: args.slice(1), providers: 'local,hetzner' });
});

test('Docker-free projects keep messaging and report an empty slot setup', async t => {
  const { project, config, mailbox } = fixture(t);
  const server = createServer({ mailbox });
  t.after(() => server.stop());
  fs.renameSync(config, `${config}.disabled`);
  for (const setup of [undefined, { project, providers: {} }]) {
    if (setup) fs.writeFileSync(config, JSON.stringify(setup), { mode: 0o600 });
    const status = run(project, ['status']);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /No Docker test slot status is configured/);
    assert.equal(server.tools.some(tool => tool.name.startsWith('chat_slot')), false);
    assert.match(await server.callTool('chat_who'), /You are/);
  }
});

test('local-only setup advertises status and forwards the configured provider', async t => {
  const { project, config, adapter, mailbox } = fixture(t);
  fs.writeFileSync(config, JSON.stringify({ project, adapter, providers: { local: ['status', 'run'] } }));
  fs.writeFileSync(path.join(project, 'show-providers'), '');
  const server = createServer({ mailbox });
  t.after(() => server.stop());
  assert.deepEqual(server.tools.filter(tool => tool.name.startsWith('chat_slot')).map(tool => tool.name), ['chat_slots']);
  const result = run(project, ['status'], { env: { ...process.env, AGENT_CHAT_SLOT_PROVIDERS: 'fly' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'local');
  assert.equal(await server.callTool('chat_slots', { provider: 'local' }), 'local');
  assert.match(run(project, ['status', 'fly']).stderr, /unavailable for provider fly/);
  assert.match(run(project, ['start', 'local', '1']).stderr, /unavailable for provider local/);
  assert.equal(run(project, ['run', 'local', '1', '--', 'check'], { input: 'ok\n' }).status, 17);
  await assert.rejects(server.callTool('chat_slot_admin', { action: 'start', provider: 'local', slot: 1 }), /Unknown tool/);
});

test('mixed setup restricts providers by action and explicitly enables host controls', async t => {
  const { project, config, adapter, mailbox } = fixture(t);
  const options = { project, adapter, providers: { local: ['status', 'block'], 'test-cloud': ['start', 'smoke'] } };
  fs.writeFileSync(config, JSON.stringify(options));
  fs.writeFileSync(path.join(project, 'show-providers'), '');
  const server = createServer({ mailbox });
  t.after(() => server.stop());
  const byName = Object.fromEntries(server.tools.map(tool => [tool.name, tool.inputSchema.properties]));
  assert.deepEqual(byName.chat_slots.provider.enum, ['local']);
  assert.deepEqual(byName.chat_slot_admin.action.enum, ['start', 'block']);
  assert.deepEqual(byName.chat_slot_admin.provider.enum, ['local', 'test-cloud']);
  assert.deepEqual(byName.chat_slot_smoke.provider.enum, ['test-cloud']);
  assert.equal(await server.callTool('chat_slots'), 'local');
  await assert.rejects(server.callTool('chat_slot_admin', { action: 'block', provider: 'test-cloud', slot: 2 }), /unavailable for provider test-cloud/);
  await assert.rejects(server.callTool('chat_slot_admin', { action: 'start', provider: 'test-cloud' }), /Invalid slots command/);
  fs.writeFileSync(config, JSON.stringify({ ...options, providerWide: ['test-cloud'] }));
  const start = JSON.parse(await server.callTool('chat_slot_admin', { action: 'start', provider: 'test-cloud' }));
  assert.deepEqual(start, ['--owner', server.state.identity.name, 'start', 'test-cloud']);
  fs.writeFileSync(config, JSON.stringify({ ...options, providerWide: ['local'] }));
  assert.match(run(project, ['status']).stderr, /providerWide must list providers with start or stop enabled/);
});

test('MCP exposes scoped tools, validates structured options and uses its actual identity', async t => {
  const { mailbox } = fixture(t);
  const server = createServer({ mailbox });
  t.after(() => server.stop());
  const names = server.tools.map(tool => tool.name);
  for (const name of ['chat_slots', 'chat_slot_admin', 'chat_slot_smoke']) assert.ok(names.includes(name), name);
  const owner = JSON.parse(await server.callTool('chat_slots', { provider: 'hetzner' }))[1];
  assert.equal(owner, server.state.identity.name);
  assert.deepEqual(JSON.parse(await server.callTool('chat_slot_admin', { action: 'stop', provider: 'fly', slot: 2 })), ['--owner', owner, 'stop', 'fly', '2']);
  await assert.rejects(server.callTool('chat_slot_admin', { action: 'open', provider: 'fly' }), /Invalid slots command/);
  await assert.rejects(server.callTool('chat_slot_admin', { action: 'run', provider: 'fly', slot: 2 }), /action must be/);
  await assert.rejects(server.callTool('chat_slot_admin', { action: 'start', provider: 'fly', slot: 2, owner: 'forged' }), /Unexpected argument: owner/);
  await assert.rejects(server.callTool('chat_slots', JSON.parse('{"__proto__":{}}')), /Unexpected argument/);
  await assert.rejects(server.callTool('chat_slot_smoke', { provider: 'fly', slot: '2' }), /slot must be an integer/);
  const smoke = await server.callTool('chat_slot_smoke', { provider: 'fly', slot: 2 });
  assert.ok(smoke.endsWith('[Slot output truncated at 64 KiB]'));
  assert.equal(smoke.indexOf('\n'), 64 * 1024);
  await server.callTool('chat_join', { room: 'a-named-room' });
  assert.equal(server.tools.some(tool => tool.name === 'chat_slots'), false);
  await assert.rejects(server.callTool('chat_slots'), /only in the configured project/);
  const broker = createServer({ mailbox, sessionId: 'test-broker', slotTools: false });
  t.after(() => broker.stop());
  assert.equal(broker.tools.some(tool => tool.name === 'chat_slots'), false);
  await assert.rejects(broker.callTool('chat_slots'), /Unknown tool/);
});

async function waitFor(file) {
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < deadline, `${path.basename(file)} was never written`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('MCP request cancellation sends SIGTERM and waits for cleanup', async t => {
  const { project, mailbox } = fixture(t);
  const responses = [];
  const server = createServer({ mailbox, output: response => responses.push(response) });
  t.after(() => server.stop());
  const handle = path.join(project, 'hold');
  fs.writeFileSync(handle, '');
  const pending = server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'chat_slot_smoke', arguments: { provider: 'fly', slot: 1 } } });
  await waitFor(path.join(project, 'started'));
  await server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  await pending;
  assert.equal(fs.readFileSync(path.join(project, 'cleanup'), 'utf8'), '15');
  assert.equal(responses[0].result.isError, true);
  assert.match(responses[0].result.content[0].text, /cancelled/);
});

test('slots CLI forwards termination to the adapter and preserves the exit status', async t => {
  const { project } = fixture(t);
  fs.writeFileSync(path.join(project, 'hold'), '');
  const child = spawn(process.execPath, [cli, 'slots', 'smoke', 'fly', '1'], { cwd: project, stdio: 'ignore' });
  const exit = once(child, 'exit');
  await waitFor(path.join(project, 'started'));
  child.kill('SIGTERM');
  assert.deepEqual(await exit, [143, null]);
  assert.equal(fs.readFileSync(path.join(project, 'cleanup'), 'utf8'), '15');
});
