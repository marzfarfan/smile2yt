#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { DEFAULTS, LOG_PATH, DAILYMOTION_LOG_PATH, YT_DM_LOG_PATH, DM_YT_LOG_PATH, OUT_DIR, MEDIA_DIR } from './config.js';
import { openBrowser, loginSmule, fetchRecording, deriveSongName, recordingKey } from './smule.js';
import { muxToVideo, durationSeconds, probe, remux } from './mux.js';
import { cleanupJob } from './cleanup.js';
import { YOUTUBE_MAX_UPLOADS, youtubeUploadsToday } from './quota.js';
import { runDoctor } from './doctor.js';
import { downloadYouTube, youtubeVideoId } from './youtubeDownload.js';
import { downloadDailymotion, dailymotionVideoId } from './dailymotionDownload.js';
import { listPlaylist } from './playlist.js';
import { listYouTubeTitles, listDailymotionTitles, normalizeTitle } from './duplicates.js';
import { authorize, getAuthorizedClient, uploadVideo, whoAmI } from './youtube.js';
import {
  getAccessToken as getDailymotionToken,
  readCredentials as readDailymotionCredentials,
  whoAmI as dailymotionWhoAmI,
  profileIdFromToken,
  uploadVideo as uploadDailymotionVideo,
  mapVisibility,
} from './dailymotion.js';

