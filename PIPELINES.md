# Four pipelines: Smule → YouTube, Smule → Dailymotion, YouTube → Dailymotion, Dailymotion → YouTube

| # | Pipeline | Source | Destination | Command |
| --- | --- | --- | --- | --- |
| A | Smule → YouTube | Smule link | YouTube | `npm run run` |
| B | Smule → Dailymotion | Smule link | Dailymotion | `npm run dm:run` |
| C | YouTube → Dailymotion | YouTube link | Dailymotion | `npm run yt:run` |
| D | Dailymotion → YouTube | Dailymotion link | YouTube | `npm run dm:yt` |

A and B download with Playwright and the saved Smule login. C and D download
with `yt-dlp`. All four then build an MP4 with ffmpeg and upload it.

Each pipeline has its own command and its own ledger, so any one can be used
without the others, and publishing to one never blocks another.

```
  A. Smule       ──► Playwright + saved login ──┐
  B. Smule       ──► Playwright + saved login ──┤
                                                ├──► ffmpeg MP4 ──┬──► YouTube
  C. YouTube     ──► yt-dlp ────────────────────┤                 │
                                                │                 └──► Dailymotion
  D. Dailymotion ──► yt-dlp ────────────────────┘
```

Everything below runs in **PowerShell** from the project folder
(`C:\path\to\smile2yt`).

---

## 0. Common setup (do this once, for all four pipelines)

### 0.1 Install

```powershell
cd "C:\path\to\smile2yt"
npm install
```

Requires **Node 20+** and an installed Chrome or Edge. ffmpeg ships inside the
npm package.

Pipelines C and D also need **yt-dlp**:

```powershell
python -m pip install --user yt-dlp
```

The tool finds it on PATH, then in the usual pip/pipx/scoop/WinGet locations,
then tries `python -m yt_dlp` — so an install that is not on PATH still works.

Then confirm everything is wired up:

```powershell
npm run doctor
```

It checks Node, ffmpeg, yt-dlp, the browser, the saved Smule profile, the
YouTube client and login, the Dailymotion key and channel, and free disk space.

### 0.2 Log into Smule once

```powershell
npm run login
```

A Chrome window opens at smule.com. Sign in and clear any Cloudflare check.
The window closes by itself when the login is detected, and the cookies are
saved to `data\browser-profile\`.

Notes:

- This is a **separate Chrome profile** from your everyday browser, so it
  starts logged out even if you are logged in elsewhere.
- The login is now saved with a one-year expiry, so it survives restarts.
- Smule downloads need a **visible** browser. `--headless` exists but
  Cloudflare blocks it. Expect a Chrome window for ~15 seconds per recording;
  the upload itself is headless.

### 0.3 Know the three ways to feed it

Every pipeline accepts the same three inputs:

```powershell
# one recording
npm run run -- --url "https://www.smule.com/recording/..."

# a queue file, one URL per line
npm run run -- --file queue.txt

# a file you already have (no Smule step)
npm run run -- --from "C:\path\song.mp4" --title "My Title"
```

A queue line may carry its own title after a pipe:

```
https://www.smule.com/recording/some-slug/123_456 | Custom Title Here
```

Lines starting with `#` are ignored, so you can park URLs without deleting them.

Titles: by default the song name is read from the Smule page and the suffix
`Versi Kelautan Dalam` is appended. `--title` replaces the whole title;
`--suffix "something else"` changes only the suffix.

---

## 1. Pipeline A — Smule → YouTube

### 1.1 Create the Google credentials (once)

1. Open <https://console.cloud.google.com/> and create a project (any name).
2. **APIs & Services → Library** → search **YouTube Data API v3** → **Enable**.
3. **APIs & Services → OAuth consent screen** → **External** → fill in the app
   name and your email → add your own Google account under **Test users**.
4. Click **Publish app**. This step is not optional: while the consent screen
   is in *Testing* mode, Google expires refresh tokens after 7 days and
   unattended runs stop working. Unverified + published is fine for personal use.
5. **APIs & Services → Credentials → Create credentials → OAuth client ID →
   Desktop app** → **Download JSON**.
6. Save that file as **`credentials.json`** in the project root
   (`C:\path\to\smile2yt\credentials.json`).

The code asks for two scopes: `youtube.upload` and `youtube.readonly`.

### 1.2 Authorize once

```powershell
npm run auth
```

