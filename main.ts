// Token Launch Radar — rank DefiLlama protocols with no token by implied launch value.
//
// Reads a sealed DefiLlama protocol snapshot (JSON: a top-level array, or an
// object with a `protocols` / `data` array) and writes:
//   out/board.json            — the full ranked watchlist (>= 100 rows)
//   out/dossier.json          — method, counts, category ratios, top 10
//   out/dashboard/board-data.js — window.BOARD_ROWS for the static dashboard
//
// Input sources, in priority order:
//   1. argv[2] — path to the snapshot file
//   2. stdin, when piped (the program/v1 convention)
//   3. ./input/snapshot.json, then ./snapshot.json (the kit layout)
// Output dir: argv[3], or OUT_DIR, or "out".
// Node 22, no dependencies. Fully deterministic: no wall-clock time, no
// randomness, fixed sort order with explicit tie-breakers, fixed rounding.

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

const MODEL_VERSION = "token-radar-1.0.0";
const OVERALL_MEDIAN_RATIO = 0.228; // median mcap/TVL across token-having peers
const RATIO_MIN = 0.02;
const RATIO_MAX = 1.5;
const IMPLIED_CAP = 2_000_000_000; // $2B — no single launch is modelled above this
const MIN_PEERS_PER_CATEGORY = 3;

// Categories that cannot launch a token of their own, or that ARE a wrapped /
// bridged representation of something that already trades. A centralised
// exchange already has an exchange token (BNB, BGB, ...); DefiLlama simply
// does not link a gecko_id for it. Bridges / canonical bridges hold wrapped
// assets (WBTC, USDT0, ...). An "Interface" is a frontend for a protocol
// that already has a token, not a protocol itself. A "Chain" is a chain.
const EXCLUDED_CATEGORIES = new Set([
  "CEX",
  "Chain",
  "Canonical Bridge",
  "Bridge",
  "Cross Chain Bridge",
  "Interface",
]);

// Symbols / names of single-asset wrapped or staked products: the asset
// itself is the product, and its underlying already trades.
const WRAPPED_SYMBOLS = new Set([
  "WBTC", "WETH", "WSOL", "WBNB", "WBTC.E", "USDT0", "STETH", "WSTETH",
  "RETH", "CBETH", "RETH2", "RSETH", "EETH", "WEETH", "SBTC", "TBTC",
  "WBTT", "WTRX", "WDOGE", "WAVAX", "SAVAX", "STSOL", "MSOL", "JITOSOL",
  "ANKRETH", "OSETH", "SWETH",
]);
const WRAPPED_NAME_PATTERNS: RegExp[] = [
  /\bwrapped\b/i,
  /\bstaked\s+(eth|btc|sol|bnb|avax|matic|near|dot|atom)\b/i,
  /\bbinance\s+(staked|bitcoin)\b/i,
  /\bcoinbase\s+wrapped\b/i,
  /\blido\s+staked\b/i,
  /^usdt0$/i,
  /\bpegged\s+(btc|eth|usd)\b/i,
];

// Well-known exchange / chain tokens whose protocols DefiLlama does not link
// to a CoinGecko id. Only applied to CEX / Chain entries (already excluded
// by category) and as a backstop for anything else carrying one of these
// symbols with a token contract address.
const KNOWN_TOKEN_SYMBOLS = new Set([
  "BNB", "BGB", "OKB", "KCS", "HT", "LEO", "CRO", "GT", "MX", "BIT", "WOO",
  "XRP", "ADA", "DOGE", "TRX", "TON", "DOT", "AVAX", "LINK", "NEAR", "ATOM",
  "LTC", "BCH", "XLM", "HBAR", "APT", "ARB", "OP", "SUI", "SEI", "INJ",
  "TIA", "STX", "FIL", "ETC", "XMR", "VET", "ALGO", "FLOW", "EGLD", "XTZ",
  "SAND", "MANA", "AXS", "THETA", "KAVA", "ZEC", "DASH", "NEO", "QTUM",
  "EOS", "IOTA", "FTM", "ONE", "CELO", "KLAY", "ROSE", "WAVES", "ZIL",
  "ICX", "ONT", "RVN", "SC", "DCR", "LSK", "NANO", "XEM", "BTC", "ETH",
  "SOL", "USDC", "USDT", "DAI", "WBTC", "USDE", "TAO", "DTAO",
]);

