import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlocklistBuilder } from '../src/blbuilder.js';
import { BLOCKLIST_ENTRY_LIMIT } from '../src/blocklist.js';

/** @typedef {{url: string, entries: number, loadedAt: number, error: string|null, etag: string|null, exItems: string[]}} SourceRow */
/** @typedef {{ok: boolean, v?: number, total?: number, chunkCount?: number, spans?: unknown, sources?: SourceRow[], loadedAt?: number, cleaned?: number, cleanupIncomplete?: boolean, error?: string}} BuildResult */

/** @param {SourceRow[]} rows @param {string} url @returns {SourceRow|undefined} */
function findSource(rows, url) {
  return rows.find((s) => s.url === url);
}

function kvMock() {
  /** @type {Map<string, any>} */
  const map = new Map();
  const stats = { get: 0, put: 0, delete: 0, list: 0 };
  return {
    map,
    stats,
    /** @param {string} key @param {string} [type] @returns {Promise<any>} */
    async get(key, type) {
      stats.get++;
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

const A_URL = 'https://list.test/a';
const B_URL = 'https://list.test/b';

const LIST_A = [
  '# comment',
  'ads.example.com',
  'sub.ads.example.com',
  'tracker.one.test',
  '@@clean.example.com',
].join('\n');

const LIST_B = [
  'ads.example.com',
  'second.two.test',
].join('\n');

test('BlocklistBuilder: builds union chunks without stack-sensitive spreads', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (/** @type {any} */ input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === A_URL) return new Response(LIST_A, { headers: { etag: '"a"' } });
    if (url === B_URL) return new Response(LIST_B, { headers: { etag: '"b"' } });
    throw new Error('unexpected fetch: ' + url);
  };

  try {
    const kv = kvMock();
    const builder = new BlocklistBuilder({}, { RULES: kv });
    const res = await builder.fetch(new Request('https://bl/build?urls=' + encodeURIComponent(A_URL + ',' + B_URL)));
    assert.equal(res.status, 200);

    const data = /** @type {BuildResult} */ (await res.json());
    assert.equal(data.ok, true);
    assert.equal(data.total, 3);

    const meta = JSON.parse(String(await kv.get('bl:meta')));
    assert.equal(meta.v, data.v);
    assert.equal(meta.total, data.total);

    const metaSources = /** @type {SourceRow[]} */ (meta.sources);
    assert.equal(metaSources.length, 2);

    const a = findSource(metaSources, A_URL);
    const b = findSource(metaSources, B_URL);
    assert.ok(a);
    assert.ok(b);
    assert.equal(a.etag, '"a"');
    assert.deepEqual(a.exItems, ['clean.example.com']);
    assert.equal(b.error, null);

    const chunk = await kv.get('bl:c:' + data.v + ':0');
    assert.ok(typeof chunk === 'string');
    assert.ok(chunk.includes('ads.example.com'));
    assert.ok(chunk.includes('tracker.one.test'));
    assert.ok(chunk.includes('second.two.test'));
    assert.ok(!chunk.includes('sub.ads.example.com'));
  } finally {
    globalThis.fetch = orig;
  }
});

test('BlocklistBuilder: one failed source is reported, successful sources still publish', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (/** @type {any} */ input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === A_URL) return new Response('nope', { status: 500 });
    if (url === B_URL) return new Response(LIST_B);
    throw new Error('unexpected fetch: ' + url);
  };

  try {
    const kv = kvMock();
    const builder = new BlocklistBuilder({}, { RULES: kv });
    const res = await builder.fetch(new Request('https://bl/build?urls=' + encodeURIComponent(A_URL + ',' + B_URL)));
    assert.equal(res.status, 200);

    const data = /** @type {BuildResult} */ (await res.json());
    assert.equal(data.ok, true);
    assert.equal(data.total, 2);

    const sources = data.sources ?? [];
    const a = findSource(sources, A_URL);
    const b = findSource(sources, B_URL);
    assert.ok(a);
    assert.ok(b);
    assert.match(String(a.error), /HTTP 500/);
    assert.equal(b.error, null);
  } finally {
    globalThis.fetch = orig;
  }
});