It prints a URL. Open it in a browser **on this machine**, approve access, and
the browser is redirected to `http://localhost:8765/oauth2callback`. The refresh
token is written to `data\token.json`.

The command ends with:

```
  Authorized. Uploading to channel: Your Channel (UCxxxxxxxxxxxxxxxxxxxxxx)
```

**Check that channel name.** If the Google account owns several channels, this
is the one uploads will go to.

Re-run `npm run auth` if Google ever asks for re-verification, or if you see
`Not authorized yet`.

### 1.3 Upload

```powershell
# single recording
npm run run -- --url "https://www.smule.com/recording/..." --yes

# batch
npm run run -- --file queue.txt --yes

# local file, no Smule
npm run run -- --from "C:\path\song.mp4" --title "Song Versi Kelautan Dalam"
```

`--yes` skips the confirmation prompt. Without it, each upload asks Y/n.

What happens on each run:

1. Opens Smule in the saved Chrome profile and captures the media.
2. Verifies it with ffmpeg and rejects anything shorter than a plausible song.
3. Muxes to a 1280×720 H.264/AAC MP4. Audio-only recordings get the cover art
   with a blurred backdrop.
4. Uploads with a resumable `videos.insert` (public by default).
5. Deletes the working files and records the upload in `data\upload-log.json`.

### 1.4 Verify

The CLI prints the video URL and privacy at the end:

```
  Done: https://www.youtube.com/watch?v=xxxxxxxxxxx  (public)
```

YouTube processes the file for a minute or two after upload; the link works
immediately but may show the lowest resolution until processing finishes.

### 1.5 YouTube-specific limits

- `videos.insert` costs **1600 units** of the default **10,000 units/day**, so
  about **6 uploads per day** per project. Request a quota increase in Google
  Cloud if you need more. The tool counts today's uploads in both YouTube
  ledgers and trims the batch before starting, rather than failing halfway.
- The 7-day refresh-token expiry is the single most common cause of "it worked
  last week and now it doesn't" — it means the consent screen was never
  published.
- Covers of commercial songs usually attract a **Content ID claim**. The video
  stays public; revenue goes to the rights holders. Nothing here circumvents it.

---

## 2. Pipeline B — Smule → Dailymotion

Dailymotion needs no browser consent and no refresh token. A **private API key**
is exchanged for a 30-minute bearer token on every run with the
`client_credentials` grant, so nothing expires between batches.

### 2.1 Create a private API key (once)

1. Log into <https://www.dailymotion.com/partner/api-keys/> with the account
   that owns the channel.
2. **Settings → Account → API keys → Create API key**, then choose
   **Private API key**.
3. Enable the **video management** permission (`video.manage`). Add
   **`profile.read`** if you want the channel name resolved automatically.
4. Copy the key and secret — the secret is shown **only once**.

> **Public vs private key:** a public key only grants `*.read` scopes and can
> never upload. If `dm:auth` reports read-only scopes, the key was created as
> public; create a private one instead. The tool detects this case and says so.

### 2.2 Pin the destination channel

This is the step people get wrong. A private key can be attached to a
*profile* that is not the channel you actually publish on — Dailymotion creates
an empty profile automatically for the key. Uploads then land on a channel you
have never seen.

Find the id of the real channel:

```powershell
(Invoke-RestMethod "https://api.dailymotion.com/user/YOUR-USERNAME?fields=id").id
```

For example, the username `yourname` might return `x1a2b3c4`. Put that in the
config file below.

### 2.3 Save the config

Create **`dailymotion.json`** in the project root:

```json
{
  "client_id": "YOUR_KEY",
  "client_secret": "YOUR_SECRET",
  "profile_id": "x1a2b3c4"
}
```

`profile_id` is optional in theory but strongly recommended — without it the
tool falls back to the identity inside the token, which may be the wrong
profile.

If you prefer environment variables, `DAILYMOTION_CLIENT_ID`,
`DAILYMOTION_CLIENT_SECRET` and `DAILYMOTION_PROFILE_ID` take precedence over
the file.

`dailymotion.json` is gitignored. Treat the secret like a password.

### 2.4 Check the key and the channel

```powershell
npm run dm:auth
```

Expected output:

```
  Dailymotion channel: Your Channel (x1a2b3c4)
```

If it prints a different profile, fix `profile_id`. If it fails with
`invalid_scope`, the key is public (read-only) — create a private one.

### 2.5 Upload

