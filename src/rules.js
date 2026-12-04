// rules.js — Custom allow/deny rules, persisted in Workers KV as ONE blob.
//
// Storage layout (see lists.js for the rationale):
//   "rules:data"   -> newline-separated "kind<TAB>domain"   (the rules)
//                    a temporary allow carries its deadline too:
//                    "temp<TAB>domain<TAB>expiresAt-ms"
//   "data:version" -> timestamp bumped on any list write     (shared cache key)
//
// Legacy layout (one key per rule, no longer used for reads):
//   "rule:<domain>" -> "allow" | "deny"
// If "rules:data" is missing but legacy keys exist, they are migrated into the
// blob on first load. Legacy keys are left in place (deleting them would burn
// the free plan's 1,000 different-keys/day write quota) — see README for the
// one-time cleanup command.

import { DATA_VERSION_KEY, readSharedVersion, noteSharedVersion } from './lists.js';
import { toAscii } from './idn.js';

export const RULES_KEY = 'rules:data';
export const LEGACY_RULE_PREFIX = 'rule:';
/** Longest temporary allow a caller may ask for: 7 days, in minutes. */
export const MAX_TEMP_MINUTES = 10_080;
const CACHE_TTL_MS = 30_000;

/**
 * One blob line is `kind\tdomain`; a temporary allow adds a third column:
 * `temp\tdomain\t<expiresAt>`. A temp line already past `expiresAt` counts as
 * dropped so the caller can purge it from the blob.
 * @param {string} raw @param {number} [now]
 * @returns {{rules: Map<string, 'allow'|'deny'>, temp: Map<string, number>, dropped: number}}
 */
function parseRules(raw, now = Date.now()) {
  const rules = new Map();
  /** @type {Map<string, number>} domain -> expiresAt (ms since epoch) */
  const temp = new Map();
  let dropped = 0;
  for (const line of raw.split('\n')) {
    const i = line.indexOf('\t');
    if (i === -1) continue;
    const kind = line.slice(0, i);
    const rest = line.slice(i + 1);
    if ((kind === 'allow' || kind === 'deny') && rest) { rules.set(rest, kind); continue; }
    if (kind === 'temp') {
      const j = rest.indexOf('\t');
      const domain = j === -1 ? '' : rest.slice(0, j);
      const expiresAt = j === -1 ? NaN : Number(rest.slice(j + 1));
      if (domain && Number.isFinite(expiresAt) && expiresAt > now) temp.set(domain, expiresAt);
      else dropped++;
    }
  }
  return { rules, temp, dropped };
}

export class RuleStore {
  /** @param {KVLike|null} kv */
  /** @param {KVLike} kv (start null; call bind() once the binding is known) */
  constructor(kv) {
    this.kv = kv;
    /** @type {Map<string, 'allow'|'deny'>} */
    this.rules = new Map(); // domain -> 'allow' | 'deny'
    /** @type {Map<string, number>} temporary allows: domain -> expiresAt (ms) */
    this.temp = new Map();
    /** @type {string|null} */
    this.version = null;
    this.loaded = false;
    this.cachedAt = 0;
  }

  /**
   * Point the store at a different KV binding and drop all in-memory state.
   * A binding change means a *different namespace* — keeping the TTL cache
   * would serve another namespace's rules for up to CACHE_TTL.
   */
  /** @param {KVLike} kv */
  bind(kv) {
    this.kv = kv;
    this.rules = new Map();
    this.temp = new Map();
    this.version = null;
    this.loaded = false;
    this.cachedAt = 0;
  }

  /**
   * Cheap while cached (no I/O). force skips the version check.
   *
   * Failure handling: any KV read error keeps the current in-memory rules and
   * just re-throttles the TTL. We never substitute an empty set for a failed
   * read, and we only commit `this.version` after a *successful* load —
   * otherwise a transient error could be mistaken for "already current" or
   * (worse) trigger a migration that persists an empty blob over real data.
   */
  async refresh(force = false) {
    const now = Date.now();
    // Guard on cachedAt, not `loaded`, so a failed load throttles retries too.
    if (!force && this.cachedAt && now - this.cachedAt < CACHE_TTL_MS) return;

    /** @type {string|null} null = shared version read failed */
    const version = await readSharedVersion(this.kv, force);
    if (version === null) {
      this.cachedAt = Date.now(); // keep stale; retry after TTL
      return;
    }
    if (!force && this.version !== null && version === this.version) {
      this.cachedAt = Date.now();
      return;
    }

    let raw;
    let readOk = false;
    try { raw = await this.kv.get(RULES_KEY, 'text'); readOk = true; } catch { /* stale read: retry after TTL */ }
    if (!readOk) {
      this.cachedAt = Date.now(); // keep stale; retry after TTL
      return;
    }

    let dropped = 0;
    if (raw === null || raw === undefined) {
      // Read succeeded and the key is genuinely absent -> maybe legacy layout.
      const migrated = await this.migrateLegacy();
      if (migrated === null) {
        this.cachedAt = Date.now(); // scan failed; keep stale
        return;
      }
    } else {
      const parsed = parseRules(raw);
      this.rules = parsed.rules;
      this.temp = parsed.temp;
      dropped = parsed.dropped;
    }

    this.version = version; // only after a successful load
    this.loaded = true;
    this.cachedAt = Date.now();

    // Expired temporary allows are already inert (match/list check the clock);
    // this write is what actually throws them away. Converges in one write:
    // the version bump tells every other isolate to re-read a clean blob.
    if (dropped) {
      try { await this.save(); } catch { /* the next successful load retries */ }
    }
  }

