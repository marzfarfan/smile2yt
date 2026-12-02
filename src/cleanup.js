import fs from 'node:fs';
import path from 'node:path';
import { MEDIA_DIR, OUT_DIR } from './config.js';

/**
 * Delete the working files belonging to one recording after a successful upload.
 *
 * Only paths inside data/media and data/output are ever considered, so this can
 * never reach out and delete something elsewhere on disk. `protectPath` is for
 * local (--from) jobs, where the input file belongs to the user and must survive.
 */
export function cleanupJob(key, { protectPath = null } = {}) {
  const targets = [];

  for (const [dir, prefixes] of [
    [MEDIA_DIR, [`${key}.`, `${key}-cover.`]],
    [OUT_DIR, [`${key}.`]],
  ]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (prefixes.some((prefix) => name.startsWith(prefix))) {
          targets.push(path.join(dir, name));
        }
      }
    } catch {
      /* directory missing: nothing to clean */
    }
  }

  const protect = protectPath ? path.resolve(protectPath) : null;
  const removed = [];
  let bytes = 0;

  for (const target of targets) {
    if (protect && path.resolve(target) === protect) continue;
    try {
      bytes += fs.statSync(target).size;
      fs.rmSync(target, { force: true });
      removed.push(path.basename(target));
    } catch {
      /* locked or already gone */
    }
  }

  return { count: removed.length, mb: bytes / 1024 / 1024, removed };
}