```powershell
# single recording
npm run dm:run -- --url "https://www.smule.com/recording/..." --yes

# batch
npm run dm:run -- --file queue.txt --yes

# local file, no Smule
npm run dm:upload -- --from "C:\path\song.mp4" --title "Song Versi Kelautan Dalam"
```

The only differences from the YouTube pipeline are the command name and:

- `--privacy unlisted` degrades to **private** — Dailymotion has no unlisted.
- `--dm-category <name>` sets the category (default `music`).
- Titles are capped at 255 characters, descriptions at 3000, tags at 20.

Upload is a three-step API dance (`upload_sessions` → multipart upload →
`POST /v2/profiles/<id>/videos`), streamed from disk with `fs.openAsBlob()` so
large files are never buffered in memory.

### 2.6 Verify

```
  Done: https://www.dailymotion.com/video/x1a2b3c  (public)
```

New Dailymotion videos report `published_at: null` and return 403 publicly for
**1–3 minutes** while they encode. The URL is correct immediately; just wait.

To check from the command line:

```powershell
Invoke-RestMethod "https://api.dailymotion.com/video/x1a2b3c?fields=id,title,private,published,status,duration"
```

You want `"private": false`, `"published": true`, `"status": "published"`.

### 2.7 Dailymotion-specific limits

- Standard Creators: **15 videos / 10 hours per 24 h**, max **2 hours or 4 GB**
  per video.
- Premium Creators: 96 videos per day, 64 GB per file.
- Rate limiting is per key; batch runs are sequential, so this is rarely hit.

---

## 3. Pipeline C — YouTube link → Dailymotion

Takes a public YouTube link, downloads the best MP4 with `yt-dlp`, and publishes
it to the Dailymotion channel. No Smule login and no browser are involved.

### 3.1 Install yt-dlp (once)

```powershell
python -m pip install --user yt-dlp
```

The tool looks for `yt-dlp` on PATH, then in the usual pip/pipx/scoop/WinGet
locations, then tries `python -m yt_dlp`. Nothing to configure.

### 3.2 Upload

```powershell
# one video
npm run yt:run -- --url "https://www.youtube.com/watch?v=..." --yes

# a queue, one URL per line
npm run yt:run -- --file yt-queue.txt --yes

# try it without uploading
npm run yt:run -- --url "https://www.youtube.com/watch?v=..." --dry-run
```

Queue lines are `url | optional title`:

```
https://www.youtube.com/watch?v=aaaaaaaaaaa
https://www.youtube.com/watch?v=bbbbbbbbbbb | A Custom Title
```

Supported link forms: `watch?v=`, `youtu.be/`, `shorts/`, `live/`, `embed/`.

### 3.3 What it uses

- **Title** — the YouTube title, unless `--title` is given.
- **Description and tags** — taken from the source video; tags are capped at
  20, which is Dailymotion's limit. `--description` and `--tags` override.
- **Privacy** — `public` by default. Dailymotion has no "unlisted", so
  `--privacy unlisted` is uploaded as private.
- **Ledger** — `data\dailymotion-yt-log.json`, keyed by the YouTube video id.

### 3.4 Verify

```powershell
npm run yt:run -- --url "https://www.youtube.com/watch?v=..." --dry-run
```

prints the title, privacy and output file without uploading. A real run ends
with `Done: https://www.dailymotion.com/video/...`.

### 3.5 Limits

- Only public videos can be downloaded. Private, age-gated and members-only
  videos need cookies, which this pipeline does not pass.
- A yt-dlp warning about a "JavaScript runtime" or an "n challenge" is harmless
  when the download still completes.
- Dailymotion encoding takes a few minutes; the link 403s until it is ready.

---

## 4. Pipeline D — Dailymotion → YouTube

The mirror image: takes a public Dailymotion link, downloads it with `yt-dlp`
and publishes it to YouTube through the same OAuth client as Pipeline A.

### 4.1 Prerequisites

- `yt-dlp` (see 3.1).
- YouTube authorized once: `npm run auth` (same token as Pipeline A).

### 4.2 Upload

```powershell
# one video
npm run dm:yt -- --url "https://www.dailymotion.com/video/x1a2b3c" --yes

# a queue
npm run dm:yt -- --file dm-queue.txt --yes

# try it without uploading
npm run dm:yt -- --url "https://www.dailymotion.com/video/x1a2b3c" --dry-run
```

