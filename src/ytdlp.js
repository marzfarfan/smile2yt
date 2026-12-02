import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { MEDIA_DIR } from './config.js';

/**
 * yt-dlp is a separate tool, and on Windows it is usually installed by
 * `pip install --user yt-dlp`, which drops it in a Scripts folder that is not
 * on PATH. Resolve it once: PATH first, then the usual install locations, then
 * `python -m yt_dlp`.
 */

let cached;

function works(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: 'ignore', timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

function scriptDirs() {
  const exe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const bases = [
    process.env.APPDATA && path.join(process.env.APPDATA, 'Python'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'),
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'AppData', 'Local', 'pipx', 'venvs'),
  ].filter(Boolean);

  const out = [];
  for (const base of bases) {
    let entries;
    try {
      entries = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      out.push(path.join(base, entry, 'Scripts', exe));
    }
  }

  for (const fixed of [
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'scoop', 'shims', exe),
    'C:\\ProgramData\\chocolatey\\bin\\yt-dlp.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exe),
  ]) {
    if (fixed) out.push(fixed);
  }
  return out;
}

/** @returns {{cmd: string, baseArgs: string[], label: string} | null} */
export function resolveYtDlp() {
  if (cached !== undefined) return cached;

  if (works('yt-dlp', ['--version'])) {
    return (cached = { cmd: 'yt-dlp', baseArgs: [], label: 'yt-dlp' });
  }

  for (const candidate of scriptDirs()) {
    if (fs.existsSync(candidate) && works(candidate, ['--version'])) {
      return (cached = { cmd: candidate, baseArgs: [], label: candidate });
    }
  }

  for (const python of ['python', 'py']) {
    if (works(python, ['-m', 'yt_dlp', '--version'])) {
      return (cached = { cmd: python, baseArgs: ['-m', 'yt_dlp'], label: `${python} -m yt_dlp` });
    }
  }

  return (cached = null);
}

export function ytDlpAvailable() {
  return resolveYtDlp() !== null;
}

export function runYtDlp(args, options = {}) {
  const resolved = resolveYtDlp();
  if (!resolved) {
    throw new Error(
      'yt-dlp not found. Install it and retry:\n' +
        '  python -m pip install --user yt-dlp\n' +
        '  (or: scoop install yt-dlp / winget install yt-dlp)'
    );
  }
  return execFileSync(resolved.cmd, [...resolved.baseArgs, ...args], {
    stdio: 'inherit',
    ...options,
  });
}

const MEDIA_EXT_RE = /\.(mp4|mkv|webm|mov|m4v|m4a|mp3|aac|ogg|opus|flac|wav)$/i;

/**
 * Download one video with yt-dlp into data/media and return the file plus the
 * metadata sidecar. yt-dlp writes `<id>.info.json` (not `<id>.json`).
 */
export function ytDlpFetch(url, { id, onLog = () => {} } = {}) {
  if (!id) throw new Error(`Could not determine a video id for: ${url}`);

  const outTemplate = path.join(MEDIA_DIR, `${id}.%(ext)s`);
  const infoPath = path.join(MEDIA_DIR, `${id}.info.json`);

  onLog('downloading with yt-dlp...');
  runYtDlp([
    '--no-playlist',
    '--no-progress',
    '--ffmpeg-location', path.dirname(ffmpegPath),
    '--merge-output-format', 'mp4',
    '-o', outTemplate,
    '--write-info-json',
    '--no-write-thumbnail',
    url,
  ]);

  const media = fs
    .readdirSync(MEDIA_DIR)
    .filter((name) => name.startsWith(`${id}.`) && MEDIA_EXT_RE.test(name))
    .map((name) => {
      const full = path.join(MEDIA_DIR, name);
      return { full, size: fs.statSync(full).size };
    })
    .sort((a, b) => b.size - a.size)[0];

  if (!media) throw new Error(`yt-dlp did not produce a media file for ${url}`);

  let meta = {};
  for (const candidate of [infoPath, path.join(MEDIA_DIR, `${id}.json`)]) {
    try {
      meta = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      break;
    } catch {
      /* try the next candidate */
    }
  }

  return { mediaPath: media.full, infoPath, meta };
}
