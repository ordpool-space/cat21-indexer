import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { textRendersAsGlyphs } from './render-fonts-check';

/**
 * The folder with the fonts and `fonts.conf` the image rendering uses:
 * `./fonts` next to the compiled code in the build artifact, `../fonts`
 * from `src` in development and in the specs.
 */
export function renderFontsDir(): string | null {
  const candidates = [join(__dirname, 'fonts'), join(__dirname, '..', 'fonts')];
  return candidates.find((dir) => existsSync(join(dir, 'fonts.conf'))) ?? null;
}

// fontconfig reads FONTCONFIG_FILE once, at the first text layout. Setting it
// when this module loads, before any render, makes the bundled fonts the only
// ones sharp sees, whatever the host has installed.
const fontsDir = renderFontsDir();
if (fontsDir) process.env['FONTCONFIG_FILE'] = join(fontsDir, 'fonts.conf');

export { textRendersAsGlyphs };

let check: Promise<boolean> | null = null;

/**
 * `textRendersAsGlyphs`, run once per process and remembered: the fonts on
 * disk do not change while the process runs.
 */
export function renderFontsReady(): Promise<boolean> {
  check ??= textRendersAsGlyphs().catch(() => false);
  return check;
}
