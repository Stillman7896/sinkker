// test/stores.test.js — KV blob stores: rules, lists, settings.
// Covers the read-modify-write model, version caching, legacy migration,
// and the "never persist an empty blob over real data" failure guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RuleStore, normalizeDomain } from '../src/rules.js';
import { TextSetStore, normalizeTld, normalizeKeyword, normalizeRegex, DATA_VERSION_KEY, noteSharedVersion } from '../src/lists.js';
import { RegexEngine } from '../src/filters.js';
import { SettingsStore, DEFAULT_SETTINGS, clampRetention } from '../src/settings.js';
import { FakeKV } from './helpers.js';

const RULES_KEY = 'rules:data';

// RuleStore

test('RuleStore: put/list/delete round-trip through one blob', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  await rs.put('example.com', 'deny');
  await rs.put('ok.example.org', 'allow');

  assert.deepEqual(await rs.list(), [
    { domain: 'example.com', kind: 'deny' },
    { domain: 'ok.example.org', kind: 'allow' },
  ]);
  assert.equal(kv.data.get(RULES_KEY), 'deny\texample.com\nallow\tok.example.org');
  assert.ok(kv.data.get(DATA_VERSION_KEY), 'version bumped');
  assert.equal(kv.stats.puts, 6, '3 saves x (1 blob + 1 version): migrate, put x2');

  assert.equal(await rs.delete('example.com'), true);
  assert.equal(await rs.delete('missing.test'), false);
  assert.deepEqual(await rs.list(), [{ domain: 'ok.example.org', kind: 'allow' }]);
});

test('RuleStore: match walks parents; allow wins over specific deny', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  await rs.put('example.com', 'allow');
  await rs.put('ads.example.com', 'deny');

  assert.deepEqual(rs.match('a.b.example.com'), { kind: 'allow', at: 'example.com' });
  assert.deepEqual(rs.match('ads.example.com'), { kind: 'allow', at: 'example.com' },
    'allow at parent beats deny at exact name');
  assert.deepEqual(rs.match('other.test'), null);
  assert.equal(rs.lookup('www.example.com'), 'allow');
  // trailing dot tolerated
  assert.deepEqual(rs.match('example.com.'), { kind: 'allow', at: 'example.com' });
});

test('RuleStore: a temporary allow wins while it runs and carries its deadline', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  await rs.put('ads.example.com', 'deny');
  const before = Date.now();
  const { domain, expiresAt } = await rs.putTemp('ads.example.com', 15);
  assert.equal(domain, 'ads.example.com');
  assert.ok(expiresAt >= before + 15 * 60_000 && expiresAt <= Date.now() + 15 * 60_000, 'deadline = now + 15 min');

  assert.deepEqual(rs.match('ads.example.com'), { kind: 'allow', at: 'ads.example.com' },
    'temporary allow outranks the permanent deny');
  assert.deepEqual(rs.match('sub.ads.example.com'), { kind: 'allow', at: 'ads.example.com' },
    'the subdomain walk applies to temporary allows too');
  assert.equal(rs.lookup('other.test'), null);

  assert.ok(String(kv.data.get(RULES_KEY)).split('\n').includes(`temp\tads.example.com\t${expiresAt}`),
    'one blob, third column');
  assert.deepEqual(await rs.list(), [{ domain: 'ads.example.com', kind: 'deny' }],
    'list() stays clean — backups keep no ephemeral rules');
  assert.deepEqual(await rs.listTemporary(), [{ domain: 'ads.example.com', kind: 'allow', expiresAt }]);
});

test('RuleStore: putTemp validates its inputs', async () => {
  const rs = new RuleStore(new FakeKV());
  await assert.rejects(() => rs.putTemp('nodots', 15), /domain/);
  for (const minutes of [0, -5, 2.5, 10081]) {
    await assert.rejects(() => rs.putTemp('ok.example.com', minutes), /minutes/);
  }
  await assert.rejects(() => rs.putTemp('ok.example.com', /** @type {any} */ ('15')), /minutes/);
});

