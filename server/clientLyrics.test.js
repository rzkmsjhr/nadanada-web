import test from 'node:test';
import assert from 'node:assert/strict';
import {
    cleanLrclibTitle,
    cleanLrclibArtist,
    fetchClientLrclib,
} from '../src/utils/clientLyrics.js';
import {
    inspectSyncedLyricsQuality,
    pickBestLrclibCandidate,
} from '../src/utils/lyricsMatcher.js';

test('cleanLrclibTitle and cleanLrclibArtist strip video suffixes and extra credits', () => {
    assert.equal(cleanLrclibTitle('Try (Official Video) [HD] (feat. Someone) - Lyrics'), 'Try');
    assert.equal(cleanLrclibArtist('P!nk - Topic'), 'P!nk');
    assert.equal(cleanLrclibArtist('P!nk feat. Nate Ruess'), 'P!nk');
});

test('fetchClientLrclib hits /api/get first without custom CORS headers', async () => {
    const seenRequests = [];
    const mockFetch = async (url, opts) => {
        seenRequests.push({ url, opts });
        return new Response(JSON.stringify({
            syncedLyrics: '[00:01.00] Line one',
            plainLyrics: 'Line one',
            instrumental: false,
        }), { status: 200 });
    };

    const result = await fetchClientLrclib('Try (Official Audio)', 'P!nk - Topic', 247, mockFetch);
    assert.equal(result?.success, true);
    assert.equal(result?.source, 'LRCLIB (Direct)');
    assert.equal(result?.synced_lyrics, '[00:01.00] Line one');
    assert.equal(seenRequests.length, 1);
    assert.match(seenRequests[0].url, /^https:\/\/lrclib\.net\/api\/get\?/);
    assert.equal(seenRequests[0].opts.headers, undefined);
    assert.ok(seenRequests[0].opts.signal);
});

test('fetchClientLrclib falls back to duration-filtered /api/search when /api/get lacks syncedLyrics', async () => {
    const seenUrls = [];
    const mockFetch = async (url) => {
        seenUrls.push(url);
        if (url.includes('/api/get')) {
            return new Response(JSON.stringify({ plainLyrics: 'unsynced only' }), { status: 200 });
        }
        return new Response(JSON.stringify([
            {
                id: 1,
                duration: 500, // outside +-15s tolerance for 200s track
                syncedLyrics: '[00:05.00] Wrong duration',
                plainLyrics: 'Wrong duration',
            },
            {
                id: 2,
                duration: 203,
                syncedLyrics: '[00:02.00] Matched line',
                plainLyrics: 'Matched line',
                instrumental: false,
            },
        ]), { status: 200 });
    };

    const result = await fetchClientLrclib('Song Name', 'Artist', 200, mockFetch);
    assert.equal(seenUrls.length, 2);
    assert.match(seenUrls[0], /\/api\/get\?/);
    assert.match(seenUrls[1], /\/api\/search\?/);
    assert.equal(result?.synced_lyrics, '[00:02.00] Matched line');
    assert.equal(result?.source, 'LRCLIB (Direct)');
});

test('fetchClientLrclib returns null on HTTP 404 or network error', async () => {
    const notFoundFetch = async () => new Response('not found', { status: 404 });
    assert.equal(await fetchClientLrclib('Missing', 'Unknown', 180, notFoundFetch), null);

    const throwingFetch = async () => {
        throw new Error('network failed');
    };
    assert.equal(await fetchClientLrclib('Error', 'Track', 180, throwingFetch), null);
});

