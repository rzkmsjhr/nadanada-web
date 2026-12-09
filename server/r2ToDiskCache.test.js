import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

function createMockRes() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 200;
  res.headersSent = false;
  res.writableFinished = false;
  res.destroyed = false;
  const chunks = [];
  let doneResolve;
  res.done = new Promise((r) => {
    doneResolve = r;
  });

  res.setHeader = (k, v) => {
    res.headers[String(k).toLowerCase()] = v;
  };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.redirect = (code, targetUrl) => {
    res.statusCode = code;
    res.headers.location = targetUrl;
    res.headersSent = true;
    res.writableFinished = true;
    res.emit('finish');
    doneResolve(Buffer.alloc(0));
    return res;
  };
  res.json = (obj) => {
    res.headersSent = true;
    chunks.push(Buffer.from(JSON.stringify(obj)));
    res.end();
    return res;
  };
  res.write = (chunk) => {
    res.headersSent = true;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  };
  res.end = (chunk) => {
    res.headersSent = true;
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    res.writableFinished = true;
    res.emit('finish');
    doneResolve(Buffer.concat(chunks));
  };
  res.destroy = () => {
    res.destroyed = true;
    doneResolve(Buffer.concat(chunks));
  };
  return res;
}

const ENV_KEYS = [
  'HIFI_CACHE_DIR',
  'MAX_HIFI_CACHE_MB',
  'R2_ENDPOINT',
  'R2_BUCKET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_PUBLIC_URL',
  'R2_MAX_CACHE_MB',
  'R2_OVERFLOW_ONLY',
  'R2_CACHE_MODE',
  'R2_REGION',
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_REGION',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'S3_PUBLIC_URL',
  'S3_MAX_CACHE_MB',
  'S3_OVERFLOW_ONLY',
  'S3_CACHE_MODE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_REGION',
];

