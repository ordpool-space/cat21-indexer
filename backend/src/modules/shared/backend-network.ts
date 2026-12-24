import * as btc from '@scure/btc-signer';
import { Network, toScureNetwork } from 'ordpool-sdk/network';

export type BackendNetworkString = 'mainnet' | 'testnet3' | 'testnet4' | 'signet' | 'regtest';

const ALLOWED: BackendNetworkString[] = ['mainnet', 'testnet3', 'testnet4', 'signet', 'regtest'];

/**
 * Read BACKEND_NETWORK straight from process.env (default `mainnet`).
 * NestJS ConfigService goes through a plainToClass/validateSync chain
 * that in one CI run failed to surface the env override to
 * `ConfigService.get()` — root cause unknown, but process.env has no
 * such indirection so it's the safer read. Same pattern the ord
 * client uses for ORD_API_URL further down the module tree.
 */
export function readBackendNetworkFromEnv(): BackendNetworkString {
  const raw = process.env.BACKEND_NETWORK;
  if (raw && ALLOWED.includes(raw as BackendNetworkString)) {
    return raw as BackendNetworkString;
  }
  return 'mainnet';
}

/**
 * Map the DTO's serialized network string to the SDK's Network enum.
 * Fixed strings for a fixed enum — no dynamic mapping.
 */
export function toSdkNetwork(name: BackendNetworkString): Network {
  switch (name) {
    case 'mainnet': return Network.Mainnet;
    case 'testnet3': return Network.Testnet3;
    case 'testnet4': return Network.Testnet4;
    case 'signet': return Network.Signet;
    case 'regtest': return Network.Regtest;
  }
}

/**
 * Whether `text` is an address of this network, written the one way the
 * network writes it (bech32 in lower case): what electrs answers for the
 * output is then the same text.
 */
export function isAddressOf(name: BackendNetworkString, text: string): boolean {
  const address = btc.Address(toScureNetwork(toSdkNetwork(name)));
  try {
    return address.encode(address.decode(text)) === text;
  } catch {
    // The decoder has no other way to say "no address of this network".
    return false;
  }
}