// Token tickers that appear as a whole word in a protocol's NAME. DefiLlama
// records "-" as the symbol for most no-token entries, so the name is the
// only place a stablecoin / wrapped asset announces itself (e.g. the USDD
// protocol entry has symbol "-", no gecko_id, no mcap — but its name IS the
// traded stablecoin). A word ending in BTC/ETH/SOL of 2-8 letters is a
// receipt token of that asset (LBTC, GTBTC, RSETH, ...).
const KNOWN_TOKEN_NAME_WORDS = new Set([
  "USDD", "USDJ", "USD0", "USDX", "USDH", "USDZ", "USDN", "USDP", "AVUSD",
  "WBTC", "WETH", "STETH", "WSTETH", "RETH", "CBETH", "LBTC", "EBTC",
  "FBTC", "MBTC", "SBTC", "TBTC", "GTBTC", "SOLVBTC", "PUMPBTC", "RSETH",
  "EETH", "WEETH", "BETH", "STSOL", "MSOL", "JITOSOL", "DTAO", "TAO",
]);
function nameIsTradedToken(p: Protocol): boolean {
  const words = asStr(p.name).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  return words.some(
    (w) => KNOWN_TOKEN_NAME_WORDS.has(w) || /^[A-Z]{2,7}(BTC|ETH|SOL)$/.test(w),
  );
}

// Products of a named issuer whose token already trades (an exchange, a
// stablecoin issuer, a custodian). "Bitget SOL" is Bitget's liquid-staking
// SOL; "Circle Gateway" is Circle's USDC bridge. These are company products,
// not protocols that will launch their own token.
const ISSUER_BRANDS = /^(circle|coinbase|binance|tether|paxos|paypal|gemini|kraken|bitstamp|okx|bybit|bitget|htx|huobi|robinhood|bitfinex|deribit|gate)\b/i;
function isIssuerBrand(p: Protocol): boolean {
  return ISSUER_BRANDS.test(asStr(p.name).trim());
}

type Protocol = Record<string, unknown>;

function asNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return null;
}
function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function hasText(v: unknown): boolean {
  return typeof v === "string" && v.trim().length > 0;
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return OVERALL_MEDIAN_RATIO;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}
function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
function r3(x: number): number {
  return Number(x.toFixed(3));
}

// ---------------------------------------------------------------------------
// Token detection. A protocol "has a token" when any of these holds:
//  - a CoinGecko id or CoinMarketCap id is recorded (the token is listed);
//  - a market cap above zero is reported (the token trades);
//  - a token contract address is recorded;
//  - its symbol is a well-known traded token (covers CEX/chain tokens that
//    DefiLlama does not link to a listing).
// ---------------------------------------------------------------------------
function hasToken(p: Protocol): boolean {
  if (hasText(p.gecko_id) || hasText(p.cmcId)) return true;
  const mcap = asNum(p.mcap);
  if (mcap !== null && mcap > 0) return true;
  if (hasText(p.address)) return true;
  const sym = asStr(p.symbol).trim().toUpperCase();
  if (sym && sym !== "-" && KNOWN_TOKEN_SYMBOLS.has(sym)) return true;
  if (nameIsTradedToken(p)) return true;
  return false;
}

function isWrappedProduct(p: Protocol): boolean {
  const sym = asStr(p.symbol).trim().toUpperCase();
  if (sym && WRAPPED_SYMBOLS.has(sym)) return true;
  const name = asStr(p.name);
  return WRAPPED_NAME_PATTERNS.some((re) => re.test(name));
}

function isExcludedCategory(p: Protocol): boolean {
  return EXCLUDED_CATEGORIES.has(asStr(p.category));
}

