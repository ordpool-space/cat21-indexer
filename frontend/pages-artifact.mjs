/**
 * Prepares the built site for Cloudflare Pages.
 *
 *   node pages-artifact.mjs carry-over <build> <deployed artifact>
 *   node pages-artifact.mjs verify <build>
 *
 * carry-over: a page that is still open, or an index.html that is still cached,
 * asks for the scripts and styles of the build it came from. They are copied
 * from the deployed artifact into the new build. Only those which that build
 * made itself: its own list says which, so one generation is kept, not all.
 *
 * verify: fails when a missing file would be answered with a page.
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Lists the scripts and styles a build made itself. Shipped, so that the next build can read it. */
const LIST = 'build-files.txt';

/** `main-6DPHBZMJ.js`: the Angular builder ends a name with eight characters of content hash. */
const HASHED = /^.+-[A-Z0-9]{8}\.(js|css)$/;

const hashedFiles = (dir) => readdirSync(dir).filter((name) => HASHED.test(name)).sort();

function carryOver(build, deployed) {
  const own = hashedFiles(build);
  if (own.length === 0) {
    throw new Error(`${build} has no script or style with a hash in its name`);
  }
  let earlier = hashedFiles(deployed);
  if (existsSync(join(deployed, LIST))) {
    const madeThere = readFileSync(join(deployed, LIST), 'utf8').split('\n');
    earlier = earlier.filter((name) => madeThere.includes(name));
  }
  const carried = earlier.filter((name) => !own.includes(name));
  carried.forEach((name) => copyFileSync(join(deployed, name), join(build, name)));
  writeFileSync(join(build, LIST), own.map((name) => `${name}\n`).join(''));
  console.log(`own: ${own.join(' ')}`);
  console.log(`carried over: ${carried.join(' ') || 'none'}`);
}

/** A `_redirects` source as Pages matches it: `:name` is one segment, `*` is any rest. */
function matcher(source) {
  const pattern = source
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/:[A-Za-z]\w*/g, '[^/]+');
  return new RegExp(`^${pattern}$`);
}

function verify(build) {
  const problems = [];
  const notFound = join(build, '404.html');
  if (!existsSync(notFound)) {
    problems.push('404.html is missing, so Pages answers every unknown address with the start page');
  } else if (/<script|<app-root/i.test(readFileSync(notFound, 'utf8'))) {
    problems.push('404.html loads the app');
  }

  const sources = readFileSync(join(build, '_redirects'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.trim().split(/\s+/)[0]);
  // Pages follows a rule even where a file has that name.
  const files = readdirSync(build, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(join(build).length).replaceAll('\\', '/'));
  for (const source of sources) {
    const hidden = files.filter((file) => matcher(source).test(file));
    hidden.forEach((file) => problems.push(`the line for ${source} hides the file ${file}`));
  }

  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }
  console.log(`404.html answers what is no file and no page (${sources.length} lines, ${files.length} files)`);
}

const [command, build, deployed] = process.argv.slice(2);
if (command === 'carry-over' && build && deployed) {
  carryOver(build, deployed);
} else if (command === 'verify' && build) {
  verify(build);
} else {
  throw new Error('usage: pages-artifact.mjs carry-over <build> <deployed artifact> | verify <build>');
}
