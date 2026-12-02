import fs from 'node:fs';
import http from 'node:http';
import { google } from 'googleapis';
import { CREDENTIALS_PATH, TOKEN_PATH } from './config.js';

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

const OAUTH_PORT = 8765;

function readCredentials() {
  if (!fs.existsSync(CREDENTIALS_PATH)) {
    throw new Error(
      `Missing credentials.json in the project root.\n` +
        `Create an OAuth "Desktop app" client in Google Cloud Console and save the JSON as:\n` +
        `  ${CREDENTIALS_PATH}\nSee README.md for the step-by-step.`
    );
  }
  const raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
  const c = raw.installed || raw.web;
  if (!c?.client_id || !c?.client_secret) {
    throw new Error('credentials.json is not a valid OAuth client file (expected an "installed" block).');
  }
  return { clientId: c.client_id, clientSecret: c.client_secret };
}

function newOAuthClient(redirectUri) {
  const { clientId, clientSecret } = readCredentials();
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

/** One-time consent. Stores the refresh token so later runs are fully unattended. */
export async function authorize() {
  const redirectUri = `http://localhost:${OAUTH_PORT}/oauth2callback`;
  const client = newOAuthClient(redirectUri);

  const url = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
  });

  console.log('\n  Open this URL in your browser and approve access:\n');
  console.log('  ' + url + '\n');
  console.log(`  Waiting for the callback on port ${OAUTH_PORT}...`);

  const code = await waitForCallback();
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));

  const channel = await whoAmI(client).catch(() => '(could not read channel)');
  console.log(`\n  Authorized. Uploading to channel: ${channel}`);
  console.log(`  Token saved to ${TOKEN_PATH}\n`);
  return client;
}

function waitForCallback() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://localhost:${OAUTH_PORT}`);
      if (u.pathname !== '/oauth2callback') {
        res.writeHead(404).end();
        return;
      }
      const error = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<h2>Authorized. You can close this tab.</h2>');
      server.close();
      error ? reject(new Error(`Authorization failed: ${error}`)) : resolve(code);
    });
    server.on('error', reject);
    server.listen(OAUTH_PORT, '127.0.0.1');
  });
}

export async function getAuthorizedClient() {
  if (!fs.existsSync(TOKEN_PATH)) {
    throw new Error('Not authorized yet. Run:  npm run auth');
  }
  const saved = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
  const client = newOAuthClient();
  client.setCredentials(saved);
  client.on('tokens', (fresh) => {
    fs.writeFileSync(TOKEN_PATH, JSON.stringify({ ...saved, ...fresh }, null, 2));
  });
  return client;
}

export async function whoAmI(auth) {
  const youtube = google.youtube({ version: 'v3', auth });
  const res = await youtube.channels.list({ part: ['snippet'], mine: true });
  const item = res.data.items?.[0];
  return item ? `${item.snippet.title} (${item.id})` : '(no channel on this account)';
}

export async function uploadVideo(auth, opts) {
  const {
    file,
    title,
    description = '',
    tags = [],
    privacy = 'public',
    categoryId = '10',
    onProgress = () => {},
  } = opts;

  const youtube = google.youtube({ version: 'v3', auth });

  onProgress('starting resumable upload');
  let lastLoggedMb = 0;
  const res = await youtube.videos.insert(
    {
      part: ['snippet', 'status'],
      requestBody: {
        snippet: {
          title: title.slice(0, 100),
          description: description.slice(0, 5000),
          tags,
          categoryId,
        },
        status: {
          privacyStatus: privacy,
          selfDeclaredMadeForKids: false,
          embeddable: true,
        },
      },
      media: { body: fs.createReadStream(file) },
    },
    {
      onUploadProgress: (evt) => {
        const mb = Math.floor((evt.bytesRead ?? 0) / (1024 * 1024));
        if (mb >= lastLoggedMb + 2) {
          lastLoggedMb = mb;
          onProgress(`uploaded ${mb} MB`);
        }
      },
    }
  );

  return res.data;
}