  /**
   * One-time import of the old one-key-per-rule layout.
   * @returns {Promise<Map<string, 'allow'|'deny'>|null>} the migrated map, or null if the scan failed
   *   (null tells the caller to keep its current data rather than trust an
   *   empty result).
   */
  async migrateLegacy() {
    const map = new Map();
    let scanOk;
    try {
      let cursor;
      do {
        const page = await this.kv.list({ prefix: LEGACY_RULE_PREFIX, cursor });
        cursor = page.list_complete ? undefined : page.cursor;
        const keys = page.keys.map((k) => k.name);
        for (let i = 0; i < keys.length; i += 20) {
          const batch = keys.slice(i, i + 20);
          const values = await Promise.all(batch.map((k) => this.kv.get(k, 'text')));
          for (let j = 0; j < batch.length; j++) {
            const kind = values[j];
            if (kind === 'allow' || kind === 'deny') {
              map.set(batch[j].slice(LEGACY_RULE_PREFIX.length), kind);
            }
          }
        }
      } while (cursor);
      scanOk = true;
    } catch { /* list scan failed: map is discarded via !scanOk */ }

    // Scan failed -> indistinguishable from "no legacy keys"; don't write.
    if (!scanOk) return null;

    this.rules = map;
    this.temp = new Map();
    // Scan succeeded, so an empty result really means "fresh install".
    // Persist so the scan never runs again.
    try { await this.save(); } catch { /* next refresh retries */ }
    return map;
  }

  /**
   * Returns the winning rule: { kind, at } where `at` is the rule that matched
   * (may be a parent of `domain`). Allow wins across all parent levels;
   * otherwise the most specific deny wins.
   */
  /** @param {string} domain @returns {{kind:'allow'|'deny', at:string}|null} */
  match(domain) {
    const map = this.rules;
    if (map.size === 0 && this.temp.size === 0) return null;

    let d = domain;
    if (d.charCodeAt(d.length - 1) === 46) d = d.slice(0, -1);
    const now = Date.now();
    /** A live temporary allow wins outright; one past its deadline is gone. */
    const live = (/** @type {string} */ name) => {
      const exp = this.temp.get(name);
      return exp !== undefined && exp > now;
    };

    /** @type {{kind:'allow'|'deny', at:string}|null} */
    let denyHit = null;
    for (;;) {
      if (live(d)) return { kind: 'allow', at: d };
      const hit = map.get(d);
      if (hit === 'allow') return { kind: 'allow', at: d };
      if (hit === 'deny' && denyHit === null) denyHit = { kind: 'deny', at: d };

      const dot = d.indexOf('.');
      if (dot === -1) break;
      d = d.slice(dot + 1);
      if (d.indexOf('.') === -1) {
        if (live(d)) return { kind: 'allow', at: d };
        const last = map.get(d);
        if (last === 'allow') return { kind: 'allow', at: d };
        if (last === 'deny' && denyHit === null) denyHit = { kind: 'deny', at: d };
        break;
      }
    }

    return denyHit;
  }

  /** @param {string} domain @returns {'allow'|'deny'|null} */
  lookup(domain) {
    const m = this.match(domain);
    return m ? m.kind : null;
  }

  /** @param {string} domain @param {'allow'|'deny'} kind */
  async put(domain, kind) {
    const d = normalizeDomain(domain);
    if (!d) throw new Error('invalid domain');
    if (kind !== 'allow' && kind !== 'deny') throw new Error('invalid kind');

    await this.refresh(true);
    this.rules.set(d, kind);
    await this.save();
  }

