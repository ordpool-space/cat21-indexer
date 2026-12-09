# Captured rbitcoin Esplora answers

Real answers of rbitcoin's Esplora socket on the production server (`/run/rbitcoin/esplora.sock`), captured 2026-12-09 13:51 UTC with `curl -s -D - --unix-socket`, unedited: status line, headers, blank line, body. rbitcoin build `5add9fb6db3ae8838200fde80c496fb9c8dae10c` (fork branch `largeaddr/totals-and-pages`, base `c7ab9ac3d`); the first line of each file names the time, the build, the binary sha256 and the request.

| File | Request | Answer |
|---|---|---|
| `1-0000473a.txt` | `GET /tx/0000473a…183c` (mint of cat #68) | 200, vout[0] 2312, confirmed with `block_time` |
| `2-484b0fee-outspend-0.txt` | `GET /tx/484b0fee…e2a2/outspend/0` | 200 `{"spent":false}` |
| `3-484b0fee-outspend-1.txt` | `GET /tx/484b0fee…e2a2/outspend/1` | 200, spent by `2b2a24a9…58a7` vin 0, confirmed |
| `4-ffffffff-outspend-0.txt` | `GET /tx/<unknown>/outspend/0` | 404 `Not Found` (electrs answers `{"spent":false}` here) |
| `5-ffffffff-unknown.txt` | `GET /tx/<unknown>` | 404 `Not Found` |
| `6-484b0fee.txt` | `GET /tx/484b0fee…e2a2` | 200 |
| `7-484b0fee-outspend-99.txt` | `GET /tx/484b0fee…e2a2/outspend/99` (vout out of range) | 200 `{"spent":false}` |
| `8-fc76a366-mempool.txt` | `GET /tx/fc76a366…7c4c` (a mempool tx) | 200, `status.confirmed` false |
| `9-fc76a366-outspend-0-mempool.txt` | `GET /tx/fc76a366…7c4c/outspend/0` | 200, spent by mempool tx `e4974086…bd78`, `confirmed` false |
