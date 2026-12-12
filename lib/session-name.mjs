import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const NAME_LIMIT = 120;
export const LEGACY_NAME_LIMIT = 40;
export const slug = value => String(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
export function agentType(client = '') {
  return ['codex', 'claude', 'opencode', 'antigravity'].find(type => String(client).toLowerCase().includes(type)) || 'unknown';
}
export function parseSessionName(name) {
  const match = /^(codex|claude|opencode|antigravity|unknown)-([a-z0-9]{1,32})-((?:untitled-[a-f0-9]{6}|[a-z0-9]+)(?:-[0-9]+)?)$/.exec(name || '');
  return match ? { agent: match[1], repo: match[2], title: match[3] } : null;
}
export function conversationSessionId(client, conversationId) {
  if (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 256 || /[\x00-\x1f\x7f]/.test(conversationId)) {
    throw new Error('conversation_id must be 1 to 256 non-empty characters without control characters');
  }
  const family = agentType(client);
  const trimmed = conversationId.trim();
  const candidate = `${family}-${trimmed}`;
  if (candidate.length <= 128 && /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(candidate)) return candidate;
  return `${family}-${crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 32)}`;
}
export function titleBase(title) {
  return /^untitled-[a-f0-9]{6}$/.test(title) ? title : title.replace(/-[0-9]+$/, '');
}
export function remoteRepo(cwd) {
  return (slug(String(cwd).replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || 'root') || 'root').slice(0, 32);
}
export function legacySessionRepo(name) {
  if (parseSessionName(name)?.title.startsWith('untitled-')) return null;
  const match = /^(codex|claude|opencode|agent)-(.*)-[a-f0-9]{6}(?:-[0-9]+)?$/.exec(name || '');
  return match ? remoteRepo(match[2]) : null;
}
export function sessionRepo(cwd = process.cwd(), runGit = execFileSync) {
  try {
    const real = fs.realpathSync.native(cwd);
    const options = { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] };
    const dirs = runGit('git', ['-C', real, 'rev-parse', '--git-dir', '--git-common-dir'], options).trim().split(/\r?\n/).map(dir => fs.realpathSync.native(path.resolve(real, dir)));
    if (dirs[0] === dirs[1]) {
      try { return path.resolve(runGit('git', ['-C', real, 'rev-parse', '--show-toplevel'], options).trim()); } catch { /* bare repository */ }
    }
    let output, separator;
    try { output = runGit('git', ['-C', real, 'worktree', 'list', '--porcelain', '-z'], options); separator = '\0'; }
    catch { output = runGit('git', ['-C', real, '-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'], options); separator = /\r?\n/; }
    const fields = output.split(separator);
    const first = fields.slice(0, fields.indexOf(''));
    if (!first[0]?.startsWith('worktree ')) throw new Error('Missing primary worktree');
    const printedPath = first[0].slice(9);
    const root = path.resolve(printedPath.startsWith('"') ? JSON.parse(printedPath) : printedPath);
    if (!first.includes('bare')) return root;
    if (['.git', '.bare'].includes(path.basename(root))) return path.dirname(root);
    return root.endsWith('.git') ? root.slice(0, -4) : root;
  } catch { return path.resolve(cwd); }
}
export function sessionName({ client, cwd, repo = sessionRepo(cwd), title, sessionId = '', limit = NAME_LIMIT } = {}) {
  const family = agentType(client);
  const repoLimit = Math.min(32, limit - family.length - 2 - 15);
  const repository = (slug(path.basename(repo)) || 'root').slice(0, 32);
  const prefix = `${family}-${repository.slice(0, repoLimit)}-`;
  let supplied = typeof title === 'string' ? title.trim().toLowerCase() : '';
  const qualified = /^(codex|claude|opencode|antigravity|unknown)-([a-z0-9]{1,32})-(.*)$/.exec(supplied);
  if (qualified && qualified[2] === repository) {
    if (parseSessionName(supplied)) return (prefix + qualified[3]).slice(0, limit).replace(/-+$/, '');
    supplied = qualified[3];
  }
  const suffix = slug(supplied) || `untitled-${crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 6)}`;
  return prefix + suffix.slice(0, limit - prefix.length);
}
