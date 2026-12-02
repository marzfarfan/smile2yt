import fs from 'node:fs';
import { LOG_PATH, DM_YT_LOG_PATH } from './config.js';

/**
 * YouTube's free quota is 10,000 units per day and one upload costs 1,600, so
 * six uploads fit. The quota day resets at midnight Pacific, not on a rolling
 * 24-hour window, so the day key is computed in America/Los_Angeles.
 */
export const YOUTUBE_UPLOAD_COST = 1600;
export const YOUTUBE_DAILY_QUOTA = 10_000;
export const YOUTUBE_MAX_UPLOADS = Number(
  process.env.YOUTUBE_DAILY_UPLOADS ?? Math.floor(YOUTUBE_DAILY_QUOTA / YOUTUBE_UPLOAD_COST)
);

export function pacificDay(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function countUploadsOn(day, files) {
  let count = 0;
  for (const file of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    for (const entry of Object.values(data ?? {})) {
      const at = entry?.uploadedAt ? new Date(entry.uploadedAt) : null;
      if (at && !Number.isNaN(at.getTime()) && pacificDay(at) === day) count++;
    }
  }
  return count;
}

/** Uploads recorded today across both YouTube-uploading pipelines. */
export function youtubeUploadsToday(files = [LOG_PATH, DM_YT_LOG_PATH]) {
  return countUploadsOn(pacificDay(), files);
}
