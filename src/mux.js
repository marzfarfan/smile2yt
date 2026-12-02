import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

function run(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    proc.on('error', reject);
    proc.on('close', (code) =>
      code === 0
        ? resolve(stderr)
        : reject(new Error(`ffmpeg exited with ${code}\n${stderr.slice(-2500)}`))
    );
  });
}

/**
 * YouTube will not accept an audio-only upload, so we turn the recording into a
 * video: the cover art (or a plain backdrop) held as a still frame for the
 * duration of the song.
 */
export async function muxToVideo({ audioPath, imagePath, outPath, width = 1280, height = 720 }) {
  const common = [
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-tune', 'stillimage',
    '-r', '5',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '44100',
    '-shortest',
    '-movflags', '+faststart',
  ];

  if (imagePath) {
    // Two copies of the cover: one blurred and cropped to fill the frame as a
    // backdrop, one sharp and centred on top. Beats a plain black border.
    const filter = [
      '[0:v]split=2[base][sharp]',
      `[base]scale=${width}:${height}:force_original_aspect_ratio=increase,` +
        `crop=${width}:${height},gblur=sigma=40,eq=brightness=-0.12:saturation=1.25[bg]`,
      `[sharp]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
      '[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[out]',
    ].join(';');

    await run([
      '-y',
      '-loop', '1', '-i', imagePath,
      '-i', audioPath,
      '-filter_complex', filter,
      '-map', '[out]', '-map', '1:a',
      ...common,
      outPath,
    ]);
    return outPath;
  }

  await run([
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=0x0f1216:s=${width}x${height}:r=5`,
    '-i', audioPath,
    '-vf', 'format=yuv420p',
    ...common,
    outPath,
  ]);
  return outPath;
}

/** Reads stream layout and duration from ffmpeg's stderr banner. */
export async function probe(file) {
  const stderr = await run(['-hide_banner', '-i', file]).catch((e) => e.message);
  const d = /Duration:\s*(\d+):(\d+):(\d+\.?\d*)/.exec(stderr);
  return {
    hasVideo: /Stream #\d+:\d+.*?: Video:/.test(stderr),
    hasAudio: /Stream #\d+:\d+.*?: Audio:/.test(stderr),
    duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null,
  };
}

export async function durationSeconds(file) {
  return (await probe(file)).duration;
}

/**
 * The recording already has a video track (Smule serves the performance video),
 * so just repackage it for streaming — no re-encode, no quality loss.
 */
export async function remux({ input, outPath }) {
  await run(['-y', '-i', input, '-c', 'copy', '-movflags', '+faststart', outPath]);
  return outPath;
}
