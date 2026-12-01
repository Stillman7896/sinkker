// src/blobpipe.js - zero-leak chunked writer for BlobBlocklist.
// Caller passes entries already suffix-collapsed. Keys: <prefix>:c:<v>:<i>
//
// WHY THE CHUNKS ARE BIG
// ----------------------
// Every rebuild writes one key per chunk and deletes the previous version's
// keys, so the key count IS the write bill: Workers KV only allows 1 000
// writes/day on the free plan. A value may be up to 25 MB, so a few multi-MB
// chunks replace dozens of 400 KB ones — the whole list still costs one read
// per key on a cold isolate and the matcher binary-searches each chunk
// independently, so chunk size never changes the answer, only the bill.
// Chunks are packed and put one at a time (never materialised as an array of
// strings), which keeps the peak heap inside the 128 MB Durable Object that
// builds them.

/**
 * Bytes aimed for one blocklist chunk. KV caps a value at 25 MB, but bigger
 * is not free: the builder materialises one chunk at a time inside a 128 MB
 * Durable Object, so 4 MB keeps that transient copy small while still cutting
 * a 16 MB list from 14 keys to 4 (each rebuild writes every chunk and deletes
 * the previous version — key count IS the write bill).
 */
export const CHUNK_TARGET = 4 * 1024 * 1024;

/**
 * TIF chunks are read back ONE at a time to verify a filter hit, so they stay
 * small: a false positive must not pull an 8 MB blob into a 128 MB isolate
 * that is also holding the blocklist and the XOR filter.
 */
export const TIF_CHUNK_TARGET = 2 * 1024 * 1024;

/** @typedef {{url: string, entries: number, loadedAt: number, error: string|null, etag: string|null, exItems: string[], exceptions?: number}} BlobSource */

/** @param {string} prefix @param {number} v @param {number} i */
function chunkKey(prefix, v, i) {
  return prefix + ':c:' + v + ':' + i;
}

/**
 * Sort and deduplicate `entries`, then yield them as newline-joined chunks of
 * at most `target` bytes — one chunk in memory at a time.
 *
 * An Array input is sorted AND compacted IN PLACE (no copy, no intermediate
 * Set: the DO builds a plain array precisely so a 1M-entry union never needs
 * a second hash table). Duplicate lines collapse because the input is sorted,
 * so `total` (the generator's return value) is the deduplicated count.
 *
 * @param {string[]|Set<string>} entries
 * @param {number} target Bytes per chunk.
 * @returns {Generator<{text: string, min: string, max: string}, number, void>}
 */
export function* packChunks(entries, target) {
  const uniq = Array.isArray(entries) ? entries : Array.from(entries);
  uniq.sort();
  /** @type {string[]} */ let lines = [];
  let size = 0;
  let total = 0;
  let prev = '';
  let write = 0;

  for (let i = 0; i < uniq.length; i++) {
    const line = uniq[i];
    if (i > 0 && line === prev) continue; // sorted -> consecutive duplicates only
    prev = line;
    const bytes = line.length + 1;
    if (lines.length && size + bytes > target) {
      yield { text: lines.join('\n'), min: lines[0], max: lines[lines.length - 1] };
      lines = [];
      size = 0;
    }
    uniq[write++] = line; // compact as we go: duplicates leave the array
    lines.push(line);
    size += bytes;
    total++;
  }
  uniq.length = write;
  if (lines.length) yield { text: lines.join('\n'), min: lines[0], max: lines[lines.length - 1] };
  return total;
}

/** @param {KVLike} kv @param {string} prefix @param {{entries: string[]|Set<string>, exceptions?: string[], sources?: Array<string|BlobSource>, chunkTarget?: number}} opts */
async function pipeRebuild(kv, prefix, opts) {
  const rows = (opts.sources || []).map((s) => typeof s === 'string'
    ? { url: s, entries: 0, loadedAt: Date.now(), error: null, etag: null, exItems: [], exceptions: 0 }
    : { url: s.url, entries: s.entries || 0, loadedAt: s.loadedAt || Date.now(), error: s.error || null, etag: s.etag || null, exItems: s.exItems || [], exceptions: Array.isArray(s.exItems) ? s.exItems.length : 0 });
  const exceptions = opts.exceptions || [];
  if (exceptions.length) {
    if (rows.length) rows[0].exItems = rows[0].exItems.concat(exceptions);
    else rows.push({ url: 'inline', entries: 0, loadedAt: Date.now(), error: null, etag: null, exItems: exceptions, exceptions: exceptions.length });
  }
  const meta = await kv.get(prefix + ':meta', 'json');
  const v = (meta && typeof meta.v === 'number' ? meta.v : 0) + 1;

  // Pack -> put -> release: the chunk string dies with the next iteration
  // instead of piling up as an array of blobs on top of the sorted entries.
  const packed = packChunks(opts.entries, opts.chunkTarget || CHUNK_TARGET);
  /** @type {Array<{min: string, max: string}>} */ const spans = [];
  let chunkCount = 0;
  let step = packed.next();
  while (!step.done) {
    await kv.put(chunkKey(prefix, v, chunkCount), step.value.text);
    spans.push({ min: step.value.min, max: step.value.max });
    chunkCount++;
    step = packed.next();
  }
  const total = step.value;

  const nm = { v, chunkCount, total, spans, sources: rows, loadedAt: Date.now() };
  await kv.put(prefix + ':meta', JSON.stringify(nm));
  let cleaned = 0;
  let cleanupIncomplete = true;
  try {
    const listing = await kv.list({ prefix: prefix + ':c:' });
    cleanupIncomplete = !listing.list_complete;
    for (const k of listing.keys) {
      const parts = k.name.split(':');
      if (parts[parts.length - 2] !== String(v)) {
        await kv.delete(k.name);
        cleaned++;
      }
    }
  } catch {
    // kv.list unavailable (test fakes / transient errors): meta swap stays
    // valid, orphaned chunks are reaped by the next successful rebuild.
  }
  return Object.assign({}, nm, { ok: true, cleaned, cleanupIncomplete });
}

export { pipeRebuild, chunkKey };