Supported link forms: `dailymotion.com/video/<id>`, `dai.ly/<id>`,
`dailymotion.com/embed/video/<id>`. A trailing title slug is ignored.

### 4.3 What it uses

- **Title** — the Dailymotion title, unless `--title` is given (max 100 chars).
- **Description and tags** — from the source video; `--description` and
  `--tags` override. `--category` sets the YouTube category (default `10`,
  Music).
- **Privacy** — `public` by default; YouTube supports all three values.
- **Ledger** — `data\youtube-dm-log.json`, keyed by the Dailymotion video id.

### 4.4 Verify

Same as 3.4: `--dry-run` builds the MP4 and prints the title without uploading.

### 4.5 Limits

- The YouTube quota is shared with Pipeline A: about 6 uploads per day on the
  default 10,000-unit quota.
- This tool cannot delete a YouTube upload (no delete scope). For a first live
  test use `--privacy private` and delete it in YouTube Studio afterwards.
- Only public Dailymotion videos can be downloaded.

---

## 5. Mirroring a whole channel or playlist (C and D)

Both cross-platform commands accept a playlist or channel URL as well as single
links. `--playlist` and `--channel` are aliases, and either may be repeated:

```powershell
# every public video on a Dailymotion channel -> YouTube
npm run dm:yt -- --channel "https://www.dailymotion.com/your-channel" --yes

# a YouTube playlist -> Dailymotion
npm run yt:run -- --playlist "https://www.youtube.com/playlist?list=..." --yes
```

The URLs are expanded with `yt-dlp --flat-playlist` (metadata only, no media),
deduplicated by video id against anything already in `--url` / `--file`, and
then run through exactly the same pipeline as a single link. `--limit N` applies
to the combined list. On Dailymotion → YouTube the usual 6-upload quota still
trims the batch, so a 38-video channel takes several days; run the same command
again and the ledger skips what is done.

A bare YouTube channel link expands to its **Videos**, **Streams** and
**Shorts** tabs. Only public videos appear there — unlisted and private uploads
must be passed one by one with `--url`.

### Skip what is already there

```powershell
npm run dm:yt -- --channel "https://www.dailymotion.com/your-channel" --skip-existing --yes
```

Before uploading, `--skip-existing` reads the destination's titles (one cheap
YouTube API call, or the public Dailymotion API) and skips videos whose title
already exists. Matching ignores case, spacing and punctuation, so
`Dalam Gerimis (Visa) cover - Sha and Linz` and
`Dalam Gerimis - Visa cover.. Sha and Linz` count as the same title. It is
opt-in, and `--force` disables it. Skipped downloads are cleaned up like any
other working file.

---

## 6. Command reference

| Task | YouTube | Dailymotion |
| --- | --- | --- |
| Check credentials | `npm run auth` | `npm run dm:auth` |
| Upload from Smule | `npm run run` | `npm run dm:run` |
| Move from the other platform | `npm run dm:yt` (Dailymotion → YouTube) | `npm run yt:run` (YouTube → Dailymotion) |
| Upload a local file | `npm run upload` | `npm run dm:upload` |
| Download only | `npm run download` | (same download, then stop) |
| Credentials file | `credentials.json` | `dailymotion.json` |
| Token storage | `data\token.json` (refresh token) | none (30-min token, in memory) |
| Ledger (Smule) | `data\upload-log.json` | `data\dailymotion-log.json` |
| Ledger (cross-platform) | `data\youtube-dm-log.json` | `data\dailymotion-yt-log.json` |

### Options that apply to both

| Flag | Effect |
| --- | --- |
| `--url <url>` | Source URL — Smule, YouTube or Dailymotion depending on the command; repeatable |
| `--file <path>` | Queue file, one URL per line, optional `\| title` |
| `--from <path>` | Skip Smule, use a local audio/video file |
| `--title "..."` | Exact title, bypasses auto-detection |
| `--suffix "..."` | Text appended to the detected song name |
| `--description "..."` | Description text |
| `--description-file <path>` | Read the description from a file |
| `--tags "a,b,c"` | Override tags |
| `--privacy public\|unlisted\|private` | Default `public` (Dailymotion maps unlisted → private) |
| `--category <id>` | YouTube category, default `10` (Music) |
| `--dm-category <name>` | Dailymotion category, default `music` |
| `--yes` | No confirmation prompt |
| `--force` | Re-download and re-upload even if already done |
| `--keep-files` | Keep the downloaded media after upload |
| `--allow-short` | Upload even if the clip looks truncated |
| `--wait <minutes>` | Keep retrying while Smule re-processes an archived recording (default 10, `0` = fail at once) |
| `--dry-run` | Build the MP4 but upload nothing |
| `--playlist <url>` | Queue a whole playlist or channel (repeatable, C and D) |
| `--channel <url>` | Same as `--playlist` |
| `--skip-existing` | Skip videos whose title is already on the destination (C and D) |
| `--limit <n>` | Process at most `n` jobs, channel/playlist videos included |
| `--ignore-quota` | Upload even if today's YouTube quota is used up |
| `--headless` | Invisible browser — **does not work for Smule**, Cloudflare blocks it |

