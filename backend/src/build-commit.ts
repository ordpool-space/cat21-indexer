import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Written next to `main.js` by the build workflow (`.github/workflows/build-backend.yml`). */
export const BUILD_COMMIT_FILE = 'commit.txt';

/** The source commit the artifact in `dir` was built from. Null in a checkout, where no build wrote it. */
export function readBuildCommit(dir: string): string | null {
  const file = join(dir, BUILD_COMMIT_FILE);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

/** Read once at boot: a deploy that swaps the files under a running process does not change what is running. */
export const BUILD_COMMIT = readBuildCommit(__dirname);