test('fetchClientLrclib bypasses suspect mis-timed /api/get upload and picks consensus-timed album lyrics', async () => {
    const suspectRadioInAlbumClothing = [
        '[00:00.00] 作词 : Matthew Tuck',
        '[00:01.00] 作曲 : Matthew Tuck',
        '[00:12.29] lets go',
        '[00:28.10] with blood shot eyes i watch you sleeping',
        '[00:33.90] the warmth i feel beside me is slowly fading',
        "[00:38.70] would she hear me if i called her name",
        "[00:44.00] there's always someone ******* hanging on",
    ].join('\n');

    const cleanOutlierEarly = [
        "[00:11.06] Let's go!",
        '[00:26.47] With blood shot eyes, I watch you sleeping',
        '[00:32.30] The warmth I feel beside me is slowly fading',
        '[00:37.10] Would she hear me if I called her name',
        '[00:42.50] Your tears don\'t fall, they crash around me',
    ].join('\n');

    const cleanConsensusA = [
        "[00:23.42] Let's go!",
        '[00:50.83] With blood shot eyes, I watch you sleeping',
        '[00:56.60] The warmth I feel beside me is slowly fading',
        '[01:01.43] Would she hear me if I called her name',
        "[01:06.90] Your tears don't fall, they crash around me",
    ].join('\n');

    const cleanConsensusB = [
        "[00:23.47] Let's go!",
        '[00:50.85] With blood shot eyes I watch you sleeping',
        '[00:56.62] The warmth I feel beside me is slowly fading',
        '[01:01.45] Would she hear me if I called her name',
        "[01:06.92] Your tears don't fall, they crash around me",
    ].join('\n');

    const mockFetch = async (url) => {
        if (url.includes('/api/get')) {
            return new Response(JSON.stringify({
                id: 551666,
                trackName: "Tears Don't Fall",
                artistName: 'Bullet For My Valentine',
                albumName: 'The Poison',
                duration: 348,
                syncedLyrics: suspectRadioInAlbumClothing,
            }), { status: 200 });
        }
        return new Response(JSON.stringify([
            {
                id: 4502782,
                trackName: "Tears Don't Fall",
                artistName: 'Bullet For My Valentine',
                albumName: 'The Poison',
                duration: 276, // Radio edit (>12s off 348s)
                syncedLyrics: cleanOutlierEarly,
            },
            {
                id: 2815446,
                trackName: "Tears Don't Fall",
                artistName: 'Bullet For My Valentine',
                albumName: "Tears Don't Fall",
                duration: 348,
                syncedLyrics: cleanOutlierEarly, // 11s outlier even though clean
            },
            {
                id: 4228129,
                trackName: "Tears Don't Fall",
                artistName: 'Bullet For My Valentine',
                albumName: '2007 - The Poison (Delux Edition)',
                duration: 348,
                syncedLyrics: cleanConsensusB,
            },
            {
                id: 2650144,
                trackName: "Tears Don't Fall",
                artistName: 'Bullet For My Valentine',
                albumName: 'The Poison (Deluxe Version)',
                duration: 348,
                syncedLyrics: cleanConsensusA,
            },
            {
                id: 2971713,
                trackName: "Tears Don't Fall",
                artistName: 'Bullet For My Valentine',
                albumName: 'The Poison (Deluxe Edition)',
                duration: 348,
                syncedLyrics: cleanConsensusA,
            },
        ]), { status: 200 });
    };

    const result = await fetchClientLrclib("Tears Don't Fall", 'Bullet For My Valentine', 348, mockFetch, 'The Poison');
    assert.equal(result?.success, true);
    assert.match(result?.synced_lyrics || '', /^\[00:23\./);
    assert.match(result?.synced_lyrics || '', /\[00:50\.8[35]\]/);
    assert.doesNotMatch(result?.synced_lyrics || '', /作词|\*{3,}/);
});

test('pickBestLrclibCandidate rejects duration mismatches (>12s) and inspectSyncedLyricsQuality preserves CJK tracks', () => {
    const picked = pickBestLrclibCandidate([
        {
            id: 4502782,
            trackName: "Tears Don't Fall",
            artistName: 'Bullet For My Valentine',
            duration: 276,
            syncedLyrics: "[00:11.79] Let's go!\n[00:27.27] Line 2\n[00:33.15] Line 3\n[00:40.00] Line 4",
        },
    ], {
        targetTitle: "Tears Don't Fall",
        targetArtist: 'Bullet For My Valentine',
        targetDuration: 348,
    });
    assert.equal(picked, null);

    const cjkLyrics = [
        '[00:00.00] 作词 : Ayase',
        '[00:01.00] 作曲 : Ayase',
        '[00:12.00] 無敵の笑顔で荒らすメディア',
        '[00:16.00] 知りたいその秘密ミステリアス',
        '[00:20.00] 抜けてるとこさえ彼女のエリア',
        '[00:24.00] 完璧で嘘つきな君は',
    ].join('\n');
    const cjkQuality = inspectSyncedLyricsQuality(cjkLyrics, {
        title: 'アイドル',
        artist: 'YOASOBI',
    });
    assert.equal(cjkQuality.hasCjkCredits, false);
    assert.equal(cjkQuality.isSuspect, false);

    const westernQuality = inspectSyncedLyricsQuality(cjkLyrics, {
        title: 'Idol',
        artist: 'YOASOBI',
    });
    assert.equal(westernQuality.hasCjkCredits, true);
    assert.equal(westernQuality.isSuspect, true);
});
