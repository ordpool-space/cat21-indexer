# Captured rbitcoin Esplora answers

Real answers of rbitcoin's Esplora socket, captured 2026-12-24 21:24 UTC with `curl -s -D - --unix-socket`, unedited: status line, headers, blank line, body. The first line of each file names the time and the request.

| File | Request | Answer |
|---|---|---|
| `1-0000473a.txt` | `GET /tx/0000473a…183c` (mint of cat #68) | 200, vout[0] 2312, confirmed with `block_time` |
| `2-484b0fee-outspend-0.txt` | `GET /tx/484b0fee…e2a2/outspend/0` | 200 `{"spent":false}` |
| `3-484b0fee-outspend-1.txt` | `GET /tx/484b0fee…e2a2/outspend/1` | 200, spent by `2b2a24a9…58a7` vin 0, confirmed |
| `4-ffffffff-outspend-0.txt` | `GET /tx/<unknown>/outspend/0` | 404 `Transaction not found` (electrs answers `{"spent":false}` here) |
| `5-ffffffff-unknown.txt` | `GET /tx/<unknown>` | 404 `Transaction not found` |
| `6-484b0fee.txt` | `GET /tx/484b0fee…e2a2` | 200 |
| `7-484b0fee-outspend-99.txt` | `GET /tx/484b0fee…e2a2/outspend/99` (vout out of range) | 200 `{"spent":false}` |
| `8-6b339967-mempool.txt` | `GET /tx/6b339967…6c00` (a mempool tx) | 200, `status.confirmed` false |
| `9-6b339967-outspend-0-mempool.txt` | `GET /tx/6b339967…6c00/outspend/0` | 200, spent by mempool tx `f46e4c04…212b`, `confirmed` false |
| `10-tip-height.txt` | `GET /blocks/tip/height` | 200, `981472` as plain text |
