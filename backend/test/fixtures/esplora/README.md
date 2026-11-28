# Captured Esplora responses

Real answers of our own electrs (`https://api.ordpool.space/api`), captured 2026-11-28 with `curl`, unedited. They pin the response shapes the orderbook archive reads (`ElectrsClientService.getSpendingTx`, `getTxIo`).

| File | Request |
|---|---|
| `tx-484b0fee…e2a2.json` | `GET /tx/484b0fee5a450f29e0fb2f38115624a0952b6341a4498bd02718ec17dfd1e2a2` (mainnet mint of cat #1385: one P2SH input, a P2TR cat output and a P2SH change output) |
| `outspend-484b0fee…e2a2-0.json` | `GET /tx/484b…e2a2/outspend/0` (unspent) |
| `outspend-484b0fee…e2a2-1.json` | `GET /tx/484b…e2a2/outspend/1` (spent, with `txid`, `vin` and `status`) |
| `tx-3f1cbd16…1721-unconfirmed.json` | `GET /tx/3f1cbd16654507570519b395abc6e9b43100dd13d8f90c1a69a6bbf0d02c1721` while it sat in the mempool (`status: {"confirmed":false}`) |
