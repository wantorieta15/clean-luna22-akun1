import { runBars } from "./vendor/makefun-bars.ts";

// Slow Clean Rotation 24h (Akun 1)
//
// Deterministic bars-replay/v1 strategy for the seven-symbol clean hourly
// Solana universe. It records every close (including warmup bars), buys
// 24-hour dips of at least 4% into at most four positions, and exits on a
// fixed take-profit, stop-loss, trailing stop, or 48-bar time stop. A tiny
// late probe round-trip is used only when the cumulative filled-order count
// is still below twelve during relative bars 56..68.

const SYMBOLS = [
  "FARTCOIN",
  "JITOSOL",
  "POPCAT",
  "RAY",
  "SOL",
  "WETH",
  "WIF",
] as const;

const PROBE_SYMBOLS = ["SOL", "RAY", "WETH"] as const;

const LOOKBACK_BARS = 24;
const DIP_THRESHOLD = -0.04;
const MAX_POSITIONS = 4;
const MAX_ORDERS_PER_BATCH = 16;
const POSITION_FRACTION_NUMERATOR = 24n;
const POSITION_FRACTION_DENOMINATOR = 100n;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in 6-decimal quote units.
const PROBE_NOTIONAL = 150_000_000n; // 150 USDC in 6-decimal quote units.
const PROBE_FIRST_REL_BAR = 56;
const PROBE_LAST_REL_BAR = 68;
const PROBE_FILLED_TARGET = 12;
const TAKE_PROFIT = 0.06;
const STOP_LOSS = -0.08;
const TRAILING_ARM = 0.03;
const TRAILING_FACTOR = 0.982;
const TIME_STOP_BARS = 48;
const MAX_SLIPPAGE_BPS = 300;

type EntryInfo = {
  referenceClose: number;
  peakClose: number;
  entryRelBar: number;
};

type ProbeState = {
  symbol: string;
  buyRelBar: number;
  sellIssuedRelBar: number | null;
};

const closeHistory = new Map<string, number[]>();
const entryInfo = new Map<string, EntryInfo>();
const exitPendingSince = new Map<string, number>();
let cumulativeFilled = 0;
let probe: ProbeState | null = null;

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function positionsFromState(state: any): Map<string, any> {
  const raw = state?.positions;
  if (raw instanceof Map) return raw;
  if (raw && typeof raw === "object") {
    return new Map(Object.entries(raw));
  }
  return new Map();
}

function isFilledStatus(fill: any): boolean {
  return fill?.status === "filled";
}

function weightRoom(state: any, symbol: string, fallback: bigint): bigint {
  try {
    if (typeof state?.weightRoom === "function") {
      const room = toBigInt(state.weightRoom(symbol));
      return room > 0n ? room : 0n;
    }
  } catch {
    // Fall through to the cash-based fallback below.
  }
  return fallback;
}

