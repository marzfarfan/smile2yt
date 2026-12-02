import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export const DATA_DIR = path.join(ROOT, 'data');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');   // downloaded audio + cover art
export const OUT_DIR = path.join(DATA_DIR, 'output');    // muxed mp4 ready for YouTube
export const PROFILE_DIR = path.join(DATA_DIR, 'browser-profile'); // persistent Smule login
export const TOKEN_PATH = path.join(DATA_DIR, 'token.json');       // YouTube refresh token
export const LOG_PATH = path.join(DATA_DIR, 'upload-log.json');    // idempotency ledger (YouTube)
export const CREDENTIALS_PATH = path.join(ROOT, 'credentials.json');

// Dailymotion keeps its own credentials and its own ledger so the two
// platforms can be run independently without interfering with each other.
export const DAILYMOTION_CREDENTIALS_PATH = path.join(ROOT, 'dailymotion.json'); // private API key
export const DAILYMOTION_LOG_PATH = path.join(DATA_DIR, 'dailymotion-log.json'); // idempotency ledger
export const YT_DM_LOG_PATH = path.join(DATA_DIR, 'dailymotion-yt-log.json'); // YouTube -> Dailymotion ledger
export const DM_YT_LOG_PATH = path.join(DATA_DIR, 'youtube-dm-log.json'); // Dailymotion -> YouTube ledger

export const DEFAULTS = {
  suffix: 'Versi Kelautan Dalam',
  privacy: 'public',
  categoryId: '10', // Music
  tags: ['Erra Fazira', 'Yang Terindah Hanyalah Sementara', 'Smule', 'cover', 'karaoke'],
};

for (const dir of [DATA_DIR, MEDIA_DIR, OUT_DIR, PROFILE_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}
