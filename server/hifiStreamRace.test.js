import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const ENV_KEYS = [
  'HIFI_CACHE_DIR',
  'MAX_HIFI_CACHE_MB',
  'HIFI_CHUNK_IDLE_TIMEOUT_MS',
  'HIFI_COORDINATOR_STALL_MS',
  'ENABLE_MONOCHROME',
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

function makeValidFlacPayload(fillByte = 0x51, sizeBytes = 320 * 1024) {
  const buf = Buffer.alloc(sizeBytes, fillByte);
  Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00').copy(buf, 0);
  return buf;
}

test('concurrent /hifi/stream requests with R2 enabled join active coordinator cleanly without HTTP 429', async () => {
  const savedEnv = snapshotEnv();
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-r2race-'));
  const flacPayload = makeValidFlacPayload(0x5a, 320 * 1024);

  const r2Server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      // Simulate R2 HEAD latency where a second browser Range request arrives mid-check
      setTimeout(() => {
        res.writeHead(404);
        res.end();
      }, 60);
      return;
    }
    if (req.method === 'PUT') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200);
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let upstreamDownloads = 0;
  const upstreamServer = http.createServer((req, res) => {
    upstreamDownloads += 1;
    res.writeHead(200, {
      'Content-Type': 'audio/flac',
      'Content-Length': String(flacPayload.length),
    });
    res.end(flacPayload);
  });

  await new Promise((r) => r2Server.listen(0, '127.0.0.1', r));
  await new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r));
  const r2Port = r2Server.address().port;
  const upstreamPort = upstreamServer.address().port;

  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  process.env.ENABLE_MONOCHROME = '1';
  process.env.R2_ENDPOINT = `http://127.0.0.1:${r2Port}`;
  process.env.R2_BUCKET = 'test-bucket';
  process.env.R2_ACCESS_KEY_ID = 'test-key';
  process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
  process.env.R2_PUBLIC_URL = `http://127.0.0.1:${r2Port}/pub`;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = typeof url === 'string' ? url : url?.url || '';
    if (u.startsWith('https://tracks.monochrome.st/')) {
      const redirected = u.replace('https://tracks.monochrome.st/', `http://127.0.0.1:${upstreamPort}/`);
      return origFetch(redirected, opts);
    }
    return origFetch(url, opts);
  };

  let appServer = null;
  try {
    const { handleHifiStream } = await import(`./hifi.js?race=${Date.now()}`);
    const app = express();
    app.get('/hifi/stream', handleHifiStream);
    await new Promise((r) => {
      appServer = app.listen(0, '127.0.0.1', r);
    });
    const appPort = appServer.address().port;
    const streamUrl = `http://127.0.0.1:${appPort}/hifi/stream?id=777123456`;

    // Stagger second request slightly (15ms) while first is mid-R2 check
    const req1 = origFetch(streamUrl, { headers: { Range: 'bytes=0-32767' } });
    await new Promise((r) => setTimeout(r, 15));
    const req2 = origFetch(streamUrl, { headers: { Range: 'bytes=0-32767' } });

    const [res1, res2] = await Promise.all([req1, req2]);
    assert.ok(res1.status === 200 || res1.status === 206, `Expected 200/206 for req1, got ${res1.status}`);
    assert.ok(res2.status === 200 || res2.status === 206, `Expected 200/206 for req2, got ${res2.status}`);

    const [buf1, buf2] = await Promise.all([
      res1.arrayBuffer().then((b) => Buffer.from(b)),
      res2.arrayBuffer().then((b) => Buffer.from(b)),
    ]);

    assert.equal(buf1.subarray(0, 4).toString(), 'fLaC');
    assert.equal(buf2.subarray(0, 4).toString(), 'fLaC');
    assert.equal(buf1.length, 32768);
    assert.equal(buf2.length, 32768);
    assert.equal(upstreamDownloads, 1, 'Expected single upstream download shared by concurrent readers');
  } finally {
    globalThis.fetch = origFetch;
    await Promise.all([
      appServer ? new Promise((r) => appServer.close(r)) : Promise.resolve(),
      new Promise((r) => r2Server.close(r)),
      new Promise((r) => upstreamServer.close(r)),
    ]);
    restoreEnv(savedEnv);
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});

