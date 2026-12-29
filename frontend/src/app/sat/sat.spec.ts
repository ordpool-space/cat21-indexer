/**
 * @test-kind unit
 * Real:   Sat component with its real template and SafeResourceUrlPipe
 * Faked:  OrdApiService -> one sat without cats and two inscriptions on it (hand-written; a sibling module)
 * Proves: an inscription's preview runs in a sandbox that allows scripts and nothing else. Its bytes are untrusted:
 *         with `allow-same-origin` beside `allow-scripts` a frame served from our own origin could read what the page
 *         stores in the browser.
 */
import { describe, expect, it } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { environment } from '../../environments/environment';
import { OrdApiService } from '../shared/ord-api.service';
import { Sat } from './sat';

const INSCRIPTIONS = [`${'a'.repeat(64)}i0`, `${'b'.repeat(64)}i1`];

describe('Sat: the inscription previews', () => {
  it('each runs in a sandbox with allow-scripts and no other permission', async () => {
    await TestBed.configureTestingModule({
      imports: [Sat],
      providers: [
        provideRouter([]),
        { provide: OrdApiService, useValue: {
          getSat: () => of({ address: null, block: 1, cat_numbers: [], cats: [], charms: [], name: 'a', satpoint: null }),
          getSatInscriptions: () => of(INSCRIPTIONS),
        } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(Sat);
    fixture.componentRef.setInput('sat', '5');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const frames = [...(fixture.nativeElement as HTMLElement).querySelectorAll('iframe')];
    expect(frames.map((f) => [f.getAttribute('src'), f.getAttribute('sandbox')]))
      .toEqual(INSCRIPTIONS.map((id) => [`${environment.ordFullExplorer}/preview/${id}`, 'allow-scripts']));
  });
});
