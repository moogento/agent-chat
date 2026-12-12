#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMailbox } from '../lib/mailbox.mjs';
import { createPresence } from '../lib/presence.mjs';
import { conversationSessionId } from '../lib/session-name.mjs';
import { guardDecision } from '../lib/guards.mjs';
import { bindNotification } from './bind.mjs';
import { canonicalCwd, findBinding, notifyHostInvitations, notifySession, registerHostPresence, sameBindingCwd, waitForReplyAtStop } from './notifications.mjs';

const MAX_INPUT = 1024 * 1024;
const DIRECT_MCP_TOOL = /^mcp_+agent-chat_+(chat_[a-z0-9_]+)$/;

export function antigravityWorkspaceCwd(payload) {
  const candidates = [payload?.cwd, ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [])];
  for (const candidate of candidates) {
    const resolved = canonicalCwd(candidate);
    if (resolved) return resolved;
  }
  return null;
}

export function parseAgentChatToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object' || typeof toolCall.name !== 'string') return null;
  const args = toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args) ? toolCall.args : {};
  if (toolCall.name === 'call_mcp_tool' || toolCall.name === 'mcp_tool') {
    const serverName = args.ServerName ?? args.serverName;
    const toolName = args.ToolName ?? args.toolName;
    if (serverName !== 'agent-chat' || typeof toolName !== 'string' || !toolName.startsWith('chat_')) return null;
    const argsKey = Object.hasOwn(args, 'Arguments') ? 'Arguments' : Object.hasOwn(args, 'arguments') ? 'arguments' : 'Arguments';
    const rawInner = args[argsKey];
    const innerArgs = rawInner && typeof rawInner === 'object' && !Array.isArray(rawInner) ? rawInner : {};
    return { mode: 'call_mcp_tool', toolName, argsKey, innerArgs };
  }
  const direct = DIRECT_MCP_TOOL.exec(toolCall.name);
  if (direct) return { mode: 'direct', toolName: direct[1], innerArgs: args };
  return null;
}

function effectiveEnv(env, mailboxHome) {
  if (env.AGENT_CHAT_NOTIFY_CONFIG) return env;
  return { ...env, AGENT_CHAT_NOTIFY_CONFIG: path.join(mailboxHome, 'antigravity-notifications.json') };
}

function findActivePeerForSession(mailbox, sessionId, preferredRooms = []) {
  const seen = new Set();
  const checkRoom = room => {
    if (!room || seen.has(room.id)) return null;
    seen.add(room.id);
    const peer = mailbox.listPeers(room).find(item => item.sessionId === sessionId && mailbox.isPeerAlive(item));
    return peer ? { room, peer } : null;
  };
  for (const room of preferredRooms) {
    const hit = checkRoom(room);
    if (hit) return hit;
  }
  for (const roomInfo of mailbox.listRooms()) {
    const hit = checkRoom({ id: roomInfo.id, label: roomInfo.label });
    if (hit) return hit;
  }
  return null;
}

function syncAntigravityBinding({ conversationId, cwd, toolArgs, env, mailbox }) {
  if (!cwd || env.AGENT_CHAT_BROKER_URL || env.AGENT_CHAT_BROKER_TOKEN_FILE) return null;
  const sessionId = conversationSessionId('antigravity', conversationId);
  const preferred = [];
  if (typeof toolArgs?.room === 'string' && toolArgs.room.trim()) {
    try { preferred.push(mailbox.resolveRoom(toolArgs.room)); } catch { /* ignore invalid room */ }
  }
  try { preferred.push(mailbox.resolveRoom(cwd)); } catch { /* ignore */ }
  const found = findActivePeerForSession(mailbox, sessionId, preferred);
  if (!found || !sameBindingCwd(canonicalCwd(found.peer.cwd), cwd)) return null;
  const { room, peer } = found;
  const notifyEnv = effectiveEnv(env, mailbox.home);
  const existing = findBinding({ client: 'antigravity', hostSessionId: conversationId, cwd, env: notifyEnv });
  let boundSessionId = peer.sessionId;
  try {
    const attached = mailbox.bindConversation({
      client: 'antigravity',
      hostSessionId: conversationId,
      cwd,
      room,
      sessionId: peer.sessionId,
      previousSessionId: existing?.room === room.id && !existing.brokerUrl ? existing.mailboxSessionId : undefined,
    });
    boundSessionId = attached.sessionId;
  } catch { /* already bound or competing owner; keep active peer binding */ }
  const presence = createPresence({ home: mailbox.home });
  presence.linkHost({ client: 'antigravity', hostSessionId: conversationId, sessionId: boundSessionId, room, name: peer.name });
  if (!existing || existing.room !== room.id || existing.mailboxSessionId !== boundSessionId) {
    bindNotification({
      configFile: notifyEnv.AGENT_CHAT_NOTIFY_CONFIG,
      binding: { client: 'antigravity', hostSessionId: conversationId, cwd, room: room.id, mailboxSessionId: boundSessionId },
    });
  }
  return { room, sessionId: boundSessionId, name: peer.name };
}

function systemStep(text) {
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}

function mcpServerSupportsConversationContext(payload) {
  const hint = typeof payload?.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath
    : typeof payload?.transcriptPath === 'string' ? payload.transcriptPath : null;
  if (!hint || !path.isAbsolute(hint)) return true;
  const parts = path.resolve(hint).split(path.sep);
  const brainIndex = parts.lastIndexOf('brain');
  if (brainIndex <= 0) return true;
  const appDataDir = parts.slice(0, brainIndex).join(path.sep) || path.sep;
  const schemaFile = path.join(appDataDir, 'mcp', 'agent-chat', 'chat_who.json');
  try {
    const schema = JSON.parse(fs.readFileSync(schemaFile, 'utf8'));
    const props = schema?.parameters?.properties ?? schema?.inputSchema?.properties;
    if (props && typeof props === 'object' && !Object.hasOwn(props, 'conversation_id')) return false;
  } catch { /* missing or unreadable schema cache: proceed with injection */ }
  return true;
}