test('streamCoordinatorToResponse survives upstream stall + Range resume without dropping active client', async () => {
  const savedEnv = snapshotEnv();
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-resume-'));
  const flacPayload = makeValidFlacPayload(0x61, 320 * 1024);
  const splitOffset = 128 * 1024;
  let upstreamReqCount = 0;

  const upstreamServer = http.createServer((req, res) => {
    upstreamReqCount += 1;
    const rangeHeader = String(req.headers.range || '');
    if (!rangeHeader) {
      res.writeHead(200, {
        'Content-Type': 'audio/flac',
        'Content-Length': String(flacPayload.length),
      });
      res.write(flacPayload.subarray(0, splitOffset));
      // Deliberately stall longer than HIFI_CHUNK_IDLE_TIMEOUT_MS (300ms) so coordinator triggers Range resume
      return;
    }

    const m = /^bytes=(\d+)-/.exec(rangeHeader);
    const start = m ? parseInt(m[1], 10) : 0;
    const end = flacPayload.length - 1;
    res.writeHead(206, {
      'Content-Type': 'audio/flac',
      'Content-Range': `bytes ${start}-${end}/${flacPayload.length}`,
      'Content-Length': String(flacPayload.length - start),
    });
    res.end(flacPayload.subarray(start));
  });

  await new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r));
  const upstreamPort = upstreamServer.address().port;

  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  process.env.ENABLE_MONOCHROME = '1';
  process.env.HIFI_CHUNK_IDLE_TIMEOUT_MS = '300';
  process.env.HIFI_COORDINATOR_STALL_MS = '650';
  delete process.env.R2_ENDPOINT;
  delete process.env.R2_BUCKET;
  delete process.env.R2_ACCESS_KEY_ID;
  delete process.env.R2_SECRET_ACCESS_KEY;
  delete process.env.R2_PUBLIC_URL;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = typeof url === 'string' ? url : url?.url || '';
    if (u.startsWith('https://tracks.monochrome.st/')) {
      const redirected = u.replace('https://tracks.monochrome.st/', `http://127.0.0.1:${upstreamPort}/`);
      return origFetch(redirected, opts);
    }
    return origFetch(url, opts);
  };

  let appServer = null;
  try {
    const { handleHifiStream } = await import(`./hifi.js?resume=${Date.now()}`);
    const app = express();
    app.get('/hifi/stream', handleHifiStream);
    await new Promise((r) => {
      appServer = app.listen(0, '127.0.0.1', r);
    });
    const appPort = appServer.address().port;

    const res = await origFetch(`http://127.0.0.1:${appPort}/hifi/stream?id=888123456`, {
      headers: { Range: 'bytes=0-' },
    });
    assert.ok(res.status === 200 || res.status === 206, `Expected 200/206, got ${res.status}`);
    const received = Buffer.from(await res.arrayBuffer());
    assert.equal(received.length, flacPayload.length);
    assert.equal(received.subarray(0, 16).equals(flacPayload.subarray(0, 16)), true);
    assert.equal(received.subarray(splitOffset - 8, splitOffset + 8).equals(flacPayload.subarray(splitOffset - 8, splitOffset + 8)), true);
    assert.ok(upstreamReqCount >= 2, `Expected upstream Range resume, saw ${upstreamReqCount} request(s)`);
  } finally {
    globalThis.fetch = origFetch;
    upstreamServer.closeAllConnections?.();
    await Promise.all([
      appServer ? new Promise((r) => appServer.close(r)) : Promise.resolve(),
      new Promise((r) => upstreamServer.close(r)),
    ]);
    restoreEnv(savedEnv);
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});
