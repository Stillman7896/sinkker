// settings.js — Persistent filter settings in Workers KV.
//
// Storage: single JSON blob at key "settings:main" in the same KV namespace
// as the rules. Hot-path reads are zero-I/O: an isolate loads once, caches,
// and only re-reads KV after CACHE_TTL — and even then only when the shared
// `data:version` key moved, so one tiny read per window covers every store.
// Dashboard writes update this isolate immediately, bump `data:version`, and
// the others pick up the change within CACHE_TTL.
//
// Failure handling: a *successful* read of an absent key falls back to
// DEFAULT_SETTINGS (fresh install); a *failed* read keeps the current cache so
// a transient error can't silently reset the user's toggles.

import { DATA_VERSION_KEY, readSharedVersion, noteSharedVersion } from './lists.js';

export const SETTINGS_KEY = 'settings:main';
export const CACHE_TTL_MS = 30_000;

/** Every accepted blockedResponse value, in dashboard order. */
export const BLOCKED_RESPONSE_TYPES = Object.freeze(['nxdomain', 'refused', 'null_ip', 'nodata']);

/** @type {FilterSettings} */
export const DEFAULT_SETTINGS = Object.freeze({
  rebindProtection: true, // block private/internal IPs in answers + internal hostnames
  idnBlock: false,        // block all punycode / non-ASCII labels (homograph defense)
  tldBlock: false,        // block queries whose TLD is in the Blocked-TLD list
  keywordBlock: false,    // block queries containing any Blocked-keyword
  regexBlock: false,      // block queries matching any Blocked-regex pattern
  logPassed: true,        // write allow/none rows to dns_logs; false = blocks only
  cnameUncloaking: false, // block answers whose CNAME chain lands on a known cloaked tracker
  tifProtection: false,   // block names/chains matching the TIF threat filter (DO-built)
  logRetentionDays: 7,    // delete dns_logs rows older than this; 0 = keep forever
  upstreamPreset: '',     // provider id from upstream.js; '' = deploy variable, else built-in default
  upstreamUrl: '',        // DoH URL for the 'custom' provider
  upstreamRelay: '',      // relay URI template for an ODoH provider
  upstreamFailover: true, // retry a fallback DoH server when the primary fails
  upstreamFallbackUrl: '', // custom fallback DoH URL; '' = built-in alternate provider
  minCacheTtl: false, // raise every upstream TTL below 5 min to 300 s (answer + cache)
  blockedResponse: 'nxdomain', // blocked query response type: nxdomain, refused, null_ip, nodata
  // Blocklist subscriptions (see blocklist.js):
  //   null  -> not chosen yet: the single URL from env.BLOCKLIST_URL
  //   []    -> the user deleted every entry: no remote list at all
  //   [..]  -> the list the dashboard maintains
  blocklistUrls: null,
  blocklistPreset: "",
  blocklistNsfw: false,
  blocklistSocial: false,
  blocklistGambling: false,
  blocklistDoh: false,
  blocklistDynDns: false,
  blocklistHoster: false,
  blocklistCustomUrls: [],
});

/** Clamp a candidate retention value; returns 0..3650 or NaN if not a number.
 * @param {unknown} v
 * @returns {number}
 */
export function clampRetention(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return NaN;
  return Math.min(3650, Math.max(0, Math.floor(v)));
}

export class SettingsStore {
  /** @param {KVLike} kv */
  constructor(kv) {
    this.kv = kv;
    this.cache = { ...DEFAULT_SETTINGS };
    this.loaded = false;
    this.cachedAt = 0;
    /** @type {Promise<boolean>|null} */
    this.loading = null;
    /** `data:version` the cached blob belongs to; null = unknown (always re-read) */
    /** @type {string|null} */
    this.version = null;
    // True only while the cache is backed by a *successful* read. `update()`
    // gates on it: merging into a cache that was never read (a cold isolate
    // holds DEFAULT_SETTINGS) would persist those defaults over real settings.
    this.lastOk = false;
  }