function snapshotEnv() {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function makeValidFlacPayload(fillByte = 0x52, sizeBytes = 300 * 1024) {
  const buf = Buffer.alloc(sizeBytes, fillByte);
  Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00').copy(buf, 0);
  return buf;
}

test('R2 hit downloads to local disk, serves directly without 302 or upstream requests, prunes oldest files, handles 404 fallback, and reloads resolved-tracks.json', async () => {
  const savedEnv = snapshotEnv();
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-r2disk-'));

  const payloadR2A = makeValidFlacPayload(0x52, 300 * 1024);
  const payloadR2B = makeValidFlacPayload(0x53, 300 * 1024);
  const payloadR2Persist = makeValidFlacPayload(0x54, 300 * 1024);
  const payloadUpstream = makeValidFlacPayload(0x55, 300 * 1024);

  const r2Objects = new Map([
    ['hifi/kuwo_r2_a.flac', payloadR2A],
    ['hifi/kuwo_r2_b.flac', payloadR2B],
    ['hifi/kuwo_r2_persist.flac', payloadR2Persist],
  ]);

  let r2HeadCount = 0;
  let r2GetCount = 0;
  let r2PutCount = 0;
  let upstreamHitCount = 0;
  const putKeys = [];

  const r2Server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const prefix = '/test-bucket/';
    const key = reqUrl.pathname.startsWith(prefix)
      ? decodeURIComponent(reqUrl.pathname.slice(prefix.length))
      : '';

    if (req.method === 'HEAD') {
      r2HeadCount += 1;
      const body = r2Objects.get(key);
      if (body) res.writeHead(200, { 'Content-Length': String(body.length) });
      else res.writeHead(404);
      res.end();
      return;
    }

    if (req.method === 'GET' && key) {
      r2GetCount += 1;
      const body = r2Objects.get(key);
      if (!body) {
        res.writeHead(404);
        res.end();
        return;
      }
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)/.exec(rangeHeader);
        if (m) {
          const start = parseInt(m[1], 10);
          const end = m[2] ? Math.min(parseInt(m[2], 10), body.length - 1) : body.length - 1;
          const slice = body.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'audio/flac',
            'Content-Range': `bytes ${start}-${end}/${body.length}`,
            'Content-Length': String(slice.length),
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': 'audio/flac',
        'Content-Length': String(body.length),
      });
      res.end(body);
      return;
    }

    if (req.method === 'PUT' && key) {
      r2PutCount += 1;
      putKeys.push(key);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        r2Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200);
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const upstreamServer = http.createServer((req, res) => {
    upstreamHitCount += 1;
    res.writeHead(200, {
      'Content-Type': 'audio/flac',
      'Content-Length': String(payloadUpstream.length),
    });
    res.end(payloadUpstream);
  });

  await Promise.all([
    new Promise((r) => r2Server.listen(0, '127.0.0.1', r)),
    new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r)),
  ]);

  try {
    const r2Port = r2Server.address().port;
    const upstreamPort = upstreamServer.address().port;

    process.env.HIFI_CACHE_DIR = tmpCacheDir;
    process.env.MAX_HIFI_CACHE_MB = '50';
    process.env.R2_ENDPOINT = `http://127.0.0.1:${r2Port}`;
    process.env.R2_BUCKET = 'test-bucket';
    process.env.R2_ACCESS_KEY_ID = 'ak-test';
    process.env.R2_SECRET_ACCESS_KEY = 'sk-test';
    process.env.R2_PUBLIC_URL = 'https://cdn.example.com';

    // Deliberately point direct-urls to our counting upstream server (NOT used for R2 hits!)
    fs.writeFileSync(
      path.join(tmpCacheDir, 'direct-urls.json'),
      JSON.stringify({
        kuwo_r2_a: { url: `http://127.0.0.1:${upstreamPort}/upstream-a.flac`, ts: Date.now() },
        kuwo_r2_404_fallback: { url: `http://127.0.0.1:${upstreamPort}/upstream-fallback.flac`, ts: Date.now() },
      })
    );

    // Seed two sparse older local FLAC files (~30 MB each = 60 MB total) to test oldest-first auto-deletion
    const oldestLocal = path.join(tmpCacheDir, 'kuwo_oldest_local.flac');
    const newerLocal = path.join(tmpCacheDir, 'kuwo_newer_local.flac');
    const seedSparseFlac = (filePath, ageMs) => {
      const fd = fs.openSync(filePath, 'w');
      fs.writeSync(fd, Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00'));
      fs.ftruncateSync(fd, 30 * 1024 * 1024);
      fs.closeSync(fd);
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(filePath, t, t);
    };
    seedSparseFlac(oldestLocal, 120_000);
    seedSparseFlac(newerLocal, 30_000);

    // Seed persisted resolved-tracks.json BEFORE importing hifi.js
    fs.writeFileSync(
      path.join(tmpCacheDir, 'resolved-tracks.json'),
      JSON.stringify({
        'song-persist-1': {
          hifi_id: 'kuwo_r2_persist',
          title: 'Persist Track',
          artist: 'Persist Artist',
          duration: 210,
          source: 'kuwo',
          matchScore: 185,
          resolvedWithAlbum: true,
        },
      })
    );

    const { resetR2CacheStateForTest, checkR2ObjectExists, hasKnownR2Track, enqueueR2Upload, setR2BackgroundDeferCheck } =
      await import('./r2Cache.js');
    resetR2CacheStateForTest();

    const { handleHifiStream, ensureCachedFlac, resolveHifiTrack } = await import(
      `./hifi.js?r2disk=${Date.now()}`
    );

    // 1. R2 hit via handleHifiStream: downloads to disk, serves 206 directly (NO 302 redirect), 0 upstream requests
    const req1 = Object.assign(new EventEmitter(), {
      query: { id: 'kuwo_r2_a' },
      params: {},
      headers: { range: 'bytes=0-65535' },
    });
    const res1 = createMockRes();
    await handleHifiStream(req1, res1);
    const body1 = await res1.done;

    assert.equal(res1.statusCode, 206);
    assert.equal(res1.headers.location, undefined);
    assert.equal(body1.equals(payloadR2A.subarray(0, 65536)), true);
    assert.equal(upstreamHitCount, 0);

    // Wait for background R2->disk write + finalizePartFile + pruneHifiCache
    const diskPathA = await ensureCachedFlac('kuwo_r2_a');
    assert.equal(diskPathA, path.join(tmpCacheDir, 'kuwo_r2_a.flac'));
    assert.equal(fs.readFileSync(diskPathA).equals(payloadR2A), true);

    // Give background queue a moment if anything was mistakenly enqueued
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(r2PutCount, 0, 'R2-sourced file must not be redundantly re-uploaded to R2');
    assert.equal(r2GetCount, 1, 'ensureCachedFlac must reuse the file downloaded to disk');

    // Oldest sparse local file (30 MB + 30 MB + 300 KB > 50 MB) should have been pruned oldest-first!
    assert.equal(fs.existsSync(oldestLocal), false, 'Oldest local cache file should be evicted');
    assert.equal(fs.existsSync(newerLocal), true, 'Newer local cache file should survive under 50 MB');

    // 2. Second request serves from local disk with 0 additional R2 HEAD/GET and 0 upstream requests
    const prevR2Head = r2HeadCount;
    const prevR2Get = r2GetCount;
    const req2 = Object.assign(new EventEmitter(), {
      query: { id: 'kuwo_r2_a' },
      params: {},
      headers: { range: 'bytes=65536-131071' },
    });
    const res2 = createMockRes();
    await handleHifiStream(req2, res2);
    const body2 = await res2.done;
    assert.equal(res2.statusCode, 206);
    assert.equal(body2.equals(payloadR2A.subarray(65536, 131072)), true);
    assert.equal(r2HeadCount, prevR2Head);
    assert.equal(r2GetCount, prevR2Get);
    assert.equal(upstreamHitCount, 0);

    // 3. ensureCachedFlac for another R2-only track (no upstream entry at all) downloads from R2 with 0 upstream calls
    const diskPathB = await ensureCachedFlac('kuwo_r2_b');
    assert.equal(fs.readFileSync(diskPathB).equals(payloadR2B), true);
    assert.equal(upstreamHitCount, 0);

    // 4. Stale R2 404 invalidates r2KnownCache and cleanly falls back to upstream without cooldown poison
    setR2BackgroundDeferCheck(() => false);
    const staleTmp = path.join(tmpCacheDir, 'kuwo_r2_404_seed.flac');
    fs.writeFileSync(staleTmp, payloadR2A);
    await enqueueR2Upload('kuwo_r2_404_fallback', staleTmp);
    await new Promise((r) => setTimeout(r, 80));
    fs.unlinkSync(staleTmp);
    r2PutCount = 0; // Reset after test setup seed
    assert.equal(hasKnownR2Track('kuwo_r2_404_fallback'), true);
    // Simulate R2 object evicted in Cloudflare right before GET
    r2Objects.delete('hifi/kuwo_r2_404_fallback.flac');

    const reqFallback = Object.assign(new EventEmitter(), {
      query: { id: 'kuwo_r2_404_fallback' },
      params: {},
      headers: {},
    });
    const resFallback = createMockRes();
    await handleHifiStream(reqFallback, resFallback);
    const bodyFallback = await resFallback.done;
    assert.equal(resFallback.statusCode, 200);
    assert.equal(bodyFallback.equals(payloadUpstream), true);
    assert.equal(upstreamHitCount, 1);
    for (let i = 0; i < 20 && !r2Objects.has('hifi/kuwo_r2_404_fallback.flac'); i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(r2Objects.has('hifi/kuwo_r2_404_fallback.flac'), true);
    assert.equal(hasKnownR2Track('kuwo_r2_404_fallback'), true);

    // 5. Persisted resolved-tracks.json resolves offline (0 external search/stream hits) and warms disk from R2
    const upstreamBeforePersist = upstreamHitCount;
    const resolved = await resolveHifiTrack({
      songId: 'song-persist-1',
      title: 'Persist Track',
      channel: 'Persist Artist',
      mode: 'play',
    });
    assert.equal(resolved.matched, true);
    assert.equal(resolved.hifi_id, 'kuwo_r2_persist');
    assert.equal(resolved.is_cached, true);
    assert.equal(upstreamHitCount, upstreamBeforePersist);

    // Wait for background R2->disk warming triggered by resolveHifiTrack
    const warmedPath = await ensureCachedFlac('kuwo_r2_persist');
    assert.equal(fs.readFileSync(warmedPath).equals(payloadR2Persist), true);
    assert.equal(upstreamHitCount, upstreamBeforePersist);

    // Silence unused var lint while keeping putKeys traceable
    assert.ok(putKeys.includes('hifi/kuwo_r2_404_fallback.flac'));
  } finally {
    await Promise.all([
      new Promise((r) => r2Server.close(r)),
      new Promise((r) => upstreamServer.close(r)),
    ]);
    try { fs.rmSync(tmpCacheDir, { recursive: true, force: true }); } catch {}
    restoreEnv(savedEnv);
  }
});

