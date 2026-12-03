import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractAlbumFromRuns,
  extractAudioPlaylistIdFromAlbumBrowse,
} from './youtube.js';
import { pickBestAlbumSearchMatch } from '../src/utils/albumMetadata.js';

test('extractAlbumFromRuns extracts album title and MPREb_ browseId from YTM runs', () => {
  const runs = [
    {
      text: 'Sia',
      navigationEndpoint: {
        browseEndpoint: {
          browseId: 'UCaPIRYCKs51kvD4jrbwMH1w',
          browseEndpointContextSupportedConfigs: {
            browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ARTIST' },
          },
        },
      },
    },
    { text: ' • ' },
    {
      text: 'Everyday Is Christmas (Deluxe Edition)',
      navigationEndpoint: {
        browseEndpoint: {
          browseId: 'MPREb_trb2SFvN6s5',
          browseEndpointContextSupportedConfigs: {
            browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ALBUM' },
          },
        },
      },
    },
    { text: ' • ' },
    { text: '2017' },
  ];

  assert.deepEqual(extractAlbumFromRuns(runs), {
    album: 'Everyday Is Christmas (Deluxe Edition)',
    albumBrowseId: 'MPREb_trb2SFvN6s5',
  });

  const videoRuns = [
    { text: 'Sia' },
    { text: ' • ' },
    { text: '457M views' },
    { text: ' • ' },
    { text: '6M likes' },
  ];
  assert.deepEqual(extractAlbumFromRuns(videoRuns), {
    album: null,
    albumBrowseId: null,
  });
});

test('extractAudioPlaylistIdFromAlbumBrowse reads OLAK5uy_ from shelf track and header button', () => {
  const shelfPayload = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        secondaryContents: {
          sectionListRenderer: {
            contents: [
              {
                musicShelfRenderer: {
                  contents: [
                    {
                      musicResponsiveListItemRenderer: {
                        overlay: {
                          musicItemThumbnailOverlayRenderer: {
                            content: {
                              musicPlayButtonRenderer: {
                                playNavigationEndpoint: {
                                  watchEndpoint: {
                                    videoId: 'l8JSq9BJwM8',
                                    playlistId: 'OLAK5uy_mEBvJpGAY_PQOjNrE0WH-JzSREWD9ZksY',
                                  },
                                },
                              },
                            },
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
  };

  assert.equal(
    extractAudioPlaylistIdFromAlbumBrowse(shelfPayload),
    'OLAK5uy_mEBvJpGAY_PQOjNrE0WH-JzSREWD9ZksY'
  );

  const headerOnlyPayload = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicResponsiveHeaderRenderer: {
                        buttons: [
                          {
                            musicPlayButtonRenderer: {
                              playNavigationEndpoint: {
                                watchPlaylistEndpoint: {
                                  playlistId: 'OLAK5uy_k_We1rkuFMbmIzdTTvWayQnBddGxGwgVE',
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

  assert.equal(
    extractAudioPlaylistIdFromAlbumBrowse(headerOnlyPayload),
    'OLAK5uy_k_We1rkuFMbmIzdTTvWayQnBddGxGwgVE'
  );

  assert.equal(extractAudioPlaylistIdFromAlbumBrowse({}), null);
  assert.equal(extractAudioPlaylistIdFromAlbumBrowse(null), null);
});

test('pickBestAlbumSearchMatch prefers matching album edition & artist and rejects mismatches', () => {
  const siaCandidates = [
    {
      id: 'OLAK5uy_mEBvJpGAY_PQOjNrE0WH-JzSREWD9ZksY',
      title: 'Everyday Is Christmas (Deluxe Edition)',
      channel: 'Album • Sia • 2017',
    },
    {
      id: 'OLAK5uy_nrHKrV3vINxylVu1hKlT7qjyGH6BPSFb0',
      title: 'Wrapped In Red',
      channel: 'Album • Kelly Clarkson • 2013',
    },
  ];
  assert.equal(
    pickBestAlbumSearchMatch(siaCandidates, 'Everyday Is Christmas', 'Sia')?.id,
    'OLAK5uy_mEBvJpGAY_PQOjNrE0WH-JzSREWD9ZksY'
  );

  const bfmvCandidates = [
    {
      id: 'OLAK5uy_lJXVa9ghN-QYg9jfSVCm4Wo0_ulPC9-O8',
      title: 'Scream Aim Fire',
      channel: 'Single • Bullet For My Valentine • 2008',
    },
    {
      id: 'OLAK5uy_k_We1rkuFMbmIzdTTvWayQnBddGxGwgVE',
      title: 'Scream Aim Fire',
      channel: 'Album • Bullet For My Valentine • 2008',
    },
  ];
  assert.equal(
    pickBestAlbumSearchMatch(bfmvCandidates, 'Scream Aim Fire', 'Bullet For My Valentine')?.id,
    'OLAK5uy_k_We1rkuFMbmIzdTTvWayQnBddGxGwgVE'
  );

  assert.equal(
    pickBestAlbumSearchMatch(siaCandidates, 'Everyday Is Christmas', 'Wrong Artist'),
    null
  );
  assert.equal(
    pickBestAlbumSearchMatch(siaCandidates, 'Completely Unrelated Album', 'Sia'),
    null
  );
});
