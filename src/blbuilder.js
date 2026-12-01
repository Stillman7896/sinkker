// src/blbuilder.js - Durable Object build farm for blocklist subscriptions.
//
// This runs fetch/parse/chunk work off the DNS hot path. Never use
// array.push(...hugeArray): spreading 100k+ entries overflows the call stack.
//
// MEMORY BUDGET (128 MB isolate): the documents are fetched ONE AT A TIME and
// every source is merged into a plain array of shared string references, then
// dropped — only the union survives until the chunker takes over, and the
// chunker puts one chunk at a time instead of holding the whole blob. That is
// what lets a build of ~1M merged entries finish instead of dying on the
// isolate's memory limit; BLOCKLIST_ENTRY_LIMIT is the ceiling guarding it.
//
// WRITE BUDGET (1 000 KV writes/day on the free plan): a rebuild rewrites every
// chunk key, so an unchanged list must not rebuild. Each source is fetched
// conditionally (If-None-Match from the published meta) and an all-304 build
// answers from the existing meta without writing to KV at all.

import { pipeRebuild } from './blobpipe.js';
import {
  parseBlocklist,
  collapseSuffixes,
  MAX_SOURCE_ENTRIES,
  MAX_SOURCE_BYTES,
  BLOCKLIST_ENTRY_LIMIT,
} from './blocklist.js';

/** Append an iterable into a target array without push(...hugeArray). */
/** @param {string[]} target @param {Iterable<string>} source */
function pushAll(target, source) {
  for (const value of source) target.push(value);
}

/**
 * Fetch and parse ONE subscription. The Response, its body and the parse set
 * all live in this frame, so returning releases them before the next
 * document is fetched — the only thing that survives is the collapsed set
 * the caller merges (its strings share the document's backing store).
 *
 * @param {string} url
 * @param {Record<string, string>|undefined} headers `If-None-Match` when the
 *   published meta already has an etag for this URL.
 * @returns {Promise<{notModified: boolean, domains?: Set<string>, exceptions?: Set<string>, etag?: string|null}>}
 */
async function readSource(url, headers) {
  const res = await fetch(url, { headers, cf: { cacheTtl: 21600 } });
  if (res.status === 304) return { notModified: true };
  if (!res.ok) throw new Error('HTTP ' + res.status);

  const text = await res.text();
  if (text.length > MAX_SOURCE_BYTES) {
    throw new Error('document over the per-list byte cap');
  }

  const parsed = parseBlocklist(text);
  const domains = collapseSuffixes(parsed.domains);
  if (domains.size > MAX_SOURCE_ENTRIES) throw new Error('entry cap exceeded');

  return { notModified: false, domains, exceptions: parsed.exceptions, etag: res.headers.get('etag') };
}

export class BlocklistBuilder {
  /** @param {any} _state @param {Env} env */
  constructor(_state, env) {
    this.env = env;
    this.building = false;
  }

