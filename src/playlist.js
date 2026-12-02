import { execFileSync } from 'node:child_process';
import { resolveYtDlp } from './ytdlp.js';

/**
 * Expand a playlist or channel URL into individual video URLs with yt-dlp.
 *
 * `--flat-playlist` asks the extractor for the entry list only — no media is
 * downloaded here. Titles are not trusted (Dailymotion often omits them), so
 * callers keep using the per-video metadata for the real title.
 *
 * A bare YouTube channel URL expands to sections ("Videos", "Shorts", ...)
 * instead of videos, so it is rewritten to the channel's public tabs. Unlisted
 * and private uploads are not part of those tabs; pass those by URL.
 */

const YOUTUBE_HOSTS = new Set(['youtube.com', 'm.youtube.com']);
const YOUTUBE_TABS = ['/videos', '/streams', '/shorts'];

/** Turn a bare YouTube channel link into its public video tabs. */
function youtubeChannelTabs(source) {
  let parsed;
  try {
    parsed = new URL(source);
  } catch {
    return null;
  }

  const host = parsed.hostname.replace(/^www\./, '');
  if (!YOUTUBE_HOSTS.has(host)) return null;
  if (parsed.searchParams.has('list') || parsed.searchParams.has('v')) return null;

  const pathname = parsed.pathname.replace(/\/+$/, '');
  const isChannel = /^\/(channel|user|c)\/[^/]+$/.test(pathname) || /^\/@[^/]+$/.test(pathname);
  if (!isChannel) return null;

  const base = `${parsed.origin}${pathname}`;
  return YOUTUBE_TABS.map((tab) => `${base}${tab}`);
}

function runListing(ytDlp, target) {
  let output;
  try {
    output = execFileSync(
      ytDlp.cmd,
      [...ytDlp.baseArgs, '--flat-playlist', '--dump-single-json', '--no-warnings', target],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
        timeout: 300_000,
      }
    );
  } catch (err) {
    const detail =
      String(err.stderr ?? '')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .pop() ?? err.message;
    throw new Error(`Could not list ${target}: ${String(detail).slice(0, 300)}`);
  }

  let data;
  try {
    data = JSON.parse(output);
  } catch {
    throw new Error(`yt-dlp returned unreadable JSON for ${target}`);
  }
  if (!data) return [];

  // A single video URL passed to --playlist comes back as a video, not a list.
  if (data._type === 'video') {
    const single = data.webpage_url ?? data.url;
    return single ? [{ url: single, title: data.title ?? null }] : [];
  }

  const raw = data.entries ?? [];
  const entries = raw
    .map((entry) => ({
      url: entry.webpage_url ?? entry.url ?? null,
      title: entry.title ?? null,
    }))
    .filter((entry) => typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url));

  if (raw.length && !entries.length) {
    throw new Error(
      `${target} lists ${raw.length} section(s), not videos — ` +
        'pass a playlist URL or a specific tab such as /videos'
    );
  }
  return entries;
}

export function listPlaylist(url, { onLog = () => {} } = {}) {
  const ytDlp = resolveYtDlp();
  if (!ytDlp) {
    throw new Error(
      'yt-dlp not found. Install it and retry:\n' +
        '  python -m pip install --user yt-dlp\n' +
        '  (or: scoop install yt-dlp / winget install yt-dlp)'
    );
  }

  const targets = youtubeChannelTabs(url) ?? [url];
  const entries = [];
  const seen = new Set();

  for (const [index, target] of targets.entries()) {
    onLog(`listing ${target} ...`);

    let listed;
    try {
      listed = runListing(ytDlp, target);
    } catch (err) {
      // A channel may simply have no Shorts or Streams tab.
      if (index === 0) throw err;
      onLog(`skipped ${target}: ${String(err.message).split('\n')[0]}`);
      continue;
    }

    let added = 0;
    for (const entry of listed) {
      if (seen.has(entry.url)) continue;
      seen.add(entry.url);
      entries.push(entry);
      added++;
    }
    if (targets.length > 1) onLog(`  ${added} video(s) from ${new URL(target).pathname}`);
  }

  return entries;
}
