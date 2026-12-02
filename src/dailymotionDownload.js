import { ytDlpFetch } from './ytdlp.js';

export function dailymotionVideoId(url) {
  const m = String(url).match(/(?:dailymotion\.com\/(?:video|embed\/video)\/|dai\.ly\/)([A-Za-z0-9]{5,})/);
  return m ? m[1] : null;
}

export async function downloadDailymotion(url, { onLog = () => {} } = {}) {
  const id = dailymotionVideoId(url);
  if (!id) throw new Error(`Could not parse a Dailymotion video id from: ${url}`);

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