test('RuleStore: an expired temporary allow never matches and is purged on the next load', async () => {
  const kv = new FakeKV({
    'rules:data': `allow\tkeep.example.org\ntemp\tgone.example.org\t${Date.now() - 1}\ntemp\tsoon.example.org\t${Date.now() + 60_000}`,
  });
  const rs = new RuleStore(kv);
  await rs.refresh(true);

  assert.equal(rs.match('gone.example.org'), null, 'past its deadline: no verdict');
  assert.deepEqual(rs.match('keep.example.org'), { kind: 'allow', at: 'keep.example.org' },
    'permanent rules are untouched by the purge');
  assert.deepEqual((await rs.listTemporary()).map((r) => r.domain), ['soon.example.org']);

  const stored = kv.data.get(RULES_KEY) || '';
  assert.ok(!stored.includes('gone.example.org'), 'the load rewrote the blob without it');
  assert.ok(stored.includes('temp\tsoon.example.org\t'), 'the live one survived the purge');
});

test('RuleStore: a temporary allow dies at the deadline without any reload', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  const { domain, expiresAt } = await rs.putTemp('flip.example.net', 15);
  assert.equal(rs.lookup('flip.example.net'), 'allow');

  rs.temp.set(domain, Date.now() - 1); // the clock passes the deadline
  assert.equal(rs.match('flip.example.net'), null, 'match checks the clock, not a stale map');
  assert.deepEqual(await rs.listTemporary(), [], 'and it is gone from the listing too');
  assert.ok(expiresAt > Date.now(), 'it was live a moment ago');
});

test('RuleStore: delete removes a temporary allow; a full replace drops them all', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  await rs.putTemp('a.example.com', 15);
  await rs.putTemp('b.example.com', 30);

  assert.equal(await rs.delete('a.example.com'), true, 'temporary rows delete like any other');
  assert.equal(await rs.delete('never.example.com'), false);
  assert.deepEqual((await rs.listTemporary()).map((r) => r.domain), ['b.example.com']);

  await rs.replaceAll([{ domain: 'c.example.com', kind: 'deny' }]);
  assert.deepEqual(await rs.listTemporary(), [], 'a replace owns every custom rule, temp ones too');
  assert.ok(!String(kv.data.get(RULES_KEY)).includes('temp\t'), 'no temporary line left in the blob');
  assert.deepEqual(await rs.list(), [{ domain: 'c.example.com', kind: 'deny' }]);
});

test('RuleStore: putBulk applies a whole batch in 1 read + 2 writes', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  const entries = [
    { domain: 'a.com', kind: 'deny' },
    { domain: 'b.com', kind: 'deny' },
    { domain: '!!!bad!!!', kind: 'deny' },
    { domain: 'c.com', kind: 'wrong' },
  ];
  const added = await rs.putBulk(entries);
  assert.equal(added, 2, 'invalid entries skipped');
  assert.equal(kv.stats.gets, 2, 'version + blob');
  assert.equal(kv.stats.puts, 4, 'initial empty migration + one batch save (ea. blob+version)');
  assert.deepEqual(await rs.list(), [
    { domain: 'a.com', kind: 'deny' },
    { domain: 'b.com', kind: 'deny' },
  ]);

  // re-adding identical content is a no-op (0 changed -> 0 writes)
  const before = kv.stats.puts;
  const again = await rs.putBulk([{ domain: 'a.com', kind: 'deny' }]);
  assert.equal(again, 0);
  assert.equal(kv.stats.puts, before, 'no write when nothing changed');
});

