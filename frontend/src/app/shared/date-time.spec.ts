/**
 * @test-kind unit
 * Real:   DateTime, Clock, the SDK's formatDateTime; the clock of the machine is set by the test
 * Proves: a moment of today reads "today 14:32" and carries its full date in
 *         the title; a page left open says the date once the day has changed,
 *         by its own timer and when a woken device shows it again
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { DateTime } from './date-time';

const NBSP = '\u00a0';
const TODAY = `today${NBSP}14:32`;
const FULL = `2026-12-23${NBSP}14:32`;

describe('app-date-time', () => {
  let fixture: ComponentFixture<DateTime>;
  const time = (): HTMLTimeElement => {
    TestBed.tick();
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).querySelector('time')!; // why: the template always renders it
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(2026, 11, 23, 23, 59, 0) });
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    fixture = TestBed.createComponent(DateTime);
    fixture.componentRef.setInput('at', new Date(2026, 11, 23, 14, 32).toISOString());
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('says today, with the full date in the title', () => {
    expect(time().textContent).toBe(TODAY);
    expect(time().title).toBe(FULL);
    expect(time().dateTime).toBe(new Date(2026, 11, 23, 14, 32).toISOString());
  });

  it('writes any other day out', () => {
    fixture.componentRef.setInput('at', new Date(2026, 11, 22, 14, 32).getTime());
    expect(time().textContent).toBe(`2026-12-22${NBSP}14:32`);
  });

  it('left open past midnight: the date takes the place of "today"', () => {
    expect(time().textContent).toBe(TODAY);
    jest.advanceTimersByTime(59_000);
    expect(time().textContent).toBe(TODAY);
    jest.advanceTimersByTime(1_000);
    expect(time().textContent).toBe(FULL);
  });

  it('the midnight after that counts too', () => {
    time();
    jest.advanceTimersByTime(60_000);
    fixture.componentRef.setInput('at', new Date(2026, 11, 24, 8, 5));
    expect(time().textContent).toBe(`today${NBSP}08:05`);
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(time().textContent).toBe(`2026-12-24${NBSP}08:05`);
  });

  it('a device that slept through midnight: the page is right as soon as it is looked at', () => {
    expect(time().textContent).toBe(TODAY);
    jest.setSystemTime(new Date(2026, 11, 24, 9, 0));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(time().textContent).toBe(FULL);
  });
});
