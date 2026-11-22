import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Detect file replacements and in-place changes without reading request bodies. */
export async function storeVersion(directory: string, revision: number, check: () => void = () => {}): Promise<string> {
  check();
  const hash = createHash('sha256');
  const directoryStat = await fs.promises.stat(directory, {bigint: true});
  hash.update(`${revision}:${directoryStat.mtimeNs}:${directoryStat.ctimeNs}\n`);
  const names = (await fs.promises.readdir(directory)).filter(name => name.endsWith('.json')).sort();
  for (let i = 0; i < names.length; i += 32) {
    check();
    const batch = names.slice(i, i + 32);
    const stats = await Promise.all(batch.map(name => fs.promises.lstat(path.join(directory, name), {bigint: true})));
    for (let j = 0; j < batch.length; j++) {
      const stat = stats[j];
      hash.update(`${batch[j]}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\n`);
    }
  }
  check();
  return hash.digest('hex');
}
