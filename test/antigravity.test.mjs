import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentType, conversationSessionId, parseSessionName, sessionName } from '../lib/session-name.mjs';
import { createMailbox } from '../lib/mailbox.mjs';
import { createServer } from '../agent-chat.mjs';
import { handleAntigravityHook, parseAgentChatToolCall } from '../hooks/antigravity.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI = path.join(ROOT, 'agent-chat.mjs');

function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-antigravity-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'mailbox');
  const repoA = path.join(base, 'm2-moogento.com');
  const repoB = path.join(base, 'm2-moo');
  fs.mkdirSync(repoA);
  fs.mkdirSync(repoB);
  const rootCwd = path.parse(base).root;
  const mailbox = createMailbox({ home, cwd: rootCwd });
  return { base, home, repoA, repoB, rootCwd, mailbox };
}

test('antigravity agent family and deterministic conversation session IDs', () => {
  assert.equal(agentType('antigravity-client'), 'antigravity');
  assert.equal(agentType('Antigravity'), 'antigravity');
  const handle = sessionName({ client: 'antigravity-client', repo: '/repos/m2-moogento.com', title: 'Deploy Finnish Native Screenshots PRs' });
  assert.equal(handle, 'antigravity-m2moogentocom-deployfinnishnativescreenshotsprs');
  assert.deepEqual(parseSessionName(handle), {
    agent: 'antigravity',
    repo: 'm2moogentocom',
    title: 'deployfinnishnativescreenshotsprs',
  });
  assert.equal(sessionName({ client: 'antigravity-client', repo: '/repos/m2-moogento.com', title: handle }), handle);
  assert.equal(
    conversationSessionId('antigravity-client', '2e7153e4-5a9a-4671-b3a1-ef692fb2ce95'),
    'antigravity-2e7153e4-5a9a-4671-b3a1-ef692fb2ce95',
  );
  const hashed = conversationSessionId('antigravity-client', 'conv with spaces:and/slashes');
  assert.match(hashed, /^antigravity-[a-f0-9]{32}$/);
  assert.equal(hashed, conversationSessionId('antigravity', 'conv with spaces:and/slashes'));
});