test('RuleStore: version cache avoids blob re-reads on warm refreshes', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  await rs.put('x.com', 'deny');

  // TTL still fresh -> zero I/O
  const before = kv.stats.gets;
  await rs.refresh();
  assert.equal(kv.stats.gets, before, 'fresh TTL -> no KV reads at all');

  // store TTL expired, but the shared version window is still fresh -> no I/O
  rs.cachedAt = 0;
  await rs.refresh();
  assert.equal(kv.stats.gets, before, 'shared version window covers every store');

  // another isolate writes -> force bypasses the window, blob re-read
  rs.cachedAt = 0;
  kv.data.set(RULES_KEY, 'allow\ty.com');
  kv.data.set(DATA_VERSION_KEY, '999');
  await rs.refresh(true);
  assert.deepEqual(await rs.list(), [{ domain: 'y.com', kind: 'allow' }]);
});

test('shared version: parallel stores share one KV version read per window', async () => {
  const kv = new FakeKV({ 'rules:data': 'deny\ta.com', 'tlds:data': 'zip', 'data:version': '7' });
  const rs = new RuleStore(kv);
  const ts = new TextSetStore(kv, 'tlds:data');

  // concurrent refreshes must de-duplicate: 1 version read + 2 blob reads
  await Promise.all([rs.refresh(), ts.refresh()]);
  assert.equal(kv.stats.gets, 3, 'one shared version read instead of one per store');
  assert.deepEqual(await rs.list(), [{ domain: 'a.com', kind: 'deny' }]);
  assert.deepEqual(ts.list(), ['zip']);

  // both stores expire together — the shared window still covers them
  rs.cachedAt = 0;
  ts.cachedAt = 0;
  await Promise.all([rs.refresh(), ts.refresh()]);
  assert.equal(kv.stats.gets, 3, 'shared window fresh -> zero extra reads');

  // a write on either store publishes the version to the whole binding
  await ts.add('mov');
  assert.equal(kv.data.get('data:version'), ts.version, 'noteSharedVersion makes it visible');
});

test('RuleStore: KV read failure keeps stale rules, never an empty set', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  await rs.put('keep.com', 'deny');

  kv.fail.get = true;
  await rs.refresh(true); // force — still fails, must keep data
  assert.deepEqual(await rs.list(), [{ domain: 'keep.com', kind: 'deny' }],
    'stale data survives a failed read');

  kv.fail.get = false;
  await rs.refresh(true);
  assert.deepEqual(await rs.list(), [{ domain: 'keep.com', kind: 'deny' }]);
});

test('RuleStore: legacy one-key layout migrates into the blob', async () => {
  const kv = new FakeKV({
    'rule:old1.com': 'deny',
    'rule:old2.com': 'allow',
    'rule:garbage': 'maybe',   // ignored
    'unrelated:key': 'x',      // ignored
  });
  const rs = new RuleStore(kv);
  await rs.refresh(true);
  assert.deepEqual(await rs.list(), [
    { domain: 'old1.com', kind: 'deny' },
    { domain: 'old2.com', kind: 'allow' },
  ]);
  assert.ok(kv.data.get(RULES_KEY), 'blob persisted after migration');
  assert.ok(kv.data.get('rule:old1.com'), 'legacy keys left in place');
});

test('RuleStore: failed legacy scan does not overwrite with empty blob', async () => {
  const kv = new FakeKV();
  kv.fail.list = true;
  const rs = new RuleStore(kv);
  await rs.refresh(true); // blob missing + list fails -> keep empty, write nothing
  assert.equal(kv.data.get(RULES_KEY), undefined, 'no blob written on failed scan');

  kv.fail.list = false;
  await rs.refresh(true);
  assert.equal(kv.data.get(RULES_KEY), '', 'clean install writes empty blob once');
});

// normalizeDomain