const HELP = `
smile2yt — move recordings between Smule, YouTube and Dailymotion

YouTube
  npm run login                     Log into Smule once (saves cookies)
  npm run auth                      Authorize YouTube once (saves refresh token)

  npm run run -- --url <smule-url> [options]
  npm run run -- --file queue.txt [options]
  npm run run -- --from <local-audio> --title "..." [options]

Dailymotion
  npm run dm:auth                   Check the API key and show the channel
  npm run dm:run -- --url <smule-url> [options]
  npm run dm:run -- --file queue.txt [options]
  npm run dm:upload -- --from <local-video> --title "..." [options]

YouTube -> Dailymotion
  npm run yt:run -- --url <youtube-url> [options]
  npm run yt:run -- --file yt-queue.txt [options]
  npm run yt:run -- --playlist <youtube-playlist-url> [options]

Dailymotion -> YouTube
  npm run dm:yt -- --url <dailymotion-url> [options]
  npm run dm:yt -- --file dm-queue.txt [options]
  npm run dm:yt -- --channel <dailymotion-channel-url> [options]

Diagnostics
  npm run doctor                    Check Node, ffmpeg, yt-dlp, logins and keys

Options
  --url <url>            Source URL: Smule, YouTube or Dailymotion (repeatable)
  --file <path>          Text file of URLs, one per line (optional "| title" per line)
  --from <path>          Skip the download; use an audio/video file you already have
  --title <text>         Exact title (overrides auto-derived song name)
  --suffix <text>        Appended to the song name (default: "${DEFAULTS.suffix}")
  --description <text>   Video description
  --tags <a,b,c>         Comma-separated tags
  --privacy <status>     public | unlisted | private (default: public)
  --category <id>        YouTube category id (default: 10 = Music)
  --dm-category <name>   Dailymotion category (default: music)
  --headless             Run the Smule browser invisibly
  --yes                  Do not ask for confirmation before uploading
  --force                Re-download / re-upload even if already done
  --keep-files           Keep downloaded media after a successful upload
  --allow-short          Upload even if the video is suspiciously short
  --wait <minutes>       Keep retrying while Smule re-processes an archived
                         recording (default: 10, 0 = fail immediately)
  --dry-run              Prepare the video but do not upload
  --playlist <url>       Queue every video in a playlist or channel (repeatable)
  --channel <url>        Same as --playlist
  --skip-existing        Skip videos whose title is already on the destination
  --limit <n>            Process at most n jobs (including playlist/channel videos)
  --ignore-quota         Upload even if today's YouTube quota is used up
  -h, --help             Show this help
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: 'string', multiple: true },
    file: { type: 'string' },
    from: { type: 'string' },
    title: { type: 'string' },
    suffix: { type: 'string', default: DEFAULTS.suffix },
    description: { type: 'string' },
    'description-file': { type: 'string' },
    tags: { type: 'string' },
    privacy: { type: 'string', default: DEFAULTS.privacy },
    category: { type: 'string', default: DEFAULTS.categoryId },
    'dm-category': { type: 'string', default: 'music' },
    headless: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    'keep-files': { type: 'boolean', default: false },
    'allow-short': { type: 'boolean', default: false },
    wait: { type: 'string', default: '10' },
    'dry-run': { type: 'boolean', default: false },
    playlist: { type: 'string', multiple: true },
    channel: { type: 'string', multiple: true },
    'skip-existing': { type: 'boolean', default: false },
    limit: { type: 'string' },
    'ignore-quota': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const command = positionals[0] ?? 'help';
const log = (msg) => console.log(`  ${msg}`);

/**
 * Smule transcodes archived performances on demand, and the "Almost Ready"
 * banner does not always render. A page can therefore load once with no media
 * and play fine a minute later, so retry the whole capture until --wait runs out.
 */
async function fetchRecordingWithRetry(context, url, { waitMs, onLog }) {
  const deadline = Date.now() + waitMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchRecording(context, url, {
        onLog,
        readyTimeoutMs: Math.max(0, deadline - Date.now()),
      });
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      onLog(`attempt ${attempt} found no media — Smule may still be processing it; retrying in 45s`);
      await new Promise((r) => setTimeout(r, 45_000));
    }
  }
}

function readLog(file = LOG_PATH) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function writeLog(data, file = LOG_PATH) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

const MEDIA_FILE_RE = /\.(mp4|m4a|mp3|aac|ogg|oga|wav|opus|m4v|webm|ts)$/i;

/** Reuse an earlier download so re-runs do not hit Smule again. */
function cachedMedia(key) {
  try {
    const files = fs.readdirSync(MEDIA_DIR);
    const media = files.find((n) => n.startsWith(`${key}.`) && MEDIA_FILE_RE.test(n));
    const cover = files.find((n) => n.startsWith(`${key}-cover.`));
    const metaFile = files.find((n) => n === `${key}.json`);
    let meta = {};
    if (metaFile) {
      try {
        meta = JSON.parse(fs.readFileSync(path.join(MEDIA_DIR, metaFile), 'utf8'));
      } catch {
        /* ignore corrupt metadata */
      }
    }
    return {
      audioPath: media ? path.join(MEDIA_DIR, media) : null,
      coverPath: cover ? path.join(MEDIA_DIR, cover) : null,
      meta,
    };
  } catch {
    return { audioPath: null, coverPath: null, meta: {} };
  }
}

/**
 * Reuse a cross-platform download left behind by a failed upload, so a retry
 * does not re-fetch a 100 MB video. `--force` always downloads again.
 */
function cachedUrlDownload(id, outPath) {
  if (values.force) return null;
  const infoPath = path.join(MEDIA_DIR, `${id}.info.json`);
  if (!fs.existsSync(outPath) || !fs.existsSync(infoPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    return {
      key: id,
      audioPath: outPath,
      infoPath,
      meta,
      title: meta.title ?? null,
      description: meta.description ?? null,
      tags: Array.isArray(meta.tags) ? meta.tags : [],
    };
  } catch {
    return null;
  }
}

function applyLimit(jobs) {
  if (values.limit === undefined) return jobs;
  const limit = Number(values.limit);
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new Error(`--limit must be a positive number (got: ${values.limit})`);
  }
  return jobs.slice(0, Math.floor(limit));
}

/**
 * YouTube allows about six uploads per day. Both YouTube-uploading pipelines
 * share the quota, so count today's entries in both ledgers and trim the batch
 * instead of letting it fail halfway with "Quota exceeded".
 */
function applyYouTubeQuota(jobs) {
  if (values['dry-run'] || values['ignore-quota']) return jobs;

  const used = youtubeUploadsToday();
  const left = Math.max(0, YOUTUBE_MAX_UPLOADS - used);

  if (left === 0) {
    throw new Error(
      `YouTube quota used up: ${used}/${YOUTUBE_MAX_UPLOADS} uploads already today.\n` +
        `  It resets at midnight Pacific — re-run then, or pass --ignore-quota to try anyway.`
    );
  }
  if (jobs.length > left) {
    log(
      `YouTube quota: ${used}/${YOUTUBE_MAX_UPLOADS} uploads used today — doing ${left} now; ` +
        `leaving ${jobs.length - left} for tomorrow (or pass --ignore-quota).`
    );
    return jobs.slice(0, left);
  }
  return jobs;
}

function buildJobs() {
  if (values.from) {
    return [{ kind: 'local', file: values.from, title: values.title ?? path.parse(values.from).name }];
  }

  const jobs = [];
  for (const url of values.url ?? []) jobs.push({ kind: 'smule', url, title: values.title });

  if (values.file) {
    const lines = fs
      .readFileSync(values.file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    for (const line of lines) {
      const [url, title] = line.split('|').map((s) => s.trim());
      if (url) jobs.push({ kind: 'smule', url, title: title || values.title });
    }
  }

  return applyLimit(jobs);
}

/** URL list for the cross-platform commands (YouTube <-> Dailymotion). */
function buildUrlJobs() {
  const jobs = [];
  for (const url of values.url ?? []) jobs.push({ url, title: null });

  if (values.file) {
    const lines = fs
      .readFileSync(values.file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    for (const line of lines) {
      const [url, title] = line.split('|').map((s) => s.trim());
      if (url) jobs.push({ url, title: title || null });
    }
  }
  return applyLimit(jobs);
}

/**
 * Add every video from --playlist / --channel to the queue.
 *
 * Works for any URL yt-dlp can list (YouTube channel or playlist, Dailymotion
 * channel or playlist). Entries are deduped by platform id, so a video that is
 * both in --url and in the playlist is only fetched once. Titles are left null
 * on purpose: flat listings are not trustworthy (Dailymotion returns
 * "undefined"), and each video's own metadata supplies the real title.
 */
async function expandSources(jobs, idOf) {
  const sources = [...(values.playlist ?? []), ...(values.channel ?? [])];
  if (!sources.length) return jobs;

  const seen = new Set(jobs.map((job) => idOf(job.url)).filter(Boolean));
  const expanded = [...jobs];

  for (const source of sources) {
    const entries = await listPlaylist(source, { onLog: log });
    let added = 0;
    for (const entry of entries) {
      const id = idOf(entry.url);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      expanded.push({ url: entry.url, title: null });
      added++;
    }
    log(`found ${entries.length} video(s) at ${source} — ${added} new`);
    if (entries.length && !added) {
      log('note: none of those links match this command — check the URL or direction.');
    }
  }

  return expanded;
}

async function confirm(prompt) {
  if (values.yes || !process.stdin.isTTY) return true;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`  ${prompt} [Y/n] `);
  rl.close();
  return !/^n/i.test(answer.trim());
}

function buildDescription(song, artist, sourceUrl) {
  if (values['description-file']) return fs.readFileSync(values['description-file'], 'utf8');
  if (values.description) return values.description;

  const lines = [`Cover of "${song ?? 'unknown song'}"${artist ? ` by ${artist}` : ''}.`, ''];
  lines.push('Performed and recorded on Smule.');
  if (sourceUrl) lines.push('', `Original recording: ${sourceUrl}`);
  return lines.join('\n');
}

async function runPipeline(jobs, platform = 'youtube') {
  const toYouTube = platform === 'youtube';
  const logPath = toYouTube ? LOG_PATH : DAILYMOTION_LOG_PATH;
  const uploadLog = readLog(logPath);
  if (toYouTube) jobs = applyYouTubeQuota(jobs);
  let auth = null;
  let dm = null;
  let context = null;
  const getContext = async () => (context ??= await openBrowser({ headless: values.headless }));

  try {
    if (!values['dry-run']) {
      if (toYouTube) {
        auth = await getAuthorizedClient();
        log(`YouTube channel: ${await whoAmI(auth).catch(() => '(unknown)')}`);
      } else {
        const configuredProfileId = readDailymotionCredentials().profileId;
        const token = await getDailymotionToken();
        const profile = await dailymotionWhoAmI(token).catch(() => ({}));
        dm = {
          token,
          profileId: configuredProfileId ?? profile.profileId ?? profileIdFromToken(token) ?? null,
          name: profile.displayName ?? '(unknown)',
        };
        log(`Dailymotion channel: ${dm.name}${dm.profileId ? ` (${dm.profileId})` : ''}`);
        if (values.privacy === 'unlisted') {
          log('note: Dailymotion has no "unlisted" setting — uploading as private');
        }
      }
    }

    for (const [i, job] of jobs.entries()) {
      console.log(`\n[${i + 1}/${jobs.length}] ${job.url ?? job.file}`);

      let key;
      let audioPath;
      let coverPath = null;
      let song = null;
      let artist = null;

      if (job.kind === 'smule') {
        key = recordingKey(job.url);
        if (uploadLog[key] && !values.force) {
          log(`already uploaded as ${uploadLog[key].videoId} — skipping (use --force to redo)`);
          continue;
        }
        const cached = values.force ? null : cachedMedia(key);
        let meta;
        if (cached?.audioPath) {
          audioPath = cached.audioPath;
          coverPath = cached.coverPath;
          meta = cached.meta;
          log(`reusing download ${path.basename(audioPath)} (use --force to re-fetch)`);
        } else {
          const got = await fetchRecordingWithRetry(await getContext(), job.url, {
            onLog: log,
            waitMs: Math.max(0, Number(values.wait) || 0) * 60_000,
          });
          audioPath = got.audioPath;
          coverPath = got.coverPath;
          meta = got.meta;
        }
        const derived = deriveSongName(meta);
        song = derived.song;
        artist = derived.artist;
        log(`song detected: ${song ?? '(none)'}${artist ? ` — ${artist}` : ''}`);
      } else {
        key = path.parse(job.file).name;
        audioPath = job.file;
        song = job.title;
      }

      if (!fs.existsSync(audioPath)) throw new Error(`Audio file not found: ${audioPath}`);

      const title = (job.title ?? `${song ?? 'Smule cover'} ${values.suffix}`).replace(/\s+/g, ' ').trim();

      console.log(`\n  Title:    ${title}`);
      console.log(`  Privacy:  ${toYouTube ? values.privacy : mapVisibility(values.privacy)}`);
      console.log(`  File:     ${path.basename(audioPath)}`);

      const outPath = path.join(OUT_DIR, `${key}.mp4`);
      if (!fs.existsSync(outPath) || values.force) {
        const info = await probe(audioPath);
        if (info.hasVideo) {
          log('source already contains video — repackaging without re-encoding...');
          await remux({ input: audioPath, outPath });
        } else {
          log('building video (cover art + audio)...');
          await muxToVideo({ audioPath, imagePath: coverPath, outPath });
        }
        const dur = await durationSeconds(outPath);
        if (dur) log(`video length: ${Math.floor(dur / 60)}m ${Math.round(dur % 60)}s`);

        // Guard against uploading a preview clip or a single HLS segment.
        const MIN_PLAUSIBLE = 45;
        if (dur && dur < MIN_PLAUSIBLE && !values['allow-short']) {
          throw new Error(
            `Refusing to upload: the video is only ${Math.round(dur)}s long, which looks like a\n` +
              `  truncated download rather than a full performance.\n` +
              `  Re-run with --force to re-download. If it really is that short, add --allow-short.`
          );
        }
      } else {
        log(`reusing existing video ${path.basename(outPath)}`);
      }

      if (values['dry-run']) {
        log(`dry run — prepared ${outPath}, nothing uploaded`);
        continue;
      }

      if (!(await confirm(`Upload to ${toYouTube ? 'YouTube' : 'Dailymotion'} now?`))) {
        log('skipped');
        continue;
      }

      const tags = values.tags ? values.tags.split(',').map((t) => t.trim()).filter(Boolean) : DEFAULTS.tags;
      const description = buildDescription(song, artist, job.url);

      let videoId;
      let watchUrl;

      if (toYouTube) {
        const result = await uploadVideo(auth, {
          file: outPath,
          title,
          description,
          tags,
          privacy: values.privacy,
          categoryId: values.category,
          onProgress: log,
        });
        videoId = result.id;
        watchUrl = `https://youtu.be/${videoId}`;
      } else {
        const result = await uploadDailymotionVideo(dm.token, {
          file: outPath,
          title,
          description,
          tags,
          visibility: mapVisibility(values.privacy),
          category: values['dm-category'],
          profileId: dm.profileId,
          onProgress: log,
        });
        videoId = result.videoId;
        watchUrl = `https://www.dailymotion.com/video/${videoId}`;
      }

      uploadLog[key] = {
        videoId,
        url: watchUrl,
        title,
        privacy: values.privacy,
        sourceUrl: job.url ?? null,
        uploadedAt: new Date().toISOString(),
      };
      writeLog(uploadLog, logPath);

      if (!values['keep-files']) {
        const cleaned = cleanupJob(key, {
          protectPath: job.kind === 'local' ? audioPath : null,
        });
        if (cleaned.count) {
          log(`removed ${cleaned.count} working file(s), ${cleaned.mb.toFixed(1)} MB freed`);
        }
      }

      console.log(`\n  Done: ${watchUrl}  (${values.privacy})`);
    }
  } finally {
    await context?.close().catch(() => {});
  }
}