  /** @param {Request} request @returns {Promise<Response>} */
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname !== '/build') {
      return Response.json({ error: 'not found' }, { status: 404 });
    }

    if (this.building) {
      return Response.json({ ok: false, skipped: true, reason: 'build already in flight' });
    }

    this.building = true;
    try {
      const kv = this.env.RULES;
      if (!kv) {
        return Response.json({ ok: false, error: 'no KV binding' }, { status: 500 });
      }

      const urlsParam = url.searchParams.get('urls');
      if (!urlsParam) {
        return Response.json({ ok: false, error: 'missing urls param' }, { status: 400 });
      }

      const urls = decodeURIComponent(urlsParam)
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean);

      if (!urls.length) {
        return Response.json({ ok: false, error: 'no urls' }, { status: 400 });
      }

      /** @type {any} */
      const previous = await kv.get('bl:meta', 'json').catch(() => null);
      /** @type {Map<string, any>} */
      const prevByUrl = new Map();
      if (previous && Array.isArray(previous.sources)) {
        for (const row of previous.sources) {
          if (row && typeof row.url === 'string') prevByUrl.set(row.url, row);
        }
      }

      /** @type {string[]} merged entries; plain array so the union needs no hash table */
      const entries = [];
      /** @type {Array<{url: string, entries: number, loadedAt: number, error: string|null, etag: string|null, exItems: string[]}>} */
      const sources = [];
      let revalidated = 0;

      // Sequential on purpose: two documents parsed at once hold both texts
      // and both parse sets — enough to blow the isolate before the merge even
      // starts. readSource() drops its own frame after each document.
      for (const u of urls) {
        const prev = prevByUrl.get(u);
        /** @type {Record<string, string>|undefined} */
        const headers = prev && typeof prev.etag === 'string' && prev.etag
          ? { 'If-None-Match': prev.etag }
          : undefined;

        try {
          const src = await readSource(u, headers);

          if (src.notModified) {
            if (!prev) throw new Error('HTTP 304'); // conditional only when we had an etag
            revalidated++;
            /** @type {string[]} */ const prevEx = [];
            if (Array.isArray(prev.exItems)) pushAll(prevEx, prev.exItems);
            sources.push({ url: u, entries: prev.entries || 0, loadedAt: Date.now(), error: null, etag: prev.etag || null, exItems: prevEx });
            continue;
          }

          const domains = /** @type {Set<string>} */ (src.domains);
          for (const d of domains) entries.push(d);
          /** @type {string[]} */ const exItems = [];
          pushAll(exItems, /** @type {Set<string>} */ (src.exceptions));
          sources.push({
            url: u,
            entries: domains.size,
            loadedAt: Date.now(),
            error: null,
            etag: src.etag || null,
            exItems,
          });

          // Checked BETWEEN sources so an oversized subscription set stops
          // growing the heap here instead of dying on the isolate limit.
          if (entries.length > BLOCKLIST_ENTRY_LIMIT) {
            return Response.json({
              ok: false,
              error: 'merged list is ' + entries.length + ' entries, over the ' +
                BLOCKLIST_ENTRY_LIMIT + '-entry ceiling for one in-memory list',
              sources,
            }, { status: 500 });
          }
        } catch (e) {
          sources.push({
            url: u,
            entries: 0,
            loadedAt: Date.now(),
            error: e instanceof Error ? e.message : String(e),
            etag: null,
            exItems: [],
          });
        }
      }

      // Every source answered 304 and the subscription set is the one already
      // published -> the stored chunks are current: no parse, no writes.
      if (revalidated === urls.length && previous && typeof previous.v === 'number' && sameUrlSet(previous, urls)) {
        return Response.json({
          ok: true,
          unchanged: true,
          v: previous.v,
          total: previous.total,
          chunkCount: previous.chunkCount,
          spans: previous.spans || [],
          sources,
          loadedAt: previous.loadedAt,
          cleaned: 0,
          cleanupIncomplete: false,
        });
      }

      if (!entries.length) {
        return Response.json({ ok: false, error: 'no entries parsed', sources }, { status: 500 });
      }

      const packed = await pipeRebuild(kv, 'bl', {
        entries,
        exceptions: [],
        sources,
      });

      entries.length = 0;

      return Response.json({
        ok: true,
        v: packed.v,
        total: packed.total,
        chunkCount: packed.chunkCount,
        spans: packed.spans,
        sources: packed.sources,
        loadedAt: packed.loadedAt,
        cleaned: packed.cleaned,
        cleanupIncomplete: packed.cleanupIncomplete,
      });
    } catch (e) {
      return Response.json({
        ok: false,
        error: String(e instanceof Error ? e.message : e),
      }, { status: 500 });
    } finally {
      this.building = false;
    }
  }
}

/** True when the published meta already covers exactly this subscription set. */
/** @param {{sources?: Array<{url?: string}>}|null} meta @param {string[]} urls */
function sameUrlSet(meta, urls) {
  if (!meta || !Array.isArray(meta.sources) || meta.sources.length !== urls.length) return false;
  const published = meta.sources.map((s) => (s && s.url) || '').sort();
  const wanted = urls.slice().sort();
  return published.every((u, i) => u === wanted[i]);
}