test('normalizeDomain: schemes, wildcards, ports, trailing dots, junk', () => {
  assert.equal(normalizeDomain('HTTPS://Sub.Example.COM/path?q=1'), 'sub.example.com');
  assert.equal(normalizeDomain('*.ads.example.com'), 'ads.example.com');
  assert.equal(normalizeDomain('.example.com'), 'example.com');
  assert.equal(normalizeDomain('example.com.'), 'example.com');
  assert.equal(normalizeDomain('example.com:8443'), 'example.com');
  assert.equal(normalizeDomain('a-b.co'), 'a-b.co');
  assert.equal(normalizeDomain('nodot'), '', 'must contain a dot');
  assert.equal(normalizeDomain('-bad.com'), '', 'label cannot start with dash');
  assert.equal(normalizeDomain('a..b.com'), '');
  assert.equal(normalizeDomain(''), '');
  assert.equal(normalizeDomain(42), '');
  assert.equal(normalizeDomain('x'.repeat(300) + '.com'), '');
});

test('normalizeDomain: internationalized names -> A-labels', () => {
  assert.equal(normalizeDomain('Bücher.DE'), 'xn--bcher-kva.de');
  assert.equal(normalizeDomain('https://例子.中国/路径?x=1'), 'xn--fsqu00a.xn--fiqs8s');
  assert.equal(normalizeDomain('*.вася.рф'), 'xn--80ad0c0c.xn--p1ai', 'wildcard stripped first');
  assert.equal(normalizeDomain('日本語.jp。'), 'xn--wgv71a119e.jp', 'U+3002 maps to a dot');
  assert.equal(normalizeDomain('xn--bcher-kva.de'), 'xn--bcher-kva.de', 'already ASCII');
  assert.equal(normalizeDomain('example.com.'), 'example.com');
  assert.equal(normalizeDomain('аа'), '', 'no dot after conversion');
  assert.equal(normalizeDomain('bad\ttab\u0000null'), '', 'control chars never pass');
  assert.equal(normalizeDomain('a b.com'), '', 'space still rejected for ASCII input');
});

// TextSetStore

test('TextSetStore: TLD normalization + add/remove', async () => {
  const kv = new FakeKV();
  const ts = new TextSetStore(kv, 'tlds:data');
  assert.equal(await ts.add('ZIP'), true, 'normalized to lowercase');
  assert.equal(await ts.add('.zip'), false, 'duplicate after normalization');
  assert.equal(await ts.add('com'), true);
  assert.deepEqual(ts.list(), ['com', 'zip']);
  assert.equal(await ts.remove('zip.'), true, 'trailing dot stripped');
  assert.equal(await ts.remove('nope'), false);
  assert.deepEqual(ts.list(), ['com']);
  assert.equal(kv.stats.puts, 6, '3 changed ops x (blob + version)');
});

test('normalizeTld / normalizeKeyword validation', () => {
  assert.equal(normalizeTld('.xyz'), 'xyz');
  assert.equal(normalizeTld('co.uk'), '', 'single label only');
  assert.equal(normalizeTld('a'), '', 'too short');
  assert.equal(normalizeTld('ok-9'), 'ok-9');
  assert.equal(normalizeKeyword('doubleclick'), 'doubleclick');
  assert.equal(normalizeKeyword('ab-cd.ef'), 'ab-cd.ef');
  assert.equal(normalizeKeyword('ads'), '', 'min 4 characters');
  assert.equal(normalizeKeyword(' ads '), '', 'no trimming');
  assert.equal(normalizeKeyword('.ads'), '.ads', 'kept verbatim — no dot stripping');
  assert.equal(normalizeKeyword('-ads'), '-ads', 'kept verbatim — no dash stripping');
  assert.equal(normalizeKeyword('*.ads'), '', 'no wildcard whitelist');
  assert.equal(normalizeKeyword('Double.ads'), '', 'lowercase only: uppercase never matches a query name');
  assert.equal(normalizeKeyword('bad_keyword!'), '');
  assert.equal(normalizeKeyword(''), '');
  assert.equal(normalizeKeyword(null), '');
  assert.equal(normalizeKeyword('x'.repeat(64)), 'x'.repeat(64));
  assert.equal(normalizeKeyword('x'.repeat(65)), '');
});

