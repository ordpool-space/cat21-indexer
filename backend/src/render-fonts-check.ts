import * as sharp from 'sharp';

// No side effects: this module only measures. src/render-fonts.ts decides
// which fonts the process uses (FONTCONFIG_FILE) before anything renders.

/** One word in a family, as a small SVG, rendered to raw pixels. */
export async function renderWord(family: string): Promise<Buffer> {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="32">` +
    `<rect width="160" height="32" fill="#fff"/>` +
    `<text x="4" y="24" font-family="${family}" font-weight="bold" font-size="20" fill="#000">Bitcoin</text></svg>`;
  return sharp(Buffer.from(svg)).raw().toBuffer();
}

/**
 * Whether text in the cat SVGs renders as glyphs. With no usable font every
 * letter becomes the same box whatever family is asked for, so the serif and
 * the monospace rendering of one word come out identical; with the bundled
 * fonts they differ.
 */
export async function textRendersAsGlyphs(): Promise<boolean> {
  const [serif, mono] = await Promise.all([renderWord('Times New Roman, Times'), renderWord('Courier New, Courier')]);
  const inked = (buf: Buffer) => buf.some((byte) => byte < 128);
  return inked(serif) && inked(mono) && !serif.equals(mono);
}
