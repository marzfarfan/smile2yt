import { ytDlpFetch, ytDlpAvailable } from './ytdlp.js';

export { ytDlpAvailable };

export function youtubeVideoId(url) {
  const m = String(url).match(/(?:v=|youtu\.be\/|shorts\/|live\/|embed\/)([A-Za-z0-9_-]{6,})/);
  return m ? m[1] : null;
}

export async function downloadYouTube(url, { onLog = () => {} } = {}) {
  const id = youtubeVideoId(url);
  if (!id) throw new Error(`Could not parse a YouTube video id from: ${url}`);

  const { mediaPath, infoPath, meta } = ytDlpFetch(url, { id, onLog });

  return {
    key: id,
    audioPath: mediaPath,
    coverPath: null,
    infoPath,
    meta,
    title: meta.title ?? null,
    description: meta.description ?? null,
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    uploader: meta.uploader ?? meta.channel ?? null,
  };
}
