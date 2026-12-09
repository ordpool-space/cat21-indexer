import { describe, expect, it, jest } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Observable, of } from 'rxjs';

import { OrdApiService, OrdBlockResponse } from '../shared/ord-api.service';
import { Block } from './block';

/**
 * The block page reads cat21-ord `/inscriptions/block/<h>[/<page>]`.
 * cat21 mapping ORD-01 (paging follows ord's `page_index`) and ORD-02
 * (`cat_numbers` is an `Option` in ord, so null reads as no cats). The
 * template is not under test here.
 */
async function setup(answer: OrdBlockResponse) {
  const getBlock = jest.fn<(h: number, p?: number) => Observable<OrdBlockResponse>>(() => of(answer));
  TestBed.configureTestingModule({
    imports: [Block],
    providers: [provideRouter([]), { provide: OrdApiService, useValue: { getBlock } }],
  });
  TestBed.overrideComponent(Block, { set: { template: '', imports: [] } });
  const fixture = TestBed.createComponent(Block);
  fixture.componentRef.setInput('blockHeight', 824205);
  fixture.componentRef.setInput('page', answer.page_index);
  fixture.detectChanges();
  await fixture.whenStable();
  return { component: fixture.componentInstance, getBlock };
}

describe('Block', () => {
  it('reads no cats when ord sends cat_numbers null (cat21 mapping ORD-02)', async () => {
    const { component } = await setup({ ids: [], cat_numbers: null, more: false, page_index: 0 });
    expect(component.catNumbers()).toEqual([]);
  });

  it('asks ord for the page in the route and steps to the next page ord reports (cat21 mapping ORD-01)', async () => {
    const { component, getBlock } = await setup({ ids: ['a'], cat_numbers: [7], more: true, page_index: 1 });
    expect(getBlock).toHaveBeenCalledWith(824205, 1);
    const navigate = jest.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    component.navigateNext();

    expect(navigate).toHaveBeenCalledWith(['/block', 824205, 2]);
  });
});
