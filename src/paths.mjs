import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

async function identify(filename) {
  const path = resolve(filename);
  let canonical = path;
  let info;
  try {
    canonical = await realpath(path);
    info = await stat(canonical, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // A broken link could start redirecting writes after a previous output creates its target.
    const link = await lstat(path).catch(failure => {
      if (failure.code !== 'ENOENT') throw failure;
    });
    if (link?.isSymbolicLink()) throw new Error('Path has an unresolved symbolic link: ' + filename);
    canonical = join(await realpath(dirname(path)), basename(path));
  }
  return { path: process.platform === 'win32' ? canonical.toLowerCase() : canonical, info };
}

export async function checkOutputPaths(inputs, outputs) {
  const destinations = outputs.filter(Boolean);
  if (!destinations.length) return;
  const used = await Promise.all(inputs.filter(Boolean).map(identify));
  for (const destination of destinations) {
    const next = await identify(destination);
    if (used.some(item => item.path === next.path ||
        (next.info?.ino && item.info?.ino === next.info.ino && item.info.dev === next.info.dev))) {
      throw new Error('Output must use a different file from each input and other outputs: ' + destination);
    }
    used.push(next);
  }
}
