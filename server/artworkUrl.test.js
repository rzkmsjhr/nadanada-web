import test from 'node:test';
import assert from 'node:assert/strict';
import { getUncroppedArtworkUrl, buildArtworkModalSources } from '../src/utils/artworkUrl.js';

test('getUncroppedArtworkUrl removes forced square/banner crop params on Google CDN URLs', () => {
  assert.equal(
    getUncroppedArtworkUrl('https://lh3.googleusercontent.com/U-9Tx5L3UuhGckYpQl_ZwNSaqZzVPpgP2frKsxT4QNnlWrQMEIVx10mXGWviU5dolX-omadY-DVP-g=w120-h120-p-l90-rj'),
    'https://lh3.googleusercontent.com/U-9Tx5L3UuhGckYpQl_ZwNSaqZzVPpgP2frKsxT4QNnlWrQMEIVx10mXGWviU5dolX-omadY-DVP-g=s1600'
  );

  assert.equal(
    getUncroppedArtworkUrl('https://lh3.googleusercontent.com/abc=w2880-h1200-p-l90-rj'),
    'https://lh3.googleusercontent.com/abc=s1600'
  );

  assert.equal(
    getUncroppedArtworkUrl('https://yt3.googleusercontent.com/xyz=s176-c-k-c0x00ffffff-no-rj'),
    'https://yt3.googleusercontent.com/xyz=s1600'
  );

  assert.equal(
    getUncroppedArtworkUrl('https://lh3.googleusercontent.com/ali=w800-h333-l90-rj-dcFXAU'),
    'https://lh3.googleusercontent.com/ali=s1600'
  );
});

test('getUncroppedArtworkUrl leaves non-Google URLs and falsy inputs unchanged', () => {
  assert.equal(getUncroppedArtworkUrl(null), null);
  assert.equal(getUncroppedArtworkUrl(''), null);

  const ytImg = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg';
  assert.equal(getUncroppedArtworkUrl(ytImg), ytImg);

  const tidal = 'https://resources.tidal.com/images/1234/5678/90ab/1280x1280.jpg';
  assert.equal(getUncroppedArtworkUrl(tidal), tidal);
});

test('buildArtworkModalSources builds uncropped fallback list for artists without square crop', () => {
  const artist = {
    name: 'Walls Of Jericho',
    avatar: 'https://lh3.googleusercontent.com/photo=w120-h120-p-l90-rj',
    background_image: 'https://lh3.googleusercontent.com/banner=w2880-h1200-p-l90-rj',
  };

  const sources = buildArtworkModalSources({ artist });
  assert.deepEqual(sources, [
    'https://lh3.googleusercontent.com/photo=s1600',
    'https://lh3.googleusercontent.com/banner=s1600',
    'https://lh3.googleusercontent.com/banner=w2880-h1200-p-l90-rj',
    'https://lh3.googleusercontent.com/photo=w120-h120-p-l90-rj',
  ]);
  assert.equal(sources.some((s) => s.includes('w800-h800')), false);
});

test('buildArtworkModalSources handles i.ytimg.com and googleusercontent song thumbnails', () => {
  assert.deepEqual(
    buildArtworkModalSources({
      song: { thumbnail: 'https://i.ytimg.com/vi/abc123/mqdefault.jpg' },
    }),
    [
      'https://i.ytimg.com/vi/abc123/maxresdefault.jpg',
      'https://i.ytimg.com/vi/abc123/mqdefault.jpg',
      'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
    ]
  );

  assert.deepEqual(
    buildArtworkModalSources({
      song: { thumbnail: 'https://lh3.googleusercontent.com/cover=w120-h120-l90-rj' },
    }),
    [
      'https://lh3.googleusercontent.com/cover=s1600',
      'https://lh3.googleusercontent.com/cover=w120-h120-l90-rj',
    ]
  );
});