  /**
   * Point at a different KV binding and reset to defaults until the next
   * successful load (see rules.js for the rationale).
   */
  /** @param {KVLike} kv */
  bind(kv) {
    this.kv = kv;
    this.cache = { ...DEFAULT_SETTINGS };
    this.loaded = false;
    this.cachedAt = 0;
    this.lastOk = false;
    this.version = null;
    // A load still in flight belongs to the PREVIOUS binding: let it settle on
    // its own (drop the promise reference), refresh() below will start fresh.
    this.loading = null;
  }

  /**
   * Ensure settings are loaded. Cheap no-op while cached (no I/O on the
   * DNS hot path). force=true bypasses the TTL cache.
   * @param {boolean} [force]
   * @returns {Promise<boolean>} true if the cache is backed by a successful
   *   read (now or within the TTL), false if the read failed — callers that
   *   write must treat false as "cache is not trustworthy".
   */
  async refresh(force = false) {
    const now = Date.now();
    // Guard on cachedAt (not `loaded`) so a failed load throttles retries too.
    if (this.cachedAt && !force && now - this.cachedAt < CACHE_TTL_MS) return this.lastOk;

    if (!this.loading) {
      const kv = this.kv; // snapshot: a bind() mid-load must not receive these results
      this.loading = (async () => {
        try {
          // The shared data:version key decides whether the blob needs a read
          // at all: one tiny read per window covers every store on the binding,
          // where an independent settings read doubled that bill on every
          // isolate. A FAILED version read falls through to the blob read —
          // settings must stay loadable even when the shared key is unreadable.
          const version = await readSharedVersion(kv, force);
          if (version !== null && !force && this.version !== null && version === this.version) {
            this.lastOk = true; // cache already belongs to this version
            return true;
          }
          const raw = await kv.get(SETTINGS_KEY, 'text');
          if (this.kv !== kv) return false; // binding changed: a newer refresh owns the cache
          if (raw) {
            let parsed = {};
            try { parsed = JSON.parse(raw); } catch { /* fall back to defaults */ }
            this.cache = { ...DEFAULT_SETTINGS, ...parsed };
          } else {
            // Read succeeded and the key is absent -> genuinely fresh install.
            this.cache = { ...DEFAULT_SETTINGS };
          }
          this.version = version;
          this.loaded = true;
          this.lastOk = true;
          return true;
        } catch {
          // Read FAILED -> keep whatever we already have; only fall back to
          // defaults on a cold start. Otherwise a transient error would
          // silently reset a user's toggles (e.g. turn idnBlock off).
          if (!this.loaded) this.cache = { ...DEFAULT_SETTINGS };
          this.lastOk = false;
          return false;
        } finally {
          if (this.kv === kv) this.cachedAt = Date.now(); // only stamp our own binding
          this.loading = null;
        }
      })();
    }
    return (await this.loading) === true;
  }

  /** Zero-IO sync read (call refresh() first). */
  get() {
    return this.cache;
  }

  /**
   * Persist a partial update; applies immediately in this isolate.
   *
   * The write is a read-modify-write, so it must start from settings that were
   * actually read: the cache of a fresh isolate is DEFAULT_SETTINGS, and every
   * other store in this codebase force-refreshes before saving for the same
   * reason. Without the refresh, saving one field (e.g. an upstream URL) would
   * write defaults over the whole blob and silently reset every other toggle.
   * A failed read aborts the write instead of clobbering the stored settings.
   * @param {Partial<FilterSettings>} patch
   */
  async update(patch) {
    // A write is a read-modify-write, so it insists on a cache backed by a real
    // read: lastOk=false means the cache is either a cold isolate's defaults or
    // stale after a failed read. Retry once, ignoring the failure throttle.
    const trusted = this.lastOk || (await this.refresh(true));
    if (!trusted) throw new Error('settings could not be read');
    const next = { ...this.get(), ...patch };
    await this.kv.put(SETTINGS_KEY, JSON.stringify(next));
    // Bump the shared version like every other store does: without it the
    // version gate in refresh() would never learn that another isolate saved.
    const v = String(Date.now());
    await this.kv.put(DATA_VERSION_KEY, v);
    this.version = v;
    noteSharedVersion(this.kv, v);
    this.cache = next;
    this.cachedAt = Date.now();
    this.loaded = true;
    this.lastOk = true;
  }
}