export async function handleAntigravityHook(payload, { env = process.env, mailbox, stopWaitOptions = {} } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const event = payload.hookEventName;
  const conversationId = typeof payload.conversationId === 'string' && payload.conversationId.trim() ? payload.conversationId.trim() : null;
  const cwd = antigravityWorkspaceCwd(payload);
  const model = typeof payload.modelName === 'string' && payload.modelName.trim() ? payload.modelName.trim() : undefined;

  if (event === 'PreToolUse') {
    if (!conversationId) return { decision: 'allow' };
    const mcp = parseAgentChatToolCall(payload.toolCall);
    if (mcp) {
      if (!mcpServerSupportsConversationContext(payload)) return { decision: 'allow' };
      const alreadySet = mcp.innerArgs.conversation_id === conversationId && (!cwd || mcp.innerArgs.cwd === cwd);
      if (alreadySet) return { decision: 'allow' };
      const injected = { ...mcp.innerArgs, conversation_id: conversationId, ...(cwd ? { cwd } : {}) };
      if (mcp.mode === 'call_mcp_tool') {
        return { decision: 'allow', overwrite: { [mcp.argsKey]: injected } };
      }
      return { decision: 'allow', overwrite: { conversation_id: conversationId, ...(cwd ? { cwd } : {}) } };
    }
    if (payload.toolCall?.name === 'run_command') {
      const home = mailbox?.home || env.AGENT_CHAT_HOME || path.join(os.homedir(), '.agent-chat');
      const decision = await guardDecision({ client: 'antigravity', payload, env: effectiveEnv(env, home), mailbox });
      if (!decision.allow) return { decision: 'deny', reason: decision.reason };
    }
    return { decision: 'allow' };
  }

  if (!conversationId || !cwd) return {};
  const store = mailbox ?? createMailbox({ home: env.AGENT_CHAT_HOME || path.join(os.homedir(), '.agent-chat'), cwd });
  const notifyEnv = effectiveEnv(env, store.home);

  if (event === 'PostToolUse') {
    const mcp = parseAgentChatToolCall(payload.toolCall);
    if (mcp && !payload.error) {
      syncAntigravityBinding({ conversationId, cwd, toolArgs: mcp.innerArgs, env: notifyEnv, mailbox: store });
    }
    return {};
  }

  if (event === 'SessionStart') {
    const notices = [];
    await notifyHostInvitations({
      client: 'antigravity',
      hostSessionId: conversationId,
      cwd,
      model,
      activity: 'idle',
      env: notifyEnv,
      mailbox: store,
      deliver: async text => { notices.push(text); },
    });
    return notices.length ? systemStep(notices.join('\n')) : {};
  }

  if (event === 'PreInvocation') {
    if (payload.invocationNum !== 0) return {};
    const notices = [];
    const invitations = await notifyHostInvitations({
      client: 'antigravity',
      hostSessionId: conversationId,
      cwd,
      model,
      activity: 'working',
      env: notifyEnv,
      mailbox: store,
      deliver: async text => { notices.push(text); },
    });
    await notifySession({
      client: 'antigravity',
      hostSessionId: conversationId,
      cwd,
      env: notifyEnv,
      mailbox: store,
      deliver: async text => { notices.push(text); },
    });
    if (!notices.length && !invitations?.delivered) return {};
    return notices.length ? systemStep(notices.join('\n')) : {};
  }

  if (event === 'Stop') {
    await registerHostPresence({ client: 'antigravity', hostSessionId: conversationId, cwd, model, activity: 'idle', env: notifyEnv, mailbox: store });
    if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') return {};
    if (payload.continuationActive) return {};
    let continueReason = null;
    await waitForReplyAtStop({
      identity: { client: 'antigravity', hostSessionId: conversationId, cwd },
      env: notifyEnv,
      mailbox: store,
      write: async serialized => {
        try {
          const parsed = JSON.parse(serialized);
          if (parsed?.reason) continueReason = parsed.reason;
        } catch { /* ignore */ }
      },
      ...stopWaitOptions,
    });
    return continueReason ? { decision: 'continue', reason: continueReason } : {};
  }

  return {};
}

export async function runAntigravityHookCli({ stdin = process.stdin, stdout = process.stdout, env = process.env } = {}) {
  let payload;
  try {
    let length = 0;
    const chunks = [];
    for await (const chunk of stdin) {
      length += chunk.length;
      if (length > MAX_INPUT) throw new Error('hook payload exceeds 1 MiB');
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) { stdout.write('{}\n'); return; }
    payload = JSON.parse(raw);
    const result = await handleAntigravityHook(payload, { env });
    stdout.write(`${JSON.stringify(result ?? {})}\n`);
  } catch (error) {
    if (env.AGENT_CHAT_NOTIFY_DEBUG === '1') process.stderr.write(`agent-chat antigravity hook: ${error.message}\n`);
    stdout.write(`${JSON.stringify(payload?.hookEventName === 'PreToolUse' ? { decision: 'allow' } : {})}\n`);
  }
}

const invokedScript = (() => {
  if (!process.argv[1]) return null;
  try { return fs.realpathSync(process.argv[1]); } catch { return null; }
})();
if (invokedScript === fileURLToPath(import.meta.url)) {
  void runAntigravityHookCli();
}
