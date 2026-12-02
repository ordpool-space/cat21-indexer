import { Page } from '@playwright/test';

/**
 * The alignment of a spending form, MEASURED in the browser (HQ
 * FORM-CONCEPT.md "One family, one kit": one left edge, one right edge, two
 * gaps). Each entry names what was measured and both numbers, so a failure
 * says which element left the line and by how much.
 *
 * - `left`: every piece on the column's left edge (title, sentence, labels,
 *   fields, fee rate, cost line, "Details", ledger labels, the coin list's
 *   toggle and cards, the notice, the reason and error lines, the button).
 * - `right`: every full-width piece ends on the column's right edge (fields,
 *   fee rate, cost line, ledger numbers, coin cards, notice, button).
 * - `gaps`: between two sections the `--c21-gap` token; inside a field or a
 *   group the `--c21-gap-sm` token.
 *
 * A tolerance of half a pixel absorbs sub-pixel layout; a piece pushed by a
 * whole pixel or more is a mismatch.
 */
export interface AlignmentMismatch {
  what: string;
  expected: number;
  actual: number;
}

export interface AlignmentReport {
  /** How many pieces were measured, so a report over an empty form cannot pass. */
  measured: number;
  mismatches: AlignmentMismatch[];
}

export async function measureFormAlignment(page: Page): Promise<AlignmentReport> {
  return page.evaluate(() => {
    const TOLERANCE = 0.5;
    const form = document.querySelector('.c21-form');
    if (!form) throw new Error('measureFormAlignment: no .c21-form on the page');

    const tokenPx = (token: string): number => {
      const probe = document.createElement('div');
      probe.style.cssText = `position:absolute;visibility:hidden;height:var(${token})`;
      document.body.appendChild(probe);
      const px = probe.getBoundingClientRect().height;
      probe.remove();
      return px;
    };
    const gap = tokenPx('--c21-gap');
    const gapSm = tokenPx('--c21-gap-sm');
    // A size token as the browser resolves it at this width, in px.
    const fontPx = (token: string): number => {
      const probe = document.createElement('span');
      probe.style.cssText = `position:absolute;visibility:hidden;font-size:var(${token})`;
      document.body.appendChild(probe);
      const px = parseFloat(getComputedStyle(probe).fontSize);
      probe.remove();
      return px;
    };
    const body = fontPx('--c21-fs-body');
    const small = fontPx('--c21-fs-small');

    const visible = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const describe = (el: Element): string => {
      const id = el.getAttribute('data-testid');
      const cls = el.getAttribute('class');
      const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 30);
      return `<${el.tagName.toLowerCase()}${id ? ` data-testid="${id}"` : ''}${cls ? ` class="${cls}"` : ''}> "${text}"`;
    };
    const all = (selector: string): Element[] =>
      [...form.querySelectorAll(selector)].filter(visible).filter((el) => !el.closest('.c21-success'));

    // Where a line of text starts: the first glyph, not the element's box, so
    // padding that pushes the words off the edge is seen. A `<summary>` is
    // measured by its box, which starts at its disclosure marker; so is the
    // fee field, a box whose label sits inside its dark cell.
    const textLeft = (el: Element): number => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const r = range.getBoundingClientRect();
      return r.width > 0 ? r.left : el.getBoundingClientRect().left;
    };
    const TEXT = 'h1, p, label, th, .cost-paid-from-label, .cost-details-label';

    const box = form.getBoundingClientRect();
    const mismatches: AlignmentMismatch[] = [];
    let measured = 0;
    const check = (what: string, expected: number, actual: number): void => {
      measured++;
      if (Math.abs(expected - actual) > TOLERANCE) {
        mismatches.push({ what, expected: Math.round(expected * 10) / 10, actual: Math.round(actual * 10) / 10 });
      }
    };

    const LEFT = [
      ':scope > header > *',
      '.c21-field > label',
      '.c21-field > input, .c21-field > select, .c21-field > textarea, .c21-field > .c21-input-row, .c21-field > p',
      '[data-testid="fees-picker"], .fee-field',
      '.cost-line',
      '.cost-details-label',
      '.cost-row:not(.cost-row-sub) > th, .cost-paid-from-label',
      '.coin-list-panel > summary',
      '.coin-list > .coin-card',
      '.c21-notice',
      ':scope > .c21-reason, :scope > .c21-error, :scope > .c21-hint, .c21-group > .c21-hint, .c21-group > .c21-reason, .c21-group > .c21-error',
      ':scope > .c21-btn, app-wallet-connect > .c21-btn',
      'app-single-address-note > p',
    ];
    for (const selector of LEFT) {
      for (const el of all(selector)) {
        check(`left of ${describe(el)}`, box.left, el.getBoundingClientRect().left);
        if (el.matches(TEXT) && !el.matches('.fee-field')) check(`text start of ${describe(el)}`, box.left, textLeft(el));
      }
    }

    // The one indent of the form: a ledger sub-row's label starts one small
    // gap in (FORM-CONCEPT "One left edge").
    for (const th of all('.cost-row-sub > th')) check(`text start of ${describe(th)} (sub-row)`, box.left + gapSm, textLeft(th));

    const RIGHT = [
      '.c21-field > input, .c21-field > select, .c21-field > textarea, .c21-field > .c21-input-row',
      '[data-testid="fees-picker"], .fee-bar',
      '.cost-line',
      '.coin-list > .coin-card',
      '.c21-notice',
      ':scope > .c21-btn, app-wallet-connect > .c21-btn',
    ];
    for (const selector of RIGHT) {
      for (const el of all(selector)) check(`right of ${describe(el)}`, box.right, el.getBoundingClientRect().right);
    }
    // The ledger: each row's last shown column ends on the column's right
    // edge, and every cell holds one line (FORM-CONCEPT "Cost line").
    const lineCount = (el: Element): number => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
    };
    // A label may break between words where the column is too narrow for its
    // row (FORM-CONCEPT "One left edge", 8c90564); every amount stays whole on
    // the label's first line.
    const wordsBroken = (el: Element): string[] => {
      const broken: string[] = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = n.textContent ?? '';
        for (const m of text.matchAll(/\S+/g)) {
          const range = document.createRange();
          range.setStart(n, m.index ?? 0);
          range.setEnd(n, (m.index ?? 0) + m[0].length);
          if (new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size > 1) broken.push(m[0]);
        }
      }
      return broken;
    };
    const firstLine = (el: Element): DOMRect | null => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0).sort((a, b) => a.top - b.top);
      return rects[0] ?? null;
    };
    for (const table of all('.cost-rows')) check(`right of ${describe(table)}`, box.right, table.getBoundingClientRect().right);
    for (const row of all('.cost-row')) {
      const cells = [...row.children].filter(visible);
      const last = cells[cells.length - 1];
      if (last) check(`right of the last column of ${describe(row)}`, box.right, last.getBoundingClientRect().right);
      const label = row.querySelector('th');
      const labelLine = label ? firstLine(label) : null;
      if (label) check(`words broken inside ${describe(label)}: ${wordsBroken(label).join(', ')}`, 0, wordsBroken(label).length);
      for (const cell of cells) {
        if (cell === label || (cell.textContent ?? '').trim() === '') continue;
        // Each amount on one line: the cell itself, or each of its amount
        // lines where a phone stacks the fiat amount under the sat amount.
        const parts = [...cell.querySelectorAll('.cost-amount-line')].filter(visible);
        for (const part of parts.length > 0 ? parts : [cell]) check(`lines of ${describe(part)}`, 1, lineCount(part));
        // The stacked fiat amount: under the sat amount, right-aligned with it.
        if (parts.length === 2) {
          check(`right of ${describe(parts[1])} (under the sat amount)`, parts[0].getBoundingClientRect().right, parts[1].getBoundingClientRect().right);
          check(`${describe(parts[1])} below the sat amount`, 1, parts[1].getBoundingClientRect().top >= parts[0].getBoundingClientRect().bottom - 0.5 ? 1 : 0);
        }
        const amount = firstLine(cell);
        // On the label's first line: the two line boxes overlap vertically.
        if (labelLine && amount) check(`${describe(cell)} on the first line of its label`, 1, amount.top < labelLine.bottom && amount.bottom > labelLine.top ? 1 : 0);
      }
    }
    // The ledger's text, not only its boxes: the rightmost glyph of the
    // ledger ends on the column's right edge. An empty column (fiat without a
    // live rate) still keeps its padding, so its box reaches the edge while
    // the numbers before it stop short; only the text shows that.
    let textRight = -Infinity;
    for (const cell of all('.cost-row > td')) {
      if ((cell.textContent ?? '').trim() === '') continue;
      const range = document.createRange();
      range.selectNodeContents(cell);
      textRight = Math.max(textRight, range.getBoundingClientRect().right);
    }
    if (textRight > -Infinity) check('right of the ledger\'s rightmost text', box.right, textRight);
    // No amount wider than its cell: a cell that clips its text (a fiat
    // amount ending one digit short) keeps its box on the edge, only its
    // scroll width shows the overflow.
    for (const cell of all('.cost-row > td').filter(visible)) check(`overflow of ${describe(cell)}`, 0, Math.max(0, cell.scrollWidth - cell.clientWidth));
    for (const amount of all('.cost-amount-line').filter(visible)) check(`overflow of ${describe(amount)}`, 0, Math.max(0, amount.scrollWidth - amount.clientWidth));

    // The ledger's sizes (FORM-CONCEPT "Three sizes"): main rows, label and
    // sat amount, in the body size; sub-rows, the stacked fiat amount and
    // "Paid from" in the small size.
    const sizeOf = (el: Element): number => parseFloat(getComputedStyle(el).fontSize);
    for (const el of all('.cost-row:not(.cost-row-sub) > th, .cost-row:not(.cost-row-sub) [data-testid="cost-ledger-sat"]')) check(`font size of ${describe(el)} (body)`, body, sizeOf(el));
    for (const el of all('.cost-row-sub > th, .cost-row-sub [data-testid="cost-ledger-sat"], .cost-fiat-under, .cost-paid-from-label')) check(`font size of ${describe(el)} (small)`, small, sizeOf(el));

    // The transaction size beside the total ends on the column's right edge,
    // on the total's line or moved under it as a unit (FORM-CONCEPT point 4).
    for (const size of all('.cost-vsize')) check(`right of ${describe(size)}`, box.right, size.getBoundingClientRect().right);

    // The last fee segment of each row ends on the bar's inner edge: segments
    // wider than the bar spill past its frame while the bar's own box stays
    // inside. One row on a wide column, two rows of two on a narrow phone.
    for (const bar of all('.fee-bar')) {
      const inner = bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).borderRightWidth);
      const rows = new Map<number, Element>();
      for (const seg of [...bar.children].filter(visible)) {
        const top = Math.round(seg.getBoundingClientRect().top);
        const prev = rows.get(top);
        if (!prev || seg.getBoundingClientRect().right > prev.getBoundingClientRect().right) rows.set(top, seg);
      }
      for (const last of rows.values()) check(`right of ${describe(last)}`, inner, last.getBoundingClientRect().right);
    }

    // The rates of one row of the fee bar stand on one line (within 1 px),
    // also where a label takes two lines: each rate sits at the bottom of a
    // segment the row stretches to one height.
    for (const bar of all('.fee-bar')) {
      const byRow = new Map<number, number[]>();
      for (const seg of [...bar.children].filter(visible)) {
        const rate = seg.querySelector('.fee-segment-rate');
        if (!rate) continue;
        const top = Math.round(seg.getBoundingClientRect().top);
        byRow.set(top, [...(byRow.get(top) ?? []), rate.getBoundingClientRect().bottom]);
      }
      for (const bottoms of byRow.values()) {
        measured++;
        const spread = Math.max(...bottoms) - Math.min(...bottoms);
        if (spread > 1) mismatches.push({ what: `the rates of one fee bar row stand on one line (spread at most 1 px)`, expected: 1, actual: Math.round(spread * 10) / 10 });
      }
    }

    // Headroom inside each fee segment (FORM-CONCEPT 08bec19): its content
    // box is at least 4 px wider than the widest thing it holds at its
    // narrowest (label broken between words, the rate whole). A segment at
    // exactly its min-content has none, which is where a wider rate or a
    // different font rendering starts to clip.
    const HEADROOM = 4;
    for (const seg of all('.fee-segment')) {
      const cs = getComputedStyle(seg);
      const content = seg.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
        - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
      const need = Math.max(...[...seg.children].map((child) => {
        const probe = child.cloneNode(true) as HTMLElement;
        probe.style.cssText = 'position:absolute;visibility:hidden;width:min-content';
        seg.appendChild(probe);
        const w = probe.getBoundingClientRect().width;
        probe.remove();
        return w;
      }));
      measured++;
      if (content - need < HEADROOM) {
        mismatches.push({ what: `headroom inside ${describe(seg)} (at least ${HEADROOM} px)`, expected: HEADROOM, actual: Math.round((content - need) * 10) / 10 });
      }
    }

    // The column keeps the page gutter on both sides (16 px on a phone, where
    // the column fills the width), and nothing in the form reaches past its
    // right edge: a number glued to the screen edge or a card running under a
    // scrollbar is off the line.
    const viewport = document.documentElement.clientWidth;
    if (box.width < 640) {
      check('gutter left of the column', 16, box.left);
      check('gutter right of the column', 16, viewport - box.right);
    }
    let rightmost: Element | null = null;
    for (const el of all('*')) {
      if (el.getBoundingClientRect().right > box.right + TOLERANCE && (!rightmost || el.getBoundingClientRect().right > rightmost.getBoundingClientRect().right)) rightmost = el;
    }
    if (rightmost) check(`right of ${describe(rightmost)} (past the column)`, box.right, rightmost.getBoundingClientRect().right);

    // A field and its own button ("Look up") are one height.
    for (const row of all('.c21-input-row')) {
      const height = row.getBoundingClientRect().height;
      for (const part of [...row.children].filter(visible)) {
        check(`height of ${describe(part)}`, height, part.getBoundingClientRect().height);
        check(`top of ${describe(part)}`, row.getBoundingClientRect().top, part.getBoundingClientRect().top);
      }
    }

    // Consecutive boxes of one container, top to bottom, sit `expected` apart.
    const gapsBetween = (children: Element[], expected: number, label: string): void => {
      const shown = children.filter(visible);
      for (let i = 1; i < shown.length; i++) {
        const above = shown[i - 1].getBoundingClientRect();
        const below = shown[i].getBoundingClientRect();
        check(`${label} gap above ${describe(shown[i])}`, expected, below.top - above.bottom);
      }
    };
    gapsBetween([...form.children], gap, 'section');
    for (const container of all(':scope > header, .c21-field, .c21-group')) {
      gapsBetween([...container.children], gapSm, 'inner');
    }

    return { measured, mismatches };
  });
}

