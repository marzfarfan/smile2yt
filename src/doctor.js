import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

import {
  ROOT,
  CREDENTIALS_PATH,
  TOKEN_PATH,
  DAILYMOTION_CREDENTIALS_PATH,
  PROFILE_DIR,
} from './config.js';
import { resolveYtDlp } from './ytdlp.js';
import { getAuthorizedClient, whoAmI as youtubeWhoAmI } from './youtube.js';
import {
  readCredentials as readDailymotionCredentials,
  getAccessToken as getDailymotionToken,
  whoAmI as dailymotionWhoAmI,
} from './dailymotion.js';

const MIN_NODE = 20;
const NAME_WIDTH = 22;

const results = [];

function row(label, status, detail) {
  const mark = status === 'OK' ? 'OK  ' : status === 'FAIL' ? 'FAIL' : status === 'WARN' ? 'WARN' : '--  ';
  results.push({ label, status });
  console.log(`  ${label.padEnd(NAME_WIDTH)} ${mark} ${detail}`);
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function browserPath() {
  const candidates = [
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] &&
      path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.PROGRAMFILES &&
      path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env['PROGRAMFILES(X86)'] &&
      path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/**
 * One command that answers "will this work on this machine?" — the things that
 * are easy to miss when the project is copied to another computer.
 */
export async function runDoctor() {
  console.log('\n  smile2yt doctor\n');

  const major = Number(process.versions.node.split('.')[0]);
  row('Node.js', major >= MIN_NODE ? 'OK' : 'FAIL', `v${process.versions.node} (need ${MIN_NODE}+)`);

  try {
    const out = execFileSync(ffmpegPath, ['-version'], { encoding: 'utf8' });
    row('ffmpeg', 'OK', out.split('\n')[0].slice(0, 60));
  } catch (err) {
    row('ffmpeg', 'FAIL', `not runnable: ${String(err.message).slice(0, 60)}`);
  }

  const ytDlp = resolveYtDlp();
  if (!ytDlp) {
    row('yt-dlp', 'WARN', 'not found — only needed for YouTube <-> Dailymotion');
  } else {
    try {
      const version = execFileSync(ytDlp.cmd, [...ytDlp.baseArgs, '--version'], { encoding: 'utf8' }).trim();
      row('yt-dlp', 'OK', `${version}  (${ytDlp.label.slice(0, 70)})`);
    } catch (err) {
      row('yt-dlp', 'WARN', `found but not runnable: ${String(err.message).slice(0, 50)}`);
    }
  }

  const browser = browserPath();
  row('Browser', browser ? 'OK' : 'WARN', browser ? browser.slice(0, 70) : 'no Chrome/Edge found — Smule needs one');

  const cookies = ['Default/Network/Cookies', 'Default/Cookies']
    .map((rel) => path.join(PROFILE_DIR, rel))
    .find((candidate) => fs.existsSync(candidate));
  row(
    'Smule login',
    cookies ? 'OK' : 'WARN',
    cookies ? 'saved browser profile found' : 'not signed in yet — run: npm run login'
  );

  try {
    const raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
    const client = raw.installed || raw.web;
    if (!client?.client_id || !client?.client_secret) throw new Error('missing client_id/client_secret');
    row('YouTube client', 'OK', 'credentials.json');
  } catch {
    row('YouTube client', 'FAIL', 'missing or invalid credentials.json — see README');
  }

  try {
    const auth = await withTimeout(getAuthorizedClient(), 20_000);
    const who = await withTimeout(youtubeWhoAmI(auth), 20_000);
    row('YouTube login', 'OK', who);
  } catch (err) {
    const reason = /invalid_grant/.test(String(err?.message ?? ''))
      ? 'refresh token expired (Testing-mode apps expire after 7 days) — run: npm run auth'
      : 'not authorized — run: npm run auth';
    row('YouTube login', 'FAIL', reason);
  }

  try {
    readDailymotionCredentials();
    row('Dailymotion key', 'OK', path.basename(DAILYMOTION_CREDENTIALS_PATH));
  } catch {
    row('Dailymotion key', 'FAIL', 'missing dailymotion.json — run: npm run dm:auth');
  }

  try {
    const token = await withTimeout(getDailymotionToken(), 20_000);
    const profile = await withTimeout(dailymotionWhoAmI(token), 20_000);
    row(
      'Dailymotion channel',
      'OK',
      `${profile.displayName ?? '(unknown)'}${profile.profileId ? ` (${profile.profileId})` : ''}`
    );
  } catch {
    row('Dailymotion channel', 'FAIL', 'key rejected — check dailymotion.json, then: npm run dm:auth');
  }

  try {
    const stats = fs.statfsSync(ROOT);
    const gb = (Number(stats.bavail) * Number(stats.bsize)) / 1e9;
    row('Free disk space', gb >= 5 ? 'OK' : 'WARN', `${gb.toFixed(1)} GB`);
  } catch {
    row('Free disk space', 'SKIP', 'could not read');
  }

  const failed = results.filter((r) => r.status === 'FAIL').length;
  const warned = results.filter((r) => r.status === 'WARN').length;
  console.log('');
  if (failed) {
    console.log(`  ${failed} check(s) failed${warned ? `, ${warned} warning(s)` : ''} — fix the FAIL lines first.`);
    process.exitCode = 1;
  } else if (warned) {
    console.log(`  Ready, with ${warned} warning(s).`);
  } else {
    console.log('  Everything looks good.');
  }
  console.log('');
}
