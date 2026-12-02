# smile2yt

**Smule → YouTube / Dailymotion, and YouTube ⇄ Dailymotion — fully automated.**

[![Node](https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![YouTube Data API v3](https://img.shields.io/badge/YouTube-Data%20API%20v3-red?logo=youtube)](https://developers.google.com/youtube/v3)
[![Dailymotion API v2](https://img.shields.io/badge/Dailymotion-API%20v2-0066FF)](https://developers.dailymotion.com/)
[![yt-dlp](https://img.shields.io/badge/downloader-yt--dlp-black)](https://github.com/yt-dlp/yt-dlp)

smile2yt is a Node.js CLI for people who record covers on Smule and publish them
to YouTube or Dailymotion. It downloads the recording through the Smule player,
muxes it into a 1280×720 MP4 with ffmpeg, uploads it publicly through the YouTube
Data API or Dailymotion API v2, records the result in a per-direction ledger, and
deletes the working files. It also moves an existing library between YouTube and
Dailymotion — one video, a playlist, or a whole channel.

Built for the common case: title = song name + `Versi Kelautan Dalam`
(overridable with `--suffix` or `--title`).

```
Smule URL  ──►  Playwright (logged-in browser)  ──►  audio + cover art
                                                         │
                                                         ▼
                                    ffmpeg ──► 1280x720 MP4 (still cover + audio)
                                                         │
                                            ┌────────────┴────────────┐
                                            ▼                         ▼
                              YouTube Data API v3          Dailymotion API v2
                                  public video                 public video
```

## What it does

Four independent pipelines share the same download → mux → upload core. Each
has its own command and its own ledger, so you can use just one, or all four.

| # | Pipeline | Source | Destination | Command |
| --- | --- | --- | --- | --- |
| A | Smule → YouTube | Smule recording | YouTube | `npm run run` |
| B | Smule → Dailymotion | Smule recording | Dailymotion | `npm run dm:run` |
| C | YouTube → Dailymotion | YouTube video | Dailymotion | `npm run yt:run` |
| D | Dailymotion → YouTube | Dailymotion video | YouTube | `npm run dm:yt` |

Uploads are **public** by default and fully unattended (`--yes`). Titles,
descriptions and tags come from the source video; `--title`, `--description`
and `--tags` override them.

## Features

- **Batch queues** — one URL per line in a text file, plus `--limit N`.
- **Quota-aware** — counts today's uploads across both YouTube pipelines and
  trims the batch to the free-tier limit (about 6/day) instead of failing halfway.
- **Idempotent** — a separate ledger per direction, so a re-run only retries
  what failed.
- **Channel & playlist mirroring** — `--channel` / `--playlist` expands a whole
  channel or playlist with yt-dlp; `--limit` keeps it gradual.
- **Duplicate guard** — `--skip-existing` skips titles already on the destination.
- **Cross-platform metadata** — description and tags are copied from the source.
- **Self-cleaning** — working media is deleted after a successful upload
  (`--keep-files` keeps it).
- **Health check** — `npm run doctor` verifies Node, ffmpeg, yt-dlp, the browser,
  YouTube login, Dailymotion key and disk space.

## Requirements

- **Node.js 20+**
- **Google Chrome or Microsoft Edge** — only for Smule downloads (Cloudflare)
- **yt-dlp** — only for the YouTube ⇄ Dailymotion pipelines
- A Google Cloud OAuth client (for YouTube) and/or a private Dailymotion API key

The full click-by-click setup for all four pipelines is in
[PIPELINES.md](PIPELINES.md).

---

## One-time setup

Three small files connect the tool to your accounts. Two are copied from the
examples in this repo; one is generated:

| File | Where it comes from |
| --- | --- |
| `credentials.json` | Downloaded from Google Cloud (OAuth **Desktop app** client) — see step 3. `credentials.example.json` shows the expected shape. |
| `dailymotion.json` | Copy `dailymotion.example.json` and fill in your key — see step 4. |
| `data/token.json` | **Generated** by `npm run auth`. Never create or edit this by hand. |

### 1. Install deps

Already done. If you ever need to redo it:

```powershell
npm install
```

Uses `playwright-core` (no bundled browser download) and drives your installed
Chrome or Edge. ffmpeg ships inside the npm package.

Check that everything is wired up:

```powershell
npm run doctor
```

It reports Node, ffmpeg, yt-dlp, the browser, the saved Smule profile, the
YouTube client and login, the Dailymotion key and channel, and free disk space.

### 2. Log into Smule once

```powershell
npm run login
```

A Chrome window opens at smule.com. Log in there and clear any Cloudflare
check — the window closes on its own once the login is detected. Cookies are
saved to `data/browser-profile/`, so every later run is already authenticated.
This is a separate Chrome profile from your normal one, so it starts logged out.

### 3. Set up YouTube API access

1. Go to <https://console.cloud.google.com/> and create a project (any name).
2. **APIs & Services → Library** → search **YouTube Data API v3** → **Enable**.
3. **APIs & Services → OAuth consent screen** → choose **External** → fill in
   app name + your email → add your own Google account under **Test users**.
   Then click **Publish app** (this matters — see the note below).
4. **APIs & Services → Credentials → Create credentials → OAuth client ID →
   Desktop app** → **Download JSON**.
5. Save that file as **`credentials.json`** in this project folder.
   `credentials.example.json` in the repo shows the shape — but the real file
   must come from Google; the placeholders will not work.

Then authorize once:

```powershell
npm run auth
```

It prints a URL, you approve it, and the refresh token lands in `data/token.json`.
After that, uploads need no browser and no interaction.

> **Why "Publish app" matters:** while the consent screen is in *Testing* mode,
> Google expires refresh tokens after 7 days, which would silently break
> unattended runs. Publishing (unverified is fine for personal use) removes that.

### 4. Set up Dailymotion API access (optional)

Only needed if you want the `dm:*` commands.

1. Log into <https://www.dailymotion.com/partner/api-keys/> with the account that
   owns the channel.
2. **Settings → Account → API keys → Create API key**, then choose
   **Private API key**.
3. Enable the **video management** permission (shown as `video.manage`; it is
   the "Manage videos" toggle). Add **`profile.read`** if you want the channel
   name resolved automatically.

> **Public vs private key:** a *public* API key only grants `*.read` scopes and
> can never upload. If `dm:auth` reports read-only scopes, the key was created
> as public — create a **private** one instead.

4. Copy the key and secret — the secret is shown only once.
5. Copy **`dailymotion.example.json`** to **`dailymotion.json`** in this
   project folder and fill in your values:

```json
{ "client_id": "YOUR_KEY", "client_secret": "YOUR_SECRET" }
```

Then check it:

```powershell
npm run dm:auth
```

There is no browser step and no refresh token: the key is exchanged for a
30-minute bearer token on each run, so nothing expires between batches.

**If uploads land on the wrong channel:** an organization key can be bound to an
auto-created profile (shown as `dm_...`) instead of your own channel. Find your
channel id with:

```powershell
curl "https://api.dailymotion.com/user/YOUR-USERNAME?fields=id"
```

then pin it in `dailymotion.json` so every upload goes there:

```json
{ "client_id": "...", "client_secret": "...", "profile_id": "<profile-id>" }
```

`npm run dm:auth` will then print that channel instead of the auto-created one.

---

## Daily use

Single recording:

```powershell
npm run run -- --url "https://www.smule.com/recording/erra-fazira-yang-terindah-hanyalah-sementara/123456789_9876543210"
```

Result: `Yang Terindah Hanyalah Sementara Versi Kelautan Dalam`, public.

Batch — put one URL per line in `queue.txt`, optionally with an explicit title
after a `|`:

```
https://www.smule.com/recording/.../123456789_9876543210
https://www.smule.com/recording/.../123456789_9876543210 | Custom Title Here
```

```powershell
npm run run -- --file queue.txt --yes
```

Fully unattended (no confirmation prompt, still opens a short-lived browser window):

```powershell
npm run run -- --file queue.txt --yes
```

Already have the file locally:

```powershell
npm run run -- --from "C:\path\song.m4a" --title "Yang Terindah Hanyalah Sementara Versi Kelautan Dalam"
```

### Uploading to Dailymotion instead

Same queue, same pipeline, same options — only the destination changes:

```powershell
npm run dm:run -- --file queue.txt --yes
npm run dm:run -- --url "https://www.smule.com/recording/..."
npm run dm:upload -- --from "C:\path\song.mp4" --title "My Title"
```

Dailymotion has no "unlisted" setting, so `--privacy unlisted` becomes private.
Use `--dm-category <name>` to change the category (default `music`).

Right after the upload the video is still encoding, so opening the link may
briefly show "not available". It goes live by itself, usually within a few
minutes — the URL is correct immediately.

Each platform keeps its own ledger — `data/upload-log.json` for YouTube and
`data/dailymotion-log.json` for Dailymotion — so publishing to one does not mark
the recording done for the other. To send the same recording to both without
downloading it twice, add `--keep-files` on the first run and omit it on the
second; the second run reuses the cached download.

### Moving an existing upload between platforms

Two more commands take a public link instead of a Smule recording. Both need
`yt-dlp`; the tool finds it on PATH or in the usual pip/pipx/scoop locations.

```powershell
# YouTube video -> Dailymotion
npm run yt:run -- --url "https://www.youtube.com/watch?v=..." --yes
npm run yt:run -- --file yt-queue.txt --yes

# Dailymotion video -> YouTube
npm run dm:yt -- --url "https://www.dailymotion.com/video/x1a2b3c" --yes
npm run dm:yt -- --file dm-queue.txt --yes
```

Titles, descriptions and tags are read from the source video; `--title` and
`--tags` override them. Queue lines are `url | optional title`, same as the
Smule queues. Each direction has its own ledger —
`data/dailymotion-yt-log.json` for YouTube → Dailymotion and
`data/youtube-dm-log.json` for Dailymotion → YouTube — so re-running a queue
only retries what failed.

To mirror a whole channel or playlist instead of listing links by hand:

```powershell
npm run dm:yt -- --channel "https://www.dailymotion.com/your-channel" --yes
npm run yt:run -- --playlist "https://www.youtube.com/playlist?list=..." --yes
```

`--playlist` and `--channel` are the same option. The list is expanded with
yt-dlp first (metadata only), deduplicated against `--url` / `--file`, and then
every video goes through the normal pipeline. `--limit 3` caps the expanded
list, so a big channel can be moved a few at a time; the YouTube quota still
trims Dailymotion → YouTube runs to 6 per day. A bare YouTube channel link
expands to its public **Videos**, **Streams** and **Shorts** tabs — unlisted and
private uploads have to be passed with `--url`.

Add `--skip-existing` to skip any video whose title is already on the
destination. Case, spacing and punctuation are ignored, so
`Dalam Gerimis (Visa) cover - Sha and Linz` matches
`Dalam Gerimis - Visa cover.. Sha and Linz`. This catches uploads made by hand
or before the ledger existed. `--force` turns the check off.

If `yt-dlp` is not installed:

```powershell
python -m pip install --user yt-dlp
```

### Useful flags

| Flag | Effect |
| --- | --- |
| `--suffix "..."` | Text appended to the detected song name |
| `--title "..."` | Exact title, bypasses auto-detection |
| `--privacy unlisted\|private` | Not public |
| `--dry-run` | Build the MP4 but upload nothing |
| `--force` | Re-download and re-upload something already done |
| `--keep-files` | Keep the downloaded media after upload (default: delete it) |
| `--allow-short` | Upload even if the video is under 45 seconds |
| `--wait 10` | Minutes to keep retrying while Smule re-processes an archived recording (default 10, `0` = fail at once) |
| `--tags "a,b,c"` | Override tags |
| `--description-file f.txt` | Read description from a file |
| `--dm-category music` | Dailymotion category (default `music`) |
| `--playlist <url>` | Queue a whole playlist or channel (repeatable) |
| `--channel <url>` | Same as `--playlist` |
| `--skip-existing` | Skip videos already on the destination, matched by title |
| `--limit 3` | Process at most 3 jobs, channel/playlist videos included |
| `--ignore-quota` | Upload even if today's YouTube quota is used up |

---

## How the pieces work

- **`src/smule.js`** — Cloudflare makes plain HTTP scraping impossible, so this
  opens a real browser with a persistent profile, listens to network responses
  while the player loads, and captures the media directly. Smule uses two very
  different delivery formats:
  - **Lyric / audio performances** arrive as a single `.mp4` / `.m4a` file.
  - **Video performances** arrive as **HLS**: a master playlist (`.m3u8`) of
    quality variants, whose media playlist lists `#EXT-X-BYTERANGE` chunks of one
    `.ts` file. The downloader follows the playlist and fetches that file once.
    Ignoring the byte ranges is what previously produced 10-second uploads and,
    later, an 800 MB file of duplicated data.

  Whichever format it finds, it verifies the result with ffmpeg and rejects
  anything shorter than a plausible song. It also pulls `og:image` for the cover.
- **`src/mux.js`** — YouTube rejects audio-only uploads, so the audio is muxed
  into an H.264/AAC MP4. When the recording has no video, the cover art is used
  twice: a blurred, zoomed copy fills the 16:9 frame as a backdrop, with the
  sharp artwork centred on top.
- **`src/youtube.js`** — OAuth2 + resumable `videos.insert`.
- **`src/dailymotion.js`** — API v2: `client_credentials` token, then
  `POST /v2/files/upload_sessions` → multipart upload → `POST
  /v2/profiles/<id>/videos`. The file is streamed from disk with
  `fs.openAsBlob()`, never buffered whole in memory.
- **`src/cli.js`** — orchestration, batching, confirmation, idempotency.

Uploads are recorded per platform, keyed by Smule recording id
(`data/upload-log.json` and `data/dailymotion-log.json`), so re-running a queue
never creates duplicates.

After a successful upload the working files for that recording are deleted from
`data/media/` and `data/output/` to save space. The ledger entry stays, so the
recording is still skipped on later runs. Pass `--keep-files` if you want to
inspect the MP4 afterwards. Files passed via `--from` are never touched.

---

## Limits & caveats

- **YouTube quota:** `videos.insert` costs 1600 units of the default 10,000/day,
  so roughly **6 uploads per day** per project. Need more? Request a quota
  increase in Google Cloud. The tool counts today's uploads across both
  YouTube-uploading pipelines and trims the batch before it starts, instead of
  failing halfway with `Quota exceeded`.
- **Dailymotion limits:** separate from YouTube, and much more generous.
  Standard Creators get **15 videos / 10 hours per 24 h**, with a maximum of
  **2 hours or 4 GB per video**. Premium Creators get 96 videos per day and
  64 GB per file. Your 5-minute, ~55 MB recordings are far below either.
- **Smule needs a visible browser.** `--headless` exists but does not work in
  practice: Cloudflare binds its clearance cookie to the browser fingerprint
  captured at login, and headless Chrome does not match it — navigation just
  hangs. Runs open a Chrome window for ~15 seconds while the recording is
  fetched. Uploads are still fully headless.
- **Copyright:** a cover of a commercial song will usually attract a **Content ID
  claim**. The video generally stays public; monetization goes to the rights
  holders. Nothing here circumvents that.
- **Smule ToS:** downloading your own recordings is fine for personal use, but
  Smule's terms restrict redistribution. Uploading a cover to your own channel is
  normal practice; reuploading someone else's performance is not.
- **UI drift:** the Smule downloader depends on the player fetching media over
  the network. If Smule changes that, the fallbacks may need updating.
  `scripts/diagnose.js <url>` lists every media asset a page offers with its real
  duration, and `scripts/inspect-hls.js <url>` dumps the HLS ladder — both are
  the fastest way to see what changed.
- **2FA:** if Google later demands re-verification, re-run `npm run auth`.
