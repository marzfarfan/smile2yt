/**
 * Diagnostic: list every media asset a Smule recording page offers, with its
 * real duration. Used to work out why the pipeline sometimes grabs a short
 * preview instead of the full performance.
 *
 *   node scripts/diagnose.js <smule-url>
 */
import fs from 'node:fs';
import path from 'node:path';
import { openBrowser } from '../src/smule.js';
import { probe } from '../src/mux.js';
import { DATA_DIR } from '../src/config.js';

const url = process.argv[2];
if (!url) {
  console.error('usage: node scripts/diagnose.js <smule-url>');
  process.exit(1);
}

const MEDIA_EXT_RE = /\.(m4a|mp3|aac|ogg|oga|wav|opus|mp4|m4v|webm)(\?|#|$)/i;
const SKIP_HOST_RE = /(googlevideo|doubleclick|googletagmanager|facebook|sentry|hotjar|segment)/i;
const MIN_BYTES = 150_000;

const tmp = path.join(DATA_DIR, 'tmp');
fs.mkdirSync(tmp, { recursive: true });

const context = await openBrowser({ headless: false });
const page = context.pages()[0] ?? (await context.newPage());

const seen = new Map();
page.on('response', (res) => {
  try {
    const u = res.url();
    const ct = (res.headers()['content-type'] || '').toLowerCase();
    const looksMedia = ct.startsWith('audio/') || ct.startsWith('video/') || MEDIA_EXT_RE.test(u);
    if (!looksMedia || SKIP_HOST_RE.test(u)) return;
    const size = Number(res.headers()['content-length'] || 0);
    if (size && size < MIN_BYTES) return;
    if (!seen.has(u)) seen.set(u, { url: u, ct, size, bodyPromise: res.body().catch(() => null) });
  } catch {}
});

console.log('opening', url);
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 75_000 });

for (const sel of ['button[aria-label="Play" i]', 'button:has-text("Play")', '.playButton']) {
  await page.locator(sel).first().click({ timeout: 3000 }).catch(() => {});
}
await page.evaluate(() => {
  document.querySelectorAll('audio, video').forEach((el) => el.play?.().catch(() => {}));
});

// Deliberately wait the whole window so late-loading full assets show up.
await page.waitForTimeout(25_000);

const declared = await page
  .evaluate(() => {
    const meta = {};
    document.querySelectorAll('meta[property^="og:"]').forEach((m) => (meta[m.getAttribute('property')] = m.content));
    const scripts = [...document.querySelectorAll('script')].map((s) => s.textContent || '').join('\n');
    const dur = scripts.match(/"duration"\s*:\s*([0-9.]+)/);
    const audioSrc = [...document.querySelectorAll('audio, video')].map((el) => el.currentSrc || el.src);
    return { meta, jsonDuration: dur ? Number(dur[1]) : null, audioSrc };
  })
  .catch(() => ({}));

const domUrls = await page
  .evaluate(() => {
    const out = [];
    document.querySelectorAll('audio, video, source').forEach((el) => {
      if (el.src) out.push(el.src);
      if (el.currentSrc) out.push(el.currentSrc);
    });
    document.querySelectorAll('meta[property="og:audio"], meta[property="og:video"]').forEach((m) => m.content && out.push(m.content));
    performance.getEntriesByType('resource').forEach((r) => {
      if (/\.(m4a|mp3|mp4|aac)(\?|$)/i.test(r.name)) out.push(r.name);
    });
    return [...new Set(out.filter(Boolean))];
  })
  .catch(() => []);

const rows = [];

for (const c of seen.values()) {
  const buf = await Promise.race([c.bodyPromise, new Promise((r) => setTimeout(() => r(null), 15_000))]);
  if (!buf || buf.length < MIN_BYTES) continue;
  const file = path.join(tmp, `net-${rows.length}.bin`);
  fs.writeFileSync(file, buf);
  const info = await probe(file);
  rows.push({ source: 'network', bytes: buf.length, ...info, url: c.url, ct: c.ct });
  fs.rmSync(file, { force: true });
}

for (const mediaUrl of domUrls) {
  if ([...seen.keys()].includes(mediaUrl)) continue;
  try {
    const res = await context.request.get(mediaUrl, { headers: { referer: url }, timeout: 30_000 });
    if (!res.ok()) continue;
    const buf = await res.body();
    if (buf.length < MIN_BYTES) continue;
    const file = path.join(tmp, `dom-${rows.length}.bin`);
    fs.writeFileSync(file, buf);
    const info = await probe(file);
    rows.push({ source: 'dom', bytes: buf.length, ...info, url: mediaUrl, ct: res.headers()['content-type'] });
    fs.rmSync(file, { force: true });
  } catch {}
}

rows.sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0));

console.log('\npage-declared duration :', declared.jsonDuration ?? '(not found)');
console.log('og:video:duration      :', declared.meta?.['og:video:duration'] ?? '(none)');
console.log('\ncandidates, longest first:');
for (const r of rows) {
  console.log(
    `  ${String(r.duration ?? '?').padStart(8)}s  ${(r.bytes / 1024 / 1024).toFixed(2).padStart(6)} MB  ` +
      `video=${r.hasVideo ? 'y' : 'n'} audio=${r.hasAudio ? 'y' : 'n'}  ${r.source.padEnd(7)} ${r.ct}`
  );
  console.log(`            ${r.url.slice(0, 150)}`);
}

await context.close();