/** The ledger's "Paid from" row, measured: see measurePaidFrom. */
export interface PaidFromMeasure {
  /** Lines the row takes: 1 with the coin beside the label, 2 with it under the label. */
  lines: number;
  /** Lines the unit of outpoint and "Change" takes: 1, or 2 with "Change" under the outpoint. */
  coinLines: number;
  /** Lines the outpoint itself takes: always 1, it never breaks inside. */
  outpointLines: number;
  /** "Change" sits on a line below the outpoint. */
  changeBelow: boolean;
  /** Whether outpoint, gap and "Change" side by side fit the row's width. */
  unitFits: boolean;
  /** The column's right edge, the right edges of the outpoint and of "Change", and the rightmost edge of anything in the row, in px. */
  columnRight: number;
  outpointRight: number;
  changeRight: number;
  rowRight: number;
}

/**
 * The ledger's "Paid from" row (FORM-CONCEPT "One left edge", ca79d38): one
 * line where the column holds the label, the outpoint and "Change" side by
 * side; otherwise outpoint and "Change" move under the label as a unit, flush
 * right; where even the unit is wider than the column, "Change" moves under
 * the outpoint, both flush right (c91a8e4). Null when the ledger is closed or
 * shows no coin.
 */
export async function measurePaidFrom(page: Page): Promise<PaidFromMeasure | null> {
  return page.evaluate(() => {
    const form = document.querySelector('.c21-form');
    const line = form?.querySelector('.cost-paid-from-line');
    const coin = line?.querySelector('.cost-paid-from-coin');
    const change = line?.querySelector('[data-testid="cost-change-coin"]');
    const outpoint = line?.querySelector('[data-testid="cost-paid-from"]');
    if (!form || !line || !coin || !change || !outpoint || line.closest('details:not([open])')) return null;
    // Lines of text, read off the glyphs: the rects of every text node, one
    // line per run of rects that overlap vertically. Element boxes are left
    // out, and tops are not compared directly: the code face and the button
    // face sit at different heights on one and the same line.
    const lines = (el: Element): number => {
      const rects: DOMRect[] = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if ((n.textContent ?? '').trim() === '') continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        rects.push(...[...range.getClientRects()].filter((r) => r.width > 0));
      }
      rects.sort((a, b) => a.top - b.top);
      let count = 0;
      let bottom = -Infinity;
      for (const r of rects) {
        if (r.top >= bottom - 1) count++;
        bottom = Math.max(r.top >= bottom - 1 ? r.bottom : bottom, r.bottom);
      }
      return count;
    };
    const outpointBox = outpoint.getBoundingClientRect();
    const changeBox = change.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(coin).columnGap) || 0;
    return {
      lines: lines(line),
      coinLines: lines(coin),
      outpointLines: lines(outpoint),
      changeBelow: changeBox.top >= outpointBox.bottom - 1,
      unitFits: outpointBox.width + gap + changeBox.width <= line.getBoundingClientRect().width + 0.5,
      columnRight: form.getBoundingClientRect().right,
      outpointRight: outpointBox.right,
      changeRight: changeBox.right,
      rowRight: Math.max(...[line, ...line.querySelectorAll('*')].map((el) => el.getBoundingClientRect().right)),
    };
  });
}

