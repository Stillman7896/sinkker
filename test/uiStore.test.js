// test/uiStore.test.js — dashboard boot behaviour in a node environment:
// boot must not read the log endpoints, and one failing config endpoint must
// degrade its own tab instead of blocking the whole dashboard.
import { test } from 'node:test';
import assert from 'node:assert/strict';

// store.js only touches browser globals when a function runs, so they can be
// stubbed before the module is imported. The import goes through a URL so this
// behavioural test does not pull the browser code into the typecheck program
// (ui is built by vite; tsc only checks what src/test reference).
const g = /** @type {Record<string, any>} */ (globalThis);
g.window = { location: { origin: 'https://worker.test' } };
g.location = { hash: '', replace: () => {} };
g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const store = await import(new URL('../ui/src/store.js', import.meta.url).href);

/** @param {Record<string, number>} [fail] status per path prefix */
function stubFetch(fail = {}) {
  /** @type {string[]} */
  const calls = [];
  globalThis.fetch = async (/** @type {any} */ input) => {
    const u = input instanceof URL ? input : typeof input === 'string' ? new URL(input) : new URL(input.url);
    const path = u.pathname;
    calls.push(path);
    const status = Object.entries(fail).find(([prefix]) => path.startsWith(prefix))?.[1] ?? 200;
    const body = path === '/api/settings'
      ? { settings: {}, upstream: { label: 'Quad9' }, fallback: null, upstreamPresets: [] }
      : path === '/api/blocklists'
        ? { subscriptions: [], total: 0 }
        : {};
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return calls;
}

test('boot reads no log endpoints; a failed config load degrades only its tab', async () => {
  const calls = stubFetch({ '/api/rules': 500 });

  await store.boot();

  assert.equal(store.state.phase, 'ready', 'a dead rules endpoint does not block the dashboard');
  assert.equal(store.state.tabErrors.rules, 'request failed (500)');
  assert.equal(store.state.tabErrors.routes, undefined, 'other loads still succeeded');
  assert.equal(store.state.logs.error, null);
  assert.equal(store.state.statsError, null);
  assert.equal(store.state.stats, null);

  assert.ok(!calls.some((p) => p.startsWith('/api/logs')),
    'logs and stats are read by their own views, never at boot');

  stubFetch(); // rules answers again
  await store.loadConfig(['rules']);
  assert.equal(store.state.tabErrors.rules, undefined, 'retry clears the tab error');
});

test('logs and stats failures stay inside their own view state', async () => {
  stubFetch({ '/api/logs': 503 });
  await assert.rejects(() => store.loadLogs(), 'loadLogs reports the failure to its caller');
  assert.equal(store.state.logs.error, 'request failed (503)');

  stubFetch({ '/api/logs/stats': 503 });
  await assert.rejects(() => store.loadStats(), 'loadStats reports the failure to its caller');
  assert.equal(store.state.statsError, 'request failed (503)');
  assert.equal(store.state.phase, 'ready', 'neither failure touches the session');
});