test('two Antigravity conversations sharing one MCP server get isolated identities, messaging, locks, and concurrent reads', async t => {
  const { mailbox, repoA, rootCwd } = fixture(t);
  const responses = [];
  const server = createServer({ mailbox, output: value => responses.push(value) });
  t.after(() => server.stop());

  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity-client' } } });
  assert.equal(server.state.identity, null, 'shared Antigravity server at filesystem root does not claim a phantom root peer');
  assert.equal(mailbox.listPeers(mailbox.resolveRoom(rootCwd)).length, 0);
  assert.match(responses.at(-1).result.instructions, /conversation_id/);

  const convA = { conversation_id: 'conv-finnish-deploy', cwd: repoA };
  const convB = { conversation_id: 'conv-release-coordinator', cwd: repoA };

  await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'chat_rename', arguments: { name: 'Deploy Finnish Native Screenshots PRs', ...convA } } });
  const idA = responses.at(-1).result.structuredContent.agentChatIdentity;
  assert.equal(idA.name, 'antigravity-m2moogentocom-deployfinnishnativescreenshotsprs');
  assert.equal(idA.sessionId, 'antigravity-conv-finnish-deploy');
  assert.equal(idA.cwd, repoA);
  assert.equal(idA.roomLabel, repoA);

  await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chat_rename', arguments: { name: 'Release Coordinator', ...convB } } });
  const idB = responses.at(-1).result.structuredContent.agentChatIdentity;
  assert.equal(idB.name, 'antigravity-m2moogentocom-releasecoordinator');
  assert.equal(idB.sessionId, 'antigravity-conv-release-coordinator');
  assert.equal(idB.roomId, idA.roomId);

  const whoA = await server.callTool('chat_who', convA);
  assert.match(whoA, /antigravity-m2moogentocom-deployfinnishnativescreenshotsprs \(antigravity-client\) \[you\]/);
  assert.match(whoA, /antigravity-m2moogentocom-releasecoordinator \(antigravity-client\)(?! \[you\])/);

  // Conversation B messages Conversation A directly and watches for a reply.
  const sent = await server.callTool('chat_send', { to: idA.name, text: 'Are Finnish screenshots PRs deployed?', await_reply_minutes: 10, ...convB });
  assert.match(sent, /Sent .* to antigravity-m2moogentocom-deployfinnishnativescreenshotsprs/);
  assert.match(await server.callTool('chat_wait_status', convB), /No matching reply yet/);

  // Conversation A reads B's message; B does not read its own message.
  assert.match(await server.callTool('chat_read', convA), /Are Finnish screenshots PRs deployed\?/);
  assert.equal(await server.callTool('chat_read', convB), 'No new messages.');

  // Concurrent wait in B does not block A from sending or reading, and A's reply wakes B.
  const waitingReadB = server.callTool('chat_read', { wait_seconds: 5, ...convB });
  assert.equal(await server.callTool('chat_read', convA), 'No new messages.');
  await server.callTool('chat_send', { to: idB.name, text: 'Yes, all 4 PRs are deployed!', ...convA });
  const replyB = await waitingReadB;
  assert.match(replyB, /Yes, all 4 PRs are deployed!/);
  assert.equal(await server.callTool('chat_wait_status', convB), 'No active reply watch.');

  // Locks are isolated per conversation even inside the same MCP process.
  assert.match(await server.callTool('chat_lock', { lock: 'host-deploy-moogento.com', note: 'deploying Finnish PRs', ...convA }), /^Locked host-deploy-moogento\.com/);
  await assert.rejects(server.callTool('chat_lock', { lock: 'host-deploy-moogento.com', note: 'competing', ...convB }), /Not locked\./);
  await assert.rejects(server.callTool('chat_unlock', { lock: 'host-deploy-moogento.com', ...convB }), /Only the holder can unlock it/);
  assert.match(await server.callTool('chat_unlock', { lock: 'host-deploy-moogento.com', note: 'verified', ...convA }), /^Unlocked host-deploy-moogento\.com/);
});

test('scoped conversations work via MCP _meta, reject invalid context, and survive server restart', async t => {
  const { mailbox, repoA, repoB } = fixture(t);
  const responses = [];
  const first = createServer({ mailbox, output: value => responses.push(value) });
  await first.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity-client' } } });

  // _meta-supplied conversationId and cwd work without arguments.
  await first.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'chat_rename', arguments: { name: 'Meta Session' }, _meta: { conversationId: 'meta-conv', cwd: repoB } },
  });
  assert.equal(responses.at(-1).result.structuredContent.agentChatIdentity.name, 'antigravity-m2moo-metasession');

  // Empty chat_status is still rejected when only context arguments are supplied.
  await assert.rejects(first.callTool('chat_status', { conversation_id: 'meta-conv', cwd: repoB }), /Pass a status field/);
  await assert.rejects(first.callTool('chat_who', { conversation_id: '   ' }), /conversation_id must be/);
  await assert.rejects(first.callTool('chat_who', { cwd: 'relative/path' }), /cwd must be an absolute/);

  // Broker mode disables multi-session arguments.
  const broker = createServer({ mailbox, sessionId: 'broker-only', multiSession: false, slotTools: false });
  t.after(() => broker.stop());
  await assert.rejects(broker.callTool('chat_who', { conversation_id: 'other' }), /Unexpected argument: conversation_id/);

  // Stop first server (releases all scoped identities), start a new server, and resume seamlessly.
  await first.callTool('chat_rename', { name: 'Deploy Finnish', conversation_id: 'resume-conv', cwd: repoA });
  await first.callTool('chat_status', { task: 'Verifying PRs', availability: 'busy', conversation_id: 'resume-conv', cwd: repoA });
  const peer = mailbox.claimIdentity(mailbox.resolveRoom(repoA), 'codex-m2moogentocom-helper', 'codex', 'codex-helper');
  mailbox.appendMessage(mailbox.resolveRoom(repoA), peer.name, 'antigravity-m2moogentocom-deployfinnish', 'seen before restart', peer.sessionId);
  assert.match(await first.callTool('chat_read', { conversation_id: 'resume-conv', cwd: repoA }), /seen before restart/);
  await first.stop();

  mailbox.appendMessage(mailbox.resolveRoom(repoA), peer.name, 'antigravity-m2moogentocom-deployfinnish', 'arrived while offline', peer.sessionId);
  const second = createServer({ mailbox, output: value => responses.push(value) });
  t.after(() => second.stop());
  await second.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity-client' } } });
  const resumedWho = await second.callTool('chat_who', { conversation_id: 'resume-conv', cwd: repoA });
  assert.match(resumedWho, /You are "antigravity-m2moogentocom-deployfinnish"/);
  assert.match(resumedWho, /Session: antigravity-resume-conv/);
  const unread = await second.callTool('chat_read', { conversation_id: 'resume-conv', cwd: repoA });
  assert.match(unread, /arrived while offline/);
  assert.doesNotMatch(unread, /seen before restart/);
});