test('TextSetStore: keyword validator stores entries verbatim', async () => {
  const kv = new FakeKV();
  const ks = new TextSetStore(kv, 'keywords:data', normalizeKeyword);
  await assert.rejects(ks.add('ads'), /invalid entry/, 'below the 4-char minimum');
  await assert.rejects(ks.add(' Double '), /invalid entry/, 'no trimming/casing');
  assert.equal(await ks.add('-ads.x'), true);
  assert.equal(await ks.add('-ads.x'), false);
  assert.deepEqual(ks.list(), ['-ads.x']);
  assert.equal(kv.data.get('keywords:data'), '-ads.x', 'blob holds the entry unsanitized');
});

test('TextSetStore: version cache + failure keeps stale set', async () => {
  const kv = new FakeKV({ 'k:data': 'one\ntwo' });
  const ts = new TextSetStore(kv, 'k:data');
  await ts.refresh(true);
  assert.deepEqual(ts.list(), ['one', 'two']);

  const gets = kv.stats.gets;
  ts.cachedAt = 0; // simulate TTL expiry
  await ts.refresh();
  assert.equal(kv.stats.gets, gets, 'shared version window fresh -> zero KV reads');
  assert.deepEqual(ts.list(), ['one', 'two'], 'blob untouched on version match');

  kv.fail.get = true;
  await ts.refresh(true);
  assert.deepEqual(ts.list(), ['one', 'two'], 'stale set survives failed read');
});

test('normalizeRegex validation: bounds, whitespace, compile check', () => {
  assert.equal(normalizeRegex('^ads\\.'), '^ads\\.', 'stored verbatim after trim');
  assert.equal(normalizeRegex('  ^ads\\.  '), '^ads\\.', 'outer whitespace trimmed');
  assert.equal(normalizeRegex('abc'), '', 'min 4 characters');
  assert.equal(normalizeRegex('^a b$'), '', 'no whitespace (hot-path cost, blob safety)');
  assert.equal(normalizeRegex('(unclosed'), '', 'must compile');
  assert.equal(normalizeRegex('a'.repeat(129)), '', 'max 128 characters');
  assert.equal(normalizeRegex('a'.repeat(128)), 'a'.repeat(128), '128 characters is allowed');
  assert.equal(normalizeRegex(''), '');
  assert.equal(normalizeRegex(42), '');
});

test('normalizeRegex: catastrophic-backtracking shapes rejected, common patterns kept', () => {
  assert.equal(normalizeRegex('(a+)+$'), '', 'nested quantifier rejected');
  assert.equal(normalizeRegex('(\\w+\\.)+$'), '', 'quantified group with inner quantifier rejected');
  assert.equal(normalizeRegex('(a|aa)+$'), '', 'unbounded quantifier over alternation rejected');
  assert.equal(normalizeRegex('((a+)+b)+c'), '', 'deep nesting caught by recursion');
  assert.equal(normalizeRegex('(^|\\.)ads?\\.'), '(^|\\.)ads?\\.', 'common sinkhole pattern kept');
  assert.equal(normalizeRegex('(www)?\\.example\\.com$'), '(www)?\\.example\\.com$', 'plain optional group kept');
  assert.equal(normalizeRegex('(^|\\.)(ads|tracker)\\.'), '(^|\\.)(ads|tracker)\\.', 'alternation without outer quantifier kept');
  assert.equal(normalizeRegex('[*+]+'), '[*+]+', 'quantified char class kept');
  assert.equal(normalizeRegex('\\(a\\+\\)+'), '\\(a\\+\\)+', 'escaped parens are literals');
});

