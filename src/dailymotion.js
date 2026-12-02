import fs from 'node:fs';
import path from 'node:path';

import { DAILYMOTION_CREDENTIALS_PATH } from './config.js';

/**
 * Dailymotion API v2.
 *
 * Unlike YouTube there is no browser consent step: a "private API key" created
 * in Dailymotion Studio is exchanged for a short-lived bearer token with the
 * client_credentials grant. That makes the whole flow unattended.
 *
 * Upload is a three-step dance:
 *   1. POST /v2/files/upload_sessions        -> { upload_url, progress_url }
 *   2. POST <upload_url>  (multipart "file") -> { url, duration, ... }
 *   3. POST /v2/profiles/<id>/videos         -> { video_id, ... }
 */

const TOKEN_URL = 'https://oauth2.dailymotion.com/v2/token';
const API_BASE = 'https://api.dailymotion.com/v2';
const SCOPES = 'video.manage profile.read';

let cache = { token: null, expiresAt: 0 };

export function readCredentials() {
  const envId = process.env.DAILYMOTION_CLIENT_ID;
  const envSecret = process.env.DAILYMOTION_CLIENT_SECRET;
  if (envId && envSecret) {
    return {
      clientId: envId,
      clientSecret: envSecret,
      profileId: process.env.DAILYMOTION_PROFILE_ID ?? null,
    };
  }

  if (!fs.existsSync(DAILYMOTION_CREDENTIALS_PATH)) {
    throw new Error(
      `Missing dailymotion.json in the project root.\n` +
        `Create a private API key in Dailymotion Studio:\n` +
        `  https://www.dailymotion.com/partner/api-keys/  (Settings > Account > API keys)\n` +
        `Enable the "video.manage" permission, then save the key and secret as:\n` +
        `  ${DAILYMOTION_CREDENTIALS_PATH}\n` +
        `  { "client_id": "...", "client_secret": "..." }\n` +
        `Optional: add "profile_id" to skip the /me lookup.\n` +
        `See README.md for the step-by-step.`
    );
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(DAILYMOTION_CREDENTIALS_PATH, 'utf8'));
  } catch (err) {
    throw new Error(`dailymotion.json is not valid JSON: ${err.message}`);
  }

  const clientId = raw.client_id ?? raw.clientId ?? raw.api_key;
  const clientSecret = raw.client_secret ?? raw.clientSecret ?? raw.api_secret;
  if (!clientId || !clientSecret) {
    throw new Error('dailymotion.json must contain both "client_id" and "client_secret".');
  }
  return { clientId, clientSecret, profileId: raw.profile_id ?? null };
}

/** Turn a Dailymotion error envelope into one readable line. */
function describeError(text) {
  try {
    const parsed = JSON.parse(text);
    const e = parsed.error;
    if (e) return [e.code, e.message].filter(Boolean).join(': ');
    if (parsed.message) return parsed.message;
  } catch {
    /* not JSON */
  }
  return String(text).replace(/\s+/g, ' ').slice(0, 400);
}

async function request(url, options, label) {
  const res = await fetch(url, options);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} failed (HTTP ${res.status}): ${describeError(text)}`);
  }
  return text ? JSON.parse(text) : {};
}

/** Bearer token, cached in memory until shortly before it expires (30 min). */
export async function getAccessToken({ force = false } = {}) {
  if (!force && cache.token && Date.now() < cache.expiresAt - 60_000) {
    return cache.token;
  }

  const { clientId, clientSecret } = readCredentials();
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
    scope: SCOPES,
  });

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body,
  });
  const text = await res.text();

  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }

  if (!res.ok) {
    const code = json.error ?? '';
    const description = json.error_description ?? describeError(text);

    // A valid key that was simply created without upload rights is the most
    // common mistake here, and the raw OAuth error is unhelpful.
    if (code === 'invalid_scope') {
      const allowed = /Allowed scopes:\s*(.+)$/i
        .exec(description)?.[1]
        ?.replace(/`/g, '')
        .replace(/\.\s*$/, '')
        .trim();
      const readOnly = allowed && !/\.manage|\.write/.test(allowed);
      throw new Error(
        'The Dailymotion API key is valid, but it has no permission to upload.\n' +
          `  Scopes currently allowed: ${allowed ?? '(unknown)'}\n` +
          (readOnly
            ? 'Those are all read-only scopes, which means this is a PUBLIC API key.\n' +
              'Uploading needs a PRIVATE API key:\n'
            : 'Enable the video management permission on this key:\n') +
          '  https://www.dailymotion.com/partner/api-keys/\n' +
          '  Settings > Account > API keys > Create API key > Private API key\n' +
          'Then save the new key and secret in dailymotion.json and run: npm run dm:auth'
      );
    }

    throw new Error(`Dailymotion token request failed (HTTP ${res.status}): ${description}`);
  }

  if (!json.access_token) {
    throw new Error('Dailymotion token response did not contain an access_token.');
  }

  const expiresIn = Number(json.expires_in) || 1800;
  cache = { token: json.access_token, expiresAt: Date.now() + expiresIn * 1000 };
  return cache.token;
}

