/**
 * @test-kind component
 * Real:   PsbtExportBridge, the SDK's readSignedPsbt, PSBTs built and signed with @scure/btc-signer
 * Faked:  NgbActiveModal, the clipboard, the File handed to the file input
 * Proves: the window hands back only the exported transaction with a new signature, from a file (binary, base64, hex) or from text, names every other one, and shows the text when copying fails
 */
import { jest } from '@jest/globals';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap';
import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils';

import { PsbtExportBridge } from './psbt-export-bridge';

const KEY = new Uint8Array(32).fill(7);
const PAY = btc.p2wpkh(pubECDSA(KEY));

function transaction(amount: bigint): btc.Transaction {
  const tx = new btc.Transaction({ lockTime: 21 });
  tx.addInput({ txid: 'ab'.repeat(32), index: 0, sequence: 0xfffffffd, witnessUtxo: { script: PAY.script, amount: 10_000n } });
  tx.addOutput({ script: PAY.script, amount });
  return tx;
}

function signedTransaction(amount: bigint): Uint8Array {
  const tx = transaction(amount);
  tx.sign(KEY);
  return tx.toPSBT();
}

const UNSIGNED = base64.encode(transaction(9_000n).toPSBT());
const SIGNED = signedTransaction(9_000n);
const OTHER = signedTransaction(8_000n);

const NOT_SIGNED = 'This PSBT is not signed yet. Sign it in your wallet, then upload or paste the signed one.';
const DIFFERENT = 'This is a different transaction than the one you exported. Upload or paste the one you just signed.';
const UNREADABLE = 'This is not a PSBT. Paste the signed PSBT as base64 or hex, or upload the file.';

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

