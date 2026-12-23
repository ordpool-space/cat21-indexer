/**
 * @test-kind unit
 * Real:   SentenceCounts, AssetLine, the SDK's namedAssetLines
 * Mocked: RuneEtchingService (no rune in these sentences)
 * Proves: one inscription named by its shortened id stands beside the sentence
 *         with the full id as readable text, not as a list of one; several stay
 *         a list that opens, and so does one of more than the scan lists
 */
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from '@jest/globals';
import { SentenceCount } from 'ordpool-sdk';

import { shortId } from '../../testing/short-id';
import { RuneEtchingService } from '../rune-etching.service';
import { SentenceCounts } from './sentence-counts';

const id = (char: string): string => `${char.repeat(64)}i0`;
const item = (char: string): SentenceCount['items'][number] => ({ kind: 'inscription', id: id(char), name: `Inscription ${id(char)}`, link: null });

describe('app-sentence-counts', () => {
  let fixture: ComponentFixture<SentenceCounts>;
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), { provide: RuneEtchingService, useValue: { etchings: signal(new Map()), resolve: () => undefined } }],
    });
    fixture = TestBed.createComponent(SentenceCounts);
  });
  async function show(count: SentenceCount): Promise<HTMLElement> {
    fixture.componentRef.setInput('counts', [count]);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  it('one asset: its full id as text, nothing to open', async () => {
    const el = await show({ label: `Inscription ${shortId(id('6'))}`, kind: 'inscription', items: [item('6')], complete: true });
    expect(el.textContent?.trim()).toBe(`Inscription ${id('6')}`);
    expect(el.querySelector('details')).toBeNull();
  });

  it('two assets: a list behind the count', async () => {
    const el = await show({ label: '2 inscriptions', kind: 'inscription', items: [item('6'), item('7')], complete: true });
    expect(el.querySelector('details > summary')?.textContent).toBe('2 inscriptions');
  });

  it('one listed of more: still a count, with the word that more are there', async () => {
    const el = await show({ label: 'more than 1 rare sat', kind: 'inscription', items: [item('6')], complete: false });
    expect(el.querySelector('details > summary')?.textContent).toBe('more than 1 rare sat');
    expect(el.querySelector('[data-testid="sentence-count-incomplete"]')).not.toBeNull();
  });
});
