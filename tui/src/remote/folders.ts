import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { HEAVY } from '../fileAccess.js';

/**
 * Every folder in `roots` (the roots too), for a client to search when it
 * starts a session. Shallowest first, so a list cut at `max` keeps the project
 * folders. Hidden folders, build output and Xcode's bundles are left out, and
 * symlinks are not followed (one could lead outside the roots).
 */
export async function folderIndex(roots: string[], max = 20000): Promise<{ folders: string[]; cut: boolean }> {
  const found = new Set(roots);
  let level = [...found];
  while (level.length && found.size <= max) {
    const inside = await Promise.all(
      level.map(async (dir) => {
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        return entries.filter((e) => e.isDirectory() && !skipped(e.name)).map((e) => join(dir, e.name));
      }),
    );
    level = inside.flat().filter((dir) => !found.has(dir));
    for (const dir of level) found.add(dir);
  }
  return { folders: [...found].slice(0, max), cut: found.size > max };
}

const skipped = (name: string) => name.startsWith('.') || HEAVY.has(name) || /\.(app|framework|xcodeproj|xcworkspace|xcassets)$/.test(name);