test('S3 overflow mode skips uploads while disk has room, spills evicted files to S3 on disk full, enforces S3 quota, and restores spilled tracks', async () => {
  const savedEnv = snapshotEnv();
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-s3overflow-'));

  const payloadTrack = makeValidFlacPayload(0x61, 300 * 1024);
  const s3Objects = new Map([
    [
      'hifi/kuwo_bucket_oldest.flac',
      { body: Buffer.from('fLaC' + 'x'.repeat(256)), reportedSize: 52 * 1024 * 1024, lastModified: '2026-01-01T00:00:00.000Z' },
    ],
  ]);
  const s3PutKeys = [];
  const s3DeletedKeys = [];
  let s3GetCount = 0;
  let upstreamHits = 0;

  const s3Server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.searchParams.get('list-type') === '2') {
      const contents = [...s3Objects.entries()]
        .map(
          ([key, meta]) => `
            <Contents>
              <Key>${key}</Key>
              <LastModified>${meta.lastModified}</LastModified>
              <Size>${meta.reportedSize}</Size>
            </Contents>`
        )
        .join('');
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`
      );
      return;
    }

    const prefix = '/flac-storage/';
    const key = reqUrl.pathname.startsWith(prefix)
      ? decodeURIComponent(reqUrl.pathname.slice(prefix.length))
      : '';

    if (req.method === 'HEAD' && key) {
      const item = s3Objects.get(key);
      if (item) res.writeHead(200, { 'Content-Length': String(item.body.length) });
      else res.writeHead(404);
      res.end();
      return;
    }

    if (req.method === 'PUT' && key) {
      s3PutKeys.push(key);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        s3Objects.set(key, {
          body: buf,
          reportedSize: buf.length,
          lastModified: new Date().toISOString(),
        });
        res.writeHead(200);
        res.end();
      });
      return;
    }

    if (req.method === 'GET' && key) {
      s3GetCount += 1;
      const item = s3Objects.get(key);
      if (!item) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': String(item.body.length) });
      res.end(item.body);
      return;
    }

    if (req.method === 'DELETE' && key) {
      s3DeletedKeys.push(key);
      s3Objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const upstreamServer = http.createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': String(payloadTrack.length) });
    res.end(payloadTrack);
  });

  await Promise.all([
    new Promise((r) => s3Server.listen(0, '127.0.0.1', r)),
    new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r)),
  ]);

  try {
    const s3Port = s3Server.address().port;
    const upstreamPort = upstreamServer.address().port;

    for (const k of ENV_KEYS) delete process.env[k];
    process.env.HIFI_CACHE_DIR = tmpCacheDir;
    process.env.MAX_HIFI_CACHE_MB = '50';
    process.env.S3_ENDPOINT = `http://127.0.0.1:${s3Port}`;
    process.env.S3_BUCKET = 'flac-storage';
    process.env.S3_REGION = 'auto';
    process.env.AWS_ACCESS_KEY_ID = 'ak-u3';
    process.env.AWS_SECRET_ACCESS_KEY = 'sk-u3';
    process.env.S3_MAX_CACHE_MB = '50';

    fs.writeFileSync(
      path.join(tmpCacheDir, 'direct-urls.json'),
      JSON.stringify({
        kuwo_under_cap: { url: `http://127.0.0.1:${upstreamPort}/under.flac`, ts: Date.now() },
        kuwo_trigger_evict: { url: `http://127.0.0.1:${upstreamPort}/trigger.flac`, ts: Date.now() },
      })
    );

    const { resetR2CacheStateForTest, pruneR2BucketIfNeeded, isR2OverflowOnly } = await import('./r2Cache.js');
    resetR2CacheStateForTest();
    assert.equal(isR2OverflowOnly(), true);

    const { handleHifiStream, ensureCachedFlac, getStorageCacheSummary } = await import(
      `./hifi.js?s3overflow=${Date.now()}`
    );
    assert.deepEqual(getStorageCacheSummary(), {
      diskMaxCacheMb: 50,
      writePriority: ['disk', 's3'],
      s3: { enabled: true, mode: 'overflow', bucket: 'flac-storage', maxCacheMb: 50 },
      r2: { enabled: false, mode: 'disabled', bucket: null, maxCacheMb: 4000 },
    });

    // 1. Download track while local cache is under 50 MB -> ZERO S3 uploads
    const res1 = createMockRes();
    await handleHifiStream(
      Object.assign(new EventEmitter(), { query: { id: 'kuwo_under_cap' }, params: {}, headers: {} }),
      res1
    );
    await res1.done;
    await ensureCachedFlac('kuwo_under_cap');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(s3PutKeys.length, 0, 'Must NOT upload to S3 while local disk cache is below quota');

    // 2. Push local cache over 50 MB so oldest track gets evicted -> evicted track spills to S3 before unlink
    const oldestEvictPath = path.join(tmpCacheDir, 'kuwo_evict_oldest.flac');
    const newerKeepPath = path.join(tmpCacheDir, 'kuwo_keep_newer.flac');
    const writeRealFlacSized = (filePath, sizeBytes, ageMs) => {
      const fd = fs.openSync(filePath, 'w');
      fs.writeSync(fd, Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00'));
      fs.ftruncateSync(fd, sizeBytes);
      fs.closeSync(fd);
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(filePath, t, t);
    };
    writeRealFlacSized(oldestEvictPath, 28 * 1024 * 1024, 180_000);
    writeRealFlacSized(newerKeepPath, 28 * 1024 * 1024, 40_000);

    const res2 = createMockRes();
    await handleHifiStream(
      Object.assign(new EventEmitter(), { query: { id: 'kuwo_trigger_evict' }, params: {}, headers: {} }),
      res2
    );
    await res2.done;
    await ensureCachedFlac('kuwo_trigger_evict');
    // finalizePartFile triggers pruneHifiCache + S3 spill upload immediately after signaling completion
    for (let i = 0; i < 60 && (fs.existsSync(oldestEvictPath) || s3PutKeys.length === 0); i++) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(fs.existsSync(oldestEvictPath), false, 'Oldest local file must be evicted once disk > 50 MB');
    assert.equal(fs.existsSync(newerKeepPath), true, 'Newer local file must remain on disk');
    assert.deepEqual(
      s3PutKeys,
      ['hifi/kuwo_evict_oldest.flac'],
      'Only the evicted local track should spill to S3, not newly played tracks'
    );

    // 3. Enforce S3 50 MB quota pruning -> oldest pre-existing S3 object deleted while spilled track survives
    await pruneR2BucketIfNeeded({ force: true, protectedKey: 'hifi/kuwo_evict_oldest.flac' });
    assert.deepEqual(s3DeletedKeys, ['hifi/kuwo_bucket_oldest.flac']);
    assert.equal(s3Objects.has('hifi/kuwo_evict_oldest.flac'), true);

    // 4. Request the spilled track -> restored seamlessly from S3 with 0 additional upstream requests
    const upstreamBeforeRestore = upstreamHits;
    const res3 = createMockRes();
    await handleHifiStream(
      Object.assign(new EventEmitter(), { query: { id: 'kuwo_evict_oldest' }, params: {}, headers: {} }),
      res3
    );
    const body3 = await res3.done;
    assert.equal(res3.statusCode, 200);
    assert.equal(body3.subarray(0, 4).toString('ascii'), 'fLaC');
    assert.equal(upstreamHits, upstreamBeforeRestore);
    assert.equal(s3GetCount, 1);
  } finally {
    await Promise.all([
      new Promise((r) => s3Server.close(r)),
      new Promise((r) => upstreamServer.close(r)),
    ]);
    try { fs.rmSync(tmpCacheDir, { recursive: true, force: true }); } catch {}
    restoreEnv(savedEnv);
  }
});

