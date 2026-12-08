import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('WYY and Monochrome circuit breakers fast-fail degraded providers while healthy Kuwo still resolves', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-cb-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;

  let kuwoSearchCalls = 0;
  let wyySearchCalls = 0;
  let monoCalls = 0;
  const flacPayload = Buffer.alloc(300 * 1024, 0x55);
  Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00').copy(flacPayload, 0);

  const mockUpstream = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname === '/kuwo/search') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const platform = params.get('platform');
        const keyword = params.get('keyword') || '';
        if (platform === 'wyy') {
          wyySearchCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: -1, msg: '接口请求失败', data: null }));
          return;
        }
        kuwoSearchCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (keyword.includes('Good Song')) {
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                list: [
                  {
                    id: '991122',
                    name: 'Good Song',
                    artist: 'Healthy Band',
                    album_name: 'Healthy Album',
                    duration: 210,
                    minfo: [{ format: 'flac', bitrate: 2000 }],
                  },
                ],
              },
            })
          );
          return;
        }
        // MP3-only catalog miss (no flac format)
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              list: [
                {
                  id: '112233',
                  name: 'Eye of the Storm',
                  artist: 'Bullet For My Valentine',
                  album_name: 'Scream Aim Fire',
                  duration: 243,
                  minfo: [{ format: 'mp3', bitrate: 320 }],
                },
              ],
            },
          })
        );
      });
      return;
    }

    if (reqUrl.pathname === '/kuwo/getUrl') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              url: `http://127.0.0.1:${mockUpstream.address().port}/flac/991122.flac`,
              format: 'flac',
              bitrate: 2000,
              duration: 210,
            },
          })
        );
      });
      return;
    }

    if (reqUrl.pathname === '/flac/991122.flac') {
      res.writeHead(200, {
        'Content-Type': 'audio/flac',
        'Content-Length': String(flacPayload.length),
      });
      res.end(flacPayload);
      return;
    }

    if (reqUrl.pathname.startsWith('/mono/')) {
      monoCalls += 1;
      res.writeHead(500);
      res.end('Internal Error');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const port = mockUpstream.address().port;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = typeof url === 'string' ? url : url?.url || '';
    if (u.startsWith('https://flac.music.hi.cn/ajax.php?act=search')) {
      return origFetch(`http://127.0.0.1:${port}/kuwo/search`, opts);
    }
    if (u.startsWith('https://flac.music.hi.cn/ajax.php?act=getUrl')) {
      return origFetch(`http://127.0.0.1:${port}/kuwo/getUrl`, opts);
    }
    if (u.startsWith('https://tracks.monochrome.st/')) {
      const redirected = u.replace('https://tracks.monochrome.st/', `http://127.0.0.1:${port}/mono/`);
      return origFetch(redirected, opts);
    }
    return origFetch(url, opts);
  };

  try {
    const {
      resolveHifiTrack,
      searchMonochrome,
      getProviderCircuitState,
      resetProviderCircuitStateForTest,
    } = await import(`./hifi.js?cb=${Date.now()}`);
    resetProviderCircuitStateForTest();

    // Miss 1: WYY fails once on code=-1 (no 1.5s retry), Monochrome fails once and breaks loop
    const r1 = await resolveHifiTrack({
      songId: 'miss_1',
      title: 'Eye of the Storm',
      channel: 'Bullet For My Valentine',
      duration: '4:03',
      album: 'Scream Aim Fire',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(r1.matched, false);
    assert.equal(r1.transient, false);
    assert.equal(r1.degraded, true);
    assert.equal(wyySearchCalls, 1, 'WYY code=-1 must not retry 3 times');
    assert.equal(monoCalls, 1, 'Monochrome failure must break multi-query loop immediately');

    // Miss 2: triggers WYY failCount=2 (opens WYY cooldown) and skips Monochrome in 0ms
    const r2 = await resolveHifiTrack({
      songId: 'miss_2',
      title: 'Disappear',
      channel: 'Bullet For My Valentine',
      duration: '4:06',
      album: 'Scream Aim Fire',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(r2.matched, false);
    assert.equal(wyySearchCalls, 2);
    assert.equal(monoCalls, 1, 'Monochrome must stay skipped while in cooldown');

    const cb = getProviderCircuitState();
    assert.ok(cb.wyy.cooldownUntil > Date.now(), 'Expected WYY breaker open');
    assert.ok(cb.monochrome.cooldownUntil > Date.now(), 'Expected Monochrome breaker open');

    // Miss 3 & searchMonochrome: zero calls to WYY and Monochrome, sub-50ms completion
    const t0 = Date.now();
    const r3 = await resolveHifiTrack({
      songId: 'miss_3',
      title: 'Say Goodnight',
      channel: 'Bullet For My Valentine',
      duration: '4:44',
      album: 'Scream Aim Fire',
      itemType: 'song',
      mode: 'play',
    });
    const monoSearch = await searchMonochrome('Bullet For My Valentine', 'song');
    const elapsed = Date.now() - t0;

    assert.equal(r3.matched, false);
    assert.equal(r3.degraded, true);
    assert.deepEqual(monoSearch, []);
    assert.equal(wyySearchCalls, 2, 'Open WYY breaker must block outbound WYY searches');
    assert.equal(monoCalls, 1, 'Open Monochrome breaker must block resolve & searchMonochrome');
    assert.ok(elapsed < 250, `Expected fast-fail < 250ms with open breakers, took ${elapsed}ms`);

    // Healthy Kuwo still succeeds cleanly while WYY and Monochrome breakers are open
    const okRes = await resolveHifiTrack({
      songId: 'ok_1',
      title: 'Good Song',
      channel: 'Healthy Band',
      duration: '3:30',
      album: 'Healthy Album',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(okRes.matched, true);
    assert.equal(okRes.hifi_id, 'kuwo_991122');
    assert.ok(kuwoSearchCalls > 0);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise((r) => mockUpstream.close(r));
    if (prevCacheDir === undefined) delete process.env.HIFI_CACHE_DIR;
    else process.env.HIFI_CACHE_DIR = prevCacheDir;
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Kuwo getUrl code=-1 fast-fails without retries, trips getUrl breaker, and Monochrome 502 opens breaker without looping', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-geturl-cb-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;

  let kuwoSearchCalls = 0;
  let kuwoAlbumInfoCalls = 0;
  let kuwoGetUrlCalls = 0;
  let monoTrackCalls = 0;
  let monoReturn502 = false;

  const flacPayload = Buffer.alloc(300 * 1024, 0x66);
  Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00').copy(flacPayload, 0);

  const mockServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');

    if (reqUrl.pathname === '/kuwo/search') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const platform = params.get('platform');
        const keyword = params.get('keyword') || '';
        if (platform === 'wyy') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: -1, msg: 'fail', data: null }));
          return;
        }
        kuwoSearchCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              list: [
                {
                  id: `700${kuwoSearchCalls}`,
                  name: keyword.includes('Alpha') ? 'Alpha' : keyword.includes('Beta') ? 'Beta' : 'Gamma',
                  artist: 'Fast Band',
                  album_name: 'Fast Album',
                  album_id: `900${kuwoSearchCalls}`,
                  duration: 200,
                  minfo: [{ format: 'flac', bitrate: 2000 }],
                },
              ],
            },
          })
        );
      });
      return;
    }

    if (reqUrl.pathname === '/kuwo/albuminfo') {
      kuwoAlbumInfoCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ musiclist: [] }));
      return;
    }

    if (reqUrl.pathname === '/kuwo/getUrl') {
      kuwoGetUrlCalls += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: -1, msg: '获取下载地址失败，接口异常' }));
      });
      return;
    }

    if (reqUrl.pathname === '/mono/search') {
      const q = reqUrl.searchParams.get('q') || '';
      const title = q.includes('Alpha')
        ? 'Alpha'
        : q.includes('Beta')
        ? 'Beta'
        : q.includes('Gamma')
        ? 'Gamma'
        : 'Delta';
      const tracks =
        title === 'Delta'
          ? [1, 2, 3, 4].map((n) => ({
              trackId: `88800${n}`,
              title: 'Delta',
              artistNames: ['Fast Band'],
              album_title: 'Fast Album',
              duration: 200000,
            }))
          : [
              {
                trackId: `77700${kuwoSearchCalls}`,
                title,
                artistNames: ['Fast Band'],
                album_title: 'Fast Album',
                duration: 200000,
              },
            ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tracks, releases: [] }));
      return;
    }

    if (reqUrl.pathname.startsWith('/mono/track/')) {
      monoTrackCalls += 1;
      if (monoReturn502) {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        res.end('<html>Bad Gateway</html>');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(flacPayload.length),
      });
      res.end(flacPayload);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = typeof url === 'string' ? url : url?.url || '';
    if (u.startsWith('https://flac.music.hi.cn/ajax.php?act=search')) {
      return origFetch(`http://127.0.0.1:${port}/kuwo/search`, opts);
    }
    if (u.startsWith('https://flac.music.hi.cn/ajax.php?act=getUrl')) {
      return origFetch(`http://127.0.0.1:${port}/kuwo/getUrl`, opts);
    }
    if (u.startsWith('https://search.kuwo.cn/r.s') || u.startsWith('http://search.kuwo.cn/r.s')) {
      return origFetch(`http://127.0.0.1:${port}/kuwo/albuminfo`, opts);
    }
    if (u.startsWith('https://tracks.monochrome.st/')) {
      const redirected = u.replace('https://tracks.monochrome.st/', `http://127.0.0.1:${port}/mono/`);
      return origFetch(redirected, opts);
    }
    return origFetch(url, opts);
  };

  try {
    const {
      resolveHifiTrack,
      getProviderCircuitState,
      resetProviderCircuitStateForTest,
    } = await import(`./hifi.js?geturlcb=${Date.now()}`);
    resetProviderCircuitStateForTest();

    // 1. Alpha: Kuwo search ok + getUrl returns code=-1 -> 1 call (no 3x retries), falls through to Monochrome
    const rAlpha = await resolveHifiTrack({
      songId: 'cb_alpha',
      title: 'Alpha',
      channel: 'Fast Band',
      duration: '3:20',
      album: 'Fast Album',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rAlpha.matched, true);
    assert.equal(rAlpha.source, 'monochrome');
    assert.equal(kuwoGetUrlCalls, 1, 'code=-1 must fail immediately without 3x retries');

    // 2. Beta: 2nd getUrl code=-1 opens getUrl cooldown
    const rBeta = await resolveHifiTrack({
      songId: 'cb_beta',
      title: 'Beta',
      channel: 'Fast Band',
      duration: '3:20',
      album: 'Fast Album',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rBeta.matched, true);
    assert.equal(rBeta.source, 'monochrome');
    assert.equal(kuwoGetUrlCalls, 2);

    const stateAfterBeta = getProviderCircuitState();
    assert.ok(stateAfterBeta.kuwo.getUrlCooldownUntil > Date.now(), 'Expected Kuwo getUrl breaker to open');

    const searchesBeforeGamma = kuwoSearchCalls;
    const albumsBeforeGamma = kuwoAlbumInfoCalls;
    const getUrlsBeforeGamma = kuwoGetUrlCalls;

    // 3. Gamma: Kuwo search, albuminfo, and getUrl all skipped in 0ms -> straight to Monochrome
    const rGamma = await resolveHifiTrack({
      songId: 'cb_gamma',
      title: 'Gamma',
      channel: 'Fast Band',
      duration: '3:20',
      album: 'Fast Album',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rGamma.matched, true);
    assert.equal(rGamma.source, 'monochrome');
    assert.equal(kuwoSearchCalls, searchesBeforeGamma, 'Must skip Kuwo search when getUrl breaker open');
    assert.equal(kuwoAlbumInfoCalls, albumsBeforeGamma, 'Must skip Kuwo albuminfo when getUrl breaker open');
    assert.equal(kuwoGetUrlCalls, getUrlsBeforeGamma, 'Must skip Kuwo getUrl when getUrl breaker open');

    // 4. Monochrome HTTP 502 opens Monochrome breaker on first candidate without retrying/looping 4 candidates
    monoReturn502 = true;
    monoTrackCalls = 0;
    const t0 = Date.now();
    const rDelta = await resolveHifiTrack({
      songId: 'cb_delta',
      title: 'Delta',
      channel: 'Fast Band',
      duration: '3:20',
      album: 'Fast Album',
      itemType: 'song',
      mode: 'play',
    });
    const deltaElapsed = Date.now() - t0;
    assert.equal(rDelta.matched, false);
    assert.equal(monoTrackCalls, 1, 'Monochrome 502 must open breaker and avoid retrying or looping all 4 candidates');
    assert.ok(deltaElapsed < 1500, `Expected fast fail on Monochrome 502 (<1500ms), took ${deltaElapsed}ms`);
    assert.ok(getProviderCircuitState().monochrome.cooldownUntil > Date.now(), 'Expected Monochrome breaker open');
  } finally {
    globalThis.fetch = origFetch;
    await new Promise((r) => mockServer.close(r));
    if (prevCacheDir === undefined) delete process.env.HIFI_CACHE_DIR;
    else process.env.HIFI_CACHE_DIR = prevCacheDir;
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});