/**
 * The access token is a JWT whose `sub` claim is the profile id. Reading it
 * means the channel can be identified even when the key lacks account:read
 * (which /v2/me requires).
 */
function decodeJwtClaims(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function profileIdFromToken(token) {
  return decodeJwtClaims(token)?.sub ?? null;
}

/** Which channel the API key belongs to. */
export async function whoAmI(token) {
  const creds = readCredentials();
  const tokenProfileId = creds.profileId ?? profileIdFromToken(token);
  const auth = { authorization: `Bearer ${token}`, accept: 'application/json' };

  if (creds.profileId) {
    try {
      const profile = await request(
        `${API_BASE}/profiles/${encodeURIComponent(creds.profileId)}`,
        { headers: auth },
        'Dailymotion profile lookup'
      );
      return {
        profileId: profile.profile_id ?? creds.profileId,
        displayName: profile.name ?? profile.display_name ?? creds.profileId,
        name: profile.name ?? null,
      };
    } catch {
      return { profileId: creds.profileId, displayName: creds.profileId, name: null };
    }
  }

  try {
    const json = await request(`${API_BASE}/me`, { headers: auth }, 'Dailymotion profile lookup');
    return {
      profileId: json.profile_id ?? json.id ?? tokenProfileId,
      displayName: json.display_name ?? json.name ?? '(unnamed)',
      name: json.name ?? null,
    };
  } catch (err) {
    if (!/HTTP 403|MISSING_PERMISSIONS/.test(err.message) || !tokenProfileId) {
      throw err;
    }

    const profile = await request(
      `${API_BASE}/profiles/${encodeURIComponent(tokenProfileId)}`,
      { headers: auth },
      'Dailymotion profile lookup'
    );

    return {
      profileId: profile.profile_id ?? tokenProfileId,
      displayName: profile.name ?? profile.display_name ?? tokenProfileId,
      name: profile.name ?? null,
    };
  }
}

/**
 * Dailymotion only has public / private / password.
 * "unlisted" has no equivalent, so it degrades to private.
 */
export function mapVisibility(privacy) {
  return privacy === 'public' ? 'public' : 'private';
}

export async function uploadVideo(token, opts) {
  const {
    file,
    title,
    description = '',
    tags = [],
    visibility = 'public',
    category = 'music',
    isForKids = false,
    profileId,
    onProgress = () => {},
  } = opts;

  if (!profileId) {
    throw new Error(
      'Missing Dailymotion profile id. Add "profile_id" to dailymotion.json, ' +
        'or grant the profile.read scope so /v2/me can resolve it.'
    );
  }

  const authHeaders = { authorization: `Bearer ${token}`, accept: 'application/json' };

  onProgress('requesting upload session');
  const session = await request(
    `${API_BASE}/files/upload_sessions`,
    { method: 'POST', headers: authHeaders },
    'Dailymotion upload session'
  );
  if (!session.upload_url) {
    throw new Error('Dailymotion did not return an upload_url.');
  }

  const sizeMb = (fs.statSync(file).size / (1024 * 1024)).toFixed(1);
  onProgress(`uploading ${sizeMb} MB`);

  // openAsBlob streams from disk; the file is never fully buffered in memory.
  const blob = await fs.openAsBlob(file);
  const form = new FormData();
  form.append('file', blob, path.basename(file));

  const uploaded = await request(
    session.upload_url,
    { method: 'POST', body: form },
    'Dailymotion file upload'
  );
  if (!uploaded.url) {
    throw new Error('Dailymotion upload did not return a file url.');
  }

  onProgress('file uploaded, creating video');

  const payload = {
    title: title.slice(0, 255),
    description: description.slice(0, 3000),
    tags: tags.slice(0, 20),
    category,
    visibility,
    is_for_kids: Boolean(isForKids),
    source: { file_url: uploaded.url },
  };

  const created = await request(
    `${API_BASE}/profiles/${encodeURIComponent(profileId)}/videos`,
    {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    },
    'Dailymotion video creation'
  );

  const videoId = created.video_id ?? created.id ?? null;
  if (!videoId) {
    throw new Error('Dailymotion did not return a video id.');
  }

  return { videoId, raw: created };
}
