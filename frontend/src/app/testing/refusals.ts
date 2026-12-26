/** bitcoind's refusal of a transaction with too many unconfirmed ancestors, as electrs passes it on. */
export const TOO_LONG_CHAIN = 'sendrawtransaction RPC error: {"code":-26,"message":"too-long-mempool-chain, too many unconfirmed ancestors [limit: 25]"}';

/** What the page says about it. */
export const WAIT_FOR_ONE = 'Too many of your transactions are still waiting for confirmation. Nothing was sent. Wait for one to confirm, then try again.';