test('RegexEngine: compile cache keyed on set identity, bad pattern does not shift pairing', async () => {
  const kv = new FakeKV({ 'regex:data': '^ads\\.\n(tracker\\.net$' });
  const store = new TextSetStore(kv, 'regex:data', normalizeRegex);
  await store.refresh(true);
  // inject an uncompilable pattern directly: the engine must skip it without
  // reporting the wrong pattern for later matches
  store.set.add('(never-compiles');
  store.set.add('^a\\.[a-z]+\\.xyz$');

  const eng = new RegexEngine(store);
  assert.equal(eng.test('ads.foo.com'), '^ads\\.', 'first pattern');
  assert.equal(eng.test('tracker.net'), null, 'invalid pattern is skipped, not thrown');
  assert.equal(eng.test('a.b.xyz'), '^a\\.[a-z]+\\.xyz$', 'later pattern still pairs correctly');
  const cached = eng.regexes;
  assert.equal(eng.test('nothing.here'), null);
  assert.equal(eng.regexes, cached, 'no recompile while the backing set is unchanged');

  store.set = new Set(['^new\\..*\\.io$']);
  assert.equal(eng.test('new.x.io'), '^new\\..*\\.io$', 'set swap recompiles');
  assert.equal(eng.test('ads.foo.com'), null, 'dropped patterns no longer match');
});

// SettingsStore

test('SettingsStore: defaults, JSON load, partial update', async () => {
  const kv = new FakeKV();
  const ss = new SettingsStore(kv);
  await ss.refresh(true);
  assert.deepEqual(ss.get(), { ...DEFAULT_SETTINGS });

  await ss.update({ idnBlock: true });
  assert.equal(ss.get().idnBlock, true);
  const raw = JSON.parse(kv.data.get('settings:main') ?? '');
  assert.equal(raw.idnBlock, true);
  assert.equal(raw.rebindProtection, true, 'unrelated keys preserved');

  // fresh isolate reads it back
  const ss2 = new SettingsStore(kv);
  await ss2.refresh(true);
  assert.equal(ss2.get().idnBlock, true);
  assert.equal(ss2.get().logRetentionDays, 7, 'default fills missing key');
});

test('SettingsStore: cold read failure -> defaults; warm failure -> keep current', async () => {
  const kv = new FakeKV();
  kv.fail.get = true;
  const cold = new SettingsStore(kv);
  await cold.refresh(true);
  assert.deepEqual(cold.get(), { ...DEFAULT_SETTINGS }, 'cold start falls back to defaults');

  kv.fail.get = false;
  await cold.update({ idnBlock: true });
  kv.fail.get = true;
  await cold.refresh(true);
  assert.equal(cold.get().idnBlock, true, 'transient error must not reset toggles');
});

test('SettingsStore: update() reads first, so a cold cache never overwrites', async () => {
  const kv = new FakeKV({ 'settings:main': JSON.stringify({ idnBlock: true, logRetentionDays: 7 }) });
  const ss = new SettingsStore(kv); // cold: nothing loaded yet
  await ss.update({ logPassed: false });

  const blob = JSON.parse(kv.data.get('settings:main') ?? '{}');
  assert.equal(blob.idnBlock, true, 'untouched toggle survives');
  assert.equal(blob.logRetentionDays, 7, 'untouched value survives');
  assert.equal(blob.logPassed, false, 'patched value written');

  // A failed read must abort the write instead of persisting defaults.
  const kv2 = new FakeKV({ 'settings:main': JSON.stringify({ idnBlock: true }) });
  const cold = new SettingsStore(kv2);
  kv2.fail.get = true;
  assert.equal(await cold.refresh(true), false, 'failed read reports an untrusted cache');
  await assert.rejects(() => cold.update({ idnBlock: false }), /could not be read/);
  assert.equal(kv2.stats.puts, 0, 'no write at all');
  assert.equal(JSON.parse(kv2.data.get('settings:main') ?? '{}').idnBlock, true);
});

