import { existsSync } from 'fs';
import { readdir } from 'fs/promises';
import path from 'path';
import type { SpectestConfig } from './types.js';

/** The suite files to run: all that match `filePattern`, or the one that `suiteFile` names. */
export async function findSuites(cfg: SpectestConfig): Promise<string[]> {
  const root = path.resolve(cfg.projectRoot || process.cwd());
  const testDir = path.resolve(root, cfg.testDir || './test');
  const pattern = new RegExp(cfg.filePattern || '\\.(suite|spectest)\\.');
  const entries = existsSync(testDir)
    ? await readdir(testDir, { recursive: true, withFileTypes: true })
    : [];
  const suites = entries
    .filter((entry) => entry.isFile() && pattern.test(path.join(entry.parentPath, entry.name)))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  if (!cfg.suiteFile) return suites;

  const { suiteFile } = cfg;
  const named = suites.filter(
    (suite) => suite === path.resolve(root, suiteFile) || suite === path.resolve(testDir, suiteFile)
  );
  // By its bare name, it may be in any folder.
  const found = named.length > 0 ? named : suites.filter((suite) => path.basename(suite) === suiteFile);
  if (found.length === 0) throw new Error(`No suite file "${suiteFile}" in ${testDir}`);
  return found;
}
