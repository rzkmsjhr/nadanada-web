import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('WYY and Monochrome circuit breakers fast-fail degraded providers while healthy Kuwo still resolves', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const prevEnableMono = process.env.ENABLE_MONOCHROME;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-cb-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  process.env.ENABLE_MONOCHROME = '1';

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

    if (reqUrl.pathname.startsWith('/mono/') || reqUrl.pathname.startsWith('/vkeys/') || reqUrl.pathname.startsWith('/gdstudio/')) {
      if (reqUrl.pathname.startsWith('/mono/')) monoCalls += 1;
      res.writeHead(reqUrl.pathname.startsWith('/vkeys/') ? 200 : 500, reqUrl.pathname.startsWith('/vkeys/') ? { 'Content-Type': 'application/json' } : undefined);
      res.end(reqUrl.pathname.startsWith('/vkeys/') ? JSON.stringify({ code: 200, data: [] }) : 'Internal Error');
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
    if (u.startsWith('https://api.vkeys.cn/')) {
      return origFetch(`http://127.0.0.1:${port}/vkeys/`, opts);
    }
    if (u.startsWith('https://music-api.gdstudio.xyz/') || u.startsWith('https://api.qijieya.cn/')) {
      return origFetch(`http://127.0.0.1:${port}/gdstudio/`, opts);
    }
    if (u.startsWith('https://music.163.com/api/cloudsearch/pc')) {
      return new Response(JSON.stringify({ code: 200, result: { songs: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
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
    if (prevEnableMono === undefined) delete process.env.ENABLE_MONOCHROME;
    else process.env.ENABLE_MONOCHROME = prevEnableMono;
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Kuwo getUrl code=-1 fast-fails without retries, trips getUrl breaker, and Monochrome 502 opens breaker without looping', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const prevEnableMono = process.env.ENABLE_MONOCHROME;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-geturl-cb-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  process.env.ENABLE_MONOCHROME = '1';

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

    if (reqUrl.pathname.startsWith('/vkeys/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: [] }));
      return;
    }

    if (reqUrl.pathname.startsWith('/gdstudio/')) {
      res.writeHead(503);
      res.end('Unavailable');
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
    if (u.startsWith('https://api.vkeys.cn/')) {
      return origFetch(`http://127.0.0.1:${port}/vkeys/`, opts);
    }
    if (u.startsWith('https://music-api.gdstudio.xyz/') || u.startsWith('https://api.qijieya.cn/')) {
      return origFetch(`http://127.0.0.1:${port}/gdstudio/`, opts);
    }
    if (u.startsWith('https://music.163.com/api/cloudsearch/pc')) {
      return new Response(JSON.stringify({ code: 200, result: { songs: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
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
    if (prevEnableMono === undefined) delete process.env.ENABLE_MONOCHROME;
    else process.env.ENABLE_MONOCHROME = prevEnableMono;
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});

test('NetEase Direct fallback (vkeys + 163.com detail + gdstudio FLAC) resolves cleanly and validates VIP previews', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const prevEnableMono = process.env.ENABLE_MONOCHROME;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-ne-direct-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  process.env.ENABLE_MONOCHROME = '1';

  let vkeysCalls = 0;
  let detailCalls = 0;
  let gdstudioUrlCalls = 0;
  let gdstudioReturn503 = false;
  let monoSearchCalls = 0;

  const flacPayload = Buffer.alloc(320 * 1024, 0x77);
  Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00').copy(flacPayload, 0);

  const mockServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');

    if (reqUrl.pathname === '/kuwo/search') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: -1, msg: 'fail', data: null }));
      });
      return;
    }

    if (reqUrl.pathname === '/vkeys') {
      vkeysCalls += 1;
      const word = reqUrl.searchParams.get('word') || '';
      const isSecond = word.includes('Song Two') || word.includes('Song Three');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 200,
          data: [
            {
              id: isSecond ? 2048710999 : 2048710387,
              song: isSecond ? (word.includes('Three') ? 'Song Three' : 'Song Two') : 'Tip Toe',
              singer: isSecond ? 'Fallback Band' : 'HYBS',
              album: isSecond ? 'Studio LP' : 'Tip Toe',
            },
          ],
        })
      );
      return;
    }

    if (reqUrl.pathname === '/netease/detail') {
      detailCalls += 1;
      const idsParam = reqUrl.searchParams.get('ids') || '[]';
      const ids = JSON.parse(idsParam);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          songs: ids.map((id) => ({
            id,
            name: id === 2048710387 ? 'Tip Toe' : 'Song Two',
            artists: [{ name: id === 2048710387 ? 'HYBS' : 'Fallback Band' }],
            album: { name: id === 2048710387 ? 'Tip Toe' : 'Studio LP' },
            duration: id === 2048710387 ? 225000 : 210000,
          })),
        })
      );
      return;
    }

    if (reqUrl.pathname === '/gdstudio') {
      gdstudioUrlCalls += 1;
      if (gdstudioReturn503) {
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end('<html>503 Service Temporarily Unavailable</html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          url: `http://127.0.0.1:${mockServer.address().port}/cdn/2048710387.flac`,
          br: 845,
          size: 23749472,
        })
      );
      return;
    }

    if (reqUrl.pathname === '/cdn/2048710387.flac') {
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(flacPayload.length),
      });
      res.end(flacPayload);
      return;
    }

    if (reqUrl.pathname.startsWith('/mono/search')) {
      monoSearchCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tracks: [
            {
              trackId: '555000111',
              title: 'Song Three',
              artistNames: ['Fallback Band'],
              album_title: 'Studio LP',
              duration: 210000,
            },
          ],
          releases: [],
        })
      );
      return;
    }

    if (reqUrl.pathname.startsWith('/mono/track/')) {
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
    if (u.startsWith('https://flac.music.hi.cn/')) {
      return origFetch(`http://127.0.0.1:${port}/kuwo/search`, opts);
    }
    if (u.startsWith('https://api.vkeys.cn/')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/vkeys${parsed.search}`, opts);
    }
    if (u.startsWith('https://music.163.com/api/song/detail/')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/netease/detail${parsed.search}`, opts);
    }
    if (u.startsWith('https://music.163.com/api/cloudsearch/pc')) {
      return new Response(JSON.stringify({ code: 200, result: { songs: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.startsWith('https://api.qijieya.cn/')) {
      return new Response('down', { status: 503 });
    }
    if (u.startsWith('https://music-api.gdstudio.xyz/')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/gdstudio${parsed.search}`, opts);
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
      validateGdStudioFlacResponse,
      getProviderCircuitState,
      resetProviderCircuitStateForTest,
    } = await import(`./hifi.js?nedirect=${Date.now()}`);
    resetProviderCircuitStateForTest();

    // 1. Unit checks for validateGdStudioFlacResponse
    assert.equal(
      validateGdStudioFlacResponse(
        { url: 'https://m801.music.126.net/test.flac', br: 845, size: 23749472 },
        225
      ).ok,
      true
    );
    assert.equal(
      validateGdStudioFlacResponse({ url: 'https://m801.music.126.net/test.mp3', br: 320, size: 8000000 }, 225).ok,
      false
    );
    assert.equal(
      validateGdStudioFlacResponse({ url: 'https://m801.music.126.net/test.flac', br: 320, size: 20000000 }, 225).ok,
      false
    );
    assert.equal(
      validateGdStudioFlacResponse({ url: 'https://m801.music.126.net/test.flac', br: 900, size: 150000 }, 225).ok,
      false
    );
    // 30s VIP preview (~3.2MB at 850kbps for a 225s track) must be rejected
    assert.equal(
      validateGdStudioFlacResponse({ url: 'https://m801.music.126.net/preview.flac', br: 850, size: 3200000 }, 225).ok,
      false
    );

    // 2. Full resolveHifiTrack resolution via NetEase Direct fallback when Hi.cn is down
    const rTipToe = await resolveHifiTrack({
      songId: 'ne_tiptoe',
      title: 'Tip Toe',
      channel: 'HYBS',
      duration: '3:45',
      album: 'Tip Toe',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rTipToe.matched, true);
    assert.equal(rTipToe.hifi_id, 'wyy_2048710387');
    assert.equal(rTipToe.source, 'wyy');
    assert.equal(rTipToe.match_score, 255);
    assert.equal(vkeysCalls, 1);
    assert.equal(detailCalls, 1);
    assert.equal(gdstudioUrlCalls, 1);
    assert.equal(monoSearchCalls, 0, 'Should resolve via NetEase Direct before Monochrome');

    // 3. When GDStudio returns 503, breaker opens and next song skips GDStudio in 0ms to Monochrome
    gdstudioReturn503 = true;
    const rTwo = await resolveHifiTrack({
      songId: 'ne_two',
      title: 'Song Two',
      channel: 'Fallback Band',
      duration: '3:30',
      album: 'Studio LP',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rTwo.matched, false);
    assert.ok(getProviderCircuitState().gdstudio.cooldownUntil > Date.now(), 'Expected GDStudio breaker open');

    const gdCallsBeforeThree = gdstudioUrlCalls;
    const vkeysBeforeThree = vkeysCalls;
    const rThree = await resolveHifiTrack({
      songId: 'ne_three',
      title: 'Song Three',
      channel: 'Fallback Band',
      duration: '3:30',
      album: 'Studio LP',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rThree.matched, true);
    assert.equal(rThree.source, 'monochrome');
    assert.equal(rThree.hifi_id, '555000111');
    assert.equal(gdstudioUrlCalls, gdCallsBeforeThree, 'GDStudio URL must be skipped while breaker open');
    assert.equal(vkeysCalls, vkeysBeforeThree, 'Vkeys/GDStudio section must be skipped in 0ms while GDStudio breaker open');
  } finally {
    globalThis.fetch = origFetch;
    await new Promise((r) => mockServer.close(r));
    if (prevCacheDir === undefined) delete process.env.HIFI_CACHE_DIR;
    else process.env.HIFI_CACHE_DIR = prevCacheDir;
    if (prevEnableMono === undefined) delete process.env.ENABLE_MONOCHROME;
    else process.env.ENABLE_MONOCHROME = prevEnableMono;
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Monochrome 401 SESSION_REQUIRED fast-fails on first track attempt and trips cooldown breaker', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const prevEnableMono = process.env.ENABLE_MONOCHROME;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-mono-401-cb-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  process.env.ENABLE_MONOCHROME = '1';

  let monoTrackCalls = 0;
  let monoSearchCalls = 0;

  const mockServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname === '/mono/search') {
      monoSearchCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tracks: [
            { id: '401001', trackId: '401001', title: 'Locked Track', artistNames: ['Auth Band'], releaseId: '', duration: 210000 },
            { id: '401002', trackId: '401002', title: 'Locked Track', artistNames: ['Auth Band'], releaseId: '', duration: 211000 },
          ],
          releases: [],
        })
      );
      return;
    }
    if (reqUrl.pathname.startsWith('/mono/track/')) {
      monoTrackCalls += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'SESSION_REQUIRED' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: -1, msg: 'fail', data: null }));
  });

  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://flac.music.hi.cn/')) {
      return origFetch(`http://127.0.0.1:${port}/hicn`, opts);
    }
    if (
      u.startsWith('https://api.vkeys.cn/') ||
      u.startsWith('https://music-api.gdstudio.xyz/') ||
      u.startsWith('https://api.qijieya.cn/') ||
      u.startsWith('https://music.163.com/')
    ) {
      return new Response('down', { status: 503 });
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
    } = await import(`./hifi.js?mono401=${Date.now()}`);
    resetProviderCircuitStateForTest();

    // Play mode: 401 SESSION_REQUIRED on candidate 1 must open Monochrome breaker and skip candidate 2
    const rPlay = await resolveHifiTrack({
      songId: 'mono_401_play',
      title: 'Locked Track',
      channel: 'Auth Band',
      duration: '3:30',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rPlay.matched, false);
    assert.equal(monoTrackCalls, 1, 'Play mode must stop after first 401 and not try second candidate');
    assert.ok(getProviderCircuitState().monochrome.cooldownUntil > Date.now(), 'Expected Monochrome breaker open after 401');

    // Subsequent lookup while breaker is open must make 0 additional Monochrome calls
    const searchBefore = monoSearchCalls;
    const rSecond = await resolveHifiTrack({
      songId: 'mono_401_probe',
      title: 'Locked Track Two',
      channel: 'Auth Band',
      duration: '3:30',
      itemType: 'song',
      mode: 'probe',
    });
    assert.equal(rSecond.matched, false);
    assert.equal(monoSearchCalls, searchBefore, 'Monochrome search must be skipped while breaker is open');
    assert.equal(monoTrackCalls, 1, 'Monochrome track must be skipped while breaker is open');

    // Also verify probe mode opens Monochrome breaker on 401
    resetProviderCircuitStateForTest();
    await resolveHifiTrack({
      songId: 'mono_401_probe_direct',
      title: 'Locked Track',
      channel: 'Auth Band',
      duration: '3:30',
      itemType: 'song',
      mode: 'probe',
    });
    assert.equal(monoTrackCalls, 2, 'Probe mode must stop after first 401 and not try second candidate');
    assert.ok(getProviderCircuitState().monochrome.cooldownUntil > Date.now(), 'Expected Monochrome breaker open after probe 401');
  } finally {
    globalThis.fetch = origFetch;
    await new Promise((r) => mockServer.close(r));
    if (prevCacheDir === undefined) delete process.env.HIFI_CACHE_DIR;
    else process.env.HIFI_CACHE_DIR = prevCacheDir;
    if (prevEnableMono === undefined) delete process.env.ENABLE_MONOCHROME;
    else process.env.ENABLE_MONOCHROME = prevEnableMono;
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Monochrome is disabled by default for search/resolve while already-cached disk FLACs still play cleanly', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const prevEnableMono = process.env.ENABLE_MONOCHROME;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-mono-disabled-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  delete process.env.ENABLE_MONOCHROME;

  let monoCalls = 0;
  const flacPayload = Buffer.alloc(300 * 1024, 0x62);
  Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00').copy(flacPayload, 0);
  const cachedMonoPath = path.join(tmpCacheDir, '123456789.flac');
  fs.writeFileSync(cachedMonoPath, flacPayload);

  const mockUpstream = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname.startsWith('/mono/')) {
      monoCalls += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'SESSION_REQUIRED' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 0, msg: 'ok', data: { list: [] } }));
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const port = mockUpstream.address().port;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://flac.music.hi.cn/')) {
      return origFetch(`http://127.0.0.1:${port}/hicn`, opts);
    }
    if (
      u.startsWith('https://api.vkeys.cn/') ||
      u.startsWith('https://music-api.gdstudio.xyz/') ||
      u.startsWith('https://api.qijieya.cn/') ||
      u.startsWith('https://music.163.com/')
    ) {
      return new Response('down', { status: 503 });
    }
    if (u.startsWith('https://tracks.monochrome.st/')) {
      const redirected = u.replace('https://tracks.monochrome.st/', `http://127.0.0.1:${port}/mono/`);
      return origFetch(redirected, opts);
    }
    return origFetch(url, opts);
  };

  let appServer = null;
  try {
    const express = (await import('express')).default;
    const {
      isMonochromeEnabled,
      searchMonochrome,
      resolveHifiTrack,
      handleHifiStream,
      ensureCachedFlac,
      resetProviderCircuitStateForTest,
    } = await import(`./hifi.js?monodisabled=${Date.now()}`);
    resetProviderCircuitStateForTest();

    assert.equal(isMonochromeEnabled(), false);

    const searchItems = await searchMonochrome('Test', 'song');
    assert.deepEqual(searchItems, []);
    assert.equal(monoCalls, 0);

    const res = await resolveHifiTrack({
      songId: 'mono_disabled_song',
      title: 'Uncached Track',
      channel: 'Some Artist',
      duration: '3:20',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(res.matched, false);
    assert.equal(res.degraded, true);
    assert.equal(monoCalls, 0, 'Must make zero outbound Monochrome calls when disabled');

    // Already-cached Monochrome track on disk must still play and ensureCachedFlac cleanly with 0 outbound calls
    const cachedOut = await ensureCachedFlac('123456789');
    assert.equal(cachedOut, cachedMonoPath);

    const app = express();
    app.get('/hifi/stream', handleHifiStream);
    await new Promise((r) => {
      appServer = app.listen(0, '127.0.0.1', r);
    });
    const appPort = appServer.address().port;

    const fullRes = await origFetch(`http://127.0.0.1:${appPort}/hifi/stream?id=123456789`);
    assert.equal(fullRes.status, 200);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(fullBuf.length, flacPayload.length);

    const rangeRes = await origFetch(`http://127.0.0.1:${appPort}/hifi/stream?id=123456789`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(rangeRes.status, 206);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.length, 1024);
    assert.equal(monoCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    await Promise.all([
      appServer ? new Promise((r) => appServer.close(r)) : Promise.resolve(),
      new Promise((r) => mockUpstream.close(r)),
    ]);
    if (prevCacheDir === undefined) delete process.env.HIFI_CACHE_DIR;
    else process.env.HIFI_CACHE_DIR = prevCacheDir;
    if (prevEnableMono === undefined) delete process.env.ENABLE_MONOCHROME;
    else process.env.ENABLE_MONOCHROME = prevEnableMono;
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});

test('NetEase Direct resolves lossless FLAC via Qijieya Meting and 163 CloudSearch when Hi.cn, Vkeys, and GDStudio are degraded', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const prevEnableMono = process.env.ENABLE_MONOCHROME;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-qijieya-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  delete process.env.ENABLE_MONOCHROME;

  let cloudSearchCalls = 0;
  let detailCalls = 0;
  let qijieyaCalls = 0;
  let qijieyaReturn429 = false;

  const flacPayload = Buffer.alloc(320 * 1024, 0x61);
  Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00').copy(flacPayload, 0);

  const mockServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');

    if (reqUrl.pathname === '/cloudsearch') {
      cloudSearchCalls += 1;
      const word = reqUrl.searchParams.get('s') || '';
      const isSecond = word.includes('Second Song');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 200,
          result: {
            songs: [
              {
                id: isSecond ? 999888777 : 2048710387,
                name: isSecond ? 'Second Song' : 'Tip Toe',
                ar: [{ name: isSecond ? 'Outage Band' : 'HYBS' }],
                al: { name: isSecond ? 'Outage LP' : 'Tip Toe' },
                dt: isSecond ? 210000 : 225000,
              },
            ],
          },
        })
      );
      return;
    }

    if (reqUrl.pathname === '/detail') {
      detailCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ songs: [] }));
      return;
    }

    if (reqUrl.pathname === '/qijieya') {
      qijieyaCalls += 1;
      if (qijieyaReturn429) {
        res.writeHead(429, { 'Content-Type': 'text/plain' });
        res.end('Too Many Requests');
        return;
      }
      res.writeHead(302, {
        Location: `http://127.0.0.1:${mockServer.address().port}/cdn/2048710387.flac?auth=ok`,
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/cdn/2048710387.flac') {
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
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
    const u = String(url);
    if (u.startsWith('https://flac.music.hi.cn/')) {
      return new Response(JSON.stringify({ code: -1, msg: 'fail', data: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.startsWith('https://api.vkeys.cn/')) {
      return new Response('vkeys down', { status: 503 });
    }
    if (u.startsWith('https://music-api.gdstudio.xyz/')) {
      return new Response('Too Many Requests', { status: 429 });
    }
    if (u.startsWith('https://music.163.com/api/cloudsearch/pc')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/cloudsearch${parsed.search}`, opts);
    }
    if (u.startsWith('https://music.163.com/api/song/detail/')) {
      return origFetch(`http://127.0.0.1:${port}/detail`, opts);
    }
    if (u.startsWith('https://api.qijieya.cn/meting/')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/qijieya${parsed.search}`, opts);
    }
    return origFetch(url, opts);
  };

  try {
    const {
      resolveHifiTrack,
      validateQijieyaFlacRedirect,
      getProviderCircuitState,
      resetProviderCircuitStateForTest,
    } = await import(`./hifi.js?qijieya=${Date.now()}`);
    resetProviderCircuitStateForTest();

    assert.equal(
      validateQijieyaFlacRedirect('https://m801.music.126.net/a/b/track.flac?k=1').ok,
      true
    );
    assert.equal(
      validateQijieyaFlacRedirect('https://m801.music.126.net/a/b/track.mp3').ok,
      false
    );
    assert.equal(
      validateQijieyaFlacRedirect('https://example.com/lx/resource/fake.flac').ok,
      false
    );
    assert.equal(validateQijieyaFlacRedirect('').ok, false);
    assert.equal(validateQijieyaFlacRedirect('ftp://m801.music.126.net/track.flac').ok, false);
    assert.equal(
      validateQijieyaFlacRedirect('https://api.qijieya.cn/meting/loop.flac').ok,
      false
    );

    const rOk = await resolveHifiTrack({
      songId: 'qj_ok_1',
      title: 'Tip Toe',
      channel: 'HYBS',
      duration: '3:45',
      album: 'Tip Toe',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rOk.matched, true);
    assert.equal(rOk.hifi_id, 'wyy_2048710387');
    assert.equal(rOk.source, 'wyy');
    assert.equal(cloudSearchCalls, 1);
    assert.equal(detailCalls, 0, 'CloudSearch duration should skip redundant song/detail call');
    assert.equal(qijieyaCalls, 1);

    qijieyaReturn429 = true;
    const rFail = await resolveHifiTrack({
      songId: 'qj_fail_1',
      title: 'Second Song',
      channel: 'Outage Band',
      duration: '3:30',
      album: 'Outage LP',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rFail.matched, false);
    assert.ok(getProviderCircuitState().qijieya.cooldownUntil > Date.now(), 'Expected Qijieya breaker open');
  } finally {
    globalThis.fetch = origFetch;
    await new Promise((r) => mockServer.close(r));
    if (prevCacheDir === undefined) delete process.env.HIFI_CACHE_DIR;
    else process.env.HIFI_CACHE_DIR = prevCacheDir;
    if (prevEnableMono === undefined) delete process.env.ENABLE_MONOCHROME;
    else process.env.ENABLE_MONOCHROME = prevEnableMono;
    try {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    } catch {}
  }
});