test('BlocklistBuilder: all sources failing returns 500 and does not publish an empty list', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 500 });

  try {
    const kv = kvMock();
    const builder = new BlocklistBuilder({}, { RULES: kv });
    const res = await builder.fetch(new Request('https://bl/build?urls=' + encodeURIComponent(A_URL)));
    assert.equal(res.status, 500);

    const data = /** @type {BuildResult} */ (await res.json());
    assert.equal(data.ok, false);
    assert.match(String(data.error), /no entries parsed/);
    assert.equal(await kv.get('bl:meta'), null);
  } finally {
    globalThis.fetch = orig;
  }
});

test('BlocklistBuilder: missing urls param is 400', async () => {
  const kv = kvMock();
  const builder = new BlocklistBuilder({}, { RULES: kv });
  const res = await builder.fetch(new Request('https://bl/build'));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'missing urls param');
});

test('BlocklistBuilder: unchanged sources answer from the published meta, writing nothing', async () => {
  const kv = kvMock();
  await kv.put('bl:meta', JSON.stringify({
    v: 7,
    chunkCount: 2,
    total: 3,
    spans: [{ min: 'a.test', max: 'z.test' }],
    loadedAt: 123456,
    sources: [{ url: A_URL, entries: 3, loadedAt: 1, error: null, etag: '"a"', exItems: ['clean.example.com'] }],
  }));
  const settled = { put: kv.stats.put, delete: kv.stats.delete, list: kv.stats.list };

  /** @type {Array<string|undefined>} */
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    void input;
    sent.push(init && init.headers
      ? (/** @type {Record<string, string>} */ (init.headers))['If-None-Match']
      : undefined);
    return new Response(null, { status: 304 });
  };

  try {
    const builder = new BlocklistBuilder({}, { RULES: kv });
    const res = await builder.fetch(new Request('https://bl/build?urls=' + encodeURIComponent(A_URL)));
    assert.equal(res.status, 200);

    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.unchanged, true, 'revalidated, not rebuilt');
    assert.equal(data.v, 7, 'the published version is reused');
    assert.equal(data.total, 3);
    assert.equal(data.loadedAt, 123456);
    assert.deepEqual(data.sources[0].exItems, ['clean.example.com']);
    assert.deepEqual(sent, ['"a"'], 'the stored etag goes back upstream');
    assert.deepEqual(
      { put: kv.stats.put, delete: kv.stats.delete, list: kv.stats.list },
      settled,
      'a revalidated build costs zero KV writes/deletes/lists',
    );
  } finally {
    globalThis.fetch = orig;
  }
});

test('BlocklistBuilder: an oversized merged set is refused between sources, before any write', async () => {
  const perSource = Math.floor(BLOCKLIST_ENTRY_LIMIT / 2) + 1;
  // Dense hosts rows (100 names per line): the ceiling is about ENTRY count,
  // so the fixture spends its time on the million entries the builder has to
  // merge rather than on a million individual lines of text.
  /** @param {string} tag @returns {string} */
  const bigDoc = (tag) => {
    const rows = [];
    for (let i = 0; i < perSource; i += 100) {
      const row = ['0.0.0.0'];
      const last = Math.min(i + 100, perSource);
      for (let j = i; j < last; j++) row.push('d' + j + tag);
      rows.push(row.join(' '));
    }
    return rows.join('\n');
  };

  const orig = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new Response(url.endsWith('/a') ? bigDoc('a') : bigDoc('b'), { headers: { etag: '"x"' } });
  };

  try {
    const kv = kvMock();
    const builder = new BlocklistBuilder({}, { RULES: kv });
    const urls = encodeURIComponent('https://list.test/a,https://list.test/b');
    const res = await builder.fetch(new Request('https://bl/build?urls=' + urls));
    assert.equal(res.status, 500);

    const data = await res.json();
    assert.equal(data.ok, false);
    assert.match(String(data.error), new RegExp('over the ' + BLOCKLIST_ENTRY_LIMIT + '-entry ceiling'));
    assert.equal(await kv.get('bl:meta'), null, 'nothing was published');
    assert.equal(kv.stats.put, 0, 'no chunk write on the refusal path');
  } finally {
    globalThis.fetch = orig;
  }
});
