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
