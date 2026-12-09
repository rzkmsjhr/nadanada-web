import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeValidFlacPayload(fillByte = 0x55) {
  const buf = Buffer.alloc(300 * 1024, fillByte);
  Buffer.from('fLaC\x00\x00\x00\x22\x10\x00\x10\x00\x00\x00\x00\x00').copy(buf, 0);
  return buf;
}

test('FLAC provider health check promotes fastest healthy provider, handles reload recovery, coalescing, and runtime fallback', async () => {
  const prevCacheDir = process.env.HIFI_CACHE_DIR;
  const prevEnableMono = process.env.ENABLE_MONOCHROME;
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysongs-hifi-health-'));
  process.env.HIFI_CACHE_DIR = tmpCacheDir;
  delete process.env.ENABLE_MONOCHROME;

  let kuwoMode = 'down'; // 'down' | 'healthy_fast' | 'healthy_slow'
  let wyyMode = 'down'; // 'down' | 'healthy'
  let qijieyaMode = 'healthy'; // 'healthy' | '429'
  let gdstudioMode = '429'; // 'healthy' | '429'
  let delayNeteaseMs = 0;

  let hicnCalls = 0;
  let kuwoGetUrlCalls = 0;
  let vkeysCalls = 0;
  let detailCalls = 0;
  let qijieyaCalls = 0;
  let gdstudioCalls = 0;

  const flacPayload = makeValidFlacPayload();

  const mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');

    if (reqUrl.pathname === '/hicn/search') {
      hicnCalls += 1;
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const platform = params.get('platform');
        const keyword = params.get('keyword') || '';

        if (platform === 'wyy') {
          if (wyyMode === 'down') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: -1, msg: 'fail', data: null }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                list: [
                  {
                    id: '333111',
                    name: keyword.includes('Coldplay') ? 'Yellow' : 'Healthy Song',
                    artist: keyword.includes('Coldplay') ? 'Coldplay' : 'Healthy Band',
                    album_name: keyword.includes('Coldplay') ? 'Parachutes' : 'Studio LP',
                    duration: keyword.includes('Coldplay') ? 267 : 210,
                    minfo: [{ format: 'flac', bitrate: 2000 }],
                  },
                ],
              },
            })
          );
          return;
        }

        // Kuwo
        if (kuwoMode === 'down') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                list: [
                  {
                    id: '101',
                    name: 'Yellow',
                    artist: 'Coldplay',
                    album_name: 'Parachutes',
                    duration: 267,
                    minfo: [{ format: 'flac', bitrate: 2000 }],
                  },
                ],
              },
            })
          );
          return;
        }
        if (kuwoMode === 'healthy_slow') {
          await new Promise((r) => setTimeout(r, 80));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              list: [
                {
                  id: keyword.includes('Coldplay') ? '777001' : '777002',
                  name: keyword.includes('Coldplay')
                    ? 'Yellow'
                    : keyword.includes('Fallback Track')
                    ? 'Fallback Track'
                    : 'Recovered Song',
                  artist: keyword.includes('Coldplay') ? 'Coldplay' : 'Health Band',
                  album_name: keyword.includes('Coldplay') ? 'Parachutes' : 'Health LP',
                  duration: keyword.includes('Coldplay') ? 267 : 210,
                  minfo: [{ format: 'flac', bitrate: 2000 }],
                },
              ],
            },
          })
        );
      });
      return;
    }

    if (reqUrl.pathname === '/hicn/getUrl') {
      kuwoGetUrlCalls += 1;
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (kuwoMode === 'down') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: -1, msg: 'getUrl异常' }));
          return;
        }
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const songid = params.get('songid') || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              url: `http://127.0.0.1:${mockServer.address().port}/cdn/kuwo.flac`,
              format: 'flac',
              bitrate: 2000,
              duration: songid === '777001' || songid === '101' ? 267 : 210,
            },
          })
        );
      });
      return;
    }

    if (reqUrl.pathname === '/vkeys') {
      vkeysCalls += 1;
      if (delayNeteaseMs > 0) await new Promise((r) => setTimeout(r, delayNeteaseMs));
      const word = reqUrl.searchParams.get('word') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 200,
          data: [
            {
              id: word.includes('Coldplay') ? 17177324 : 888001,
              song: word.includes('Coldplay')
                ? 'Yellow'
                : word.includes('Fallback Track')
                ? 'Fallback Track'
                : 'Primary Direct Song',
              singer: word.includes('Coldplay') ? 'Coldplay' : 'Health Band',
              album: word.includes('Coldplay') ? 'Parachutes' : 'Health LP',
            },
          ],
        })
      );
      return;
    }

    if (reqUrl.pathname === '/netease/detail') {
      detailCalls += 1;
      const ids = JSON.parse(reqUrl.searchParams.get('ids') || '[]');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          songs: ids.map((id) => ({
            id,
            name: id === 17177324 ? 'Yellow' : 'Primary Direct Song',
            artists: [{ name: id === 17177324 ? 'Coldplay' : 'Health Band' }],
            album: { name: id === 17177324 ? 'Parachutes' : 'Health LP' },
            duration: id === 17177324 ? 267000 : 210000,
          })),
        })
      );
      return;
    }

    if (reqUrl.pathname === '/qijieya') {
      qijieyaCalls += 1;
      if (delayNeteaseMs > 0) await new Promise((r) => setTimeout(r, delayNeteaseMs));
      if (qijieyaMode === '429') {
        res.writeHead(429, { 'Content-Type': 'text/plain' });
        res.end('Too Many Requests');
        return;
      }
      const id = reqUrl.searchParams.get('id') || '17177324';
      res.writeHead(302, {
        Location: `http://127.0.0.1:${mockServer.address().port}/cdn/qj_${id}.flac`,
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/gdstudio') {
      gdstudioCalls += 1;
      if (gdstudioMode === '429') {
        res.writeHead(429, { 'Content-Type': 'text/plain' });
        res.end('Too Many Requests');
        return;
      }
      const id = reqUrl.searchParams.get('id') || '17177324';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          url: `http://127.0.0.1:${mockServer.address().port}/cdn/gd_${id}.flac`,
          br: 890,
          size: 24000000,
        })
      );
      return;
    }

    if (reqUrl.pathname.startsWith('/cdn/')) {
      res.writeHead(200, {
        'Content-Type': 'audio/flac',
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
    if (u.startsWith('https://flac.music.hi.cn/ajax.php?act=search')) {
      return origFetch(`http://127.0.0.1:${port}/hicn/search`, opts);
    }
    if (u.startsWith('https://flac.music.hi.cn/ajax.php?act=getUrl')) {
      return origFetch(`http://127.0.0.1:${port}/hicn/getUrl`, opts);
    }
    if (u.startsWith('https://api.vkeys.cn/')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/vkeys${parsed.search}`, opts);
    }
    if (u.startsWith('https://music.163.com/api/cloudsearch/pc')) {
      return new Response(JSON.stringify({ code: 200, result: { songs: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.startsWith('https://music.163.com/api/song/detail/')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/netease/detail${parsed.search}`, opts);
    }
    if (u.startsWith('https://api.qijieya.cn/meting/')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/qijieya${parsed.search}`, opts);
    }
    if (u.startsWith('https://music-api.gdstudio.xyz/')) {
      const parsed = new URL(u);
      return origFetch(`http://127.0.0.1:${port}/gdstudio${parsed.search}`, opts);
    }
    return origFetch(url, opts);
  };

  try {
    const {
      checkFlacProvidersHealth,
      getFlacProviderHealthSnapshot,
      getProviderCircuitState,
      resolveHifiTrack,
      resetProviderCircuitStateForTest,
    } = await import(`./hifi.js?health=${Date.now()}`);
    resetProviderCircuitStateForTest();

    // 1. Degraded Hi.cn & GDStudio -> promotes netease_direct (qijieya) as primary, cools down kuwo & wyy
    const h1 = await checkFlacProvidersHealth();
    assert.equal(h1.ok, true);
    assert.equal(h1.cached, false);
    assert.equal(h1.primaryProvider, 'netease_direct');
    assert.equal(h1.preferredNeteaseUrlProvider, 'qijieya');
    assert.equal(h1.providers.kuwo.healthy, false);
    assert.equal(h1.providers.wyy.healthy, false);
    assert.equal(h1.providers.netease_direct.healthy, true);
    assert.equal(h1.providers.netease_direct.qijieya.healthy, true);
    assert.equal(h1.providers.netease_direct.gdstudio.healthy, false);
    assert.ok(getProviderCircuitState().kuwo.getUrlCooldownUntil > Date.now());
    assert.ok(getProviderCircuitState().wyy.cooldownUntil > Date.now());

    // Resolve uses netease_direct (qijieya) FIRST with ZERO hi.cn and ZERO gdstudio calls
    const hicnBeforeResolve1 = hicnCalls;
    const gdBeforeResolve1 = gdstudioCalls;
    const r1 = await resolveHifiTrack({
      songId: 'hh_song_1',
      title: 'Primary Direct Song',
      channel: 'Health Band',
      duration: '3:30',
      album: 'Health LP',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(r1.matched, true);
    assert.equal(r1.source, 'wyy');
    assert.equal(r1.hifi_id, 'wyy_888001');
    assert.equal(hicnCalls, hicnBeforeResolve1, 'Must skip Hi.cn completely when netease_direct is primary');
    assert.equal(gdstudioCalls, gdBeforeResolve1, 'Must skip GDStudio when in cooldown');

    // 2. Coalescing & 30s throttle: concurrent calls share one forced probe, immediate unforced call returns cached:true
    const qjBeforeCoalesce = qijieyaCalls;
    const [c1, c2] = await Promise.all([
      checkFlacProvidersHealth({ force: true }),
      checkFlacProvidersHealth({ force: true }),
    ]);
    assert.equal(c1.primaryProvider, 'netease_direct');
    assert.equal(c2.primaryProvider, 'netease_direct');
    assert.equal(qijieyaCalls, qjBeforeCoalesce + 1, 'Concurrent health checks must coalesce into one probe');

    const qjBeforeThrottle = qijieyaCalls;
    const cachedRepeat = await checkFlacProvidersHealth();
    assert.equal(cachedRepeat.cached, true);
    assert.equal(qijieyaCalls, qjBeforeThrottle, 'Within 30s window must return cached snapshot without probing');

    // 3. Recovery on reload: kuwo recovers & is faster than slowed netease_direct -> clears cooldown & promotes kuwo
    kuwoMode = 'healthy_fast';
    delayNeteaseMs = 80;
    const hRecovered = await checkFlacProvidersHealth({ force: true });
    assert.equal(hRecovered.cached, false);
    assert.equal(hRecovered.primaryProvider, 'kuwo');
    assert.equal(hRecovered.providers.kuwo.healthy, true);
    assert.equal(getProviderCircuitState().kuwo.cooldownUntil, 0);
    assert.equal(getProviderCircuitState().kuwo.getUrlCooldownUntil, 0);

    const qjBeforeKuwoPrimary = qijieyaCalls;
    const vkBeforeKuwoPrimary = vkeysCalls;
    const r2 = await resolveHifiTrack({
      songId: 'hh_song_2',
      title: 'Recovered Song',
      channel: 'Health Band',
      duration: '3:30',
      album: 'Health LP',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(r2.matched, true);
    assert.equal(r2.source, 'kuwo');
    assert.equal(r2.hifi_id, 'kuwo_777002');
    assert.equal(qijieyaCalls, qjBeforeKuwoPrimary, 'Must resolve on primary kuwo with zero Qijieya calls');
    assert.equal(vkeysCalls, vkBeforeKuwoPrimary, 'Must resolve on primary kuwo with zero Vkeys calls');

    // 4. GDStudio preferred when Qijieya returns 429 and GDStudio is healthy, plus runtime fallback if primary trips
    // Wait out gdstudioPoolState's 1100ms rate-limiter slot from prior canary probe so GDStudio responds faster than Kuwo's 80ms delay
    await new Promise((r) => setTimeout(r, 1150));
    kuwoMode = 'healthy_slow';
    delayNeteaseMs = 0;
    qijieyaMode = '429';
    gdstudioMode = 'healthy';
    const hGd = await checkFlacProvidersHealth({ force: true });
    assert.equal(hGd.primaryProvider, 'netease_direct');
    assert.equal(hGd.preferredNeteaseUrlProvider, 'gdstudio');
    assert.equal(getFlacProviderHealthSnapshot().preferredNeteaseUrlProvider, 'gdstudio');

    // Now break GDStudio mid-session (Qijieya is already 429) -> runtime auto-falls back to healthy kuwo
    gdstudioMode = '429';
    const rFallback = await resolveHifiTrack({
      songId: 'hh_song_3',
      title: 'Fallback Track',
      channel: 'Health Band',
      duration: '3:30',
      album: 'Health LP',
      itemType: 'song',
      mode: 'play',
    });
    assert.equal(rFallback.matched, true);
    assert.equal(rFallback.source, 'kuwo', 'When primary netease_direct breaks mid-session, must fall back to kuwo');
    assert.ok(detailCalls >= 0);
    assert.ok(kuwoGetUrlCalls > 0);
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
