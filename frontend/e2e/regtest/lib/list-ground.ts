import type { Locator } from '@playwright/test';

/**
 * A long asset list (AssetLine) fades out into `--asset-list-ground`, so that
 * colour must be the one the list really lies on; a ground that sets none
 * inherits the page's orange and shows bands at the list's ends.
 *
 * Measured in the built page: the opened `list` where it stands, and a copy of
 * it on every other ground the site has. Returns one entry per ground, the
 * colour the list fades into and the colour behind it.
 */
export async function listGrounds(list: Locator, otherGrounds: string[]): Promise<Array<{ ground: string; fades: string; behind: string }>> {
  return list.evaluate((el, classes) => {
    const measure = (ground: string, node: Element) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--asset-list-ground)';
      node.append(probe);
      const fades = getComputedStyle(probe).backgroundColor;
      probe.remove();
      let behind = '';
      for (let up = node.parentElement; up; up = up.parentElement) {
        behind = getComputedStyle(up).backgroundColor;
        if (behind !== 'rgba(0, 0, 0, 0)') break;
      }
      return { ground, fades, behind };
    };
    const found = [measure('in place', el)];
    for (const className of classes) {
      // "a.b c" is an element with the classes a and b holding one with c, the way a dialog holds its content.
      const outer = document.createElement('div');
      let inner = outer;
      for (const c of className.split(' ')) {
        const box = document.createElement('div');
        box.className = c.replaceAll('.', ' ').trim();
        inner.append(box);
        inner = box;
      }
      const copy = el.cloneNode(true) as Element;
      inner.append(copy);
      document.body.append(outer);
      found.push(measure(className || 'page', copy));
      outer.remove();
    }
    return found;
  }, otherGrounds);
}