test('Antigravity hooks inject conversation context, enforce guards, deliver inbox notices, and continue reply waits', async t => {
  const { mailbox, repoA, home } = fixture(t);
  const env = { AGENT_CHAT_HOME: home };

  // PreToolUse on lazy call_mcp_tool for agent-chat overwrites Arguments with verified conversationId and cwd.
  const preLazy = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    toolCall: {
      id: 't1',
      name: 'call_mcp_tool',
      args: { ServerName: 'agent-chat', ToolName: 'chat_send', Arguments: { to: 'peer', text: 'hi', conversation_id: 'spoofed' } },
    },
  }, { env, mailbox });
  assert.deepEqual(preLazy, {
    decision: 'allow',
    overwrite: { Arguments: { to: 'peer', text: 'hi', conversation_id: 'ag-conv-1', cwd: repoA } },
  });

  // PreToolUse omits overwrite when already matching.
  const preMatching = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    toolCall: {
      id: 't2',
      name: 'call_mcp_tool',
      args: { ServerName: 'agent-chat', ToolName: 'chat_who', Arguments: { conversation_id: 'ag-conv-1', cwd: repoA } },
    },
  }, { env, mailbox });
  assert.deepEqual(preMatching, { decision: 'allow' });

  // PreToolUse leaves unrelated MCP servers untouched.
  const preOther = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    toolCall: { id: 't3', name: 'call_mcp_tool', args: { ServerName: 'context7', ToolName: 'query-docs', Arguments: {} } },
  }, { env, mailbox });
  assert.deepEqual(preOther, { decision: 'allow' });

  // PreToolUse on eager mcp_agent-chat_* tool overwrites top-level args.
  assert.equal(parseAgentChatToolCall({ name: 'mcp_agent-chat_chat_who', args: {} }).mode, 'direct');
  const preDirect = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    toolCall: { id: 't4', name: 'mcp_agent-chat_chat_who', args: {} },
  }, { env, mailbox });
  assert.deepEqual(preDirect, { decision: 'allow', overwrite: { conversation_id: 'ag-conv-1', cwd: repoA } });

  // PreToolUse skips injection if the running MCP server's cached schema predates conversation_id.
  const appData = path.join(path.dirname(home), 'antigravity');
  const schemaDir = path.join(appData, 'mcp', 'agent-chat');
  fs.mkdirSync(schemaDir, { recursive: true });
  fs.writeFileSync(path.join(schemaDir, 'chat_who.json'), JSON.stringify({
    name: 'chat_who',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  }));
  const preLegacyServer = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    artifactDirectoryPath: path.join(appData, 'brain', 'ag-conv-1'),
    toolCall: { id: 't4b', name: 'call_mcp_tool', args: { ServerName: 'agent-chat', ToolName: 'chat_who', Arguments: {} } },
  }, { env, mailbox });
  assert.deepEqual(preLegacyServer, { decision: 'allow' });
  fs.writeFileSync(path.join(schemaDir, 'chat_who.json'), JSON.stringify({
    name: 'chat_who',
    parameters: { type: 'object', properties: { conversation_id: { type: 'string' }, cwd: { type: 'string' } }, additionalProperties: false },
  }));
  const preUpdatedServer = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    artifactDirectoryPath: path.join(appData, 'brain', 'ag-conv-1'),
    toolCall: { id: 't4c', name: 'call_mcp_tool', args: { ServerName: 'agent-chat', ToolName: 'chat_who', Arguments: {} } },
  }, { env, mailbox });
  assert.deepEqual(preUpdatedServer, { decision: 'allow', overwrite: { Arguments: { conversation_id: 'ag-conv-1', cwd: repoA } } });

  // Full flow: two Antigravity sessions over one server + hooks for binding, guards, PreInvocation notices, and Stop reply wait.
  const server = createServer({ mailbox, output: () => {} });
  t.after(() => server.stop());
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity-client' } } });

  await handleAntigravityHook({ hookEventName: 'SessionStart', conversationId: 'ag-conv-1', cwd: repoA, modelName: 'gemini-4' }, { env, mailbox });
  await server.callTool('chat_rename', { name: 'Worker One', conversation_id: 'ag-conv-1', cwd: repoA });
  await handleAntigravityHook({
    hookEventName: 'PostToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    toolCall: { id: 't5', name: 'call_mcp_tool', args: { ServerName: 'agent-chat', ToolName: 'chat_rename', Arguments: { name: 'Worker One' } } },
  }, { env, mailbox });

  await server.callTool('chat_rename', { name: 'Worker Two', conversation_id: 'ag-conv-2', cwd: repoA });

  // Guard enforcement for Antigravity run_command.
  fs.writeFileSync(path.join(repoA, '.agent-chat-guards.json'), JSON.stringify({
    version: 1,
    guards: [{ lock: 'deploy-site', pattern: 'zdd\\.sh\\s+go', why: 'live site deploy' }],
  }));
  const denied = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    toolCall: { id: 't6', name: 'run_command', args: { CommandLine: './zdd.sh go' } },
  }, { env, mailbox });
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /deploy-site/);

  await server.callTool('chat_lock', { lock: 'deploy-site', note: 'deploying', conversation_id: 'ag-conv-1', cwd: repoA });
  const allowed = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    toolCall: { id: 't7', name: 'run_command', args: { CommandLine: './zdd.sh go' } },
  }, { env, mailbox });
  assert.deepEqual(allowed, { decision: 'allow' });

  const deniedOther = await handleAntigravityHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-2',
    cwd: repoA,
    toolCall: { id: 't8', name: 'run_command', args: { CommandLine: './zdd.sh go' } },
  }, { env, mailbox });
  assert.equal(deniedOther.decision, 'deny');
  assert.match(deniedOther.reason, /held by antigravity-m2moogentocom-workerone/);
  await server.callTool('chat_unlock', { lock: 'deploy-site', conversation_id: 'ag-conv-1', cwd: repoA });

  // PreInvocation delivers unread notice at invocationNum === 0 and skips invocationNum > 0.
  await server.callTool('chat_send', { to: 'antigravity-m2moogentocom-workerone', text: 'Ping from worker two', conversation_id: 'ag-conv-2', cwd: repoA });
  const skippedMidTurn = await handleAntigravityHook({
    hookEventName: 'PreInvocation',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    invocationNum: 1,
  }, { env, mailbox });
  assert.deepEqual(skippedMidTurn, {});

  const injected = await handleAntigravityHook({
    hookEventName: 'PreInvocation',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    invocationNum: 0,
  }, { env, mailbox });
  assert.equal(injected.injectSteps?.length, 1);
  assert.match(injected.injectSteps[0].systemMessage.systemMessage, /1 new message.*Call chat_read/);

  // Stop hook continues when an awaited reply arrives.
  await server.callTool('chat_read', { conversation_id: 'ag-conv-1', cwd: repoA });
  await server.callTool('chat_send', { to: 'antigravity-m2moogentocom-workertwo', text: 'Need signoff', await_reply_minutes: 5, conversation_id: 'ag-conv-1', cwd: repoA });
  await server.callTool('chat_send', { to: 'antigravity-m2moogentocom-workerone', text: 'Signed off!', conversation_id: 'ag-conv-2', cwd: repoA });
  const stopResult = await handleAntigravityHook({
    hookEventName: 'Stop',
    conversationId: 'ag-conv-1',
    cwd: repoA,
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
  }, { env, mailbox, stopWaitOptions: { sliceMs: 100, pollMs: 10 } });
  assert.equal(stopResult.decision, 'continue');
  assert.match(stopResult.reason, /awaited peer replied/i);
});