describe('PsbtExportBridge', () => {
  let fixture: ComponentFixture<PsbtExportBridge>;
  const close = jest.fn();
  const dismiss = jest.fn();

  beforeEach(() => {
    close.mockClear();
    dismiss.mockClear();
    TestBed.configureTestingModule({
      imports: [PsbtExportBridge],
      providers: [{ provide: NgbActiveModal, useValue: { close, dismiss } }],
    });
    fixture = TestBed.createComponent(PsbtExportBridge);
    fixture.componentInstance.unsignedBase64 = UNSIGNED;
    fixture.detectChanges();
  });

  const find = <T extends HTMLElement>(id: string): T | null => fixture.nativeElement.querySelector(`[data-testid="${id}"]`);
  const get = <T extends HTMLElement>(id: string): T => {
    const el = find<T>(id);
    if (!el) throw new Error(`${id} is not on the page`);
    return el;
  };
  const textOf = (id: string): string => get(id).textContent!.trim();

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function pick(name: string, content: Uint8Array | Promise<never>): Promise<void> {
    const input = get<HTMLInputElement>('psbt-file');
    const arrayBuffer = async () => { const bytes = await content; return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); };
    Object.defineProperty(input, 'files', { configurable: true, value: [{ name, arrayBuffer }] });
    input.dispatchEvent(new Event('change'));
    await settle();
  }

  function paste(text: string): void {
    const field = get<HTMLTextAreaElement>('psbt-signed-input');
    field.value = text;
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  }

  const submit = () => get<HTMLButtonElement>('psbt-submit');

  it('starts with the two steps, the button off and nothing wrong', () => {
    expect([...fixture.nativeElement.querySelectorAll('h5')].map((h: HTMLElement) => h.textContent)).toEqual([
      '1. Take the transaction to your wallet',
      '2. Bring it back signed',
    ]);
    expect(submit().disabled).toBe(true);
    expect(submit().textContent).toBe('Send transaction');
    expect(find('psbt-problem')).toBeNull();
    // Some wallets save the signed file without the .psbt ending.
    expect(get('psbt-file').hasAttribute('accept')).toBe(false);
  });

  it.each([
    ['binary', SIGNED],
    ['base64', ascii(`${base64.encode(SIGNED)}\n`)],
    ['hex', ascii(hex.encode(SIGNED))],
  ])('takes the signed file as %s, names it and hands its PSBT back', async (_form, content) => {
    await pick('cat21-signed.psbt', content);

    expect(textOf('psbt-signed-file')).toBe('✓ Signedcat21-signed.psbt');
    expect(submit().disabled).toBe(false);
    submit().click();
    expect(close).toHaveBeenCalledTimes(1);
    const handed = close.mock.calls[0]![0] as string;
    expect([base64.encode(SIGNED), hex.encode(SIGNED)]).toContain(handed);
  });

  it('takes the signed PSBT as pasted text with line breaks', () => {
    paste(base64.encode(SIGNED).replace(/(.{60})/g, '$1\n'));
    expect(textOf('psbt-signed-text')).toBe('✓ Signed');
    submit().click();
    expect(close).toHaveBeenCalledWith(base64.encode(SIGNED));
  });

  it.each([
    ['the unsigned file', base64.decode(UNSIGNED), NOT_SIGNED],
    ['another signed transaction', OTHER, DIFFERENT],
    ['a picture', Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a), UNREADABLE],
    ['an empty file', new Uint8Array(0), UNREADABLE],
  ])('refuses %s, says why and hands nothing back', async (_what, content, sentence) => {
    await pick('wrong.psbt', content);
    expect(textOf('psbt-problem')).toBe(sentence);
    expect(find('psbt-signed-file')).toBeNull();
    expect(submit().disabled).toBe(true);
    submit().click();
    expect(close).not.toHaveBeenCalled();
  });

  it('says so when the browser cannot open the file', async () => {
    await pick('gone.psbt', Promise.reject(new Error('NotReadableError')));
    expect(textOf('psbt-problem')).toBe(UNREADABLE);
    expect(submit().disabled).toBe(true);
  });

  it('goes from a signed file to a wrong one: the button is off again', async () => {
    await pick('good.psbt', SIGNED);
    expect(submit().disabled).toBe(false);
    await pick('other.psbt', OTHER);
    expect(textOf('psbt-problem')).toBe(DIFFERENT);
    expect(submit().disabled).toBe(true);
  });

  it('keeps the later choice when an earlier file is read slowly', async () => {
    let finish!: (bytes: Uint8Array) => void;
    await pick('slow.psbt', new Promise<Uint8Array>((resolve) => { finish = resolve; }) as Promise<never>);
    paste(base64.encode(OTHER));
    finish(SIGNED);
    await settle();
    expect(textOf('psbt-problem')).toBe(DIFFERENT);
    expect(find('psbt-signed-file')).toBeNull();
  });

  it('copies the unsigned PSBT', async () => {
    const writeText = jest.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    get('psbt-copy').click();
    await settle();
    expect(writeText).toHaveBeenCalledWith(UNSIGNED);
    expect(get('psbt-copy').parentElement!.textContent).toContain('✓ Copied');
    expect(find('psbt-copy-failed')).toBeNull();
  });

  it.each([
    ['refuses', { writeText: async () => { throw new Error('NotAllowedError'); } }],
    ['has no clipboard', undefined],
  ])('shows the text to copy by hand when the browser %s', async (_why, clipboard) => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    get('psbt-copy').click();
    await settle();
    expect(textOf('psbt-copy-failed')).toBe('Copying did not work. Select the text here and copy it yourself.');
    expect(get<HTMLTextAreaElement>('psbt-unsigned').value).toBe(UNSIGNED);
  });

  it('downloads the unsigned PSBT as the binary file wallets import', async () => {
    const blobs: Blob[] = [];
    URL.createObjectURL = ((blob: Blob) => { blobs.push(blob); return 'blob:psbt'; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => undefined;
    const saved: string[] = [];
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.download); });
    get('psbt-download').click();
    click.mockRestore();
    expect(saved).toEqual(['cat21-unsigned.psbt']);
    const bytes = await new Promise<Uint8Array>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(blobs[0]!);
    });
    expect(base64.encode(bytes)).toBe(UNSIGNED);
  });

  it('Cancel and the close button dismiss the window', () => {
    get('psbt-cancel').click();
    get('psbt-export-bridge').parentElement!.querySelector<HTMLElement>('.btn-close')!.click();
    expect(dismiss.mock.calls).toEqual([['cancel'], ['cancel']]);
  });
});
