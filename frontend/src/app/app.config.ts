import { provideHttpClient } from '@angular/common/http';
import {
  ApplicationConfig,
  importProvidersFrom,
  inject,
  provideBrowserGlobalErrorListeners,
  provideEnvironmentInitializer,
} from '@angular/core';
import { provideRouter, withComponentInputBinding, withInMemoryScrolling, withRouterConfig } from '@angular/router';
import { Cat21Service, Network, UtxoContentScanner, WalletService } from 'ordpool-sdk';

import { environment } from '../environments/environment';
import { routes } from './app.routes';
import { BrowserStorageAdapter } from './shared/browser-storage.adapter';
import { ApiModule, Configuration } from './shared/cat21-api';
import { contentScanFor } from './shared/content-scan';
import { bitcoinNetwork, cat21Config } from './shared/sdk-tokens';
import { SmartScrollService } from './shared/smart-scroll.service';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(),
    importProvidersFrom(
      ApiModule.forRoot(() => new Configuration({ basePath: environment.api })),
    ),
    provideRouter(
      routes,
      withComponentInputBinding(),
      // A Back that a guard refuses restores the history position, so the next Back works as usual.
      withRouterConfig({ canceledNavigationResolution: 'computed' }),
      withInMemoryScrolling({ scrollPositionRestoration: 'disabled', anchorScrolling: 'disabled' }),
    ),
    provideEnvironmentInitializer(() => inject(SmartScrollService)),
    { provide: bitcoinNetwork, useValue: Network.Mainnet },
    // cat21Config feeds the SDK's mint pipeline. All four endpoints are
    // ours (no third-party deps):
    //  - mempoolApiUrl   → api.ordpool.space, electrs (UTXOs, broadcast,
    //    tx hex, mempool txs) + mempool framework (recommended fees)
    //  - cat21ApiUrl     → backend2.cat21.space, cat21-indexer REST API
    //    (status, latest cat numbers, cat image URL)
    //  - ordApiUrl       → ord.ordpool.space, our ord instance, per-
    //    outpoint inscription + rune detection for UtxoContentScanner
    //  - cat21OrdApiUrl  → ord.cat21.space, cat21-ord, per-outpoint
    //    CAT-21 cat detection for the same scanner
    // and contentScan, the network those ords index (contentScanFor).
    {
      provide: cat21Config,
      useFactory: () => ({
        mempoolApiUrl: 'https://api.ordpool.space',
        cat21ApiUrl: 'https://backend2.cat21.space',
        ordApiUrl: 'https://ord.ordpool.space',
        cat21OrdApiUrl: 'https://ord.cat21.space',
        contentScan: contentScanFor(inject(bitcoinNetwork)),
      }),
    },
    // The SDK's stateful classes are plain (no @Injectable), cat21.space
    // registers them here as root singletons, constructing each with the
    // tokens above. Call sites keep injecting the class as before.
    { provide: Cat21Service, useFactory: () => new Cat21Service(inject(cat21Config), inject(bitcoinNetwork)) },
    { provide: UtxoContentScanner, useFactory: () => new UtxoContentScanner(inject(cat21Config)) },
    { provide: WalletService, useFactory: () => new WalletService({ storage: inject(BrowserStorageAdapter), network: inject(bitcoinNetwork) }) },
  ],
};
