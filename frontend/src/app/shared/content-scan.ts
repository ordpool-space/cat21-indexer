import { Cat21SdkConfig, Network } from 'ordpool-sdk';

/** The SDK's content-scan setting, as `Cat21SdkConfig` names it. */
type ContentScanSetting = Cat21SdkConfig['contentScan'];

/**
 * Whether a build for a test network counts rare palindrome sats as rare sats.
 * The regtest e2e lanes build with 'off'; a lane started with
 * `scripts/e2e-lane.sh --palindromes on` builds with 'on', so the switch runs
 * both ways in CI. Mainnet ignores it: there the scan always counts them.
 */
export const TEST_NETWORK_RARE_PALINDROMES: 'on' | 'off' = 'off';

/**
 * The SDK's content-scan setting for `network` (`Cat21SdkConfig.contentScan`).
 * It names the network the ords index, and the SDK refuses a setting whose
 * network is not the one it runs on: Cat21Service throws, and the scanner
 * reads an ord address of another network as a failed scan, never as clean.
 * On mainnet the setting carries no switch (the SDK refuses 'off' there).
 */
export function contentScanFor(network: Network): ContentScanSetting {
  return network === Network.Mainnet
    ? { network: Network.Mainnet }
    : { network, rarePalindromes: TEST_NETWORK_RARE_PALINDROMES };
}
