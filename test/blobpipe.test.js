// test/blobpipe.test.js — chunk sizing, dedupe and version reaping of the
// KV-backed blob writer. Chunk count is the KV write bill on every rebuild,
// so the sizing option and the reaping of the previous version both matter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packChunks, pipeRebuild, chunkKey } from '../src/blobpipe.js';

/** Minimal KV mock over a Map with operation counters. */
function kvMock() {
  /** @type {Map<string, any>} */
  const map = new Map();
  const stats = { put: 0, delete: 0, list: 0 };
  return {
    map,
    stats,
    /** @param {string} key @param {string} [type] @returns {Promise<any>} */
    async get(key, type) {
      const v = map.has(key) ? map.get(key) : null;
      if (v === null) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    /** @param {string} key @param {any} val @returns {Promise<void>} */
    async put(key, val) { stats.put++; map.set(key, val); },
    /** @param {string} key @returns {Promise<void>} */
    async delete(key) { stats.delete++; map.delete(key); },
    /** @param {{prefix?: string}} [opts] @returns {Promise<{keys: Array<{name: string}>, list_complete: boolean, cursor: string}>} */
    async list(opts) {
      stats.list++;
      const p = (opts && opts.prefix) || '';
      return {
        keys: Array.from(map.keys()).filter((k) => k.startsWith(p)).map((name) => ({ name })),
        list_complete: true,
        cursor: '',
      };
    },
  };
}

/** Drain a packChunks generator into an array of chunks.
 * @param {string[]|Set<string>} entries @param {number} target
 * @returns {{chunks: Array<{text: string, min: string, max: string}>, total: number}} */
function drain(entries, target) {
  const it = packChunks(entries, target);
  /** @type {Array<{text: string, min: string, max: string}>} */
  const chunks = [];
  let step = it.next();
  while (!step.done) {
    chunks.push(step.value);
    step = it.next();
  }
  return { chunks, total: step.value };
}

test('packChunks: sorts in place, drops duplicates, splits at the target size', () => {
  const entries = ['b.test', 'a.test', 'b.test', 'd.test', 'c.test'];
  const { chunks, total } = drain(entries, 15);

  assert.equal(total, 4, 'duplicate counted once');
  assert.deepEqual(entries, ['a.test', 'b.test', 'c.test', 'd.test'], 'sorted in place');
  assert.equal(chunks.length, 2, '7 bytes a line, 15 byte budget -> two lines each');
  assert.equal(chunks[0].text, 'a.test\nb.test');
  assert.equal(chunks[0].min, 'a.test');
  assert.equal(chunks[0].max, 'b.test');
  assert.equal(chunks[1].min, 'c.test');
  assert.equal(chunks[1].max, 'd.test');
});

test('packChunks: a Set input still works and one line never splits', () => {
  const { chunks, total } = drain(new Set(['z.test', 'a.test']), 4096);
  assert.equal(total, 2);
  assert.equal(chunks.length, 1, 'small set is a single chunk');
  assert.equal(chunks[0].text, 'a.test\nz.test');
});

test('pipeRebuild: chunkTarget overrides the default and reaps the old version', async () => {
  const kv = kvMock();
  const first = await pipeRebuild(kv, 'bl', { entries: ['old1.test', 'old2.test'], sources: [] });
  assert.equal(first.v, 1);
  assert.equal(first.chunkCount, 1, 'two lines fit the default 4 MB target');
  assert.equal(first.total, 2);

  const entries = ['a.test', 'b.test', 'c.test', 'd.test'];
  const second = await pipeRebuild(kv, 'bl', {
    entries,
    sources: ['https://list.test/a'],
    chunkTarget: 9,
  });

  assert.equal(second.v, 2);
  assert.equal(second.chunkCount, 4, 'one line per chunk at a 9 byte target');
  assert.equal(second.total, 4);
  assert.equal(second.cleaned, 1, 'the previous version\'s chunk was reaped');
  assert.equal(await kv.get(chunkKey('bl', 1, 0)), null, 'stale chunk gone');
  assert.equal(await kv.get(chunkKey('bl', 2, 0)), 'a.test');
  assert.equal(second.sources.length, 1, 'string sources become meta rows');
  assert.equal(second.sources[0].url, 'https://list.test/a');

  const meta = JSON.parse(String(await kv.get('bl:meta')));
  assert.equal(meta.v, 2);
  assert.equal(meta.chunkCount, 4);
  assert.equal(meta.spans.length, 4, 'one span per chunk for range lookups');
  assert.deepEqual(meta.spans[0], { min: 'a.test', max: 'a.test' });
  assert.equal(meta.loadedAt > 0, true, 'freshness drives the 24h refresh');
});

test('pipeRebuild: a failing list() keeps the new version valid, flags cleanup', async () => {
  const kv = kvMock();
  kv.list = async () => { throw new Error('list unavailable'); };
  const res = await pipeRebuild(kv, 'bl', { entries: ['a.test'], exceptions: ['x.test'], sources: [] });
  assert.equal(res.ok, true);
  assert.equal(res.cleanupIncomplete, true);
  assert.equal(res.cleaned, 0);
  assert.deepEqual(res.sources[0].exItems, ['x.test'], 'inline exceptions land on the first row');
  assert.equal(await kv.get('bl:c:1:0'), 'a.test');
});
