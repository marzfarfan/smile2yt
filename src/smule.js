import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { DATA_DIR, MEDIA_DIR, PROFILE_DIR } from './config.js';
import { probe } from './mux.js';

const MEDIA_EXT_RE = /\.(m4a|mp3|aac|ogg|oga|wav|opus|mp4|m4v|webm)(\?|#|$)/i;
const MIN_BYTES = 150_000; // ignore previews / UI sounds
const SKIP_HOST_RE = /(googlevideo|doubleclick|googletagmanager|facebook|sentry|hotjar|segment)/i;
const MIN_REAL_SECONDS = 60; // anything shorter is a preview, not a song

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Race a promise against a timer so a stalled network body can never hang the run. */
const settle = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);

const TMP_DIR = path.join(DATA_DIR, 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });

async function launchPersistent(options) {
  const attempts = [{ channel: 'chrome' }, { channel: 'msedge' }, {}];
  let lastErr;
  for (const extra of attempts) {
    try {
      return await chromium.launchPersistentContext(PROFILE_DIR, { ...options, ...extra });
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Could not launch a browser (tried Chrome, Edge, bundled Chromium).\n` +
      `Install Chrome, or run: npx playwright install chromium\n\n${lastErr?.message ?? ''}`
  );
}

export async function openBrowser({ headless = false } = {}) {
  return launchPersistent({
    headless,
    viewport: { width: 1366, height: 900 },
    userAgent: UA,
    locale: 'en-US',
    args: ['--disable-blink-features=AutomationControlled', '--no-default-browser-check'],
    ignoreDefaultArgs: ['--enable-automation'],
  });
}

/**
 * Open Smule and wait for the human to log in. Cookies persist for future runs.
 * Detects success by watching for a new auth-ish cookie, so it works whether or
 * not there is an interactive terminal attached.
 */
export async function loginSmule({ headless = false, timeoutMs = 600_000 } = {}) {
  const context = await openBrowser({ headless });
  const page = context.pages()[0] ?? (await context.newPage());

  const baseline = new Set((await context.cookies().catch(() => [])).map((c) => c.name));

  await page.goto('https://www.smule.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});

  console.log('\n  A Chrome window is open at smule.com.');
  console.log('  Sign into your Smule account there (and clear any Cloudflare check).');
  console.log('  This window closes by itself once the login is detected.\n');

  const enter = new Promise((resolve) => {
    if (!process.stdin.isTTY) return; // no terminal: rely on cookie detection
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', () => resolve('enter'));
  });

  const poll = (async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const cookies = await context.cookies().catch(() => []);
      const fresh = cookies.filter(
        (c) => !baseline.has(c.name) && /session|auth|token|uid|user|login|identity/i.test(c.name)
      );
      if (fresh.length) return fresh.map((c) => c.name).join(', ');
    }
    return null;
  })();

  const result = await Promise.race([enter, poll]);

  if (!result) {
    await context.close().catch(() => {});
    throw new Error(
      'Timed out waiting for a Smule login. Re-run: npm run login\n' +
        '  (If you did sign in, Smule may be using a cookie name we do not recognise yet.)'
    );
  }

  console.log(`  Login detected (${result}).`);

  // Smule's auth cookie (_smule_session) is a session cookie, which Chrome
  // discards when the browser closes. Re-add every cookie with a long expiry
  // so the login survives into future runs.
  const cookies = await context.cookies().catch(() => []);
  const oneYear = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
  const persisted = cookies.map((c) => ({ ...c, expires: c.expires > 0 ? c.expires : oneYear }));
  await context.addCookies(persisted).catch(() => {});

  console.log('  Profile saved to data/browser-profile\n');
  await context.close().catch(() => {});
}

function extFromContentType(ct = '') {
  const c = ct.toLowerCase();
  if (c.includes('mpeg') && c.includes('audio')) return 'mp3';
  if (c.includes('aac')) return 'aac';
  if (c.includes('ogg')) return 'ogg';
  if (c.includes('wav')) return 'wav';
  if (c.includes('webm')) return 'webm';
  if (c.includes('mp2t')) return 'ts';
  if (c.includes('audio')) return 'm4a';
  if (c.includes('video')) return 'mp4';
  return null;
}

/* ---------------------------------------------------------------- HLS support */

async function fetchText(context, url, referer) {
  const res = await context.request.get(url, { headers: { referer }, timeout: 30_000 });
  if (!res.ok()) throw new Error(`playlist request failed: HTTP ${res.status()}`);
  return res.text();
}

function parsePlaylist(text, baseUrl) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const abs = (u) => new URL(u, baseUrl).toString();

  if (text.includes('#EXT-X-STREAM-INF')) {
    const variants = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      const bw = Number(lines[i].match(/BANDWIDTH=(\d+)/)?.[1] ?? 0);
      const uri = lines[i + 1];
      if (uri && !uri.startsWith('#')) variants.push({ bandwidth: bw, url: abs(uri) });
    }
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return { type: 'master', variants };
  }

  const segments = [];
  const lastEnd = new Map();
  let range = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const [lengthRaw, offsetRaw] = line.slice('#EXT-X-BYTERANGE:'.length).split('@');
      range = {
        length: Number(lengthRaw),
        // An omitted offset continues from the previous range of the same file.
        offset: offsetRaw === undefined ? null : Number(offsetRaw),
      };
      continue;
    }
    if (line.startsWith('#')) continue;

    const url = abs(line);
    if (range && range.offset === null) range.offset = lastEnd.get(url) ?? 0;
    if (range) lastEnd.set(url, range.offset + range.length);

    segments.push({ url, range });
    range = null;
  }

  return {
    type: 'media',
    segments,
    encrypted: /#EXT-X-KEY:METHOD=AES-128/.test(text),
    targetDuration: Number(text.match(/#EXT-X-TARGETDURATION:(\d+)/)?.[1] ?? 0),
  };
}

/**
 * Video performances are streamed as HLS: a master playlist pointing at a media
 * playlist, which lists every ~10s .ts segment. Fetching only the first segment
 * is what produced 10-second uploads, so walk the whole playlist.
 */
async function downloadHls(context, playlistUrl, referer, onLog) {
  let text = await fetchText(context, playlistUrl, referer);
  let parsed = parsePlaylist(text, playlistUrl);

  if (parsed.type === 'master') {
    if (!parsed.variants.length) throw new Error('master playlist listed no variants');
    const best = parsed.variants[0];
    onLog(`HLS master: ${parsed.variants.length} variants, using ${Math.round(best.bandwidth / 1000)} kbps`);
    text = await fetchText(context, best.url, referer);
    parsed = parsePlaylist(text, best.url);
  }

  if (parsed.encrypted) {
    throw new Error('HLS stream is AES-128 encrypted; cannot fetch segments directly');
  }
  if (!parsed.segments.length) throw new Error('media playlist listed no segments');

  const expected = parsed.segments.length * parsed.targetDuration;
  const uniqueUrls = new Set(parsed.segments.map((s) => s.url));

  let buffer;

  if (uniqueUrls.size === 1) {
    // Every segment is a byte range of the same asset, so fetch that asset once.
    const [only] = uniqueUrls;
    onLog(`HLS: ${parsed.segments.length} byte-range segments of one file (~${expected}s)`);
    const res = await context.request.get(only, { headers: { referer }, timeout: 120_000 });
    if (!res.ok()) throw new Error(`media file -> HTTP ${res.status()}`);
    buffer = await res.body();
  } else {
    onLog(`HLS: ${parsed.segments.length} segments (~${expected}s total)`);
    const chunks = [];
    for (const [i, segment] of parsed.segments.entries()) {
      const headers = { referer };
      if (segment.range) {
        headers.range = `bytes=${segment.range.offset}-${segment.range.offset + segment.range.length - 1}`;
      }
      const res = await context.request.get(segment.url, { headers, timeout: 60_000 });
      if (!res.ok()) throw new Error(`segment ${i + 1}/${parsed.segments.length} -> HTTP ${res.status()}`);
      chunks.push(await res.body());
      if ((i + 1) % 10 === 0) onLog(`  fetched ${i + 1}/${parsed.segments.length} segments`);
    }
    buffer = Buffer.concat(chunks);
  }

  // Verify we actually got a full-length track, not one segment.
  const info = await durationOfBuffer(buffer, 'ts');
  if (info.duration && info.duration < MIN_REAL_SECONDS) {
    throw new Error(`HLS download is only ${Math.round(info.duration)}s long; looks truncated`);
  }
  if (info.duration) onLog(`HLS result: ${Math.round(info.duration)}s, ${(buffer.length / 1024 / 1024).toFixed(1)} MB`);

  return { buffer, expectedSeconds: info.duration ?? expected, contentType: 'video/mp2t' };
}

/* ------------------------------------------------------------------ capture */

/** Write a buffer to a temp file and ask ffmpeg how long it really is. */
async function durationOfBuffer(buffer, ext) {
  const file = path.join(TMP_DIR, `probe-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`);
  try {
    fs.writeFileSync(file, buffer);
    return await probe(file);
  } catch {
    return { duration: null, hasVideo: false, hasAudio: false };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

export async function fetchRecording(
  context,
  url,
  { timeoutMs = 75_000, readyTimeoutMs = 0, onLog = () => {} } = {}
) {
  const page = await context.newPage();

  const candidates = new Map(); // url -> { ct, bodyPromise }
  const playlists = new Set(); // m3u8 urls
  let playlistResolved = false;

  const onResponse = (res) => {
    try {
      const u = res.url();
      const ct = (res.headers()['content-type'] || '').toLowerCase();

      if (u.includes('.m3u8') || ct.includes('mpegurl')) {
        playlists.add(u);
        return;
      }
      // HLS segments are not standalone files; ignore them as candidates.
      if (ct.includes('mp2t') || /\.ts(\?|#|$)/i.test(u)) return;

      const looksMedia = ct.startsWith('audio/') || ct.startsWith('video/') || MEDIA_EXT_RE.test(u);
      if (!looksMedia || SKIP_HOST_RE.test(u)) return;

      const size = Number(res.headers()['content-length'] || 0);
      if (size && size < MIN_BYTES) return;
      if (!candidates.has(u)) {
        candidates.set(u, { ct, bodyPromise: res.body().catch(() => null) });
      }
    } catch {
      /* ignore malformed responses */
    }
  };
  page.on('response', onResponse);

  onLog(`opening ${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

  for (const sel of ['button[aria-label="Play" i]', 'button:has-text("Play")', '.playButton']) {
    await page.locator(sel).first().click({ timeout: 3000 }).catch(() => {});
  }
  await page
    .evaluate(() => {
      document.querySelectorAll('audio, video').forEach((el) => el.play?.().catch(() => {}));
    })
    .catch(() => {});

  let chosen = null;
  let processingSeen = false;
  let extendedForProcessing = false;
  let nextReloadAt = 0;

  // Smule transcodes archived performances on demand and shows an
  // "Almost Ready — we're processing the recording" modal until it finishes.
  const PROCESSING_RE = /almost ready|processing the recording|check back in a little bit/i;

  // Phase 1: prefer a full HLS playlist, or any single file long enough to be a song.
  let deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !chosen) {
    await page.waitForTimeout(2000);

    if (!processingSeen) {
      const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      if (PROCESSING_RE.test(text)) {
        processingSeen = true;
        onLog(
          readyTimeoutMs > 0
            ? `Smule is re-processing this recording from its archive — waiting up to ${Math.round(
                readyTimeoutMs / 60_000
              )} min`
            : 'Smule is re-processing this recording from its archive'
        );
      }
    }

    if (processingSeen && readyTimeoutMs > 0) {
      if (!extendedForProcessing) {
        extendedForProcessing = true;
        deadline = Math.max(deadline, Date.now() + readyTimeoutMs);
      }
      if (Date.now() >= nextReloadAt) {
        nextReloadAt = Date.now() + 45_000;
        onLog('reloading to pick up the processed version...');
        await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
        await page
          .evaluate(() => {
            document.querySelectorAll('audio, video').forEach((el) => el.play?.().catch(() => {}));
          })
          .catch(() => {});
      }
    }

    if (playlists.size) {
      for (const playlistUrl of playlists) {
        try {
          chosen = await downloadHls(context, playlistUrl, url, onLog);
          playlistResolved = true;
          break;
        } catch (err) {
          onLog(`playlist ${playlistUrl.slice(0, 80)} failed: ${err.message}`);
        }
      }
      if (chosen) break;
      playlists.clear();
    }

    // Look for a single-file asset that is genuinely long enough.
    let biggest = null;
    for (const [u, c] of candidates) {
      if (c.buffer === undefined) c.buffer = await settle(c.bodyPromise, 12_000);
      if (c.buffer && c.buffer.length >= MIN_BYTES && (!biggest || c.buffer.length > biggest.buffer.length)) {
        biggest = { url: u, ct: c.ct, buffer: c.buffer };
      }
    }
    if (biggest) {
      const info = await durationOfBuffer(biggest.buffer, extFromContentType(biggest.ct) ?? 'bin');
      if (info.duration && info.duration >= MIN_REAL_SECONDS) {
        chosen = { buffer: biggest.buffer, expectedSeconds: info.duration, contentType: biggest.ct, sourceUrl: biggest.url };
        onLog(`accepted single file (${info.duration}s)`);
      }
    }
  }

  // Phase 2: fall back to media URLs declared in the DOM / resource timings.
  if (!chosen) {
    onLog('nothing long enough from the network yet, checking DOM + resource timings');
    const domUrls = await page
      .evaluate(() => {
        const out = [];
        document.querySelectorAll('audio, video, source').forEach((el) => {
          if (el.src) out.push(el.src);
          if (el.currentSrc) out.push(el.currentSrc);
        });
        document.querySelectorAll('meta[property="og:audio"], meta[property="og:video"]').forEach((m) => m.content && out.push(m.content));
        performance.getEntriesByType('resource').forEach((r) => {
          if (/\.(m4a|mp3|mp4|aac|m3u8)(\?|$)/i.test(r.name)) out.push(r.name);
        });
        return [...new Set(out.filter(Boolean))];
      })
      .catch(() => []);

    for (const mediaUrl of domUrls) {
      if (chosen) break;
      try {
        if (mediaUrl.includes('.m3u8')) {
          chosen = await downloadHls(context, mediaUrl, url, onLog);
          break;
        }
        const res = await context.request.get(mediaUrl, { headers: { referer: url }, timeout: 30_000 });
        if (!res.ok()) continue;
        const buf = await res.body();
        if (buf.length < MIN_BYTES) continue;
        const info = await durationOfBuffer(buf, extFromContentType(res.headers()['content-type']) ?? 'bin');
        if (info.duration && info.duration >= MIN_REAL_SECONDS) {
          chosen = { buffer: buf, expectedSeconds: info.duration, contentType: res.headers()['content-type'] || '', sourceUrl: mediaUrl };
        }
      } catch {
        /* keep trying */
      }
    }
  }

  const meta = await page
    .evaluate(() => ({
      title: document.title,
      ogTitle: document.querySelector('meta[property="og:title"]')?.content ?? null,
      ogImage: document.querySelector('meta[property="og:image"]')?.content ?? null,
      ogDescription: document.querySelector('meta[property="og:description"]')?.content ?? null,
    }))
    .catch(() => ({}));

  page.off('response', onResponse);
  await page.close().catch(() => {});

  if (!chosen) {
    if (processingSeen) {
      throw new Error(
        `Smule is still preparing this recording ("Almost Ready — we're processing the recording").\n` +
          `  The recording is not dead: archived performances are transcoded on demand.\n` +
          (readyTimeoutMs > 0
            ? `  Waited ${Math.round(readyTimeoutMs / 60_000)} min without it finishing — try again later.`
            : `  Re-run with --wait 15 (minutes) to let it finish, or try again later.`) +
          `\n  ${url}`
      );
    }
    throw new Error(
      `Could not capture the full recording from ${url}\n` +
        `  Found ${candidates.size} media candidate(s) and ${playlists.size} playlist(s), none of them a full-length track.\n` +
        `  Most likely causes: not logged into Smule, Cloudflare blocked the request, or the\n` +
        `  recording is a preview-only performance.\n` +
        `  Try: npm run login   then retry.`
    );
  }

  const key = recordingKey(url);
  const ext = extFromContentType(chosen.contentType) ?? 'mp4';
  const audioPath = path.join(MEDIA_DIR, `${key}.${ext}`);
  fs.writeFileSync(audioPath, chosen.buffer);
  fs.writeFileSync(
    path.join(MEDIA_DIR, `${key}.json`),
    JSON.stringify({ ...meta, expectedSeconds: chosen.expectedSeconds, sourceUrl: chosen.sourceUrl ?? null }, null, 2)
  );

  let coverPath = null;
  if (meta.ogImage) {
    try {
      const res = await context.request.get(meta.ogImage, { headers: { referer: url }, timeout: 30_000 });
      if (res.ok()) {
        const buf = await res.body();
        const cext = (res.headers()['content-type'] || '').includes('png') ? 'png' : 'jpg';
        coverPath = path.join(MEDIA_DIR, `${key}-cover.${cext}`);
        fs.writeFileSync(coverPath, buf);
      }
    } catch {
      /* cover art is optional */
    }
  }

  onLog(
    `saved ${(chosen.buffer.length / 1024 / 1024).toFixed(2)} MB -> ${path.basename(audioPath)}` +
      (chosen.expectedSeconds ? ` (~${Math.round(chosen.expectedSeconds)}s)` : '')
  );

  return {
    key,
    audioPath,
    coverPath,
    meta,
    bytes: chosen.buffer.length,
    expectedSeconds: chosen.expectedSeconds,
    sourceUrl: chosen.sourceUrl,
    viaHls: playlistResolved,
  };
}

/** Smule URLs look like /recording/<slug>/<profileId>_<recordingId> */
export function recordingKey(url) {
  const m = String(url).match(/\/recording\/[^/]+\/([0-9]+_[0-9]+)/);
  if (m) return m[1];
  return String(url).replace(/[^a-z0-9]+/gi, '-').slice(-60);
}

/**
 * Smule writes og:title as "Song - Artist" (sometimes "Song - qualifier",
 * e.g. "Tenda Biru - Piano"). The song always comes first; whatever follows
 * the dash is a hint and must not become the title. --title always wins.
 */
export function deriveSongName(meta = {}) {
  const raw = (meta.ogTitle || meta.title || '').replace(/\s*\|\s*Smule\s*$/i, '').trim();
  if (!raw) return { song: null, artist: null };
  const parts = raw.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    return { song: parts[0].trim(), artist: parts.slice(1).join(' - ').trim() };
  }
  return { song: raw, artist: null };
}