/**
 * The connect dialog's rows (HQ FORM-CONCEPT.md "The connect dialog"): every
 * row one height, every row button one width and one right edge, logos and
 * the text lines on one left edge.
 */
export async function measureDialogAlignment(page: Page): Promise<AlignmentReport> {
  return page.evaluate(() => {
    const TOLERANCE = 0.5;
    const modal = document.querySelector('.wallet-connect-modal .modal-body');
    if (!modal) throw new Error('measureDialogAlignment: the connect dialog is not open');
    const mismatches: { what: string; expected: number; actual: number }[] = [];
    let measured = 0;
    const check = (what: string, expected: number, actual: number): void => {
      measured++;
      if (Math.abs(expected - actual) > TOLERANCE) {
        mismatches.push({ what, expected: Math.round(expected * 10) / 10, actual: Math.round(actual * 10) / 10 });
      }
    };
    const rect = (el: Element) => el.getBoundingClientRect();
    const name = (el: Element) => (el.closest('.wallet-row')?.querySelector('.wallet-name')?.textContent ?? '').trim();

    const rows = [...modal.querySelectorAll('.wallet-row')];
    const buttons = [...modal.querySelectorAll('.wallet-row .wallet-pick')];
    const logos = [...modal.querySelectorAll('.wallet-row .wallet-logo')];
    if (rows.length === 0 || buttons.length === 0) throw new Error('measureDialogAlignment: no wallet rows or no row buttons');

    // One height per group, the tallest row's (FORM-CONCEPT cd770fd): the
    // install/connect rows together, the other-device rows together.
    for (const list of modal.querySelectorAll('.wallet-list')) {
      const groupRows = [...list.querySelectorAll(':scope > .wallet-row')];
      for (const row of groupRows) check(`height of the ${name(row)} row`, rect(groupRows[0]).height, rect(row).height);
    }
    for (const button of buttons) {
      check(`width of the ${name(button)} button`, rect(buttons[0]).width, rect(button).width);
      check(`right of the ${name(button)} button`, rect(buttons[0]).right, rect(button).right);
    }
    const textLeft = (el: Element): number => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().left;
    };
    const left = rect(logos[0]).left;
    for (const logo of logos) check(`left of the ${name(logo)} logo`, left, rect(logo).left);
    for (const line of modal.querySelectorAll('.modal-lead, .wallet-group-heading, .no-wallet-detected')) {
      check(`text start of "${(line.textContent ?? '').trim()}"`, left, textLeft(line));
    }
    // The names start on one line too, after the logo column.
    const names = [...modal.querySelectorAll('.wallet-row .wallet-name')];
    // A name breaks between words or after a hyphen ("Watch-" / "only"), never
    // inside a word.
    for (const nameEl of names) {
      const broken: string[] = [];
      const walker = document.createTreeWalker(nameEl, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        for (const m of (n.textContent ?? '').matchAll(/[^\s-]+-?/g)) {
          const range = document.createRange();
          range.setStart(n, m.index ?? 0);
          range.setEnd(n, (m.index ?? 0) + m[0].length);
          if (new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size > 1) broken.push(m[0]);
        }
      }
      check(`words broken inside the ${name(nameEl)} name: ${broken.join(', ')}`, 0, broken.length);
    }
    for (const n of names) check(`text start of the ${name(n)} name`, textLeft(names[0]), textLeft(n));
    return { measured, mismatches };
  });
}
