# makefun-token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/tehpuul-tech/makefun-token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/tehpuul-tech/makefun-token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Token Launch Radar — every DefiLlama protocol with no token, ranked by what its launch would be worth. Implied value = TVL × the median market-cap/TVL of token-having peers in its category, adjusted for 7-day TVL growth, protocol age, chain breadth and audit status. A protocol counts as having no token when DefiLlama records no CoinGecko id, no CoinMarketCap id, no market cap, no token contract address, no well-known traded symbol and no traded-token word in its name. Wrapped / staked products, issuer-brand products and CEX / chain / bridge / interface entries are excluded. The dev run on the snapshot at hand ranks 2,432 protocols; #1 is Sentora Curator at ~$572M implied, #2 Polymarket International at ~$471M.

## Run it

```sh
node main.ts <snapshot.json> out
```

`main.ts` (Node 22, no dependencies) reads a DefiLlama protocol snapshot — a JSON array, or `{protocols: [...]}` — from a file path, from stdin when piped, or from `input/snapshot.json`, and writes `out/board.json` (the full ranked watchlist), `out/dossier.json` (method, counts, category ratios, top 10) and `out/dashboard/board-data.js` (data for the static dashboard). Two runs on the same snapshot are byte-identical: no wall-clock time, no randomness, no network.

Open `dashboard/index.html` in a desktop browser (it renders with no network — the board data is bundled as `dashboard/board-data.js`). The board view is sortable and filterable by search, category, chain and minimum TVL; clicking a row opens the protocol's detail view with comparables and a farm plan. Screenshots: `screenshots/1-board.png` (board), `screenshots/2-detail.png` (detail view), `screenshots/3-filtered.png` (filtered view).

---

<sub>Entered on [make.fun](https://make.fun/?ref=3zpa4ve3&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
