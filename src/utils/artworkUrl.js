/**
 * Returns an uncropped Google CDN artwork URL when possible by requesting a
 * longest-edge bounding size (`=s<maxSize>`) instead of a forced crop (`=w...-h...`).
 * Non-Google URLs and URLs without a Google size suffix are returned unchanged.
 */
export function getUncroppedArtworkUrl(url, maxSize = 1600) {
  if (!url) return null;
  try {
    if (url.includes('googleusercontent.com') || url.includes('ggpht.com')) {
      return url
        .replace(/=w\d+-h\d+[^?#]*/i, `=s${maxSize}`)
        .replace(/=s\d+[^?#]*/i, `=s${maxSize}`);
    }
  } catch (_) {}
  return url;
}

/**
 * Builds a deduplicated fallback list of uncropped artwork URLs for ArtworkModal
 * and AlbumArtDisplay.
 */
export function buildArtworkModalSources({ song = null, artist = null, maxSize = 1600 } = {}) {
  const list = [];
  const pushUnique = (u) => {
    if (u && !list.includes(u)) list.push(u);
  };

  if (artist) {
    const rawUrls = [artist.avatar, artist.background_image].filter(Boolean);
    for (const raw of rawUrls) {
      pushUnique(getUncroppedArtworkUrl(raw, maxSize));
    }
    if (artist.background_image) pushUnique(artist.background_image);
    if (artist.avatar) pushUnique(artist.avatar);
    return list;
  }

  const raw = song?.thumbnail;
  if (!raw) return list;

  if (raw.includes('i.ytimg.com')) {
    const maxres = raw.replace(/(?:hqdefault|mqdefault|sddefault|default)\.jpg/i, 'maxresdefault.jpg');
    if (maxres !== raw) pushUnique(maxres);
    pushUnique(raw);
    const hq = raw.replace(/(?:maxresdefault|mqdefault|sddefault|default)\.jpg/i, 'hqdefault.jpg');
    pushUnique(hq);
  } else {
    pushUnique(getUncroppedArtworkUrl(raw, maxSize));
    pushUnique(raw);
  }

  return list;
}