`--suffix`, `--wait`, `--allow-short` and `--headless` only apply to the Smule
pipelines (A and B). `--category` is ignored when uploading to Dailymotion, and
`--dm-category` is ignored when uploading to YouTube.

---

## 7. Sending one recording to both platforms

Each platform has its own ledger, so a recording uploaded to YouTube is still
"pending" for Dailymotion. To avoid downloading from Smule twice:

```powershell
# first platform: keep the files
npm run run -- --url "https://www.smule.com/recording/..." --keep-files --yes

# second platform: reuses the cached download, then deletes it
npm run dm:run -- --url "https://www.smule.com/recording/..." --yes
```

Re-running a queue is always safe: anything already in that platform's ledger
is skipped with `already uploaded as ... — skipping (use --force to redo)`.

---

## 8. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Not authorized yet. Run: npm run auth` | YouTube token missing | `npm run auth` |
| YouTube worked, then stopped after ~7 days | Consent screen in Testing mode | Publish the app, then `npm run auth` again |
| `Quota exceeded` | 6 uploads/day reached | Wait until midnight Pacific, or request more quota |
| `Missing credentials.json` | File not in project root | Download the OAuth Desktop JSON again |
| `Dailymotion API key is valid, but it has no permission to upload` | Public key | Create a private key, update `dailymotion.json`, `npm run dm:auth` |
| Uploads land on the wrong Dailymotion channel | Token identity ≠ channel | Add the real `profile_id` to `dailymotion.json` |
| Dailymotion link 403s right after upload | Still encoding | Wait 1–3 minutes |
| `Could not capture the full recording` | Smule is re-encoding an archived performance | The tool retries for `--wait` minutes; if it still fails, wait and re-run — it is usually not deleted |
| Cloudflare / "Just a moment" page | Smule session expired | `npm run login` |
| `Refusing to upload: the video is only 12s long` | Truncated download | Re-run with `--force`; use `--allow-short` only if genuinely short |
| `YouTube quota used up: 6/6 uploads already today` | Today's 6 uploads are spent | Wait for the Pacific midnight reset, or pass `--ignore-quota` (it will then fail with `Quota exceeded`) |
| `invalid_grant` on an upload that worked last week | Refresh token expired (consent screen in Testing mode) | Publish the app, then `npm run auth` |
| Unsure what is missing on a new machine | — | `npm run doctor` |
| `yt-dlp not found` | yt-dlp is not installed | `python -m pip install --user yt-dlp` |
| YouTube download fails with "Sign in to confirm you're not a bot" | Video is private, age-gated or region-locked | Use a public video; this pipeline does not pass cookies |
| Dailymotion download says "This video is not available" | Video is private or geo-blocked | Use a public video |

Useful diagnostics:

```powershell
node scripts\diagnose.js "https://www.smule.com/recording/..."   # every media asset + real duration
node scripts\inspect-hls.js "https://www.smule.com/recording/..." # HLS quality ladder
```

---

## 9. Where everything lives

```
smile2yt\
  credentials.json          Google OAuth client (secret, gitignored)
  dailymotion.json          Dailymotion private key + profile_id (secret, gitignored)
  queue.txt                 default queue file
  data\
    browser-profile\        saved Smule login
    token.json              YouTube refresh token
    upload-log.json         YouTube ledger (key -> video id)
    dailymotion-log.json    Dailymotion ledger (key -> video id)
    dailymotion-yt-log.json YouTube -> Dailymotion ledger
    youtube-dm-log.json     Dailymotion -> YouTube ledger
    media\                  temporary downloads (deleted after upload)
    output\                 temporary MP4s   (deleted after upload)
```

Ledger entries survive cleanup, so the "already uploaded" check keeps working
even though the media files are gone.