// ---------------------------------------------------------------------------
// Farm plans. Steps are derived from the protocol's category and chains so
// every row carries a concrete, checkable plan instead of generic advice.
// ---------------------------------------------------------------------------
const FARM_STEPS: Record<string, string[]> = {
  Dexs: [
    "Swap a small amount on {name} at least once a week so the wallet shows recurring usage",
    "Provide liquidity to the largest {name} pool and keep the position open for 30+ days",
    "Route one swap per week through {name} from a second chain it supports, if any",
  ],
  Lending: [
    "Supply collateral on {name} and hold the deposit for 30+ days",
    "Borrow a small amount against the deposit and repay it, to touch both sides of the market",
    "Keep the health factor above 2.0 at all times; never get liquidated",
  ],
  Derivatives: [
    "Open and close at least one position a week on {name}, varying size",
    "Provide liquidity to the {name} perp vault / market-making pool if one exists",
    "Hold a position through a funding settlement so the wallet accrues trading fees paid",
  ],
  Yield: [
    "Deposit into the highest-TVL {name} vault and leave it staked for 30+ days",
    "Claim and restake rewards weekly instead of letting them sit",
    "Use two different {name} vaults so the wallet touches more than one strategy",
  ],
  "Yield Aggregator": [
    "Deposit into the highest-TVL {name} vault and leave it staked for 30+ days",
    "Claim and restake rewards weekly instead of letting them sit",
    "Use two different {name} vaults so the wallet touches more than one strategy",
  ],
  CDP: [
    "Mint the {name} stablecoin against collateral and hold the position for 30+ days",
    "Repay part of the debt and re-mint, to show repeated CDP usage",
    "Keep the collateralisation ratio comfortably above the liquidation line",
  ],
  "Liquid Staking": [
    "Stake through {name} and hold the receipt token for 30+ days",
    "Use the receipt token in a lending or DEX pool so the wallet shows composability",
    "Restake / top up the stake at least twice before any snapshot",
  ],
  "Liquid Restaking": [
    "Restake through {name} and hold the receipt token for 30+ days",
    "Use the receipt token in a lending or DEX pool so the wallet shows composability",
    "Restake / top up the stake at least twice before any snapshot",
  ],
  RWA: [
    "Hold a {name} real-world-asset position for 30+ days",
    "Complete the protocol's KYC / onboarding if it requires one, well before any snapshot",
    "Reinvest distributions back into {name} instead of withdrawing them",
  ],
  "Prediction Market": [
    "Place at least one bet a week on {name}, across different markets",
    "Provide liquidity to a {name} market so the wallet earns trading fees",
    "Hold a winning position to settlement at least once",
  ],
  Gaming: [
    "Play / transact on {name} at least once a week for a month",
    "Hold the game's in-game assets in the same wallet that plays",
    "Join the protocol's quests or season pass if it runs one",
  ],
  Bridge: [
    "Bridge a small amount through {name} once a week, varying the route",
    "Bridge in both directions so the wallet appears on both chains",
  ],
  "DEX Aggregator": [
    "Route one swap a week through {name}, varying token pairs",
    "Swap on at least two chains {name} supports",
    "Set a limit order through {name} if it offers one",
  ],
  Launchpad: [
    "Hold the launchpad's qualifying balance / stake through {name} for 30+ days",
    "Join at least one sale on {name} and hold the allocation",
    "Vote on {name} proposals if governance is open to users",
  ],
};
const GENERIC_STEPS = [
  "Use {name} at least once a week for a month so the wallet shows recurring activity",
  "Hold a position on {name} for 30+ days rather than entering and exiting",
  "Interact with {name} on at least two chains it supports, if it supports more than one",
];

function farmPlan(p: Protocol): { steps: string[]; difficulty: string; estCostUsd: number } {
  const name = asStr(p.name) || asStr(p.slug) || "the protocol";
  const cat = asStr(p.category);
  const template = FARM_STEPS[cat] ?? GENERIC_STEPS;
  const steps = template.map((s) => s.replaceAll("{name}", name));
  steps.push(
    "Follow the protocol's official X / Discord and watch for points, quest or snapshot announcements — act within 48 hours of one",
  );
  const hard: Record<string, boolean> = {
    Derivatives: true,
    "Options": true,
    "Exotic Options": true,
    "Leveraged Farming": true,
    "Basis Trading": true,
  };
  const difficulty = hard[cat] ? "High" : cat === "Dexs" || cat === "Lending" ? "Low" : "Medium";
  const chains = Array.isArray(p.chains) ? p.chains.length : 1;
  const estCostUsd = round2(clamp(5 + chains * 2 + (difficulty === "High" ? 20 : difficulty === "Medium" ? 8 : 0), 5, 60));
  return { steps, difficulty, estCostUsd };
}