await runBars({
  onBatch(state: any, batch: any) {
    const bars: any[] = Array.isArray(batch?.bars) ? batch.bars : [];
    const fills: any[] = Array.isArray(batch?.fills) ? batch.fills : [];

    for (const fill of fills) {
      if (isFilledStatus(fill)) cumulativeFilled += 1;
    }

    const closeBySymbol = new Map<string, number>();
    for (const bar of bars) {
      const symbol = String(bar?.symbol ?? "");
      const close = Number(bar?.c);
      if (!symbol || !Number.isFinite(close) || close <= 0) continue;
      closeBySymbol.set(symbol, close);
      const history = closeHistory.get(symbol) ?? [];
      history.push(close);
      closeHistory.set(symbol, history);
    }

    // Warmup bars only build the close history; never trade during warmup.
    if (state?.warmingUp) return [];

    const seq = Number(state?.seq ?? 0);
    const warmupBars = Number(state?.warmupBars ?? 0);
    const rel = seq - warmupBars;
    if (!Number.isFinite(rel) || rel < 0) return [];

    const positions = positionsFromState(state);
    const held = new Set<string>();
    for (const [symbol, position] of positions) {
      if (toBigInt(position?.qty) > 0n) held.add(String(symbol));
    }

    // Clean up bookkeeping for positions that are no longer held. A buy
    // issued on the previous bar should be visible by now if it filled; a
    // sell issued earlier is complete once the symbol leaves the book.
    for (const [symbol, info] of [...entryInfo]) {
      if (!held.has(symbol) && rel > info.entryRelBar) {
        entryInfo.delete(symbol);
      }
    }
    for (const [symbol, sellRelBar] of [...exitPendingSince]) {
      if (!held.has(symbol) && rel > sellRelBar) {
        exitPendingSince.delete(symbol);
        entryInfo.delete(symbol);
      }
    }

    // Resolve a finished or failed probe before deciding on a new one. If
    // the probe position is still held after its buy bar, it is due for a
    // full sale on this bar (and again on later bars if that sale did not
    // fill).
    let probeDueSymbol: string | null = null;
    if (probe && rel > probe.buyRelBar) {
      if (held.has(probe.symbol)) {
        probeDueSymbol = probe.symbol;
      } else {
        probe = null;
      }
    }

    // Track the peak close since entry for every held position.
    for (const symbol of held) {
      const close = closeBySymbol.get(symbol);
      if (close === undefined) continue;
      const info = entryInfo.get(symbol);
      if (!info) {
        entryInfo.set(symbol, {
          referenceClose: close,
          peakClose: close,
          entryRelBar: rel,
        });
      } else if (close > info.peakClose) {
        info.peakClose = close;
      }
    }

    const orders: any[] = [];

    // Exits first, in alphabetical symbol order, always selling the full
    // held quantity. A position whose earlier exit sale has not filled is
    // sold again.
    const exitSymbols: string[] = [];
    for (const symbol of [...held].sort()) {
      const close = closeBySymbol.get(symbol);
      const info = entryInfo.get(symbol);
      let shouldExit = symbol === probeDueSymbol;

      if (!shouldExit && exitPendingSince.has(symbol)) {
        shouldExit = rel > (exitPendingSince.get(symbol) ?? rel);
      }

      if (!shouldExit && close !== undefined && info) {
        const reference = info.referenceClose;
        if (reference > 0) {
          const ret = close / reference - 1;
          const peakRet = info.peakClose / reference - 1;
          shouldExit =
            ret >= TAKE_PROFIT ||
            ret <= STOP_LOSS ||
            (peakRet >= TRAILING_ARM && close <= info.peakClose * TRAILING_FACTOR) ||
            rel - info.entryRelBar >= TIME_STOP_BARS;
        }
      }

      if (shouldExit) exitSymbols.push(symbol);
    }

    const exiting = new Set<string>();
    for (const symbol of exitSymbols) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      const qty = toBigInt(positions.get(symbol)?.qty);
      if (qty <= 0n) continue;
      orders.push({
        side: "sell",
        symbol,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      exiting.add(symbol);
      exitPendingSince.set(symbol, rel);
      if (probe && probe.symbol === symbol) {
        probe.sellIssuedRelBar = rel;
      }
    }

    // Buys are funded only by cash already on hand: proceeds from sells
    // issued in this same batch never fund buys in this batch.
    let cashRemaining = toBigInt(state?.cash);
    if (cashRemaining < 0n) cashRemaining = 0n;
    const equity = toBigInt(state?.equity);

    let plannedPositions = held.size - exiting.size;
    const boughtThisBatch = new Set<string>();

    const placeBuy = (symbol: string, desiredNotional: bigint): boolean => {
      if (orders.length >= MAX_ORDERS_PER_BATCH) return false;
      if (plannedPositions >= MAX_POSITIONS) return false;
      if (held.has(symbol) || exiting.has(symbol) || boughtThisBatch.has(symbol)) {
        return false;
      }
      const room = weightRoom(state, symbol, cashRemaining);
      let notional = minBigInt(desiredNotional, room);
      notional = minBigInt(notional, cashRemaining);
      if (notional < MIN_NOTIONAL) return false;

      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashRemaining -= notional;
      plannedPositions += 1;
      boughtThisBatch.add(symbol);

      const close = closeBySymbol.get(symbol);
      if (close !== undefined) {
        entryInfo.set(symbol, {
          referenceClose: close,
          peakClose: close,
          entryRelBar: rel,
        });
      }
      return true;
    };

    // Late tiny probe: only while the cumulative filled count is below
    // twelve, only on relative bars 56..68, and only when no probe is
    // already active. It buys the first unheld symbol from the fixed probe
    // list and sells in full on the next bar.
    if (
      probe === null &&
      rel >= PROBE_FIRST_REL_BAR &&
      rel <= PROBE_LAST_REL_BAR &&
      cumulativeFilled < PROBE_FILLED_TARGET
    ) {
      for (const symbol of PROBE_SYMBOLS) {
        if (held.has(symbol) || exiting.has(symbol)) continue;
        if (placeBuy(symbol, PROBE_NOTIONAL)) {
          probe = { symbol, buyRelBar: rel, sellIssuedRelBar: null };
        }
        break;
      }
    }

    // Dip entries: 24-bar lookback including the current close, deepest dip
    // first, alphabetical order breaking ties. Each entry targets 24% of
    // equity, capped by the symbol's remaining weight room and by cash.
    type Candidate = { symbol: string; dip: number };
    const candidates: Candidate[] = [];
    for (const symbol of SYMBOLS) {
      if (held.has(symbol) || exiting.has(symbol) || boughtThisBatch.has(symbol)) {
        continue;
      }
      if (probe && probe.symbol === symbol) continue;
      const close = closeBySymbol.get(symbol);
      const history = closeHistory.get(symbol) ?? [];
      if (close === undefined || history.length < LOOKBACK_BARS) continue;
      const window = history.slice(-LOOKBACK_BARS);
      const maxClose = Math.max(...window);
      if (!(maxClose > 0)) continue;
      const dip = close / maxClose - 1;
      if (dip <= DIP_THRESHOLD) candidates.push({ symbol, dip });
    }
    candidates.sort((a, b) => {
      if (a.dip !== b.dip) return a.dip - b.dip;
      return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
    });

    const targetNotional =
      equity > 0n
        ? (equity * POSITION_FRACTION_NUMERATOR) / POSITION_FRACTION_DENOMINATOR
        : 0n;
    for (const candidate of candidates) {
      if (plannedPositions >= MAX_POSITIONS) break;
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      placeBuy(candidate.symbol, targetNotional);
    }

    return orders.slice(0, MAX_ORDERS_PER_BATCH);
  },
});
