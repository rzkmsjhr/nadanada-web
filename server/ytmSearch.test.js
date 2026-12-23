import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseYtmSearchResponse,
  extractYtmArtistSearchMatch,
  searchYouTubeMusic,
  rankFallbackSongCandidates,
  scoreSearchCandidate,
  resetYtmSearchClientState,
} from './youtube.js';

function makeAndroidSongPayload() {
  return {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicTwoColumnItemRenderer: {
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: {
                                    thumbnails: [
                                      { url: 'https://example.com/60.jpg', width: 60, height: 60 },
                                      { url: 'https://example.com/120.jpg', width: 120, height: 120 },
                                    ],
                                  },
                                },
                              },
                              title: { runs: [{ text: 'Yellow' }] },
                              subtitle: {
                                runs: [
                                  { text: 'Coldplay' },
                                  { text: ' • ' },
                                  { text: '4:27' },
                                  { text: ' • ' },
                                  { text: '2.5B plays' },
                                ],
                              },
                              navigationEndpoint: {
                                watchEndpoint: {
                                  videoId: '9qnqYL0eNNI',
                                  watchEndpointMusicSupportedConfigs: {
                                    watchEndpointMusicConfig: {
                                      musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
                                    },
                                  },
                                },
                              },
                              menu: {
                                menuRenderer: {
                                  items: [
                                    {
                                      menuNavigationItemRenderer: {
                                        text: { runs: [{ text: 'Go to album' }] },
                                        navigationEndpoint: {
                                          browseEndpoint: {
                                            browseId: 'MPREb_oBucXyijinj',
                                            browseEndpointContextSupportedConfigs: {
                                              browseEndpointContextMusicConfig: {
                                                pageType: 'MUSIC_PAGE_TYPE_ALBUM',
                                              },
                                            },
                                          },
                                        },
                                      },
                                    },
                                    {
                                      menuNavigationItemRenderer: {
                                        text: { runs: [{ text: 'Go to artist' }] },
                                        navigationEndpoint: {
                                          browseEndpoint: {
                                            browseId: 'UCIaFw5VBEK8qaW6nRpx_qnw',
                                            browseEndpointContextSupportedConfigs: {
                                              browseEndpointContextMusicConfig: {
                                                pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                                              },
                                            },
                                          },
                                        },
                                      },
                                    },
                                  ],
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
}

function makeAndroidAlbumPayload() {
  return {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicTwoColumnItemRenderer: {
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: {
                                    thumbnails: [
                                      { url: 'https://example.com/album-120.jpg', width: 120, height: 120 },
                                    ],
                                  },
                                },
                              },
                              title: { runs: [{ text: 'Parachutes' }] },
                              subtitle: {
                                runs: [
                                  { text: 'Album' },
                                  { text: ' • ' },
                                  { text: 'Coldplay' },
                                  { text: ' • ' },
                                  { text: '2000' },
                                ],
                              },
                              navigationEndpoint: {
                                browseEndpoint: {
                                  browseId: 'MPREb_oBucXyijinj',
                                  browseEndpointContextSupportedConfigs: {
                                    browseEndpointContextMusicConfig: {
                                      pageType: 'MUSIC_PAGE_TYPE_ALBUM',
                                    },
                                  },
                                },
                              },
                              menu: {
                                menuRenderer: {
                                  items: [
                                    {
                                      menuNavigationItemRenderer: {
                                        navigationEndpoint: {
                                          browseEndpoint: {
                                            browseId: 'UCIaFw5VBEK8qaW6nRpx_qnw',
                                            browseEndpointContextSupportedConfigs: {
                                              browseEndpointContextMusicConfig: {
                                                pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                                              },
                                            },
                                          },
                                        },
                                      },
                                    },
                                  ],
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
}

test('parseYtmSearchResponse parses ANDROID_MUSIC musicTwoColumnItemRenderer for songs and albums', () => {
  const songs = parseYtmSearchResponse(makeAndroidSongPayload(), 'song');
  assert.equal(songs.length, 1);
  assert.deepEqual(songs[0], {
    id: '9qnqYL0eNNI',
    title: 'Yellow',
    thumbnail: 'https://example.com/120.jpg',
    duration: '4:27',
    channel: 'Coldplay',
    artist_browse_id: 'UCIaFw5VBEK8qaW6nRpx_qnw',
    is_playlist: false,
    track_count: null,
    first_video_id: null,
    item_type: 'song',
    music_video_type: 'ATV',
    stream_url: null,
    source: null,
    album: null,
    album_browse_id: 'MPREb_oBucXyijinj',
  });

  const albums = parseYtmSearchResponse(makeAndroidAlbumPayload(), 'album');
  assert.equal(albums.length, 1);
  assert.deepEqual(albums[0], {
    id: 'MPREb_oBucXyijinj',
    title: 'Parachutes',
    thumbnail: 'https://example.com/album-120.jpg',
    duration: '',
    channel: 'Coldplay',
    artist_browse_id: 'UCIaFw5VBEK8qaW6nRpx_qnw',
    is_playlist: true,
    track_count: null,
    first_video_id: null,
    item_type: 'album',
    stream_url: null,
    source: null,
    album: null,
  });
});

test('extractYtmArtistSearchMatch supports both WEB_REMIX and ANDROID_MUSIC renderers', () => {
  const webPayload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicResponsiveListItemRenderer: {
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Coldplay Tribute' }] },
                                  },
                                },
                              ],
                              navigationEndpoint: { browseEndpoint: { browseId: 'UC000' } },
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: { thumbnails: [{ url: 'https://example.com/tribute.jpg' }] },
                                },
                              },
                            },
                          },
                          {
                            musicResponsiveListItemRenderer: {
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Coldplay' }] },
                                  },
                                },
                              ],
                              navigationEndpoint: { browseEndpoint: { browseId: 'UCIaFw5VBEK8qaW6nRpx_qnw' } },
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: { thumbnails: [{ url: 'https://example.com/coldplay.jpg' }] },
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  assert.deepEqual(extractYtmArtistSearchMatch(webPayload, 'coldplay'), {
    name: 'Coldplay',
    browseId: 'UCIaFw5VBEK8qaW6nRpx_qnw',
    avatar: 'https://example.com/coldplay.jpg',
  });

  const androidPayload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicTwoColumnItemRenderer: {
                              title: { runs: [{ text: 'Coldplay' }] },
                              navigationEndpoint: { browseEndpoint: { browseId: 'UCIaFw5VBEK8qaW6nRpx_qnw' } },
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: { thumbnails: [{ url: 'https://example.com/cp-android.jpg' }] },
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  assert.deepEqual(extractYtmArtistSearchMatch(androidPayload, 'Coldplay'), {
    name: 'Coldplay',
    browseId: 'UCIaFw5VBEK8qaW6nRpx_qnw',
    avatar: 'https://example.com/cp-android.jpg',
  });
});

