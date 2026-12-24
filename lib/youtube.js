const VIDEO_ID = /^[\w-]{11}$/;

export function parseVideoId(input) {
  let url;
  try {
    const text = String(input).trim();
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') {
    id = url.pathname.split('/')[1];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const [, first, second] = url.pathname.split('/');
    if (first === 'watch') id = url.searchParams.get('v');
    else if (['shorts', 'embed', 'live', 'v'].includes(first)) id = second;
  }
  return id && VIDEO_ID.test(id) ? id : null;
}

/** Builds "Artist - Song", taking the channel name as the artist if the title has none. */
export function formatTitle(title, channel = '') {
  // "Artist - Topic" channels are YouTube's auto-generated music, titled with the song alone.
  const isTopic = / - Topic$/i.test(channel);
  const artist = channel.replace(/( - Topic|\s*VEVO|\s+Official)$/i, '').trim();
  if (!artist || (!isTopic && /\s[-–—]\s/.test(title))) return title;

  const startsWithArtist =
    title.toLowerCase().startsWith(artist.toLowerCase()) &&
    /^\s*[-–—:|]/.test(title.slice(artist.length));
  return startsWithArtist ? title : `${artist} - ${title}`;
}

/** Resolves to "Artist - Song", or null if YouTube says the video can't be embedded. */
export async function fetchTitle(videoId) {
  const fallback = `YouTube video ${videoId}`;
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watchUrl)}`,
      { signal: AbortSignal.timeout(5000) },
    );
    if ([400, 401, 403, 404].includes(res.status)) return null;
    if (!res.ok) return fallback;
    const { title, author_name: channel } = await res.json();
    return title ? formatTitle(title, channel) : fallback;
  } catch {
    return fallback;
  }
}