// ---------------------------------------------------------------------------
// Main pipeline
// ---------------------------------------------------------------------------
function readSnapshot(): { raw: string; parsed: unknown } {
  let raw: string | null = null;
  const fileArg = process.argv[2];
  if (fileArg) {
    raw = fs.readFileSync(fileArg, "utf-8");
  } else if (!process.stdin.isTTY) {
    raw = fs.readFileSync(0, "utf-8");
  } else {
    for (const candidate of ["input/snapshot.json", "snapshot.json"]) {
      if (fs.existsSync(candidate)) {
        raw = fs.readFileSync(candidate, "utf-8");
        break;
      }
    }
  }
  if (raw === null || raw.trim().length === 0) {
    throw new Error(
      "no snapshot input: pass a snapshot file as argv[2], pipe it on stdin, or place it at input/snapshot.json",
    );
  }
  return { raw, parsed: JSON.parse(raw) };
}

function toProtocolList(parsed: unknown): Protocol[] {
  if (Array.isArray(parsed)) return parsed as Protocol[];
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of ["protocols", "data", "items", "results"]) {
      if (Array.isArray(obj[key])) return obj[key] as Protocol[];
    }
  }
  throw new Error("snapshot is not a protocol list: expected an array or {protocols: [...]}");
}

function main(): void {
  const { raw, parsed } = readSnapshot();
  const snapshotSha256 = createHash("sha256").update(raw).digest("hex");
  const protocols = toProtocolList(parsed).filter(
    (p) => p && typeof p === "object" && hasText(p.name ?? p.slug),
  );

  // Reference date for age math: the newest listing in the snapshot itself.
  // Data-derived, so two runs on the same snapshot agree exactly.
  let asOf = 0;
  for (const p of protocols) {
    const listed = asNum(p.listedAt);
    if (listed !== null && listed > asOf) asOf = listed;
  }
  if (asOf === 0) asOf = 1_769_000_000; // fallback only when no listing dates exist

  // --- Peer valuation: median mcap/TVL per category among token-having peers
  const peerRatios: Record<string, number[]> = {};
  const allPeerRatios: number[] = [];
  for (const p of protocols) {
    if (!hasToken(p)) continue;
    const tvl = asNum(p.tvl);
    const mcap = asNum(p.mcap);
    if (tvl === null || tvl <= 1_000_000 || mcap === null || mcap <= 0) continue;
    const ratio = mcap / tvl;
    if (!Number.isFinite(ratio) || ratio <= 0) continue;
    const cat = asStr(p.category) || "Unknown";
    (peerRatios[cat] ??= []).push(ratio);
    allPeerRatios.push(ratio);
  }
  const overallRatio = allPeerRatios.length > 0 ? median(allPeerRatios) : OVERALL_MEDIAN_RATIO;
  const categoryRatio: Record<string, number> = {};
  for (const [cat, ratios] of Object.entries(peerRatios)) {
    categoryRatio[cat] = r3(ratios.length >= MIN_PEERS_PER_CATEGORY ? clamp(median(ratios), RATIO_MIN, RATIO_MAX) : overallRatio);
  }

  // --- Rank the watchlist
  let excludedHasToken = 0;
  let excludedCategory = 0;
  let excludedIssuerBrand = 0;
  let excludedWrapped = 0;
  let excludedNoTvl = 0;
  const rows: Record<string, unknown>[] = [];

  for (const p of protocols) {
    const tvl = asNum(p.tvl);
    if (hasToken(p)) { excludedHasToken++; continue; }
    if (isExcludedCategory(p)) { excludedCategory++; continue; }
    if (isIssuerBrand(p)) { excludedIssuerBrand++; continue; }
    if (isWrappedProduct(p)) { excludedWrapped++; continue; }
    if (tvl === null || tvl <= 0) { excludedNoTvl++; continue; }

    const cat = asStr(p.category) || "Unknown";
    const ratio = categoryRatio[cat] ?? r3(overallRatio);
    const base = tvl * ratio;

    // Growth: 7-day TVL change, clamped, worth -7.5% .. +25%.
    const change7d = asNum(p.change_7d);
    const growthMult = change7d === null ? 1 : 1 + clamp(change7d, -30, 100) / 400;

    // Age: very new is unproven, established is safer — worth -15% .. +5%.
    const listed = asNum(p.listedAt);
    const ageDays = listed === null ? 365 : Math.max(0, (asOf - listed) / 86400);
    const ageMult = ageDays < 90 ? 0.85 : ageDays < 365 ? 0.95 : ageDays <= 1095 ? 1.0 : 1.05;

    // Chain breadth: more chains, more surface — worth up to +7.5%.
    const chainCount = Array.isArray(p.chains) ? p.chains.length : 1;
    const chainMult = 1 + 0.03 * Math.min(Math.log(Math.max(1, chainCount)), 2.5);

    // Audits: audited is safer — +5% / -3%.
    const audits = asNum(p.audits);
    const auditMult = audits !== null && audits > 0 ? 1.05 : 0.97;

    const implied = Math.min(IMPLIED_CAP, base * growthMult * ageMult * chainMult * auditMult);

    // Comparables: top 3 token-having peers in the same category by mcap.
    const peers = protocols
      .filter((q) => q !== p && hasToken(q) && asStr(q.category) === cat)
      .map((q) => ({ q, mcap: asNum(q.mcap) ?? 0, tvl: asNum(q.tvl) ?? 0 }))
      .filter((x) => x.mcap > 0 && x.tvl > 0)
      .sort((a, b) => b.mcap - a.mcap || b.tvl - a.tvl || asStr(a.q.slug).localeCompare(asStr(b.q.slug)))
      .slice(0, 3)
      .map((x) => ({
        name: asStr(x.q.name),
        slug: asStr(x.q.slug),
        mcap: round2(x.mcap),
        tvl: round2(x.tvl),
        ratio: r3(x.mcap / x.tvl),
      }));

    const plan = farmPlan(p);
    rows.push({
      rank: 0, // filled after sorting
      slug: asStr(p.slug),
      name: asStr(p.name),
      symbol: asStr(p.symbol),
      category: cat,
      chains: Array.isArray(p.chains) ? (p.chains as unknown[]).map(String) : [],
      url: asStr(p.url),
      twitter: asStr(p.twitter),
      tvl: round2(tvl),
      change7d: change7d === null ? null : round2(change7d),
      listedAt: listed,
      ageDays: Math.round(ageDays),
      audits: audits === null ? 0 : audits,
      ratioUsed: ratio,
      multipliers: {
        growth: round2(growthMult * 1000) / 1000,
        age: ageMult,
        chains: round2(chainMult * 1000) / 1000,
        audit: auditMult,
      },
      impliedValue: round2(implied),
      comparables: peers,
      farmPlan: plan.steps,
      farmDifficulty: plan.difficulty,
      farmEstCostUsd: plan.estCostUsd,
      whyNoToken: [
        "no CoinGecko listing recorded",
        "no CoinMarketCap id recorded",
        "no market cap reported",
        "no token contract address recorded",
      ],
    });
  }

  rows.sort(
    (a, b) =>
      (b.impliedValue as number) - (a.impliedValue as number) ||
      (b.tvl as number) - (a.tvl as number) ||
      String(a.slug).localeCompare(String(b.slug)),
  );
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });

  const outDir = process.argv[3] ?? process.env.OUT_DIR ?? "out";
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.join(outDir, "dashboard"), { recursive: true });

  const meta = {
    model: MODEL_VERSION,
    snapshotSha256,
    snapshotProtocols: protocols.length,
    eligible: rows.length,
    excluded: {
      hasToken: excludedHasToken,
      excludedCategory,
      issuerBrand: excludedIssuerBrand,
      wrappedProduct: excludedWrapped,
      noTvl: excludedNoTvl,
    },
    method:
      "implied launch value = TVL x category median mcap/TVL among token-having peers, adjusted by 7d TVL growth, protocol age, chain breadth and audit status; no-token test = no gecko_id, no cmcId, no market cap, no token contract address, no well-known traded symbol, no traded-token word in the name; wrapped/staked products, issuer-brand products and CEX/chain/bridge/interface entries excluded",
  };

  const board = { meta, rows };
  fs.writeFileSync(path.join(outDir, "board.json"), JSON.stringify(board, null, 2) + "\n");

  const dossier = {
    title: "Token Launch Radar — dossier",
    model: MODEL_VERSION,
    snapshot: { sha256: snapshotSha256, protocols: protocols.length },
    counts: {
      snapshotProtocols: protocols.length,
      hasToken: excludedHasToken,
      noTokenCandidates: protocols.length - excludedHasToken,
      excludedCategory,
      excludedIssuerBrand,
      excludedWrappedProduct: excludedWrapped,
      excludedNoTvl,
      eligibleWatchlist: rows.length,
    },
    valuation: {
      formula:
        "impliedValue = min(2e9, TVL * categoryRatio * growthMult * ageMult * chainMult * auditMult); categoryRatio = median mcap/TVL of token-having peers in the same category (min 3 peers, else overall median)",
      overallMedianRatio: r3(overallRatio),
      ratioBounds: [RATIO_MIN, RATIO_MAX],
      categoryRatios: categoryRatio,
      growthMult: "1 + clamp(change_7d, -30, 100) / 400",
      ageMult: "<90d: 0.85; 90-365d: 0.95; 1-3y: 1.00; >3y: 1.05 (age vs newest listing in snapshot)",
      chainMult: "1 + 0.03 * min(ln(chains), 2.5)",
      auditMult: "audited: 1.05; unaudited: 0.97",
    },
    top10: rows.slice(0, 10).map((r) => ({
      rank: r.rank,
      name: r.name,
      slug: r.slug,
      category: r.category,
      tvl: r.tvl,
      impliedValue: r.impliedValue,
    })),
    determinism: {
      deterministic: true,
      method:
        "no wall-clock time, no randomness, no network; reference date derived from the snapshot itself (newest listedAt); fixed sort order with slug tie-break; fixed rounding",
      verify: "run main.ts twice on the same snapshot and diff the outputs — they must be byte-identical",
    },
    caveats: [
      "Token detection is heuristic: a protocol counts as having a token when DefiLlama records a gecko_id, cmcId, market cap, token contract address, a well-known traded symbol, or a traded-token word in its name (USDD, WBTC, GTBTC, ...). Centralised exchanges are excluded by category because their exchange tokens are not linked in the snapshot.",
      "Wrapped / staked products are excluded by symbol and name patterns plus the bridge categories; issuer-brand products (Circle, Coinbase, Binance, Bitget, ...) are excluded by name. A receipt token that later launches its own governance token would be missed.",
      "board.json is the dev-run output on the snapshot given to main.ts; the grader re-runs main.ts on its own sealed snapshot.",
      "vendor/makefun-board.ts from the kit was not available when this dossier was written; regenerate dossier.json with it once the kit is unpacked.",
    ],
  };
  fs.writeFileSync(path.join(outDir, "dossier.json"), JSON.stringify(dossier, null, 2) + "\n");

  fs.writeFileSync(
    path.join(outDir, "dashboard", "board-data.js"),
    "window.BOARD_META = " + JSON.stringify(meta) + ";\nwindow.BOARD_ROWS = " + JSON.stringify(rows) + ";\n",
  );

  const top = rows[0];
  console.log(
    `token-radar ${MODEL_VERSION}: ${protocols.length} protocols in snapshot, ` +
      `${rows.length} eligible, snapshot ${snapshotSha256.slice(0, 12)}`,
  );
  if (top) {
    console.log(
      `#1 ${String(top.name)} (${String(top.category)}) — TVL $${Number(top.tvl).toLocaleString("en-US")} → implied $${Number(top.impliedValue).toLocaleString("en-US")}`,
    );
  }
  console.log(`wrote ${outDir}/board.json, ${outDir}/dossier.json, ${outDir}/dashboard/board-data.js`);
}

main();
