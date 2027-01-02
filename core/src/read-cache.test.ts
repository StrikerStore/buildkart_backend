import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { cachedRead, clearReadCache, READ_CACHE_TTL_MS } from './read-cache.ts';

beforeEach(() => clearReadCache());

/** A load that counts its runs and answers with the count. */
function counter() {
  let runs = 0;
  return { load: async () => ++runs, runs: () => runs };
}

test('a second read inside the minute is served from memory', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { load, runs } = counter();
  assert.equal(await cachedRead('k', load), 1);
  t.mock.timers.tick(READ_CACHE_TTL_MS - 1);
  assert.equal(await cachedRead('k', load), 1);
  assert.equal(runs(), 1);
});

test('the minute is strict: the first read after it is fresh, not stale', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { load } = counter();
  await cachedRead('k', load);
  t.mock.timers.tick(READ_CACHE_TTL_MS);
  assert.equal(await cachedRead('k', load), 2);
});

test('keys do not share an answer', async () => {
  assert.equal(await cachedRead('a', async () => 'a'), 'a');
  assert.equal(await cachedRead('b', async () => 'b'), 'b');
});

test('simultaneous readers share one load', async () => {
  const { load, runs } = counter();
  const answers = await Promise.all([cachedRead('k', load), cachedRead('k', load), cachedRead('k', load)]);
  assert.deepEqual(answers, [1, 1, 1]);
  assert.equal(runs(), 1);
});

test('a failure reaches the caller and is not remembered', async () => {
  await assert.rejects(
    cachedRead('k', async () => {
      throw new Error('database away');
    }),
    /database away/,
  );
  assert.equal(await cachedRead('k', async () => 'back'), 'back');
});

test('a load that began before a clear is never served after it', async () => {
  let finish!: (value: string) => void;
  const before = cachedRead('k', () => new Promise<string>((resolve) => (finish = resolve)));
  clearReadCache();
  const after = cachedRead('k', async () => 'new price');
  finish('old price');

  assert.equal(await before, 'old price');
  assert.equal(await after, 'new price');
  assert.equal(await cachedRead('k', async () => 'unused'), 'new price');
});

test('an old load failing late does not drop the newer answer', async () => {
  let fail!: (error: Error) => void;
  const before = cachedRead('k', () => new Promise<string>((_, reject) => (fail = reject)));
  clearReadCache();
  await cachedRead('k', async () => 'new');
  fail(new Error('late'));
  await assert.rejects(before, /late/);
  assert.equal(await cachedRead('k', async () => 'unused'), 'new');
});
