import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { codexThreadTitle } from '../hooks/codex-title.mjs';

function fixture(thread) {
  const messages = [];
  let killed = false;
  const launch = (file, args, options) => {
    assert.equal(file, 'codex');
    assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
    assert.equal(options.env.SECRET, undefined);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null,
      kill() { killed = true; }
    });
    child.stdin.on('data', buffer => {
      const message = JSON.parse(buffer);
      messages.push(message);
      queueMicrotask(() => {
        if (message.id === 1) child.stdout.write('{"id":1,"result":{}}\n');
        if (message.id === 2 && thread) {
          const reply = JSON.stringify({ id: 2, result: { thread } });
          child.stdout.write(reply.slice(0, 10));
          child.stdout.write(reply.slice(10) + '\n');
        }
      });
    });
    return child;
  };
  return { messages, killed: () => killed, options: { launch, timeoutMs: 100, env: { SECRET: 'not passed' } } };
}

test('Codex asks for one exact thread name without turns, resumption or preview fallback', async () => {
  const id = randomUUID();
  const good = fixture({ id, name: 'Review leads', preview: 'private' });
  assert.equal(await codexThreadTitle(id, good.options), 'Review leads');
  assert.deepEqual(good.messages.map(x => x.method), ['initialize', 'initialized', 'thread/read']);
  assert.deepEqual(good.messages[2].params, { threadId: id, includeTurns: false });
  assert.equal(good.killed(), true);
  for (const thread of [{ id: randomUUID(), name: 'wrong' }, { id, preview: 'private' }, { id, name: null }]) {
    assert.equal(await codexThreadTitle(id, fixture(thread).options), null);
  }
});

test('absent Codex, invalid IDs and slow responses cannot block a hook', async () => {
  const stalled = fixture(null);
  assert.equal(await codexThreadTitle('invalid', stalled.options), null);
  assert.equal(stalled.messages.length, 0);
  assert.equal(await codexThreadTitle(randomUUID(), { ...stalled.options, timeoutMs: 10 }), null);
  assert.equal(stalled.killed(), true);
  assert.equal(await codexThreadTitle(randomUUID(), { launch: () => { throw new Error('missing'); } }), null);
});
