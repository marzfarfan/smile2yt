/**
 * Inspect the HLS ladder for a Smule recording: variants, segment counts and
 * real byte sizes, so we can pick a sane rendition instead of a 32 Mbps one.
 *
 *   node scripts/inspect-hls.js <smule-url>
 */
import { openBrowser } from '../src/smule.js';

const url = process.argv[2];
if (!url) {
  console.error('usage: node scripts/inspect-hls.js <smule-url>');
  process.exit(1);
}

const context = await openBrowser({ headless: false });
const page = context.pages()[0] ?? (await context.newPage());

const playlists = new Set();
page.on('response', (res) => {
  const u = res.url();
  const ct = (res.headers()['content-type'] || '').toLowerCase();
  if (u.includes('.m3u8') || ct.includes('mpegurl')) playlists.add(u);
});

await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 75_000 });
for (const sel of ['button[aria-label="Play" i]', 'button:has-text("Play")', '.playButton']) {
  await page.locator(sel).first().click({ timeout: 3000 }).catch(() => {});
}
await page.evaluate(() => {
  document.querySelectorAll('audio, video').forEach((el) => el.play?.().catch(() => {}));
});
await page.waitForTimeout(12_000);

console.log('playlists seen:', playlists.size);

const get = async (u) => {
  const res = await context.request.get(u, { headers: { referer: url }, timeout: 30_000 });
  return { ok: res.ok(), status: res.status(), text: res.ok() ? await res.text() : '' };
};

for (const masterUrl of playlists) {
  const master = await get(masterUrl);
  console.log('\n=== MASTER ===', masterUrl.slice(0, 130));
  console.log(master.text.slice(0, 1200));

  const lines = master.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const variants = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const attrs = lines[i];
    const bw = Number(attrs.match(/BANDWIDTH=(\d+)/)?.[1] ?? 0);
    const res = attrs.match(/RESOLUTION=([0-9x]+)/)?.[1] ?? '?';
    const uri = lines[i + 1];
    if (uri && !uri.startsWith('#')) variants.push({ bw, res, url: new URL(uri, masterUrl).toString() });
  }

  for (const v of variants) {
    const media = await get(v.url);
    const segs = media.text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const target = media.text.match(/#EXT-X-TARGETDURATION:(\d+)/)?.[1] ?? '?';
    let firstBytes = 0;
    let firstStatus = 0;
    if (segs.length) {
      const r = await context.request.get(new URL(segs[0], v.url).toString(), {
        headers: { referer: url },
        timeout: 30_000,
      });
      firstStatus = r.status();
      firstBytes = (await r.body()).length;
    }
    const est = firstBytes * segs.length;
    console.log(
      `\n  variant ${String(Math.round(v.bw / 1000)).padStart(5)} kbps  ${v.res.padEnd(9)} ` +
        `segments=${String(segs.length).padStart(3)} target=${target}s ` +
        `seg1=${(firstBytes / 1024 / 1024).toFixed(2)}MB (HTTP ${firstStatus}) ` +
        `est total=${(est / 1024 / 1024).toFixed(1)}MB`
    );
  }
}

await context.close();
