import { Page } from '@playwright/test';

/** What `measureCodeSizes` found: how many visible `code` elements it read, and each one off its line's size. */
export interface CodeSizeReport {
  measured: number;
  mismatches: string[];
}

/**
 * Every visible `code` on the page against the text around it: an identifier
 * takes the size of the line it sits in (HQ FORM-CONCEPT b2689c3, "the
 * monospace face takes the size of the text around it"). Compares the
 * computed font-size of each `code` with its parent element's.
 */
export async function measureCodeSizes(page: Page): Promise<CodeSizeReport> {
  return page.evaluate(() => {
    const visible = [...document.querySelectorAll('code')].filter((el) => el.getClientRects().length > 0);
    const mismatches = visible
      .map((el) => {
        const own = getComputedStyle(el).fontSize;
        const parent = el.parentElement ? getComputedStyle(el.parentElement).fontSize : own;
        return own === parent ? null : `"${(el.textContent ?? '').trim()}" is ${own}, its line ${parent}`;
      })
      .filter((m): m is string => m !== null);
    return { measured: visible.length, mismatches };
  });
}
