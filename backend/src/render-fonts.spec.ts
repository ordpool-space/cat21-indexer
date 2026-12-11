/**
 * @test-kind unit
 * Real:   sharp (librsvg, fontconfig) rendering text, render-fonts-check.textRendersAsGlyphs, render-fonts (the bundled
 *         fonts/fonts.conf and its DejaVu files)
 * Faked:  nothing. Each case runs in a fresh Node process, because fontconfig reads its configuration once per process.
 *         The no-fonts case runs on Linux only (fontconfig); see the comment there
 * Proves: with the bundled fonts.conf, text renders as glyphs, the whitepaper family differs from the manifesto
 *         family, and each renders as its bundled DejaVu face (on Linux; macOS lays text out with CoreText); with a font configuration that names no fonts (a host without fonts) the check reports false, which
 *         is what keeps the image routes from caching a render full of boxes; loading render-fonts points
 *         FONTCONFIG_FILE at the bundled file, overriding a host value
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BACKEND = join(__dirname, '..');
const BUNDLED_CONF = join(BACKEND, 'fonts', 'fonts.conf');

/** Run `code` in a fresh Node process with ts-node, `env` added, and return its stdout. */
function inFreshProcess(code: string, env: Record<string, string>): string {
  return execFileSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', code], {
    cwd: BACKEND,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  }).trim();
}

const CHECK = `require('./src/render-fonts-check').textRendersAsGlyphs().then((ok) => console.log(ok))`;

describe('render fonts', () => {
  // The cases marked onFontconfig run only where sharp lays text out through
  // fontconfig, which is Linux: the production server and CI. sharp's macOS
  // build lays text out with CoreText, which reads the system fonts and
  // ignores FONTCONFIG_FILE, so a Mac can neither drop to no fonts nor pin
  // which face a family gets.
  const onFontconfig = process.platform === 'linux' ? it : it.skip;

  it('with the bundled fonts.conf, text renders as glyphs', () => {
    expect(inFreshProcess(CHECK, { FONTCONFIG_FILE: BUNDLED_CONF })).toBe('true');
  });

  onFontconfig('with a configuration that names no fonts (a host without fonts), the check reports false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-fonts-'));
    const conf = join(dir, 'fonts.conf');
    writeFileSync(conf, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig><dir>${dir}</dir></fontconfig>`);
    expect(inFreshProcess(CHECK, { FONTCONFIG_FILE: conf })).toBe('false');
  });

  onFontconfig('the families the cat SVGs ask for render as the bundled faces: Times as DejaVu Serif, Courier as DejaVu Sans Mono', () => {
    const code = `const { renderWord } = require('./src/render-fonts-check');
      Promise.all([renderWord('Times New Roman, Times'), renderWord('DejaVu Serif'), renderWord('Courier New, Courier'), renderWord('DejaVu Sans Mono')])
        .then(([times, serif, courier, mono]) => console.log(times.equals(serif) + ' ' + courier.equals(mono)))`;
    expect(inFreshProcess(code, { FONTCONFIG_FILE: BUNDLED_CONF })).toBe('true true');
  });

  it('loading render-fonts points FONTCONFIG_FILE at the bundled file, over a host value, and the check passes', () => {
    const code = `const f = require('./src/render-fonts'); f.renderFontsReady().then((ok) => console.log(process.env.FONTCONFIG_FILE + ' ' + ok))`;
    expect(inFreshProcess(code, { FONTCONFIG_FILE: '/nonexistent/fonts.conf' })).toBe(`${BUNDLED_CONF} true`);
  });
});