test('3-tier Disk -> Altare S3 -> Cloudflare R2 spill cascade handles legacy R2 reads, R2 room overflow, and R2 full S3-prune fallback', async () => {
  const savedEnv = snapshotEnv();
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-3tier-'));

  const payloadSmall = makeValidFlacPayload(0x71, 300 * 1024);
  const payloadLegacyR2 = makeValidFlacPayload(0x72, 300 * 1024);

  const s3Objects = new Map();
  const r2Objects = new Map([
    [
      'hifi/kuwo_legacy_r2.flac',
      { body: payloadLegacyR2, reportedSize: 20 * 1024 * 1024, lastModified: '2026-01-01T00:00:00.000Z' },
    ],
  ]);

  const s3Puts = [];
  const s3Deletes = [];
  const r2Puts = [];
  const r2Deletes = [];
  let upstreamHits = 0;

  const makeMockBucketServer = (prefix, store, puts, deletes) =>
    http.createServer((req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && reqUrl.searchParams.get('list-type') === '2') {
        const contents = [...store.entries()]
          .map(
            ([key, meta]) => `
              <Contents>
                <Key>${key}</Key>
                <LastModified>${meta.lastModified}</LastModified>
                <Size>${meta.reportedSize}</Size>
              </Contents>`
          )
          .join('');
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`
        );
        return;
      }

      const key = reqUrl.pathname.startsWith(prefix)
        ? decodeURIComponent(reqUrl.pathname.slice(prefix.length))
        : '';

      if (req.method === 'HEAD' && key) {
        const item = store.get(key);
        if (item) res.writeHead(200, { 'Content-Length': String(item.body.length) });
        else res.writeHead(404);
        res.end();
        return;
      }

      if (req.method === 'PUT' && key) {
        puts.push(key);
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const buf = Buffer.concat(chunks);
          store.set(key, {
            body: buf,
            reportedSize: buf.length,
            lastModified: new Date().toISOString(),
          });
          res.writeHead(200);
          res.end();
        });
        return;
      }

      if (req.method === 'GET' && key) {
        const item = store.get(key);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': String(item.body.length) });
        res.end(item.body);
        return;
      }

      if (req.method === 'DELETE' && key) {
        deletes.push(key);
        store.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

  const s3Server = makeMockBucketServer('/flac-storage/', s3Objects, s3Puts, s3Deletes);
  const r2Server = makeMockBucketServer('/mysongs-hifi/', r2Objects, r2Puts, r2Deletes);
  const upstreamServer = http.createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': String(payloadSmall.length) });
    res.end(payloadSmall);
  });

  await Promise.all([
    new Promise((r) => s3Server.listen(0, '127.0.0.1', r)),
    new Promise((r) => r2Server.listen(0, '127.0.0.1', r)),
    new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r)),
  ]);

  try {
    const s3Port = s3Server.address().port;
    const r2Port = r2Server.address().port;
    const upstreamPort = upstreamServer.address().port;

    for (const k of ENV_KEYS) delete process.env[k];
    process.env.HIFI_CACHE_DIR = tmpCacheDir;
    process.env.MAX_HIFI_CACHE_MB = '50';
    process.env.S3_ENDPOINT = `http://127.0.0.1:${s3Port}`;
    process.env.S3_BUCKET = 'flac-storage';
    process.env.S3_REGION = 'auto';
    process.env.AWS_ACCESS_KEY_ID = 'ak-s3';
    process.env.AWS_SECRET_ACCESS_KEY = 'sk-s3';
    process.env.S3_MAX_CACHE_MB = '50';

    process.env.R2_ENDPOINT = `http://127.0.0.1:${r2Port}`;
    process.env.R2_BUCKET = 'mysongs-hifi';
    process.env.R2_ACCESS_KEY_ID = 'ak-r2';
    process.env.R2_SECRET_ACCESS_KEY = 'sk-r2';
    process.env.R2_PUBLIC_URL = 'https://cdn.example.com';
    process.env.R2_MAX_CACHE_MB = '50';

    fs.writeFileSync(
      path.join(tmpCacheDir, 'direct-urls.json'),
      JSON.stringify({
        kuwo_disk_only: { url: `http://127.0.0.1:${upstreamPort}/disk.flac`, ts: Date.now() },
      })
    );

    const { resetR2CacheStateForTest, spillFileToRemoteStorage, isR2OverflowOnly } = await import('./r2Cache.js');
    resetR2CacheStateForTest();
    assert.equal(isR2OverflowOnly(), true, 'Must stay in overflow mode even when R2_PUBLIC_URL is set');

    const { handleHifiStream, ensureCachedFlac, getStorageCacheSummary } = await import(
      `./hifi.js?3tier=${Date.now()}`
    );
    assert.deepEqual(getStorageCacheSummary(), {
      diskMaxCacheMb: 50,
      writePriority: ['disk', 's3', 'r2'],
      s3: { enabled: true, mode: 'overflow', bucket: 'flac-storage', maxCacheMb: 50 },
      r2: { enabled: true, mode: 'overflow_if_room', bucket: 'mysongs-hifi', maxCacheMb: 50 },
    });

    // 1. Fresh track when disk has room -> ZERO S3 or R2 writes
    const res1 = createMockRes();
    await handleHifiStream(
      Object.assign(new EventEmitter(), { query: { id: 'kuwo_disk_only' }, params: {}, headers: {} }),
      res1
    );
    await res1.done;
    await ensureCachedFlac('kuwo_disk_only');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(s3Puts.length, 0);
    assert.equal(r2Puts.length, 0);

    // 2. Track residing only in legacy Cloudflare R2 plays cleanly with 0 upstream hits
    const upstreamBeforeR2Read = upstreamHits;
    const resLegacy = createMockRes();
    await handleHifiStream(
      Object.assign(new EventEmitter(), { query: { id: 'kuwo_legacy_r2' }, params: {}, headers: {} }),
      resLegacy
    );
    const bodyLegacy = await resLegacy.done;
    assert.equal(resLegacy.statusCode, 200);
    assert.equal(bodyLegacy.equals(payloadLegacyR2), true);
    assert.equal(upstreamHits, upstreamBeforeR2Read);

    // 3. Spill cascade:
    const tempSpill1 = path.join(tmpCacheDir, 'spill_a.tmp');
    const tempSpill2 = path.join(tmpCacheDir, 'spill_b.tmp');
    const tempSpill3 = path.join(tmpCacheDir, 'spill_c.tmp');
    fs.writeFileSync(tempSpill1, payloadSmall);
    fs.writeFileSync(tempSpill2, payloadSmall);
    fs.writeFileSync(tempSpill3, payloadSmall);

    // 3a. S3 has room (0 MB < 50 MB) -> spills to S3
    assert.equal(await spillFileToRemoteStorage('kuwo_spill_1', tempSpill1), true);
    assert.deepEqual(s3Puts, ['hifi/kuwo_spill_1.flac']);
    assert.equal(r2Puts.length, 0);

    // 3b. Mark S3 as full (52 MB >= 50 MB) while R2 still has room (20 MB < 50 MB) -> spills to Cloudflare R2
    resetR2CacheStateForTest();
    s3Objects.set('hifi/kuwo_s3_full.flac', {
      body: payloadSmall,
      reportedSize: 52 * 1024 * 1024,
      lastModified: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(await spillFileToRemoteStorage('kuwo_spill_2', tempSpill2), true);
    assert.deepEqual(r2Puts, ['hifi/kuwo_spill_2.flac']);
    assert.equal(r2Deletes.length, 0, 'Must never auto-delete from Cloudflare R2');

    // 3c. Now mark R2 as ALREADY full too (52 MB >= 50 MB) -> 0 writes/deletes on R2; prunes oldest S3 & writes to S3
    resetR2CacheStateForTest();
    r2Objects.set('hifi/kuwo_r2_full.flac', {
      body: payloadSmall,
      reportedSize: 52 * 1024 * 1024,
      lastModified: '2026-01-02T00:00:00.000Z',
    });
    const r2PutsBeforeFull = r2Puts.length;
    assert.equal(await spillFileToRemoteStorage('kuwo_spill_3', tempSpill3), true);
    assert.equal(r2Puts.length, r2PutsBeforeFull, 'Must not write to R2 once R2 is at/above limit');
    assert.equal(r2Deletes.length, 0, 'Must never auto-delete from R2 even when full');
    assert.ok(s3Deletes.includes('hifi/kuwo_s3_full.flac'), 'Must prune oldest S3 object to stay under S3 quota');
    assert.ok(s3Puts.includes('hifi/kuwo_spill_3.flac'), 'Must write to S3 after pruning S3');
  } finally {
    await Promise.all([
      new Promise((r) => s3Server.close(r)),
      new Promise((r) => r2Server.close(r)),
      new Promise((r) => upstreamServer.close(r)),
    ]);
    try { fs.rmSync(tmpCacheDir, { recursive: true, force: true }); } catch {}
    restoreEnv(savedEnv);
  }
});
