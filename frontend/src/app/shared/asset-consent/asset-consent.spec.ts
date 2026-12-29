/**
 * @test-kind unit
 * Real:   AssetConsent, SentenceCounts, AssetLine; the SDK's assetConsentRequest, which writes the sentences and the
 *         lists behind their counts; RuneEtchingService (asked for no rune here)
 * Faked:  HttpClient -> HttpTestingController
 * Proves: 12 inscriptions for the miner and 12 for the recipient are two statements, each with its own complete list
 *         beside it, before the checkbox in the document; opening a list never ticks the box, a click on a statement
 *         does; a list the scan cut short says so; a changed request shows its new list. A tick ends with its request:
 *         one that was gone in between comes back unticked, and only requests shown now are handed on. An inscription
 *         named by its shortened id stands beside its own statement in full, linked
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { AssetConsentItem, AssetConsentRequest, AssetConsentRequestInput, Network, assetConsentRequest, keepNumbersOnOneLine } from 'ordpool-sdk';

import { inscriptionIds, openCounts, shownCounts } from '../../testing/counted-assets';
import { textOf } from '../../testing/rendered-line';
import { shortId } from '../../testing/short-id';
import { AssetConsent, AssetConsentTickList } from './asset-consent';

const RECIPIENT = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
const MINER = { kind: 'fee' as const, vout: null, address: null, script: null };
const TO_RECIPIENT = { kind: 'recipient' as const, vout: 0, address: RECIPIENT, script: null };
const items = (ids: string[], destination: AssetConsentItem['destination']): AssetConsentItem[] =>
  ids.map((id) => ({ kind: 'inscription', text: `Inscription ${id}`, id, link: { kind: 'inscription', ref: id }, destination }));
const request = (input: Partial<AssetConsentRequestInput>): AssetConsentRequest => assetConsentRequest({
  network: Network.Mainnet, action: 'transfer', role: 'cat-utxo', outpoint: `${'a'.repeat(64)}:0`, reason: 'additional-inscriptions',
  items: [], unchecked: null, moreRareSats: null, reinscription: null, ...input,
});
const TWO_DESTINATIONS = request({ items: [...items(inscriptionIds(12), MINER), ...items(inscriptionIds(12, 101), TO_RECIPIENT)] });

describe('AssetConsent: a statement that counts shows what it counts', () => {
  let fixture: ComponentFixture<AssetConsent>;
  let el: HTMLElement;
  let ticks: boolean[];
  const q = (id: string) => [...el.querySelectorAll(`[data-testid="${id}"]`)];
  const show = (r: AssetConsentRequest) => { fixture.componentRef.setInput('request', r); fixture.detectChanges(); };

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    fixture = TestBed.createComponent(AssetConsent);
    fixture.componentRef.setInput('checked', false);
    fixture.componentRef.setInput('testidPrefix', 'x');
    ticks = [];
    fixture.componentInstance.checkedChange.subscribe((t) => ticks.push(t));
    el = fixture.nativeElement;
    document.body.append(el);
    show(TWO_DESTINATIONS);
  });

  it('two destinations: two statements, each with its own list of twelve, none merged', () => {
    expect(q('x-consent-statement').map(textOf)).toEqual(TWO_DESTINATIONS.statements);
    expect(TWO_DESTINATIONS.statements).toHaveLength(2);
    const lists = q('x-consent-counts').map((c) => openCounts(c, () => fixture.detectChanges()));
    expect(lists).toEqual(TWO_DESTINATIONS.statementDetails.map((s) => shownCounts(s.counts)));
    expect(lists.map((l) => l.map((c) => c.items.map((i) => i.title)))).toEqual([[inscriptionIds(12)], [inscriptionIds(12, 101)]]);
  });

  it('every list comes before the checkbox; opening one does not tick it, a click on a statement does', () => {
    const [box] = q('x-consent-box') as HTMLInputElement[];
    const summaries = [...el.querySelectorAll('summary')];
    expect(summaries).toHaveLength(2);
    for (const s of summaries) {
      expect(s.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      s.click();
    }
    expect(ticks).toEqual([]);
    expect(box.checked).toBe(false);
    for (const label of q('x-consent-statement') as HTMLLabelElement[]) expect(label.control).toBe(box);
    (q('x-consent-statement')[1] as HTMLLabelElement).click();
    expect(ticks).toEqual([true]);
  });

  it('more rare sats than the scan lists: the list says that it is not all of them', () => {
    const rare = Array.from({ length: 11 }, (_, i) => ({ kind: 'rare-sat' as const, id: String(5_000_000_000 * (i + 1)), name: `the uncommon sat from block ${i + 1}`, link: { kind: 'sat' as const, ref: String(5_000_000_000 * (i + 1)) } }));
    const cut = request({ moreRareSats: { items: rare, destinations: [MINER] } });
    show(cut);
    const [list] = openCounts(el, () => fixture.detectChanges());
    expect(list).toEqual(shownCounts(cut.statementDetails[0].counts)[0]);
    expect(list.items).toHaveLength(11);
    expect(list.incomplete).toBe('This coin carries more rare sats than listed here.');
  });

  it('a changed request shows the new list in place of the open one', () => {
    openCounts(el, () => fixture.detectChanges());
    const changed = request({ items: items(inscriptionIds(13, 201), TO_RECIPIENT) });
    expect(changed.token).not.toBe(TWO_DESTINATIONS.token);
    show(changed);
    expect(openCounts(el, () => fixture.detectChanges()).map((l) => l.items.map((i) => i.title))).toEqual([inscriptionIds(13, 201)]);
  });

  it('a statement that names everything has no list', () => {
    const rare = [1, 2].map((block): AssetConsentItem => ({ kind: 'rare-sat', text: `the uncommon sat from block ${block}`, id: String(5_000_000_000 * block), link: { kind: 'sat', ref: String(5_000_000_000 * block) }, destination: MINER }));
    show(request({ items: rare }));
    expect(q('x-consent-statement')).toHaveLength(2);
    expect(q('sentence-count')).toHaveLength(0);
  });

  it('an inscription is named by its shortened id, and its own statement has the full one beside it, linked and readable without a tap', () => {
    const ids = inscriptionIds(2);
    show(request({ items: items(ids, MINER) }));
    expect(q('x-consent-statement').map(textOf)).toEqual(ids.map((id) => keepNumbersOnOneLine(`I know that Inscription ${shortId(id)} goes to the miner as fee and is lost.`)));
    expect(q('x-consent-counts').map((c) => [...c.querySelectorAll('a')].map((a) => [textOf(a), a.getAttribute('href')?.split('artifact=')[1]])))
      .toEqual(ids.map((full) => [[`Inscription ${full}`, full]]));
    expect(el.querySelectorAll('details')).toHaveLength(0);
  });
});

describe('AssetConsentTickList: a tick ends with its request', () => {
  const A = request({ items: items(inscriptionIds(1), MINER) });
  const B = request({ items: items(inscriptionIds(1, 50), MINER) });

  /** An orchestrator that calls its listener for every snapshot as it is written, as the SDK's do. */
  function ticksOver(...first: AssetConsentRequest[]) {
    let listener: ((shown: AssetConsentRequest[]) => void) | null = null;
    const handed: string[][] = [];
    const orch = {
      subscribe(l: (shown: AssetConsentRequest[]) => void) { listener = l; l(first); return () => { listener = null; }; },
      setAssetConsents(consents: { token: string }[]) { handed.push(consents.map((c) => c.token)); },
    };
    const ticks = TestBed.runInInjectionContext(() => new AssetConsentTickList(orch, (shown: AssetConsentRequest[]) => shown));
    return { ticks, handed, write: (...shown: AssetConsentRequest[]) => listener?.(shown), listens: () => listener !== null };
  }

  it('the same request, gone for one snapshot, comes back unticked', () => {
    const { ticks, write } = ticksOver(A);
    ticks.change(A, true);
    expect(ticks.isTicked(A)).toBe(true);
    write();
    write(A);
    expect(ticks.isTicked(A)).toBe(false);
  });

  it('a snapshot that still asks keeps the tick, and the tick of a request beside it', () => {
    const { ticks, handed, write } = ticksOver(A, B);
    ticks.change(A, true);
    ticks.change(B, true);
    write(A, B);
    expect([ticks.isTicked(A), ticks.isTicked(B)]).toEqual([true, true]);
    write(B);
    expect([ticks.isTicked(A), ticks.isTicked(B)]).toEqual([false, true]);
    ticks.change(B, false);
    ticks.change(B, true);
    expect(handed).toEqual([[A.token], [A.token, B.token], [], [B.token]]);
  });

  it('a request that is not asked any more takes no tick and hands nothing on', () => {
    const { ticks, handed } = ticksOver(A);
    ticks.change(B, true);
    expect(ticks.isTicked(B)).toBe(false);
    expect(handed).toEqual([]);
  });

  it('stops listening with the page', () => {
    const { listens } = ticksOver(A);
    expect(listens()).toBe(true);
    TestBed.resetTestingModule();
    expect(listens()).toBe(false);
  });
});
