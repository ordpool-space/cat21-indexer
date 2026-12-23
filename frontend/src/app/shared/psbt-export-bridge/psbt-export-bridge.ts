import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap';
import { readSignedPsbt, SignedPsbtReading } from 'ordpool-sdk';

/** Stands for a file with nothing in it or one the browser cannot open; the SDK names both "not a PSBT". */
const NO_PSBT = Uint8Array.of(0);

const EMPTY_READING: SignedPsbtReading = { text: '', problem: null };

/**
 * The signing window for a watch-only (xpub) wallet.
 *
 * A watch-only wallet holds no key in the browser, so the SDK hands us the
 * unsigned PSBT and the person signs it in their own wallet (Sparrow,
 * Electrum, Coldcard, Ledger). Step 1 takes it there as a file or as text,
 * step 2 brings the signed one back as a file or as text. The SDK's
 * `readSignedPsbt` says whether what came back is this transaction with a new
 * signature; as long as it is not, the button stays off.
 * `PsbtExportBridgeService` opens the window and turns its result into the
 * `promptForSignedPsbt` callback every cat21 orchestrator accepts.
 */
@Component({
  selector: 'app-psbt-export-bridge',
  templateUrl: './psbt-export-bridge.html',
  styleUrl: './psbt-export-bridge.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PsbtExportBridge {
  readonly activeModal = inject(NgbActiveModal);

  /** Set by the service before open. The unsigned PSBT to sign externally. */
  unsignedBase64 = '';

  /**
   * The primary button, set by the service per operation. Mint, transfer and
   * accept send the transaction; a bid is only built, so it passes
   * "Build the bid".
   */
  actionLabel = 'Send transaction';

  protected readonly copyState = signal<'idle' | 'copied' | 'failed'>('idle');
  protected readonly reading = signal<SignedPsbtReading>(EMPTY_READING);
  /** The file the reading came from; null for pasted text. */
  protected readonly fileName = signal<string | null>(null);

  protected readonly problem = computed(() => this.reading().problem?.sentence ?? null);
  protected readonly ready = computed(() => this.reading().text !== '' && this.reading().problem === null);

  /** Counts what the person put in, so a slow file never replaces a later choice. */
  private latest = 0;

  protected onText(value: string): void {
    this.latest++;
    this.fileName.set(null);
    this.reading.set(readSignedPsbt(value, this.unsignedBase64));
  }

  protected async onFile(input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    if (!file) return;
    const mine = ++this.latest;
    const bytes = await file.arrayBuffer().then((b) => (b.byteLength > 0 ? new Uint8Array(b) : NO_PSBT), () => NO_PSBT);
    // The same file, signed and saved again, has to raise a change event too.
    input.value = '';
    if (mine !== this.latest) return;
    this.fileName.set(file.name);
    this.reading.set(readSignedPsbt(bytes, this.unsignedBase64));
  }

  protected async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.unsignedBase64);
      this.copyState.set('copied');
    } catch {
      // No clipboard (a page without https) or no permission: the text is shown to copy by hand.
      this.copyState.set('failed');
    }
  }

  protected download(): void {
    // A .psbt file is BINARY (BIP-174 magic 'psbt\xff'), so decode the
    // base64 to bytes before writing it, a file holding the base64 text
    // would be rejected by wallets that import .psbt as binary (Coldcard
    // SD-card, Sparrow file-open). Copying keeps the base64 text for the
    // paste path.
    const bin = atob(this.unsignedBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'cat21-unsigned.psbt';
    a.click();
    URL.revokeObjectURL(url);
  }

  protected submit(): void {
    if (this.ready()) this.activeModal.close(this.reading().text);
  }
}