async function main() {
  if (values.help || command === 'help') {
    console.log(HELP);
    return;
  }

  switch (command) {
    case 'login':
      await loginSmule({ headless: values.headless });
      return;

    case 'auth':
      await authorize();
      return;

    case 'dm-auth': {
      const token = await getDailymotionToken({ force: true });
      const profile = await dailymotionWhoAmI(token);
      console.log('\n  Dailymotion API key OK.');
      console.log(
        `  Channel: ${profile.displayName}${profile.profileId ? ` (${profile.profileId})` : ''}\n`
      );
      return;
    }

    case 'doctor': {
      await runDoctor();
      return;
    }

    case 'download': {
      const jobs = buildJobs().filter((j) => j.kind === 'smule');
      if (!jobs.length) throw new Error('Nothing to download. Pass --url or --file.');
      const context = await openBrowser({ headless: values.headless });
      try {
        for (const job of jobs) {
          console.log(`\n${job.url}`);
          await fetchRecording(context, job.url, { onLog: log });
        }
      } finally {
        await context.close().catch(() => {});
      }
      return;
    }

    case 'upload': {
      const jobs = buildJobs();
      if (!jobs.length) throw new Error('Nothing to upload. Pass --from or --url.');
      await runPipeline(jobs);
      return;
    }

    case 'dm-upload': {
      const jobs = buildJobs();
      if (!jobs.length) throw new Error('Nothing to upload. Pass --from or --url.');
      await runPipeline(jobs, 'dailymotion');
      return;
    }

    case 'dm-run': {
      const jobs = buildJobs();
      if (!jobs.length) {
        if (values.file) {
          console.log(`\n  Nothing pending: ${values.file} has no uncommented URLs.\n`);
          return;
        }
        console.log(HELP);
        throw new Error('Nothing to do. Pass --url, --file, or --from.');
      }
      await runPipeline(jobs, 'dailymotion');
      return;
    }

    case 'yt-run': {
      let jobs = buildUrlJobs();
      jobs = await expandSources(jobs, youtubeVideoId);
      jobs = applyLimit(jobs);
      if (!jobs.length) throw new Error('Nothing to do. Pass --url, --file, --playlist or --channel.');
      const token = await getDailymotionToken();
      const configuredProfileId = readDailymotionCredentials().profileId;
      const profile = await dailymotionWhoAmI(token).catch(() => ({}));
      const dm = { token, profileId: configuredProfileId ?? profile.profileId ?? profileIdFromToken(token) ?? null, name: profile.displayName ?? '(unknown)' };
      log(`Dailymotion channel: ${dm.name}${dm.profileId ? ` (${dm.profileId})` : ''}`);
      if (values.privacy === 'unlisted') log('note: Dailymotion has no "unlisted" setting — uploading as private');

      const logPath = YT_DM_LOG_PATH;
      const uploadLog = readLog(logPath);

      let existingTitles = null;
      if (values['skip-existing'] && !values.force) {
        if (!dm.profileId) {
          log('duplicate check skipped: no Dailymotion profile id');
        } else {
          try {
            existingTitles = await listDailymotionTitles(dm.profileId);
            log(`duplicate check: ${existingTitles.size} title(s) already on Dailymotion`);
          } catch (err) {
            log(`duplicate check skipped: ${err.message}`);
          }
        }
      }

      for (const [i, job] of jobs.entries()) {
        console.log(`\n[${i + 1}/${jobs.length}] ${job.url}`);
        const id = youtubeVideoId(job.url);
        if (!id) throw new Error(`Could not parse a YouTube video id from: ${job.url}`);
        if (uploadLog[id] && !values.force) {
          log(`already uploaded as ${uploadLog[id].videoId} — skipping (use --force to redo)`);
          continue;
        }

        const outPath = path.join(OUT_DIR, `${id}.mp4`);
        let got = cachedUrlDownload(id, outPath);
        if (got) {
          log(`reusing previous download ${path.basename(outPath)} (use --force to re-fetch)`);
        } else {
          got = await downloadYouTube(job.url, { onLog: log });
        }

        const title = (job.title ?? values.title ?? got.title ?? 'YouTube video').replace(/\s+/g, ' ').trim().slice(0, 255);
        const tags = values.tags
          ? values.tags.split(',').map((t) => t.trim()).filter(Boolean)
          : got.tags.length
            ? got.tags.slice(0, 20)
            : DEFAULTS.tags;
        const description = (values.description ?? got.description ?? '').slice(0, 3000);

        console.log(`\n  Title:    ${title}`);
        console.log(`  Privacy:  ${mapVisibility(values.privacy)}`);
        console.log(`  File:     ${path.basename(outPath)}`);

        if (existingTitles?.has(normalizeTitle(title))) {
          log('already on Dailymotion with this title — skipping (use --force to redo)');
          if (!values['keep-files']) {
            const cleaned = cleanupJob(id);
            if (cleaned.count) log(`removed ${cleaned.count} working file(s), ${cleaned.mb.toFixed(1)} MB freed`);
          }
          continue;
        }

        if (!fs.existsSync(outPath) || values.force) {
          const info = await probe(got.audioPath);
          if (info.hasVideo) {
            log('source already contains video — repackaging without re-encoding...');
            await remux({ input: got.audioPath, outPath });
          } else {
            await muxToVideo({ audioPath: got.audioPath, imagePath: null, outPath });
          }
        }

        if (values['dry-run']) {
          log(`dry run — prepared ${outPath}`);
          continue;
        }
        if (!(await confirm('Upload to Dailymotion now?'))) {
          log('skipped');
          continue;
        }

        const result = await uploadDailymotionVideo(dm.token, {
          file: outPath,
          title,
          description,
          tags,
          visibility: mapVisibility(values.privacy),
          category: values['dm-category'],
          profileId: dm.profileId,
          onProgress: log,
        });
        uploadLog[id] = {
          videoId: result.videoId,
          url: `https://www.dailymotion.com/video/${result.videoId}`,
          title,
          privacy: values.privacy,
          sourceUrl: job.url,
          uploadedAt: new Date().toISOString(),
        };
        writeLog(uploadLog, logPath);

        if (!values['keep-files']) {
          const cleaned = cleanupJob(id);
          if (cleaned.count) log(`removed ${cleaned.count} working file(s), ${cleaned.mb.toFixed(1)} MB freed`);
        }
        console.log(`\n  Done: https://www.dailymotion.com/video/${result.videoId}  (${values.privacy})`);
      }
      return;
    }

    case 'dm-yt-run': {
      let jobs = buildUrlJobs();
      jobs = await expandSources(jobs, dailymotionVideoId);
      jobs = applyLimit(jobs);
      if (!jobs.length) throw new Error('Nothing to do. Pass --url, --file, --playlist or --channel.');
      jobs = applyYouTubeQuota(jobs);
      const auth = await getAuthorizedClient();
      log(`YouTube channel: ${await whoAmI(auth).catch(() => '(unknown)')}`);

      const logPath = DM_YT_LOG_PATH;
      const uploadLog = readLog(logPath);

      let existingTitles = null;
      if (values['skip-existing'] && !values.force) {
        try {
          existingTitles = await listYouTubeTitles(auth);
          log(`duplicate check: ${existingTitles.size} title(s) already on YouTube`);
        } catch (err) {
          log(`duplicate check skipped: ${err.message}`);
        }
      }

      for (const [i, job] of jobs.entries()) {
        console.log(`\n[${i + 1}/${jobs.length}] ${job.url}`);
        const id = dailymotionVideoId(job.url);
        if (!id) throw new Error(`Could not parse a Dailymotion video id from: ${job.url}`);
        if (uploadLog[id] && !values.force) {
          log(`already uploaded as ${uploadLog[id].videoId} — skipping (use --force to redo)`);
          continue;
        }

        const outPath = path.join(OUT_DIR, `${id}.mp4`);
        let got = cachedUrlDownload(id, outPath);
        if (got) {
          log(`reusing previous download ${path.basename(outPath)} (use --force to re-fetch)`);
        } else {
          got = await downloadDailymotion(job.url, { onLog: log });
        }

        const title = (job.title ?? values.title ?? got.title ?? 'Dailymotion video').replace(/\s+/g, ' ').trim().slice(0, 100);
        const tags = values.tags
          ? values.tags.split(',').map((t) => t.trim()).filter(Boolean)
          : got.tags.length
            ? got.tags.slice(0, 20)
            : DEFAULTS.tags;
        const description = (values.description ?? got.description ?? '').slice(0, 5000);

        console.log(`\n  Title:    ${title}`);
        console.log(`  Privacy:  ${values.privacy}`);
        console.log(`  File:     ${path.basename(outPath)}`);

        if (existingTitles?.has(normalizeTitle(title))) {
          log('already on YouTube with this title — skipping (use --force to redo)');
          if (!values['keep-files']) {
            const cleaned = cleanupJob(id);
            if (cleaned.count) log(`removed ${cleaned.count} working file(s), ${cleaned.mb.toFixed(1)} MB freed`);
          }
          continue;
        }

        if (!fs.existsSync(outPath) || values.force) {
          const info = await probe(got.audioPath);
          if (info.hasVideo) {
            log('source already contains video — repackaging without re-encoding...');
            await remux({ input: got.audioPath, outPath });
          } else {
            await muxToVideo({ audioPath: got.audioPath, imagePath: null, outPath });
          }
        }

        if (values['dry-run']) {
          log(`dry run — prepared ${outPath}`);
          continue;
        }
        if (!(await confirm('Upload to YouTube now?'))) {
          log('skipped');
          continue;
        }

        const result = await uploadVideo(auth, {
          file: outPath,
          title,
          description,
          tags,
          privacy: values.privacy,
          categoryId: values.category,
          onProgress: log,
        });
        const videoId = result.id;
        uploadLog[id] = {
          videoId,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          title,
          privacy: values.privacy,
          sourceUrl: job.url,
          uploadedAt: new Date().toISOString(),
        };
        writeLog(uploadLog, logPath);

        if (!values['keep-files']) {
          const cleaned = cleanupJob(id);
          if (cleaned.count) log(`removed ${cleaned.count} working file(s), ${cleaned.mb.toFixed(1)} MB freed`);
        }
        console.log(`\n  Done: https://www.youtube.com/watch?v=${videoId}  (${values.privacy})`);
      }
      return;
    }

    case 'run': {
      const jobs = buildJobs();
      if (!jobs.length) {
        if (values.file) {
          console.log(`\n  Nothing pending: ${values.file} has no uncommented URLs.\n`);
          return;
        }
        console.log(HELP);
        throw new Error('Nothing to do. Pass --url, --file, or --from.');
      }
      await runPipeline(jobs);
      return;
    }

    default:
      console.log(HELP);
      throw new Error(`Unknown command: ${command}`);
  }
}

main().catch((err) => {
  console.error(`\n  Error: ${err.message}\n`);
  process.exitCode = 1;
});