  /**
   * A temporary allow: wins exactly like an allow rule (subdomain walk and all)
   * until `expiresAt`, then stops matching on its own — no write at expiry, the
   * blob line is purged by the next load or save that touches it.
   * @param {string} domain @param {number} minutes 1..MAX_TEMP_MINUTES
   * @returns {Promise<{domain: string, expiresAt: number}>}
   */
  async putTemp(domain, minutes) {
    const d = normalizeDomain(domain);
    if (!d) throw new Error('invalid domain');
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_TEMP_MINUTES) throw new Error('invalid minutes');
    await this.refresh(true);
    const expiresAt = Date.now() + minutes * 60_000;
    this.temp.set(d, expiresAt);
    await this.save();
    return { domain: d, expiresAt };
  }

  /**
   * Bulk add in ONE read + ONE write (instead of N of each).
   * @param {Array<{domain?: unknown, kind?: unknown}>} entries
   * @returns {Promise<number>} count actually applied
   */
  async putBulk(entries) {
    await this.refresh(true);
    let n = 0;
    for (const e of entries) {
      const d = normalizeDomain(e.domain);
      if (!d || (e.kind !== 'allow' && e.kind !== 'deny')) continue;
      if (this.rules.get(d) !== e.kind) n++;
      this.rules.set(d, e.kind);
    }
    if (n) await this.save();
    return n;
  }

  /**
   * Swap the entire rule map for `entries` in ONE read + ONE save.
   * Used by config import in replace mode.
   * @param {Array<{domain?: unknown, kind?: unknown}>} entries
   * @returns {Promise<number>} total rules kept after the swap
   */
  async replaceAll(entries) {
    const map = new Map();
    for (const e of entries) {
      const d = normalizeDomain(e.domain);
      if (!d || (e.kind !== 'allow' && e.kind !== 'deny')) continue;
      map.set(d, e.kind);
    }
    await this.refresh(true);
    this.rules = map;
    this.temp = new Map(); // a full replace owns every custom rule, temp ones too
    await this.save();
    return map.size;
  }

  /** @param {string} domain @returns {Promise<boolean>} */
  async delete(domain) {
    const d = normalizeDomain(domain);
    if (!d) return false;
    await this.refresh(true);
    const gone = this.rules.delete(d);
    const goneTemp = this.temp.delete(d);
    if (!gone && !goneTemp) return false;
    await this.save();
    return true;
  }

  /** @returns {Promise<Array<{domain:string, kind:'allow'|'deny'}>>} */
  async list() {
    const out = [];
    for (const [domain, kind] of this.rules) out.push({ domain, kind });
    out.sort((a, b) => a.domain.localeCompare(b.domain));
    return out;
  }

  /**
   * Live temporary allows, sorted like list(). One past its deadline stops
   * existing here (and in match) at that moment; the blob line follows on the
   * next load-with-purge or any write.
   * @returns {Promise<Array<{domain:string, kind:'allow', expiresAt:number}>>}
   */
  async listTemporary() {
    const now = Date.now();
    /** @type {Array<{domain:string, kind:'allow', expiresAt:number}>} */
    const out = [];
    for (const [domain, expiresAt] of this.temp) {
      if (expiresAt > now) out.push({ domain, kind: 'allow', expiresAt });
    }
    out.sort((a, b) => a.domain.localeCompare(b.domain));
    return out;
  }

  async save() {
    const lines = [];
    const now = Date.now();
    for (const [domain, kind] of this.rules) lines.push(kind + '\t' + domain);
    for (const [domain, expiresAt] of this.temp) {
      if (expiresAt <= now) { this.temp.delete(domain); continue; } // purge with the write
      lines.push('temp\t' + domain + '\t' + expiresAt);
    }
    await this.kv.put(RULES_KEY, lines.join('\n'));
    const v = String(Date.now());
    await this.kv.put(DATA_VERSION_KEY, v);
    this.version = v;
    noteSharedVersion(this.kv, v);
    this.cachedAt = Date.now();
  }
}

/** @param {unknown} raw @returns {string} */
export function normalizeDomain(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  // URL's parser silently deletes tabs and newlines — drop them first so an
  // internationalized input cannot be rewritten into a different name.
  if (/[\t\n\r]/.test(s)) return '';

  s = s.replace(/^[a-z]+:\/\//, '');
  const slash = s.indexOf('/');
  if (slash !== -1) s = s.slice(0, slash);

  const colon = s.lastIndexOf(':');
  if (colon !== -1 && /^\d+$/.test(s.slice(colon + 1))) s = s.slice(0, colon);

  if (s.startsWith('*.')) s = s.slice(2);
  else if (s.startsWith('.')) s = s.slice(1);

  // IDN input ("bücher.de", "例子.中国") becomes the A-label the resolver
  // would see on the wire. Only non-ASCII takes this path: URL's parser also
  // repairs things (stray tabs, embedded spaces) that the ASCII rules below
  // must keep rejecting.
  if (/[^\p{ASCII}]/u.test(s)) {
    s = toAscii(s);
    if (!s) return '';
  }

  if (s.endsWith('.')) s = s.slice(0, -1);

  if (s.length < 3 || s.length > 253) return '';
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s)) {
    return '';
  }
  return s;
}