test('SettingsStore: the blob is read only when data:version moves', async () => {
  const kv = new FakeKV({
    'settings:main': JSON.stringify({ idnBlock: true }),
    'data:version': '1',
  });
  /** @type {string[]} */ const reads = [];
  const realGet = kv.get.bind(kv);
  kv.get = /** @param {string} k @param {'text'|'json'} [t] */ async (k, t) => { reads.push(k); return realGet(k, t); };
  const blobReads = () => reads.filter((k) => k === 'settings:main').length;

  const ss = new SettingsStore(kv);
  assert.equal(await ss.refresh(), true);
  assert.equal(ss.get().idnBlock, true);
  assert.equal(blobReads(), 1);

  // Window expired, nothing written: the shared version answer is enough and
  // the settings blob is left alone (this is the per-isolate read saving).
  ss.cachedAt = 0;
  assert.equal(await ss.refresh(), true);
  assert.equal(blobReads(), 1, 'no blob read while data:version stands still');

  // A save bumps the shared version like every other store.
  const versionBefore = kv.data.get('data:version');
  await ss.update({ idnBlock: false });
  assert.notEqual(kv.data.get('data:version'), versionBefore, 'update() bumps data:version');

  // Another isolate wrote the blob + version: this one picks it up next window
  // (noteSharedVersion is what its version cache would hold after the read).
  await kv.put('settings:main', JSON.stringify({ idnBlock: false, logPassed: false }));
  await kv.put('data:version', '999');
  noteSharedVersion(kv, '999');
  ss.cachedAt = 0;
  assert.equal(await ss.refresh(), true);
  assert.equal(blobReads(), 2, 'a moved version reloads the blob');
  assert.equal(ss.get().idnBlock, false);
  assert.equal(ss.get().logPassed, false);
});

test('clampRetention: bounds and type checks', () => {
  assert.equal(clampRetention(0), 0);
  assert.equal(clampRetention(30), 30);
  assert.equal(clampRetention(-5), 0);
  assert.equal(clampRetention(99999), 3650);
  assert.equal(clampRetention(12.7), 12);
  assert.ok(Number.isNaN(clampRetention('30')));
  assert.ok(Number.isNaN(clampRetention(NaN)));
});

// bulk import primitives

test('TextSetStore: addMany merges in one save; replaceAll swaps wholesale', async () => {
  const kv = new FakeKV();
  const ts = new TextSetStore(kv, 'tlds:data');
  await ts.add('zip');
  const putsBefore = kv.stats.puts;

  const r1 = await ts.addMany(['mov', 'ZIP', '.top', 'no!tld', ''], normalizeTld);
  assert.deepEqual(r1, { applied: 2, skipped: 2 }, 'mov+top applied; blank+invalid skipped; zip dedup');
  assert.ok(!ts.list().includes('no!tld'));
  assert.equal(kv.stats.puts, putsBefore + 2, 'exactly one save = blob + version');
  assert.deepEqual(ts.list().sort(), ['mov', 'top', 'zip']);

  const r2 = await ts.replaceAll(['io', 'bogus.tld!'], normalizeTld);
  assert.deepEqual(r2, { applied: 1, skipped: 1 });
  assert.deepEqual(ts.list(), ['io']);
  assert.equal(await ts.addMany([]).then((r) => r.applied), 0, 'empty input -> no write');
});

test('RuleStore: replaceAll swaps the whole map in one save', async () => {
  const kv = new FakeKV();
  const rs = new RuleStore(kv);
  await rs.put('old.com', 'deny');
  const putsBefore = kv.stats.puts;

  const n = await rs.replaceAll([
    { domain: 'a.com', kind: 'allow' },
    { domain: 'NO.dots..', kind: 'deny' },   // invalid -> dropped
    { kind: 'deny' },                         // no domain -> dropped
  ]);
  assert.equal(n, 1);
  assert.deepEqual(await rs.list(), [{ domain: 'a.com', kind: 'allow' }]);
  assert.equal(kv.stats.puts, putsBefore + 2, 'one save = blob + version');
});