test('searchYouTubeMusic fails over from WEB_REMIX 403 to ANDROID_MUSIC and caches block', async () => {
  const originalFetch = globalThis.fetch;
  const savedRelay = process.env.UPSTREAM_RELAY_URLS;
  const calls = [];
  delete process.env.UPSTREAM_RELAY_URLS;
  resetYtmSearchClientState();

  try {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, headers: opts.headers || {} });
      if (u === 'https://music.youtube.com/') {
        return new Response(
          '"INNERTUBE_CLIENT_VERSION":"1.20261213.16.00","VISITOR_DATA":"VISITOR_TOKEN_123"',
          { status: 200 }
        );
      }
      if (u.startsWith('https://music.youtube.com/youtubei/v1/search')) {
        return new Response('forbidden', { status: 403 });
      }
      if (u.startsWith('https://youtubei.googleapis.com/youtubei/v1/search')) {
        return new Response(JSON.stringify(makeAndroidSongPayload()), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const first = await searchYouTubeMusic('Coldplay Yellow', 'song');
    assert.equal(first.length, 1);
    assert.equal(first[0].id, '9qnqYL0eNNI');
    assert.equal(first[0].title, 'Yellow');

    const webSearchCall = calls.find((c) => c.url.startsWith('https://music.youtube.com/youtubei/v1/search'));
    assert.ok(webSearchCall, 'Expected initial WEB_REMIX search attempt');
    assert.equal(webSearchCall.headers['X-YouTube-Client-Name'], '67');
    assert.equal(webSearchCall.headers['X-YouTube-Client-Version'], '1.20261213.16.00');
    assert.equal(webSearchCall.headers['X-Goog-Visitor-Id'], 'VISITOR_TOKEN_123');

    calls.length = 0;
    const second = await searchYouTubeMusic('Coldplay Yellow', 'song');
    assert.equal(second.length, 1);
    assert.deepEqual(
      calls.map((c) => c.url),
      ['https://youtubei.googleapis.com/youtubei/v1/search?prettyPrint=false']
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (savedRelay === undefined) delete process.env.UPSTREAM_RELAY_URLS;
    else process.env.UPSTREAM_RELAY_URLS = savedRelay;
    resetYtmSearchClientState();
  }
});

test('rankFallbackSongCandidates prioritizes official - Topic track over lyrics and long compilations', () => {
  const ranked = rankFallbackSongCandidates(
    [
      { id: 'c1', title: 'Coldplay - Yellow (Lyrics)', channel: 'Dan Music', duration: '4:29', item_type: 'song' },
      { id: 'c2', title: 'Coldplay - Yellow (Lyrics)', channel: 'Novy Almy', duration: '29:34', item_type: 'song' },
      { id: 'c3', title: 'Coldplay - Yellow', channel: 'LatinHype', duration: '4:27', item_type: 'song' },
      { id: 'c4', title: 'Yellow', channel: 'Coldplay - Topic', duration: '4:27', item_type: 'song', _is_topic: true },
    ],
    'Coldplay Yellow'
  );

  assert.equal(ranked[0].id, 'c4');
  assert.equal(ranked[0]._is_topic, undefined);
  assert.equal(ranked.some((x) => x.id === 'c1'), false);
  assert.equal(ranked.some((x) => x.id === 'c2'), false);
});

test('scoreSearchCandidate matches compact, spaced, and 2-char artists and rejects empty channels', () => {
  const nonaShoot = [
    { id: 's1', title: 'Santai', channel: 'NonaRia', duration: '2:33', item_type: 'song' },
    { id: 's2', title: 'DJ! DJ!', channel: 'NONA REEVES', duration: '4:08', item_type: 'song' },
    { id: 's3', title: 'shoot', channel: 'no na', duration: '3:35', item_type: 'song' },
  ];
  const rankedNona = [...nonaShoot].sort(
    (a, b) => scoreSearchCandidate(a, ['nona', 'shoot'], 'nona shoot') - scoreSearchCandidate(b, ['nona', 'shoot'], 'nona shoot')
  );
  assert.equal(rankedNona[0].id, 's3');

  const rankedSpaced = [...nonaShoot].sort(
    (a, b) => scoreSearchCandidate(a, ['no', 'na', 'shoot'], 'no na shoot') - scoreSearchCandidate(b, ['no', 'na', 'shoot'], 'no na shoot')
  );
  assert.equal(rankedSpaced[0].id, 's3');

  const iuCandidates = [
    { id: 'i1', title: 'Blueming', channel: 'Random Cover', duration: '3:37', item_type: 'song' },
    { id: 'i2', title: 'Blueming', channel: 'IU', duration: '3:37', item_type: 'song' },
  ];
  const rankedIu = [...iuCandidates].sort(
    (a, b) => scoreSearchCandidate(a, ['iu', 'blueming'], 'iu blueming') - scoreSearchCandidate(b, ['iu', 'blueming'], 'iu blueming')
  );
  assert.equal(rankedIu[0].id, 'i2');

  const emptyChannelScore = scoreSearchCandidate(
    { id: 'e1', title: 'Yellow', channel: '', duration: '4:27', item_type: 'song' },
    ['coldplay', 'yellow'],
    'Coldplay Yellow'
  );
  const realArtistScore = scoreSearchCandidate(
    { id: 'e2', title: 'Yellow', channel: 'Coldplay', duration: '4:27', item_type: 'song' },
    ['coldplay', 'yellow'],
    'Coldplay Yellow'
  );
  assert.ok(realArtistScore < emptyChannelScore, 'Real artist match must beat empty channel');
  assert.ok(emptyChannelScore > 0, 'Empty channel must not receive full artistMatched bonus');
});