test('agent-chat hook antigravity CLI runs PreToolUse cleanly over stdin/stdout', t => {
  const { repoA, home } = fixture(t);
  const input = JSON.stringify({
    hookEventName: 'PreToolUse',
    conversationId: 'cli-conv-1',
    cwd: repoA,
    toolCall: { id: 'c1', name: 'call_mcp_tool', args: { ServerName: 'agent-chat', ToolName: 'chat_who', Arguments: {} } },
  });
  const result = spawnSync(process.execPath, [CLI, 'hook', 'antigravity'], {
    input,
    encoding: 'utf8',
    env: { ...process.env, AGENT_CHAT_HOME: home },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    decision: 'allow',
    overwrite: { Arguments: { conversation_id: 'cli-conv-1', cwd: repoA } },
  });
});

test('scoped conversations resolve relative rooms against workspace, reconcile late cwd, and release evicted identities', async t => {
  const { home, repoA, repoB } = fixture(t);
  const rootPath = path.parse(repoA).root;
  const mailbox = createMailbox({ home, cwd: rootPath });
  const server = createServer({ mailbox, output: () => {}, slotTools: false });
  t.after(() => server.stop());

  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity', version: '1.0' } } });

  // Relative room path resolves against session.cwd, not server root '/'.
  const joinedRel = await server.callTool('chat_join', { room: './', name: 'RelWorker', conversation_id: 'rel-conv', cwd: repoA });
  assert.match(joinedRel, new RegExp(repoA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const siblingRel = path.relative(repoA, repoB);
  const joinedSibling = await server.callTool('chat_join', { room: siblingRel, conversation_id: 'rel-conv', cwd: repoA });
  assert.match(joinedSibling, new RegExp(repoB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Late workspace context replaces an earlier root-claimed identity.
  const firstWho = await server.callTool('chat_who', { conversation_id: 'late-cwd-conv' });
  assert.match(firstWho, new RegExp(`in room ${rootPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const secondWho = await server.callTool('chat_who', { conversation_id: 'late-cwd-conv', cwd: repoA });
  assert.match(secondWho, new RegExp(repoA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(mailbox.listPeers(mailbox.resolveRoom(rootPath)).some(peer => peer.sessionId === conversationSessionId('antigravity', 'late-cwd-conv')), false);

  // Evicting the 257th scoped session releases its mailbox identity.
  const evictedId = conversationSessionId('antigravity', 'evict-0');
  await server.callTool('chat_who', { conversation_id: 'evict-0', cwd: repoA });
  assert.equal(mailbox.listPeers(mailbox.resolveRoom(repoA)).some(peer => peer.sessionId === evictedId), true);
  for (let i = 1; i <= 258; i++) {
    await server.callTool('chat_who', { conversation_id: `evict-${i}`, cwd: repoA });
  }
  assert.equal(mailbox.listPeers(mailbox.resolveRoom(repoA)).some(peer => peer.sessionId === evictedId), false);
});
