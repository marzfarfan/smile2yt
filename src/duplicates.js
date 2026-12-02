import { google } from 'googleapis';

/**
 * Title-based duplicate detection for the cross-platform commands.
 *
 * The ledgers already stop the tool re-uploading its own work. This catches the
 * other case: a video that was published to the channel by hand (or before the
 * ledger existed). The comparison ignores case, spacing and punctuation, because
 * Dailymotion and YouTube often tidy the same title differently; words and
 * numbers are kept, so "Pupus" and "Pupus live" stay different videos.
 */
export function normalizeTitle(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Every title currently on the authenticated YouTube channel. */
export async function listYouTubeTitles(auth) {
  const youtube = google.youtube({ version: 'v3', auth });
  const channel = await youtube.channels.list({ part: ['contentDetails'], mine: true });
  const uploads = channel.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  const titles = new Set();
  if (!uploads) return titles;

  let pageToken;
  do {
    const res = await youtube.playlistItems.list({
      part: ['snippet'],
      playlistId: uploads,
      maxResults: 50,
      pageToken,
    });
    for (const item of res.data.items ?? []) {
      const title = item.snippet?.title;
      if (title) titles.add(normalizeTitle(title));
    }
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return titles;
}

/** Every public video title on a Dailymotion channel (the public API needs no key). */
export async function listDailymotionTitles(profileId) {
  const titles = new Set();
  if (!profileId) return titles;

  for (let page = 1; page <= 100; page++) {
    const url =
      `https://api.dailymotion.com/user/${encodeURIComponent(profileId)}/videos` +
      `?fields=title&limit=100&page=${page}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Dailymotion title lookup failed: HTTP ${res.status}`);

    const data = await res.json();
    for (const video of data.list ?? []) {
      if (video.title) titles.add(normalizeTitle(video.title));
    }
    if (!data.has_more) break;
  }

  return titles;
}
