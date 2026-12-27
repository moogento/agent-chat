import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { NAME_LIMIT, LEGACY_NAME_LIMIT, agentType, sessionName, sessionRepo, parseSessionName, slug, titleBase } from './session-name.mjs';

export const LIMITS = Object.freeze({ messages: 20, maxMessages: 100, pageBytes: 32 * 1024, scanBytes: 128 * 1024, textBytes: 16 * 1024 });
export const IDENTITY_LIMITS = Object.freeze({ aliases: 8, aliasTtlMs: 24 * 60 * 60 * 1000 });
export const LOCK_LIMITS = Object.freeze({ defaultMinutes: 120, maxMinutes: 480, noteChars: 200 });
export const MESSAGE_ACTIONS = Object.freeze(['cleanup', 'archive']);

export function normalizeMessageActions(actions) {
  if (actions === undefined || actions === null) return [];
  if (!Array.isArray(actions)) throw new Error('actions must be an array');
  const seen = new Set();
  for (const action of actions) {
    if (typeof action !== 'string' || !MESSAGE_ACTIONS.includes(action)) {
      throw new Error(`Unsupported message action: ${action}`);
    }
    seen.add(action);
  }
  return MESSAGE_ACTIONS.filter(action => seen.has(action));
}
const PEER_TTL = 30 * 60 * 1000;
const EXPIRED_REPLY_WAIT_RETENTION = 60 * 60 * 1000;
const pause = new Int32Array(new SharedArrayBuffer(4));
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export function safeName(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Name must be a nonempty string');
  const name = value.trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, NAME_LIMIT);
  if (name === '.' || name === '..') throw new Error('Name cannot be . or ..');
  return name;
}
export function safeSessionId(value) {
  if (typeof value !== 'string' || value.length > 128 || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(value)) throw new Error('Session ID must be 1 to 128 safe filename characters');
  return value;
}
export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
function readJson(file, fallback = null) {
  try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); return isObject(value) ? value : fallback; } catch { return fallback; }
}
function atomicWrite(file, value) {
  return atomicWriteBytes(file, JSON.stringify(value) + '\n');
}
function atomicWriteBytes(file, bytes) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try { fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 }); fs.renameSync(temp, file); }
  finally { fs.rmSync(temp, { force: true }); }
}
function plainDir(dir) {
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) throw new Error(`Unsafe mailbox directory: ${dir}`);
}
function plainFile(file) {
  try { if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) throw new Error(`Unsafe mailbox file: ${file}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return file;
}

export function createMailbox({ home = process.env.AGENT_CHAT_HOME || path.join(os.homedir(), '.agent-chat'), cwd = process.cwd(), lockTimeoutMs = 5000, peerAlive = peer => pidAlive(peer.pid), peerMetadata = () => ({}), retainRecentPeers = true, allowBroker = false } = {}) {
  if (!Number.isFinite(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 30000) throw new Error('Invalid lock timeout');
  home = path.resolve(home);
  if (!allowBroker && fs.existsSync(path.join(home, '.broker-mode'))) throw new Error('This mailbox belongs to a broker. Connect through the authenticated adapter.');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const rooms = path.join(home, 'rooms');
  const locks = path.join(home, 'locks');
  const resourceLocks = path.join(home, 'resource-locks');
  plainDir(rooms); plainDir(locks); plainDir(resourceLocks);
  function resolveRoom(spec) {
    if (spec !== undefined && (typeof spec !== 'string' || !spec.trim())) throw new Error('Room must be a nonempty string');
    if (spec && /[\x00-\x1f\x7f]/.test(spec)) throw new Error('Room cannot contain control characters');
    if (spec && !/[\\/]/.test(spec)) {
      const id = spec.trim().replace(/[^A-Za-z0-9._-]/g, '_');
      if (id === '.' || id === '..' || id.length > 128) throw new Error('Room name must be 1 to 128 characters and cannot be . or ..');
      return { id, label: spec };
    }
    let top = path.resolve(cwd, spec || cwd);
    try { top = execFileSync('git', ['-C', top, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* directory room */ }
    top = path.resolve(top);
    const base = path.basename(top).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'root';
    return { id: `${base}-${crypto.createHash('sha1').update(top).digest('hex').slice(0, 6)}`, label: top };
  }
  function roomPath(room) {
    if (!isObject(room) || typeof room.id !== 'string' || room.id === '.' || room.id === '..' || !/^[A-Za-z0-9._-]+$/.test(room.id)) throw new Error('Invalid room id');
    const dir = path.resolve(rooms, room.id);
    if (path.dirname(dir) !== rooms) throw new Error('Room escapes mailbox');
    return dir;
  }
  function roomDir(room) {
    const dir = roomPath(room); plainDir(dir);
    plainDir(path.join(dir, 'peers')); plainDir(path.join(dir, 'cursors'));
    plainDir(path.join(dir, 'identities')); plainDir(path.join(dir, 'handles'));
    plainDir(path.join(dir, 'reply-waits'));
    plainDir(path.join(dir, 'conversations'));
    const file = plainFile(path.join(dir, 'room.json'));
    try { fs.writeFileSync(file, JSON.stringify({ id: room.id, label: room.label }) + '\n', { flag: 'wx', mode: 0o600 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    return dir;
  }
  function withLock(room, fn) {
    return withFileLock(path.basename(roomPath(room)), fn);
  }
  // Room ids never contain '#', so this key cannot collide with a room's lock file.
  const RESOURCE_LOCK_KEY = '#resources';
  function withFileLock(key, fn) {
    const file = plainFile(path.join(locks, `${key}.lock`));
    const deadline = Date.now() + lockTimeoutMs;
    let fd; let permissionError;
    for (;;) {
      if (Date.now() >= deadline) { if (permissionError) throw permissionError; throw new Error('Mailbox busy; retry shortly'); }
      try { fd = fs.openSync(file, 'wx', 0o600); break; }
      catch (error) {
        // Windows may deny CREATE_NEW while the previous lock is pending deletion.
        // Retry without inspecting or removing ownership, and preserve persistent permission errors.
        if (process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES')) {
          permissionError = error; Atomics.wait(pause, 0, 0, Math.min(10, Math.max(1, deadline - Date.now()))); continue;
        }
        if (error.code !== 'EEXIST') throw error;
        permissionError = undefined;
        const owner = readJson(file);
        let age = 0; try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { continue; }
        if ((owner && !pidAlive(owner.pid)) || (!owner && age > 10000)) {
          // Serialize stale-lock reclamation so two contenders cannot remove a newly acquired lock.
          const reclaim = `${file}.reclaim`;
          let reclaimFd;
          try {
            reclaimFd = fs.openSync(reclaim, 'wx', 0o600);
            const current = readJson(file);
            let currentAge = 0; try { currentAge = Date.now() - fs.statSync(file).mtimeMs; } catch { /* lock disappeared */ }
            if ((current && !pidAlive(current.pid)) || (!current && currentAge > 10000)) fs.rmSync(file, { force: true });
          } catch (reclaimError) { if (reclaimError.code !== 'EEXIST') throw reclaimError; }
          finally { if (reclaimFd !== undefined) { fs.closeSync(reclaimFd); fs.rmSync(reclaim, { force: true }); } }
          Atomics.wait(pause, 0, 0, 10);
          continue;
        }
        if (Date.now() >= deadline) throw new Error('Mailbox busy; retry shortly');
        Atomics.wait(pause, 0, 0, 10);
      }
    }
    try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid })); return fn(); }
    finally { fs.closeSync(fd); fs.rmSync(file, { force: true }); }
  }
  const readMeta = (room) => readJson(plainFile(path.join(roomDir(room), 'room.json')), { id: room.id, label: room.label });
  function listPeers(room, { includeStale = false } = {}) {
    const dir = path.join(roomPath(room), 'peers');
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) return [];
      return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => readJson(plainFile(path.join(dir, name)))).filter((p) => p && typeof p.name === 'string' && (includeStale || peerAlive(p) || retainRecentPeers && Date.now() - Date.parse(p.lastSeen) < PEER_TTL));
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  function identityFile(room, sessionId) {
    return routingFile(room, 'identities', safeSessionId(sessionId));
  }
  function routingFile(room, directory, name) {
    const dir = path.join(roomPath(room), directory);
    try { if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) throw new Error(`Unsafe mailbox directory: ${dir}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return plainFile(path.join(dir, `${name}.json`));
  }
  function readIdentity(room, sessionId) {
    const record = readJson(identityFile(room, sessionId));
    return record?.sessionId === sessionId && typeof record.name === 'string' ? record : null;
  }
  function rememberedAliases(record, now = Date.now()) {
    return (Array.isArray(record?.aliases) ? record.aliases : []).filter(alias => isObject(alias) && typeof alias.name === 'string' && Number.isFinite(alias.expiresAt) && alias.expiresAt > now).slice(-IDENTITY_LIMITS.aliases);
  }
  function identityRecords(room) {
    const dir = path.join(roomPath(room), 'identities');
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`Unsafe mailbox directory: ${dir}`);
      return fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => {
        const sessionId = name.slice(0, -5);
        try { safeSessionId(sessionId); } catch { return null; }
        return readIdentity(room, sessionId);
      }).filter(Boolean);
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  // A failed rename must leave the old peer and routing records usable.
  function mutateIdentityFiles(writes, removals) {
    const changed = [];
    const snapshots = new Map([...writes.map(([file]) => file), ...removals].map(file => {
      plainFile(file);
      try { return [file, fs.readFileSync(file)]; } catch (error) { if (error.code === 'ENOENT') return [file, null]; throw error; }
    }));
    try {
      for (const [file, value] of writes) { atomicWrite(file, value); changed.push(file); }
      for (const file of removals) { fs.rmSync(file, { force: true }); changed.push(file); }
    } catch (error) {
      for (const file of changed.reverse()) {
        const bytes = snapshots.get(file);
        try { if (bytes === null) fs.rmSync(file, { force: true }); else atomicWriteBytes(file, bytes); }
        catch (rollbackError) { error.message += `; identity rollback failed: ${rollbackError.message}`; }
      }
      throw error;
    }
  }
  function writeIdentity(room, base, client, sessionId, peers, metadata = {}, owner, extraWrites = [], extraRemovals = [], replacingSessionId) {
    const dir = roomDir(room);
    const now = Date.now();
    const records = identityRecords(room);
    const priorPeer = peers.find(peer => peer.sessionId === sessionId);
    const previous = readIdentity(room, sessionId) || (priorPeer ? { name: priorPeer.name, claimedAt: priorPeer.lastSeen, firstClaim: true } : null);
    const reserved = name => peers.some(peer => peer.name === name && peer.sessionId !== sessionId && peer.sessionId !== replacingSessionId && peerAlive(peer)) || records.some(record => record.sessionId !== sessionId && record.sessionId !== replacingSessionId && (record.conversationKey && !record.redirectTo && record.name === name || rememberedAliases(record, now).some(alias => alias.name === name && !alias.untilAt)));
    const nameLimit = !owner || owner.nameLimit === NAME_LIMIT ? NAME_LIMIT : LEGACY_NAME_LIMIT;
    base = base.slice(0, nameLimit);
    const parsedBase = parseSessionName(base);
    const collisionBase = parsedBase ? `${parsedBase.agent}-${parsedBase.repo}-${titleBase(parsedBase.title)}` : base;
    let name = base;
    for (let i = 2; reserved(name); i++) { const suffix = `-${i}`; name = `${collisionBase.slice(0, nameLimit - suffix.length)}${suffix}`; }
    const handleFile = plainFile(path.join(dir, 'handles', `${name}.json`));
    const priorHandle = readJson(handleFile);
    const returningAlias = rememberedAliases(previous, now).find(alias => alias.name === name && !alias.untilAt);
    const claim = previous?.name === name && (!priorHandle || priorHandle.sessionId === sessionId) ? previous : returningAlias || { claimedAt: new Date(now).toISOString(), firstClaim: !priorHandle };
    let aliases = rememberedAliases(previous, now).filter(alias => alias.name !== name);
    if (previous && previous.name !== name) {
      aliases = aliases.filter(alias => alias.name !== previous.name);
      aliases.push({ name: previous.name, claimedAt: previous.claimedAt, firstClaim: previous.firstClaim, ...(previous.untilAt ? { untilAt: previous.untilAt } : {}), expiresAt: now + IDENTITY_LIMITS.aliasTtlMs });
    }
    aliases = aliases.slice(-IDENTITY_LIMITS.aliases);
    const peerCwd = owner?.cwd ?? (typeof metadata.cwd === 'string' && path.isAbsolute(metadata.cwd) && !/[\x00-\x1f\x7f]/.test(metadata.cwd) ? path.resolve(metadata.cwd) : cwd);
    const identity = { ...priorPeer, room, name, nameLimit, repo: parseSessionName(name)?.repo || priorPeer?.repo, sessionId, client, pid: owner ? owner.pid : process.pid, cwd: peerCwd,
      ownerId: owner?.ownerId || (priorPeer?.pid === process.pid && priorPeer.ownerId) || crypto.randomUUID(),
      ...(metadata.conversationKey ? { persistent: true } : {}) };
    Object.assign(identity, peerMetadata(identity));
    for (const key of ['nameSource', 'sessionTitle', 'titleSource', 'task', 'availability', 'model', 'effort']) if (typeof metadata[key] === 'string') identity[key] = metadata[key];
    if (Number.isSafeInteger(metadata.context_remaining_percent)) identity.context_remaining_percent = metadata.context_remaining_percent;
    const record = { ...previous, sessionId, name, claimedAt: claim.claimedAt, firstClaim: claim.firstClaim === true, aliases,
      ...(metadata.conversationKey ? { conversationKey: metadata.conversationKey } : {}) };
    delete record.untilAt;
    let previousOwner;
    if (priorHandle?.sessionId && priorHandle.sessionId !== sessionId) {
      previousOwner = readIdentity(room, safeSessionId(priorHandle.sessionId));
      if (previousOwner) {
        const untilAt = new Date(now).toISOString();
        previousOwner = { ...previousOwner, ...(previousOwner.name === name ? { untilAt } : {}), aliases: rememberedAliases(previousOwner, now).map(alias => alias.name === name ? { ...alias, untilAt } : alias) };
      }
    }
    const peerFile = plainFile(path.join(dir, 'peers', `${name}.json`));
    const removals = fs.readdirSync(path.join(dir, 'peers')).filter(entry => entry.endsWith('.json') && entry !== `${name}.json`).map(entry => plainFile(path.join(dir, 'peers', entry))).filter(file => readJson(file)?.sessionId === sessionId);
    mutateIdentityFiles([
      ...(previousOwner ? [[identityFile(room, previousOwner.sessionId), previousOwner]] : []),
      [identityFile(room, sessionId), record],
      [handleFile, { sessionId, claimedAt: record.claimedAt }],
      [peerFile, { ...identity, room: undefined, status: priorPeer?.status ?? '', lastSeen: new Date(now).toISOString() }],
      ...extraWrites,
    ], [...new Set([...removals, ...extraRemovals])].filter(file => file !== peerFile));
    return identity;
  }
  function claimIdentity(room, base, client = 'unknown', sessionId = crypto.randomUUID(), metadata = {}) {
    base = safeName(base);
    if (base === 'all') throw new Error('The handle all is reserved for broadcasts');
    sessionId = safeSessionId(sessionId);
    return withLock(room, () => {
      roomDir(room);
      sessionId = canonicalSessionId(room, sessionId);
      const peers = listPeers(room, { includeStale: true });
      if (peers.some(peer => peer.sessionId === sessionId && peer.pid !== process.pid && peerAlive(peer))) throw new Error('Session is already active in another process; choose a unique AGENT_CHAT_SESSION');
      return writeIdentity(room, base, client, sessionId, peers, metadata);
    });
  }
  function getIdentity(identity) {
    if (!identity) return null;
    const peer = listPeers(identity.room, { includeStale: true }).find(peer => peer.sessionId === canonicalSessionId(identity.room, identity.sessionId));
    if (identity.ownerId && peer?.ownerId !== identity.ownerId) return null;
    return peer ? { ...peer, room: identity.room } : null;
  }
  function canonicalSessionId(room, id) {
    if (id === undefined) return undefined;
    try { safeSessionId(id); } catch { return id; }
    // Redirects are written only from a provisional connection to a durable identity.
    return readIdentity(room, id)?.redirectTo || id;
  }
  function usedIdentityWrites(room, sessionId) {
    const record = readIdentity(room, sessionId);
    return record && !record.used ? [[identityFile(room, sessionId), { ...record, used: true }]] : [];
  }
  function storedIdentity(room, id) {
    try {
      const canonical = canonicalSessionId(room, safeSessionId(id));
      const peer = listPeers(room, { includeStale: true }).find(item => item.sessionId === canonical) || null;
      const record = readIdentity(room, canonical);
      if (!peer && !record) return null;
      return { sessionId: canonical, name: peer?.name || record?.name, peer, record };
    } catch { return null; }
  }
  // Only host adapters call this after verifying an identity tool result or a process bind hint.
  // Titles and working directories alone are never evidence of conversation ownership.
  function bindConversation({ client, hostSessionId, cwd: hostCwd, room, sessionId, previousSessionId }) {
    if (!['codex', 'claude-code', 'opencode', 'antigravity'].includes(client) || typeof hostSessionId !== 'string'
      || !hostSessionId.trim() || hostSessionId.length > 256 || /[\x00-\x1f\x7f]/.test(hostSessionId)) throw new Error('Invalid host conversation');
    const realCwd = fs.realpathSync.native(hostCwd);
    const key = crypto.createHash('sha256').update(JSON.stringify([agentType(client), hostSessionId, realCwd, room.id])).digest('hex');
    return withFileLock(RESOURCE_LOCK_KEY, () => withLock(room, () => {
      roomDir(room);
      const peers = listPeers(room, { includeStale: true });
      const source = peers.find(peer => peer.sessionId === safeSessionId(sessionId));
      if (!source || !peerAlive(source) || fs.realpathSync.native(source.cwd) !== realCwd
        || !['unknown', agentType(client)].includes(agentType(source.client))) throw new Error('Conversation binding requires its live verified connection');
      const file = routingFile(room, 'conversations', key);
      const saved = readJson(file);
      const sourceRecord = readIdentity(room, sessionId) || { sessionId, name: source.name, claimedAt: source.lastSeen, firstClaim: true, aliases: [] };
      if (sourceRecord.conversationKey && sourceRecord.conversationKey !== key) throw Object.assign(new Error('Connection belongs to another host conversation. Reconnect a separate MCP connection for this chat, with a unique AGENT_CHAT_SESSION if configured. The existing conversation stays attached.'), { code: 'AGENT_CHAT_BIND_REFUSED', connectionId: sessionId });
      const stableId = saved?.sessionId || (previousSessionId && readIdentity(room, safeSessionId(previousSessionId)) ? previousSessionId : sessionId);
      const previous = stableId === sessionId ? sourceRecord : readIdentity(room, stableId);
      if (!previous || (previous.conversationKey && previous.conversationKey !== key)) throw new Error('Invalid saved conversation identity');
      if (stableId !== sessionId) {
        if (peers.some(peer => peer.sessionId === stableId && peerAlive(peer))) throw Object.assign(new Error('Conversation is already connected; leave its ongoing work running'), { code: 'AGENT_CHAT_BIND_REFUSED', connectionId: sessionId });
        const ownsLock = fs.readdirSync(resourceLocks).filter(file => file.endsWith('.json')).some(file => {
          const lock = readJson(plainFile(path.join(resourceLocks, file)));
          return lock?.sessionId === sessionId && lock.room?.id === room.id && lock.expiresAt > Date.now();
        });
        if (sourceRecord.used || ownsLock || fs.existsSync(routingFile(room, 'cursors', sessionId))
          || fs.existsSync(replyWaitFile({ room, sessionId }))) throw Object.assign(new Error('Reconnect a fresh MCP connection, then call chat_who before starting new mailbox work'), { code: 'AGENT_CHAT_BIND_REFUSED', connectionId: sessionId });
      }
      const priorPeer = peers.find(peer => peer.sessionId === stableId);
      const writes = [[file, { version: 1, sessionId: stableId }]];
      if (stableId !== sessionId) writes.push([identityFile(room, sessionId), { ...sourceRecord, redirectTo: stableId, conversationKey: key }]);
      // Commit ownership, routing and durable registration together under the room lock.
      const result = writeIdentity(room, previous.name, source.client, stableId, peers, { ...priorPeer, conversationKey: key }, source,
        writes, stableId !== sessionId ? [routingFile(room, 'peers', source.name)] : [], stableId !== sessionId ? sessionId : undefined);
      return result;
    }));
  }
  function matchesConversation({ client, hostSessionId, cwd: hostCwd, room, sessionId }) {
    if (!['codex', 'claude-code', 'opencode', 'antigravity'].includes(client) || typeof hostSessionId !== 'string'
      || !hostSessionId.trim() || hostSessionId.length > 256 || /[\x00-\x1f\x7f]/.test(hostSessionId)) return false;
    try {
      safeSessionId(sessionId);
      const realCwd = fs.realpathSync.native(hostCwd);
      const key = crypto.createHash('sha256').update(JSON.stringify([agentType(client), hostSessionId, realCwd, room.id])).digest('hex');
      const saved = readJson(routingFile(room, 'conversations', key));
      const record = readIdentity(room, sessionId);
      const peer = listPeers(room, { includeStale: true }).find(item => item.sessionId === sessionId);
      return saved?.sessionId === sessionId && record?.conversationKey === key && !record.redirectTo
        && Boolean(peer && peerAlive(peer) && agentType(peer.client) === agentType(client)
          && fs.realpathSync.native(peer.cwd) === realCwd);
    } catch { return false; }
  }
  function syncSessionTitle({ room, sessionId, title, client, cwd: expectedCwd, titleSource, replaceExplicitTitle = false } = {}) {
    safeSessionId(sessionId);
    if (typeof title !== 'string' || !title.trim() || title.length > 256 || /[\x00-\x1f\x7f]/.test(title)) throw new Error('Session title must be 1 to 256 characters without controls');
    if (typeof expectedCwd !== 'string' || typeof client !== 'string') return null;
    const current = getIdentity({ room, sessionId });
    const repo = current?.repo || (current?.nameLimit === NAME_LIMIT ? parseSessionName(current?.name)?.repo : undefined) || sessionRepo(expectedCwd);
    return withLock(room, () => {
      const peers = listPeers(room, { includeStale: true });
      const peer = peers.find(peer => peer.sessionId === sessionId && peer.client === client && typeof peer.cwd === 'string' && path.resolve(peer.cwd) === path.resolve(expectedCwd));
      if (!peer) return null;
      const metadata = { sessionTitle: title.trim(), ...(titleSource ? { titleSource } : {}) };
      const pinned = peer.nameSource === 'explicit' && !replaceExplicitTitle;
      const name = pinned && parseSessionName(peer.name) ? peer.name : sessionName({ client: peer.client, repo: peer.repo || repo, title: pinned ? peer.name : title, sessionId, limit: peer.nameLimit === NAME_LIMIT ? NAME_LIMIT : LEGACY_NAME_LIMIT });
      if (name === 'all') return null;
      return writeIdentity(room, name, peer.client, sessionId, peers, metadata, peer);
    });
  }
  function resolveRecipient(room, target) {
    const requestedTitle = typeof target === 'string' ? slug(target) : '';
    try { target = safeSessionId(target); } catch { target = safeName(target); }
    if (target === 'all') return null;
    const peers = listPeers(room, { includeStale: true });
    const peer = peers.find(peer => peer.name === target && peerAlive(peer)) || peers.find(peer => peer.sessionId === target);
    if (peer) return { name: peer.name, sessionId: peer.sessionId, alias: peer.name !== target };
    const handle = readJson(routingFile(room, 'handles', target));
    let record = handle?.sessionId ? readIdentity(room, safeSessionId(handle.sessionId)) : null;
    if (!record) record = identityRecords(room).find(record => record.sessionId === target);
    if (record && (record.name === target || record.sessionId === target || rememberedAliases(record).some(alias => alias.name === target && !alias.untilAt))) {
      if (record.redirectTo) {
        const stable = readIdentity(room, record.redirectTo);
        if (stable) return { name: stable.name, sessionId: stable.sessionId, alias: true };
      }
      return { name: record.name, sessionId: record.sessionId, alias: record.name !== target };
    }
    // Existing installations may have peers that predate routing records.
    const legacy = peers.find(peer => peer.name === target);
    if (legacy) return { name: legacy.name, sessionId: legacy.sessionId, alias: false };
    // Compatibility with callers that supplied only a task title. Never choose between repositories.
    const title = requestedTitle;
    if (!title) return null;
    const matchesTitle = item => { const parsed = parseSessionName(item.name); return parsed && slug(titleBase(parsed.title)) === title; };
    const live = peers.filter(item => peerAlive(item) && matchesTitle(item));
    const candidates = live.length ? live : identityRecords(room).filter(item => !item.redirectTo && !item.untilAt && matchesTitle(item));
    const unique = new Map(candidates.map(item => [item.sessionId, item]));
    if (unique.size === 1) { const item = [...unique.values()][0]; return { name: item.name, sessionId: item.sessionId, alias: true }; }
    return null;
  }
  function touchPeer(identity, status) {
    return withLock(identity.room, () => {
      const file = plainFile(path.join(roomDir(identity.room), 'peers', `${safeName(identity.name)}.json`));
      const prev = readJson(file);
      if (prev?.sessionId !== identity.sessionId || identity.ownerId && prev.ownerId !== identity.ownerId) return false;
      mutateIdentityFiles([[file, { ...prev, ...peerMetadata(identity), status: status ?? prev.status ?? '', lastSeen: new Date().toISOString() }],
        ...(status !== undefined && status !== prev.status ? usedIdentityWrites(identity.room, identity.sessionId) : [])], []);
      return true;
    });
  }
  function updatePeer(identity, changes) {
    return withLock(identity.room, () => {
      const file = plainFile(path.join(roomDir(identity.room), 'peers', `${safeName(identity.name)}.json`));
      const previous = readJson(file);
      if (previous?.sessionId !== identity.sessionId || identity.ownerId && previous.ownerId !== identity.ownerId) return false;
      const allowed = ['task', 'availability', 'model', 'effort', 'context_remaining_percent'];
      const profile = Object.fromEntries(Object.entries(changes).filter(([key]) => allowed.includes(key)));
      mutateIdentityFiles([[file, { ...previous, ...profile, ...peerMetadata(identity), lastSeen: new Date().toISOString() }],
        ...(Object.entries(profile).some(([key, value]) => previous[key] !== value) ? usedIdentityWrites(identity.room, identity.sessionId) : [])], []);
      return true;
    });
  }
  function releaseIdentity(identity) {
    if (!identity || !fs.existsSync(roomPath(identity.room))) return;
    withLock(identity.room, () => {
      const file = plainFile(path.join(roomPath(identity.room), 'peers', `${safeName(identity.name)}.json`));
      const peer = readJson(file);
      if (peer?.sessionId === identity.sessionId && (!identity.ownerId || peer.ownerId === identity.ownerId)) {
        const record = readIdentity(identity.room, safeSessionId(identity.sessionId));
        if (record?.name === identity.name) atomicWrite(identityFile(identity.room, identity.sessionId), { ...record, releasedAt: Date.now() });
        if (record?.conversationKey) atomicWrite(file, { ...peer, pid: null, lastSeen: new Date().toISOString() });
        else fs.rmSync(file, { force: true });
      }
    });
  }
  function replyWaitFile(identity) {
    return plainFile(path.join(roomDir(identity.room), 'reply-waits', `${safeSessionId(identity.sessionId)}.json`));
  }
  function readReplyWait(identity) {
    const wait = readJson(replyWaitFile(identity));
    return wait?.version === 1 && wait.roomId === identity.room.id && wait.waiterSessionId === identity.sessionId
      && typeof wait.id === 'string' && typeof wait.expectedSenderSessionId === 'string'
      && Number.isSafeInteger(wait.startedAt) && Number.isSafeInteger(wait.deadlineAt)
      && Number.isSafeInteger(wait.scanOffset) && wait.scanOffset >= 0 ? wait : null;
  }
  function validateReplyWait(identity, expectedSenderSessionId, minutes) {
    safeSessionId(identity.sessionId); safeSessionId(expectedSenderSessionId);
    if (identity.sessionId === expectedSenderSessionId) throw new Error('Cannot wait for your own reply');
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 120) throw new Error('await_reply_minutes must be 1 to 120');
  }
  function beginReplyWaitLocked(identity, expectedSenderSessionId, minutes) {
    const now = Date.now();
    const transcript = plainFile(path.join(roomDir(identity.room), 'messages.jsonl'));
    let scanOffset = 0;
    try { scanOffset = fs.statSync(transcript).size; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const wait = { version: 1, id: crypto.randomUUID(), roomId: identity.room.id, waiterSessionId: identity.sessionId,
      expectedSenderSessionId, startedAt: now, deadlineAt: now + minutes * 60000,
      scanOffset, replyCount: 0 };
    atomicWrite(replyWaitFile(identity), wait);
    return { state: 'waiting', watchId: wait.id, expectedSenderSessionId, startedAt: now, deadlineAt: wait.deadlineAt, replyCount: 0 };
  }
  function beginReplyWait(identity, expectedSenderSessionId, minutes) {
    validateReplyWait(identity, expectedSenderSessionId, minutes);
    return withLock(identity.room, () => beginReplyWaitLocked(identity, expectedSenderSessionId, minutes));
  }
  function replyWaitStatus(identity) {
    let wait = readReplyWait(identity);
    if (!wait) return { state: 'none' };
    if (Date.now() - wait.deadlineAt >= EXPIRED_REPLY_WAIT_RETENTION) {
      withLock(identity.room, () => {
        if (readReplyWait(identity)?.id === wait.id) fs.rmSync(replyWaitFile(identity), { force: true });
      });
      return { state: 'none' };
    }
    // Recover a reply if the process stopped after appending it but before marking the watch.
    if (!wait.replyCount) {
      let offset = wait.scanOffset;
      let matched;
      for (let page = 0; page < 8; page++) {
        const scan = inspectNotifications({ room: identity.room, afterOffset: offset, limit: LIMITS.maxMessages, maxBytes: LIMITS.scanBytes });
        matched = scan.messages.find(message => canonicalSessionId(identity.room, message.fromSessionId) === canonicalSessionId(identity.room, wait.expectedSenderSessionId)
          && canonicalSessionId(identity.room, message.toSessionId) === identity.sessionId && Date.parse(message.ts) >= wait.startedAt
          && Date.parse(message.ts) <= wait.deadlineAt);
        if (scan.nextOffset <= offset) break;
        offset = scan.nextOffset;
        if (matched || !scan.hasMore) break;
      }
      if (matched || offset !== wait.scanOffset) {
        withLock(identity.room, () => {
          const latest = readReplyWait(identity);
          if (latest?.id !== wait.id) return;
          atomicWrite(replyWaitFile(identity), { ...latest, scanOffset: Math.max(latest.scanOffset, offset),
            ...(matched && !latest.replyCount ? { replyCount: 1, replyMessageId: matched.id } : {}) });
        });
        wait = readReplyWait(identity) || wait;
      }
    }
    const expectedPeerActive = listPeers(identity.room).some(peer => peer.sessionId === canonicalSessionId(identity.room, wait.expectedSenderSessionId) && peerAlive(peer));
    if (wait.replyCount > 0) return { state: 'replied', watchId: wait.id, expectedSenderSessionId: wait.expectedSenderSessionId,
      startedAt: wait.startedAt, deadlineAt: wait.deadlineAt, replyCount: wait.replyCount, expectedPeerActive };
    if (Date.now() >= wait.deadlineAt) {
      return { state: 'expired', watchId: wait.id, expectedSenderSessionId: wait.expectedSenderSessionId, deadlineAt: wait.deadlineAt };
    }
    return { state: 'waiting', watchId: wait.id, expectedSenderSessionId: wait.expectedSenderSessionId,
      startedAt: wait.startedAt, deadlineAt: wait.deadlineAt, replyCount: wait.replyCount, expectedPeerActive };
  }
  function cancelReplyWait(identity) {
    return withLock(identity.room, () => {
      const existed = !!readReplyWait(identity);
      if (existed) fs.rmSync(replyWaitFile(identity), { force: true });
      return existed;
    });
  }
  function clearReplyWaitOnRead(identity, messages) {
    if (!Array.isArray(messages) || !messages.length) return false;
    return withLock(identity.room, () => {
      const wait = readReplyWait(identity);
      if (!wait || !messages.some(message => canonicalSessionId(identity.room, message.fromSessionId) === canonicalSessionId(identity.room, wait.expectedSenderSessionId)
        && canonicalSessionId(identity.room, message.toSessionId) === identity.sessionId && Date.parse(message.ts) >= wait.startedAt
        && Date.parse(message.ts) <= wait.deadlineAt)) return false;
      fs.rmSync(replyWaitFile(identity), { force: true });
      return true;
    });
  }
  function validateMessageText(text) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('text is required');
    if (Buffer.byteLength(text) > LIMITS.textBytes) throw new Error(`text exceeds ${LIMITS.textBytes} UTF-8 bytes`);
  }
  function appendMessageLocked(room, from, to, text, fromSessionId, recipientSessionId, actions) {
    const target = to ? safeName(to) : 'all';
    const normalizedActions = normalizeMessageActions(actions);
    if (normalizedActions.length && target === 'all') throw new Error('cleanup and archive options require a directed recipient');
    const toSessionId = target === 'all' ? undefined : recipientSessionId ? canonicalSessionId(room, safeSessionId(recipientSessionId)) : resolveRecipient(room, target)?.sessionId;
    const msg = { id: crypto.randomUUID(), ts: new Date().toISOString(), from: safeName(from), to: target, text, ...(normalizedActions.length ? { actions: normalizedActions } : {}), ...(fromSessionId ? { fromSessionId } : {}), ...(toSessionId ? { toSessionId } : {}) };
    const line = JSON.stringify(msg) + '\n';
    if (Buffer.byteLength(line) + 128 > LIMITS.pageBytes) throw new Error('Encoded message exceeds the default read page; shorten text');
    if (fromSessionId) {
      const record = readIdentity(room, fromSessionId);
      if (record && !record.used) atomicWrite(identityFile(room, fromSessionId), { ...record, used: true });
    }
    fs.appendFileSync(plainFile(path.join(roomDir(room), 'messages.jsonl')), line, { mode: 0o600 });
    if (toSessionId && fromSessionId) {
      try {
        const recipient = { room, sessionId: toSessionId };
        const wait = readReplyWait(recipient);
        if (wait && Date.now() < wait.deadlineAt && canonicalSessionId(room, wait.expectedSenderSessionId) === canonicalSessionId(room, fromSessionId)) {
          atomicWrite(replyWaitFile(recipient), { ...wait, replyCount: wait.replyCount + 1,
            replyMessageId: wait.replyMessageId || msg.id });
        }
      } catch { /* The message was sent; replyWaitStatus can recover it from the transcript. */ }
    }
    return msg;
  }
  function appendMessage(room, from, to, text, fromSessionId, recipientSessionId, actions) {
    validateMessageText(text);
    return withLock(room, () => appendMessageLocked(room, from, to, text, fromSessionId, recipientSessionId, actions));
  }
  function appendWatchedMessage(identity, to, text, expectedSenderSessionId, minutes, actions) {
    validateMessageText(text);
    validateReplyWait(identity, expectedSenderSessionId, minutes);
    return withLock(identity.room, () => {
      identity = getIdentity(identity);
      if (!identity) throw new Error('Connection no longer owns its identity');
      expectedSenderSessionId = canonicalSessionId(identity.room, expectedSenderSessionId);
      if (!listPeers(identity.room).some(peer => peer.sessionId === expectedSenderSessionId && peerAlive(peer))) {
        throw new Error('await_reply_minutes requires an active directed peer');
      }
      const previous = readReplyWait(identity);
      beginReplyWaitLocked(identity, expectedSenderSessionId, minutes);
      try { return appendMessageLocked(identity.room, identity.name, to, text, identity.sessionId, expectedSenderSessionId, actions); }
      catch (error) {
        // No request was appended. Restore the prior watch while the same room lock is held.
        try { if (previous) atomicWrite(replyWaitFile(identity), previous);
          else fs.rmSync(replyWaitFile(identity), { force: true }); }
        catch (rollback) { error.message += `; reply watch rollback failed: ${rollback.message}`; }
        throw error;
      }
    });
  }
  function updateMeta(room, changes, by, sessionId) {
    return withLock(room, () => {
      const prev = readMeta(room);
      const changed = Object.fromEntries(Object.entries(changes).filter(([key, value]) => prev[key] !== value));
      if (!Object.keys(changed).length) return [];
      mutateIdentityFiles([[plainFile(path.join(roomDir(room), 'room.json')), { ...prev, ...changed, updatedBy: by, updatedAt: new Date().toISOString() }],
        ...(sessionId ? usedIdentityWrites(room, sessionId) : [])], []);
      const text = `[updated ${Object.entries(changed).map(([key, value]) => `room ${key}: ${value}`).join('; ')}]`;
      const msg = { id: crypto.randomUUID(), ts: new Date().toISOString(), from: by, to: 'all', text, ...(sessionId ? { fromSessionId: sessionId } : {}) };
      fs.appendFileSync(plainFile(path.join(roomDir(room), 'messages.jsonl')), JSON.stringify(msg) + '\n', { mode: 0o600 });
      return Object.keys(changed);
    });
  }
  function safeResource(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) throw new Error('Lock name must be 1 to 64 letters, numbers, dots, underscores or hyphens, starting with a letter or number');
    return value;
  }
  function resourceFile(resource) { return plainFile(path.join(resourceLocks, `${safeResource(resource)}.json`)); }
  function lockHolderAlive(record) {
    if (!isObject(record?.room) || typeof record.sessionId !== 'string') return false;
    try { return Boolean(readIdentity(record.room, record.sessionId)?.conversationKey) || listPeers(record.room, { includeStale: true }).some(peer => peer.sessionId === record.sessionId && peerAlive(peer)); }
    catch { return false; }
  }
  /** The current lock on a resource, or null when it is free, expired, or its holder's session has ended. */
  function heldLock(resource, now = Date.now()) {
    const record = readJson(resourceFile(resource));
    if (!record || !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= now || !lockHolderAlive(record)) return null;
    const owner = getIdentity({ room: record.room, sessionId: record.sessionId });
    return owner ? { ...record, name: owner.name } : record;
  }
  function listLocks() {
    return fs.readdirSync(resourceLocks).filter(name => name.endsWith('.json')).map(name => {
      try { return heldLock(name.slice(0, -5)); } catch { return null; }
    }).filter(Boolean).sort((a, b) => a.acquiredAt - b.acquiredAt);
  }
  function lockNote(note) {
    if (typeof note !== 'string' || !note.trim()) throw new Error('note is required: say what the lock is for');
    if (note.length > LOCK_LIMITS.noteChars || /[\x00-\x1f\x7f]/.test(note)) throw new Error(`note must be at most ${LOCK_LIMITS.noteChars} characters without control characters`);
    return note.trim();
  }
  function describeLock(record) {
    return `${record.resource} is held by ${record.name} (session ${record.sessionId}) in ${record.room.label} since ${new Date(record.acquiredAt).toISOString()} until ${new Date(record.expiresAt).toISOString()}: ${record.note}`;
  }
  // The lock state is already committed; a failed announcement is reported, not rolled back.
  function announce(identity, text) {
    try { appendMessage(identity.room, identity.name, 'all', text, identity.sessionId); return null; }
    catch (error) { return error.message; }
  }
  /** Take or renew an exclusive lock and announce it in the holder's room. Fails while another live session holds it. */
  function acquireResource(identity, resource, note, minutes = LOCK_LIMITS.defaultMinutes) {
    safeResource(resource); note = lockNote(note);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > LOCK_LIMITS.maxMinutes) throw new Error(`minutes must be 1 to ${LOCK_LIMITS.maxMinutes}`);
    return withFileLock(RESOURCE_LOCK_KEY, () => {
      identity = getIdentity(identity);
      if (!identity) throw new Error('Connection no longer owns its identity');
      const now = Date.now();
      const current = heldLock(resource, now);
      if (current && current.sessionId !== identity.sessionId) throw Object.assign(new Error(`Not locked. ${describeLock(current)}. Wait for its UNLOCK in that room, or ask the holder.`), { holder: current });
      const record = { resource, sessionId: identity.sessionId, name: identity.name, room: { id: identity.room.id, label: identity.room.label },
        note, acquiredAt: current ? current.acquiredAt : now, expiresAt: now + minutes * 60000 };
      atomicWrite(resourceFile(resource), record);
      const announceError = announce(identity, `${current ? 'LOCK RENEWED' : 'LOCK'} ${resource}: ${note} (until ${new Date(record.expiresAt).toISOString()})`);
      return { record, renewed: Boolean(current), ...(announceError ? { announceError } : {}) };
    });
  }
  /** Release a lock this session holds, or clear one whose holder has ended or expired. */
  function releaseResource(identity, resource, note = '') {
    safeResource(resource);
    if (note) note = lockNote(note);
    return withFileLock(RESOURCE_LOCK_KEY, () => {
      const currentIdentity = getIdentity(identity);
      if (!currentIdentity && identity.ownerId && getIdentity({ room: identity.room, sessionId: identity.sessionId })) throw new Error('Connection no longer owns its identity');
      identity = currentIdentity || identity;
      const file = resourceFile(resource);
      const stored = readJson(file);
      if (!stored) return { released: false };
      const current = heldLock(resource);
      if (current && current.sessionId !== identity.sessionId) throw Object.assign(new Error(`Not unlocked. ${describeLock(current)}. Only the holder can unlock it.`), { holder: current });
      fs.rmSync(file, { force: true });
      const stale = !current ? ` (cleared an ended lock from ${typeof stored.name === 'string' ? stored.name : 'an unknown session'})` : '';
      const announceError = announce(identity, `UNLOCK ${resource}${note ? `: ${note}` : ''}${stale}`);
      return { released: true, stale: !current, record: stored, ...(announceError ? { announceError } : {}) };
    });
  }
  function inspectNotifications({ room, name, sessionId, afterOffset, unreadOnly = false, limit = LIMITS.messages, maxBytes = LIMITS.pageBytes } = {}) {
    roomPath(room);
    if (unreadOnly && sessionId) {
      const cursor = readJson(plainFile(path.join(roomPath(room), 'cursors', `${safeSessionId(sessionId)}.json`)));
      if (Number.isSafeInteger(cursor?.offset) && cursor.offset >= 0) afterOffset = Math.max(afterOffset ?? 0, cursor.offset);
    }
    if (afterOffset !== undefined && (!Number.isSafeInteger(afterOffset) || afterOffset < 0)) throw new Error('afterOffset must be a nonnegative integer');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIMITS.maxMessages) throw new Error(`limit must be 1 to ${LIMITS.maxMessages}`);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > LIMITS.scanBytes) throw new Error(`maxBytes must be 1024 to ${LIMITS.scanBytes}`);
    const file = plainFile(path.join(roomPath(room), 'messages.jsonl'));
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch (error) { if (error.code === 'ENOENT') return { messages: [], nextOffset: 0, hasMore: false, size: 0, earliestOffset: 0 }; throw error; }
    try {
      const size = fs.fstatSync(fd).size;
      const first = afterOffset === undefined || afterOffset > size;
      let start = first ? Math.max(0, size - LIMITS.scanBytes) : afterOffset;
      const buf = Buffer.alloc(Math.min(LIMITS.scanBytes, size - start));
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, start);
      const data = buf.subarray(0, bytesRead);
      let pos = 0;
      if (first && start > 0) {
        const nl = data.indexOf(10);
        if (nl < 0) return { messages: [], nextOffset: size, hasMore: false, size, earliestOffset: start, blocked: 'No complete line in the bounded tail; initial cursor starts at transcript end. Inspect or repair the oversized historical line.' };
        pos = nl + 1;
      }
      const earliestOffset = start + pos;
      const lines = [];
      const routing = sessionId ? readIdentity(room, safeSessionId(sessionId)) : null;
      const legacyClaims = routing ? [{ name: routing.name, claimedAt: routing.claimedAt, firstClaim: routing.firstClaim, untilAt: routing.untilAt }, ...rememberedAliases(routing)] : [{ name, firstClaim: true }];
      const addressedToReader = message => {
        if (message.to === 'all') return true;
        if (message.toSessionId !== undefined) return !!sessionId && canonicalSessionId(room, message.toSessionId) === sessionId;
        return legacyClaims.some(claim => claim.name === message.to && (!claim.untilAt || Date.parse(message.ts) < Date.parse(claim.untilAt)) && (claim.firstClaim === true || Date.parse(message.ts) > Date.parse(claim.claimedAt)));
      };
      const eligible = (m) => m && typeof m.text === 'string' && typeof m.from === 'string' && typeof m.to === 'string' && (!name || ((sessionId ? canonicalSessionId(room, m.fromSessionId) !== sessionId : m.from !== name) && addressedToReader(m)));
      while (pos < data.length) {
        const end = data.indexOf(10, pos);
        if (end < 0) break;
        let msg; try { msg = JSON.parse(data.subarray(pos, end).toString('utf8')); } catch { /* malformed historical line */ }
        lines.push({ start: start + pos, end: start + end + 1, msg, eligible: eligible(msg) }); pos = end + 1;
      }
      let offset = earliestOffset;
      let selected = lines;
      if (first) {
        const matching = lines.filter((line) => line.eligible);
        if (matching.length > limit) offset = matching[matching.length - limit].start;
        selected = lines.filter((line) => line.start >= offset);
      }
      const messages = [];
      let used = 0;
      for (const line of selected) {
        if (line.eligible) {
          const cost = Buffer.byteLength(JSON.stringify(line.msg)) + 128;
          if (messages.length >= limit || used + cost > maxBytes) {
            // Never move past a valid undelivered message, including an oversized legacy message.
            return { messages, nextOffset: offset, hasMore: true, size, earliestOffset, ...(messages.length === 0 ? { blocked: 'Next message exceeds maxBytes; increase maxBytes or inspect the transcript.' } : {}) };
          }
          messages.push(line.msg); used += cost;
        }
        offset = line.end;
      }
      const blocked = !lines.length && data.length === LIMITS.scanBytes ? 'Next line exceeds the scan limit; inspect or repair the transcript before continuing.' : undefined;
      return { messages, nextOffset: offset, hasMore: offset < size && bytesRead === LIMITS.scanBytes, size, earliestOffset, ...(blocked ? { blocked } : {}) };
    } finally { fs.closeSync(fd); }
  }
  function commitCursor(identity, offset) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid cursor offset');
    return withLock(identity.room, () => {
      const current = getIdentity(identity);
      const owner = getIdentity({ room: identity.room, sessionId: identity.sessionId });
      if (owner && (!current || owner.sessionId !== identity.sessionId)) throw new Error('Connection identity changed; retry the read');
      const file = plainFile(path.join(roomDir(identity.room), 'cursors', `${safeSessionId(identity.sessionId)}.json`));
      atomicWrite(file, { offset, sessionId: identity.sessionId });
    });
  }
  function takeUnread(identity, { commit = true, ...options } = {}) {
    const file = plainFile(path.join(roomDir(identity.room), 'cursors', `${safeSessionId(identity.sessionId)}.json`));
    const cursor = readJson(file);
    const result = inspectNotifications({ room: identity.room, name: identity.name, sessionId: identity.sessionId, afterOffset: cursor?.offset, ...options });
    if (commit) {
      commitCursor(identity, result.nextOffset);
      try { clearReplyWaitOnRead(identity, result.messages); }
      catch { /* The cursor is committed, so cleanup must not hide a delivered read. */ }
    }
    return result;
  }
  function roomInfo(id) {
    const room = { id, label: id }; const dir = roomPath(room);
    const meta = readJson(plainFile(path.join(dir, 'room.json')), {});
    let last = 0; let bytes = 0;
    for (const name of ['room.json', 'messages.jsonl']) {
      try { const stat = fs.statSync(plainFile(path.join(dir, name))); last = Math.max(last, stat.mtimeMs); if (name === 'messages.jsonl') bytes = stat.size; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return { id, label: meta.label || id, last, bytes, summary: meta.summary || '', status: meta.status || '' };
  }
  function listRooms() {
    return fs.readdirSync(rooms, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => { try { return roomInfo(entry.name); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }).filter(Boolean).sort((a, b) => b.last - a.last);
  }
  function pruneReleasedIdentities(room, peers, now, identityTtlMs) {
    const active = new Set(peers.filter(peer => peerAlive(peer) || retainRecentPeers && now - Date.parse(peer.lastSeen) < PEER_TTL).map(peer => peer.sessionId));
    const lastSeen = new Map(peers.filter(peer => typeof peer.sessionId === 'string')
      .map(peer => [peer.sessionId, Date.parse(peer.lastSeen) || 0]));
    for (const record of identityRecords(room)) {
      if (record.conversationKey || active.has(record.sessionId) || rememberedAliases(record, now).length) continue;
      const file = identityFile(room, record.sessionId);
      let lastActivity;
      try { lastActivity = Math.max(fs.statSync(file).mtimeMs, record.releasedAt || 0, lastSeen.get(record.sessionId) || 0); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (now - lastActivity < identityTtlMs) continue;
      fs.rmSync(file, { force: true });
      // Keep the small handle tombstone: it prevents a later holder from
      // inheriting name-only messages sent before the first Agent Chat claim.
    }
  }
  function tidyRooms({ force = false, ttlDays = 7, pruneOnly = false, identityTtlMs = IDENTITY_LIMITS.aliasTtlMs } = {}) {
    if (!Number.isSafeInteger(identityTtlMs) || identityTtlMs < IDENTITY_LIMITS.aliasTtlMs) throw new Error('identityTtlMs must be at least the alias retention window');
    const stamp = path.join(home, '.last-tidy');
    try { if (!force && Date.now() - fs.statSync(stamp).mtimeMs < 3600000) return []; } catch { /* first tidy */ }
    atomicWrite(stamp, { at: new Date().toISOString() });
    const cutoff = Date.now() - ttlDays * 86400000;
    const removed = [];
    for (const room of listRooms()) {
      withLock(room, () => {
        let info; try { info = roomInfo(room.id); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
        const peers = listPeers(room, { includeStale: true });
        const now = Date.now();
        if (identityRecords(room).some(record => record.conversationKey) || peers.some((p) => peerAlive(p) || retainRecentPeers && now - Date.parse(p.lastSeen) < PEER_TTL)) { pruneReleasedIdentities(room, peers, now, identityTtlMs); return; }
        if (!pruneOnly && info.last && info.last < cutoff) { fs.rmSync(roomPath(room), { recursive: true, force: true }); removed.push(info.label); }
        else pruneReleasedIdentities(room, peers, now, identityTtlMs);
      });
    }
    return removed;
  }
  return { home, cwd, resolveRoom, roomDir, roomPath, readMeta, listPeers, claimIdentity, getIdentity, storedIdentity, bindConversation, matchesConversation, syncSessionTitle, resolveRecipient, touchPeer, updatePeer, releaseIdentity, appendMessage, appendWatchedMessage, updateMeta, inspectNotifications, takeUnread, commitCursor, beginReplyWait, replyWaitStatus, cancelReplyWait, clearReplyWaitOnRead, isPeerAlive: peerAlive, listRooms, tidyRooms, heldLock, listLocks, acquireResource, releaseResource, describeLock };
}
