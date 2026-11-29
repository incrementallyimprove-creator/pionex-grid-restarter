import { BOT_ORDER_STATUS, fetchBotOrders } from "./pionex-bot-orders.mjs";

// Pionex futures-grid restarter — GitHub Actions / Node 22
//
// Restart-only (no live adjust):
//   1) any running bot → skip
//   2) last finished bot profitable if:
//        - NOT a stop-loss / loss_stop close (always a skip), AND
//        - take-profit exit (always a win), OR
//        - positive total / composed, OR
//        - positive gridProfit with no clear loss signal
//   3) full free quote balance
//   4) recenter on live price, copying the template's grid type:
//        geometric → preserve top/bottom ratio (same % per grid)
//        arithmetic → preserve absolute width, UI-symmetric
//   5) copy the template's grid geometry / TP / SL / trend unchanged.
//      Preserve its leverage unless full available capital exceeds Pionex's
//      max_investment for those exact parameters; then step leverage down by
//      one integer level and re-run checkParams after every step.
//      Never trim the investment or change grid parameters to bypass the cap.
const FALLBACK_TP = "0.0015"; // +0.15% in Pionex ratio format
const FALLBACK_SL = "-0.51"; // -51% in Pionex ratio format
const MIN_GAP_MS = 220;
const BOT_NOTE = "API: pionex-grid-restarter (GitHub Actions)";
const MAX_MID_ERR = 0.02; // 2% - altcoin volatility + formatPrice rounding on dense geometric grids
const MIN_QUOTE_INVEST = 1; // skip create if free quote below this (USDT/USDC)
const CREATE_RETRIES = 3;
const CREATE_RETRY_MS = 800;
const MIN_FUTURES_GRID_LEVERAGE = 1;
const MAX_INVESTMENT_EPSILON = 1e-8;
const MAX_QUOTE_INVESTMENT_DECIMALS = 8;
const ROW_MIN = 2;
const ROW_MAX = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastCallAt = 0;

async function waitForGap() {
  const wait = MIN_GAP_MS - (Date.now() - lastCallAt);
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();
}

async function hmacSha256Hex(secret, message) {
  const { createHmac } = await import("node:crypto");
  return createHmac("sha256", secret).update(message).digest("hex");
}

async function sign(method, path, query = "", body = "") {
  const timestamp = Date.now().toString();
  let queryString;
  if (query) {
    const params = new URLSearchParams(query);
    params.set("timestamp", timestamp);
    const sorted = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    queryString = "?" + new URLSearchParams(sorted).toString();
  } else {
    queryString = `?timestamp=${timestamp}`;
  }
  return {
    signature: await hmacSha256Hex(API_SECRET, method + path + queryString + body),
    queryString,
  };
}

/**
 * Floor a positive decimal amount to a fixed number of decimal places.
 * Decimal-string arithmetic avoids binary floating-point under-flooring and
 * never rounds the requested spend above the available quote balance.
 */
function floorDecimalString(value, decimals) {
  const text = String(value).trim().toLowerCase();
  const match = text.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
  if (!match || match[1] === "-" || (!match[2] && !match[3])) return "0";

  const integerPart = match[2] || "";
  const fractionalPart = match[3] || "";
  const combined = integerPart + fractionalPart;
  const leadingZeros = (combined.match(/^0*/) || [""])[0].length;
  const digits = combined.slice(leadingZeros) || "0";
  const decimalPosition = integerPart.length + Number(match[4] || 0) - leadingZeros;
  const retainedDigits = decimalPosition + decimals;

  let units;
  if (retainedDigits <= 0) {
    units = 0n;
  } else if (retainedDigits >= digits.length) {
    units = BigInt(digits) * (10n ** BigInt(retainedDigits - digits.length));
  } else {
    units = BigInt(digits.slice(0, retainedDigits));
  }

  const fixed = units.toString().padStart(decimals + 1, "0");
  return decimals === 0
    ? fixed
    : fixed.slice(0, -decimals) + "." + fixed.slice(-decimals);
}

/**
 * Floor quote investment to a candidate spending precision.
 * This is deliberately separate from market.quotePrecision, which governs
 * grid-price precision. futuresGrid/checkParams is authoritative for the
 * quote_investment spending-precision limit.
 */
function ceilDecimalString(value, decimals) {
  const floored = floorDecimalString(value, decimals);
  if (!(Number(value) > 0) || Number(floored) >= Number(value)) return floored;
  const units = BigInt(floored.replace(".", "")) + 1n;
  const fixed = units.toString().padStart(decimals + 1, "0");
  return decimals === 0
    ? fixed
    : fixed.slice(0, -decimals) + "." + fixed.slice(-decimals);
}

function roundInvestment(value, quote, maxDecimals) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "0";
  const dp =
    maxDecimals != null &&
    Number.isFinite(Number(maxDecimals)) &&
    Number(maxDecimals) >= 0
      ? Math.min(8, Math.floor(Number(maxDecimals)))
      : 2;
  return floorDecimalString(value, dp);
}

/** Parse "max N decimal places" from checkParams precision errors. */
function parseSpendingPrecision(msg) {
  const m = String(msg || "").match(/max\s+(\d+)\s+decimal/i);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Some coin-margined quote balances/minimums need more decimals than the
 * checkParams spending-precision message permits. The UI can still submit the
 * quote-denominated amount. Only authorize a create-endpoint fallback when
 * checkParams' sole rejection is that exact precision message and its own
 * min/max bounds contain the untouched, balance-floored candidate.
 */
function getPrecisionOnlyCreateFallback(
  precisionFailure,
  minimumCheckRaw,
  investment,
  availableCapital,
  isCoinMargined,
) {
  const precisionMessage = String(precisionFailure?.message || "");
  const spendDp = parseSpendingPrecision(precisionMessage);
  if (
    !isCoinMargined ||
    precisionFailure?.result !== false ||
    spendDp == null ||
    !/quote_investment\s+not match spending precision/i.test(precisionMessage) ||
    minimumCheckRaw?.result !== false ||
    !/less than min investment/i.test(String(minimumCheckRaw?.message || ""))
  ) return null;

  // Pionex may expose min/max bounds only on the follow-up check performed
  // after re-rounding to its stated spending precision.
  const bounds = readFuturesGridInvestmentBounds(minimumCheckRaw);
  const minInvestment = bounds.minInvestment;
  const maxInvestment = bounds.maxInvestment;
  const amount = toNum(investment);
  const available = toNum(availableCapital);
  if (
    amount == null ||
    available == null ||
    minInvestment == null ||
    maxInvestment == null ||
    amount <= 0 ||
    amount > available ||
    amount < minInvestment ||
    amount > maxInvestment
  ) return null;

  return {
    applied: true,
    reason: "precision-only checkParams rejection; original quote amount satisfies returned min/max and available balance",
    checkParamsMaxDecimals: spendDp,
    submittedInvestment: String(investment),
    availableCapital: String(availableCapital),
    minInvestment: String(minInvestment),
    maxInvestment: String(maxInvestment),
    roundedRetryRejectedAs: String(minimumCheckRaw.message),
  };
}

/** True when checkParams rejects top/bottom decimal places for the symbol. */
function isQuotePrecisionError(msg) {
  return /not match quote precision/i.test(String(msg || ""));
}

/** Decimal places from samples only — do not force 6 (breaks symbol precision). */
function priceDecimals(...samples) {
  let max = 0;
  for (const sample of samples) {
    const s = String(sample ?? "").trim();
    const i = s.indexOf(".");
    if (i !== -1) {
      const frac = s.slice(i + 1).replace(/0+$/, "");
      max = Math.max(max, Math.min(12, frac.length || s.length - i - 1));
    }
  }
  return max;
}

/** Format price to `decimals` then strip trailing zeros (API rejects excess precision). */
function formatPrice(n, decimals) {
  if (!(n > 0)) return "0";
  let s = Number(n).toFixed(Math.max(0, decimals));
  if (s.includes(".")) s = s.replace(/\.?0+$/, "");
  return s || "0";
}

function toNum(v) {
  if (v == null || v === "") return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

/** Copy template TP/SL values, using safe restart defaults only when absent. */
function resolveRestartStops(templateProfitStop, templateLossStop) {
  const profitStop =
    templateProfitStop != null && templateProfitStop !== ""
      ? String(templateProfitStop)
      : FALLBACK_TP;
  let lossStop =
    templateLossStop != null && templateLossStop !== ""
      ? String(templateLossStop)
      : FALLBACK_SL;
  if (parseFloat(lossStop) > 0) lossStop = String(-Math.abs(parseFloat(lossStop)));
  return { profitStop, lossStop };
}

/** Read the exchange's min/max trading-capital bounds from checkParams. */
function readFuturesGridInvestmentBounds(checkRaw) {
  const data =
    checkRaw?.data?.data && typeof checkRaw.data.data === "object"
      ? checkRaw.data.data
      : checkRaw?.data;
  return {
    minInvestment: toNum(data?.min_investment ?? data?.minInvestment),
    maxInvestment: toNum(data?.max_investment ?? data?.maxInvestment),
  };
}

/** Pionex may return max_investment with result:false (FailedWithData). */
function shouldAttemptLeverageFallback(checkRaw, requestedInvestment) {
  const { maxInvestment } = readFuturesGridInvestmentBounds(checkRaw);
  return maxInvestment != null &&
    exceedsExchangeMaxInvestment(requestedInvestment, maxInvestment);
}

/** Compare the requested amount with the exchange's maximum, allowing float noise only. */
function exceedsExchangeMaxInvestment(requested, maximum) {
  const amount = toNum(requested);
  const max = toNum(maximum);
  if (amount == null || max == null) return false;
  const tolerance = Math.max(MAX_INVESTMENT_EPSILON, Math.abs(amount) * 1e-10);
  return amount > max + tolerance;
}

/** Find the next lower whole-number leverage without ever going below 1x. */
function stepDownLeverage(current) {
  const n = toNum(current);
  return Math.max(
    MIN_FUTURES_GRID_LEVERAGE,
    Math.floor(n == null ? MIN_FUTURES_GRID_LEVERAGE : n) - 1,
  );
}

function firstNamed(pairs) {
  for (const [name, v] of pairs) {
    const n = toNum(v);
    if (n != null) return { name, n };
  }
  return { name: null, n: null };
}

function arithMid(top, bottom) {
  const t = toNum(top);
  const b = toNum(bottom);
  if (!(t > 0 && b > 0 && t > b)) return null;
  return (t + b) / 2;
}

function geoMid(top, bottom) {
  const t = toNum(top);
  const b = toNum(bottom);
  if (!(t > 0 && b > 0 && t > b)) return null;
  return Math.sqrt(t * b);
}

function isGeometric(gridType) {
  return String(gridType || "").toLowerCase() === "geometric";
}

function rangeMid(top, bottom, gridType) {
  return isGeometric(gridType) ? geoMid(top, bottom) : arithMid(top, bottom);
}

/** Copy template row exactly. Clamp only to the exchange 2..500 hard limits. */
function copyRow(raw) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < ROW_MIN) return 60;
  return Math.min(ROW_MAX, n);
}

/**
 * Recenter the copied range on live price.
 * geometric: keep top/bottom ratio (same % per grid as the profitable template).
 * arithmetic (default): keep absolute width, (top+bottom)/2 === price.
 */
function recenterRange(price, top, bottom, decimals, gridType) {
  const px = toNum(price);
  const t = toNum(top);
  const b = toNum(bottom);
  if (!(px > 0)) {
    return { ok: false, mode: "no-price", top: String(top), bottom: String(bottom) };
  }

  if (isGeometric(gridType) && t > 0 && b > 0 && t > b) {
    const factor = Math.sqrt(t / b);
    if (factor > 1) {
      const newTop = px * factor;
      const newBottom = Math.max(px / factor, px * 1e-6);
      return {
        ok: true,
        mode: "geometric",
        top: formatPrice(newTop, decimals),
        bottom: formatPrice(newBottom, decimals),
        mid: px,
        factor,
        width: newTop - newBottom,
      };
    }
  }

  let half;
  if (t > 0 && b > 0 && t > b) {
    half = (t - b) / 2;
  } else {
    half = px * 0.05;
  }
  if (!(half > 0)) half = px * 0.05;

  const newTop = px + half;
  const newBottom = Math.max(px - half, px * 1e-6);
  return {
    ok: true,
    mode: "arithmetic-ui",
    top: formatPrice(newTop, decimals),
    bottom: formatPrice(newBottom, decimals),
    mid: px,
    half,
    width: newTop - newBottom,
  };
}

function midError(top, bottom, price, gridType) {
  const mid = rangeMid(top, bottom, gridType);
  const px = toNum(price);
  if (mid == null || !(px > 0)) return null;
  return Math.abs(mid - px) / px;
}

function profitishFields(obj, prefix) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v != null && typeof v === "object" && !Array.isArray(v)) continue;
    const lk = k.toLowerCase();
    if (lk.includes("profit") || lk.includes("pnl") || lk.includes("float")) {
      out[prefix + k] = v;
    }
  }
  return out;
}

/** Take-profit close (UI: "Take Profit Triggered"). */
function isTakeProfitClose(bot, d) {
  const reasons = [
    d?.reasonBy,
    d?.reason_by,
    d?.closeReason,
    d?.close_reason,
    bot?.reasonBy,
    bot?.reason_by,
  ]
    .filter((x) => x != null && x !== "")
    .map((x) => String(x).toLowerCase());
  return reasons.some(
    (r) =>
      r === "profit_stop" ||
      r === "take_profit" ||
      r === "profitstop" ||
      r.includes("profit_stop") ||
      r.includes("take_profit"),
  );
}

/** Stop-loss close (UI: "Stop Loss Triggered"). Never copy — even if a stale total looks green. */
function isStopLossClose(bot, d) {
  const reasons = [
    d?.reasonBy,
    d?.reason_by,
    d?.closeReason,
    d?.close_reason,
    bot?.reasonBy,
    bot?.reason_by,
  ]
    .filter((x) => x != null && x !== "")
    .map((x) => String(x).toLowerCase());
  return reasons.some(
    (r) =>
      r === "loss_stop" ||
      r === "stop_loss" ||
      r === "lossstop" ||
      r === "stoploss" ||
      r.includes("loss_stop") ||
      r.includes("stop_loss"),
  );
}

/**
 * Decide if the last finished bot was profitable.
 *
 * Rules (in order):
 *   0) Hard veto if the bot closed on stop-loss (loss_stop) — never copy a loser
 *      even when totalRealizedProfit is a stale/account-level positive
 *   1) Hard veto if composed grid+trend or grid+float is <= 0
 *   2) Hard veto if totalRealized/totalProfit is <= 0 AND plausible vs grid
 *      (skip veto when total is out-of-scale / stale, or on TP close)
 *   3) Pass on total > 0 (prefer explicit UI total) or composed > 0
 *   4) Take-profit exit is always a win (exchange only fires TP on profit)
 *   5) Positive gridProfit alone is a win on a closed bot when no loss signal
 *      (TP or manual close — grid trades settled in the green)
 */
function extractProfit(bot, d) {
  const gridHit = firstNamed([
    ["data.gridProfit", d.gridProfit],
    ["data.grid_profit", d.grid_profit],
    ["bot.gridProfit", bot?.gridProfit],
  ]);
  const trendHit = firstNamed([
    ["data.totalTrendProfit", d.totalTrendProfit],
    ["data.trendProfit", d.trendProfit],
    ["data.total_trend_profit", d.total_trend_profit],
    ["data.trend_profit", d.trend_profit],
    ["data.currentTrendProfit", d.currentTrendProfit],
    ["data.trendPnL", d.trendPnL],
    ["data.trend_pnl", d.trend_pnl],
    ["data.trendPnl", d.trendPnl],
    ["data.totalTrendPnl", d.totalTrendPnl],
    ["bot.totalTrendProfit", bot?.totalTrendProfit],
    ["bot.trendProfit", bot?.trendProfit],
    ["bot.trendPnL", bot?.trendPnL],
  ]);
  const floatHit = firstNamed([
    ["data.floatProfit", d.floatProfit],
    ["data.unrealizedProfit", d.unrealizedProfit],
    ["data.totalFloatProfit", d.totalFloatProfit],
    ["bot.floatProfit", bot?.floatProfit],
    ["bot.unrealizedProfit", bot?.unrealizedProfit],
  ]);
  const totalHit = firstNamed([
    ["data.totalProfit", d.totalProfit],
    ["data.total_profit", d.total_profit],
    ["bot.totalProfit", bot?.totalProfit],
    ["data.realizedProfit", d.realizedProfit],
    ["bot.realizedProfit", bot?.realizedProfit],
    ["data.totalRealizedProfit", d.totalRealizedProfit],
    ["data.total_realized_profit", d.total_realized_profit],
  ]);

  const grid = gridHit.n;
  const trend = trendHit.n;
  const floatPnL = floatHit.n;
  const total = totalHit.n;
  const composed =
    grid != null && trend != null ? grid + trend : null;
  const gridPlusFloat =
    grid != null && floatPnL != null ? grid + floatPnL : null;
  const tpClose = isTakeProfitClose(bot, d);
  const slClose = isStopLossClose(bot, d);

  const debug = {
    ...profitishFields(bot, "bot."),
    ...profitishFields(d, "data."),
    reasonBy: d?.reasonBy ?? d?.reason_by ?? bot?.reasonBy ?? null,
    tpClose,
    slClose,
  };

  if (slClose) {
    return {
      profit: 0,
      source: "loss_stop",
      grid,
      trend,
      floatPnL,
      total,
      tpClose,
      slClose,
      veto: [{ source: "loss_stop", n: 0 }],
      debug,
    };
  }

  const veto = [];

  if (composed != null && composed <= 0) {
    veto.push(["composed:grid+trend", composed]);
  }
  if (gridPlusFloat != null && gridPlusFloat <= 0) {
    veto.push(["composed:grid+float", gridPlusFloat]);
  }

  if (total != null && total <= 0) {
    const gridAbs = Math.abs(grid ?? 0);
    const totalAbs = Math.abs(total);
    const plausible =
      !tpClose &&
      (trend != null ||
        floatPnL != null ||
        gridAbs === 0 ||
        totalAbs <= gridAbs * 20 + 0.5);
    if (plausible) {
      veto.push([totalHit.name, total]);
    }
  }

  if (veto.length) {
    return {
      profit: veto[0][1],
      source: veto[0][0],
      grid,
      trend,
      floatPnL,
      total,
      tpClose,
      veto: veto.map(([source, n]) => ({ source, n })),
      debug,
    };
  }

  if (total != null && total > 0) {
    return {
      profit: total,
      source: totalHit.name,
      grid,
      trend,
      floatPnL,
      total,
      tpClose,
      debug,
    };
  }
  if (composed != null && composed > 0) {
    return {
      profit: composed,
      source: "composed:grid+trend",
      grid,
      trend,
      floatPnL,
      total,
      tpClose,
      debug,
    };
  }

  if (tpClose) {
    const tpProfit = grid != null && grid > 0 ? grid : 1;
    return {
      profit: tpProfit,
      source: grid != null && grid > 0 ? "tp-close:gridProfit" : "tp-close",
      grid,
      trend,
      floatPnL,
      total,
      tpClose,
      debug,
    };
  }

  if (grid != null && grid > 0) {
    return {
      profit: grid,
      source: "gridProfit",
      grid,
      trend,
      floatPnL,
      total,
      tpClose,
      debug,
    };
  }

  return {
    profit: null,
    source: null,
    grid,
    trend,
    floatPnL,
    total,
    tpClose,
    reason: "no profitable signal",
    debug,
  };
}

function assertEq(name, got, expected) {
  const sameProfit =
    (expected.profit == null && got.profit == null) ||
    (expected.profit != null &&
      got.profit != null &&
      Math.abs(got.profit - expected.profit) < 1e-9);
  const sameSource = expected.source == null || got.source === expected.source;
  if (!sameProfit || !sameSource) {
    throw new Error(
      `self-test ${name}: expected profit=${expected.profit} source=${expected.source} got profit=${got.profit} source=${got.source}`,
    );
  }
}

function selfTest() {
  const missingRestartStops = resolveRestartStops(null, "");
  if (
    missingRestartStops.profitStop !== "0.0015" ||
    missingRestartStops.lossStop !== "-0.51"
  ) {
    throw new Error(`self-test missing restart-stop defaults failed: ${JSON.stringify(missingRestartStops)}`);
  }
  const copiedRestartStops = resolveRestartStops("0.0042", "-0.37");
  if (copiedRestartStops.profitStop !== "0.0042" || copiedRestartStops.lossStop !== "-0.37") {
    throw new Error(`self-test explicit template stop preservation failed: ${JSON.stringify(copiedRestartStops)}`);
  }
  const partialRestartStops = resolveRestartStops("", "0.44");
  if (partialRestartStops.profitStop !== "0.0015" || partialRestartStops.lossStop !== "-0.44") {
    throw new Error(`self-test partial restart-stop fallback failed: ${JSON.stringify(partialRestartStops)}`);
  }
  assertEq(
    "grid-positive-total-negative",
    extractProfit(
      {},
      { gridProfit: "0.4318644156", totalRealizedProfit: "-2.2622086066621066" },
    ),
    { profit: -2.2622086066621066, source: "data.totalRealizedProfit" },
  );
  assertEq(
    "grid-only-positive-is-enough",
    extractProfit({}, { gridProfit: "0.4318644156" }),
    { profit: 0.4318644156, source: "gridProfit" },
  );
  assertEq(
    "grid-plus-zero-float-uses-grid",
    extractProfit({}, { gridProfit: "0.5", floatProfit: "0" }),
    { profit: 0.5, source: "gridProfit" },
  );
  assertEq(
    "grid-plus-negative-float-vetoes",
    extractProfit({}, { gridProfit: "0.5", floatProfit: "-2.0" }),
    { profit: -1.5, source: "composed:grid+float" },
  );
  assertEq(
    "grid-plus-negative-trend-vetoes",
    extractProfit({}, { gridProfit: "0.5", totalTrendProfit: "-2.0" }),
    { profit: -1.5, source: "composed:grid+trend" },
  );
  assertEq(
    "true-total-positive",
    extractProfit(
      {},
      { gridProfit: "0.8", totalTrendProfit: "0.4", totalProfit: "1.2" },
    ),
    { profit: 1.2, source: "data.totalProfit" },
  );
  assertEq(
    "composed-when-both-legs-positive",
    extractProfit({}, { gridProfit: "0.5", totalTrendProfit: "0.25" }),
    { profit: 0.75, source: "composed:grid+trend" },
  );
  assertEq(
    "zero-total-is-not-profitable",
    extractProfit({}, { gridProfit: "0.5", totalRealizedProfit: "0" }),
    { profit: 0, source: "data.totalRealizedProfit" },
  );
  assertEq(
    "empty-strings-are-missing",
    extractProfit({}, { gridProfit: "", totalRealizedProfit: "" }),
    { profit: null, source: null },
  );
  assertEq(
    "tp-close-positive-grid-despite-stale-totalRealized",
    extractProfit(
      {},
      {
        gridProfit: "0.00879809",
        totalRealizedProfit: "-1.3587",
        reasonBy: "profit_stop",
      },
    ),
    { profit: 0.00879809, source: "tp-close:gridProfit" },
  );
  assertEq(
    "tp-close-with-composed-prefers-composed",
    extractProfit(
      {},
      {
        gridProfit: "0.00879809",
        trendProfit: "-0.00434",
        totalRealizedProfit: "-1.3587",
        reasonBy: "profit_stop",
      },
    ),
    { profit: 0.00445809, source: "composed:grid+trend" },
  );
  assertEq(
    "stale-totalRealized-with-positive-grid-passes",
    extractProfit(
      {},
      { gridProfit: "0.00879809", totalRealizedProfit: "-1.3587" },
    ),
    { profit: 0.00879809, source: "gridProfit" },
  );
  assertEq(
    "tp-close-zero-grid-still-wins",
    extractProfit({}, { gridProfit: "0", reasonBy: "profit_stop" }),
    { profit: 1, source: "tp-close" },
  );
  // Incident 5040f804: template ed509f9a closed on SL; stale totalRealizedProfit
  // was +7.938 (capital actually dropped ~12.8 → 5.96, matching SL -51%).
  assertEq(
    "loss-stop-vetoes-stale-positive-total",
    extractProfit(
      {},
      {
        gridProfit: "0.8866719",
        totalRealizedProfit: "7.938000000000099",
        reasonBy: "loss_stop",
      },
    ),
    { profit: 0, source: "loss_stop" },
  );
  assertEq(
    "loss-stop-vetoes-positive-grid-only",
    extractProfit({}, { gridProfit: "0.5", reasonBy: "stop_loss" }),
    { profit: 0, source: "loss_stop" },
  );

  // Spending precision helpers
  if (roundInvestment("0.14926", "HYPE") !== "0.14") {
    throw new Error(`self-test roundInvestment HYPE: got ${roundInvestment("0.14926", "HYPE")}`);
  }
  if (roundInvestment("12.967", "USDT") !== "12.96") {
    throw new Error(`self-test roundInvestment USDT: got ${roundInvestment("12.967", "USDT")}`);
  }
  if (parseSpendingPrecision("quote_investment not match spending precision: max 2 decimal places") !== 2) {
    throw new Error("self-test parseSpendingPrecision failed");
  }

  // Regression: the live SOL.PERP_BTC run had seven quote decimals and enough
  // BTC for the minimum, but the old two-decimal default reduced the request to 0.
  const btcFreeBalance = "0.000029829662258251153";
  const btcRequested = roundInvestment(btcFreeBalance, "BTC", 8);
  if (btcRequested !== "0.00002982") {
    throw new Error(`self-test BTC high-precision probe: got ${btcRequested}`);
  }
  if (!(Number(btcRequested) >= 0.0000202 && Number(btcRequested) <= Number(btcFreeBalance))) {
    throw new Error("self-test BTC request must meet minimum without exceeding available balance");
  }
  if (roundInvestment(btcFreeBalance, "BTC", 5) !== "0.00002") {
    throw new Error("self-test BTC five-decimal spending precision failed");
  }
  if (roundInvestment("0.00002029", "BTC", 7) !== "0.0000202") {
    throw new Error("self-test BTC flooring must not round investment upward");
  }
  if (roundInvestment("0.0000001", "BTC", 7) !== "0.0000001") {
    throw new Error("self-test BTC smallest quote increment failed");
  }
  if (roundInvestment("0.000029829662258251153", "BTC", 2) !== "0.00") {
    throw new Error("self-test explicit spending-precision cap failed");
  }
  if (roundInvestment("1.2e-7", "BTC", 7) !== "0.0000001") {
    throw new Error("self-test scientific-notation flooring failed");
  }
  if (ceilDecimalString("0.0000202", 5) !== "0.00003") {
    throw new Error("self-test minimum investment ceiling at five decimals failed");
  }
  if (ceilDecimalString("0.0000202", 7) !== "0.0000202") {
    throw new Error("self-test minimum investment ceiling at seven decimals failed");
  }

  // Regression: UI-sized BTC balance exceeds min_investment, while checkParams
  // separately complains that quote_investment has more than five decimals.
  const btcPrecisionOnlyFailure = {
    result: false,
    code: "BOT_INVALID_ARGUMENT",
    message: "quote_investment not match spending precision: max 5 decimal places",
  };
  const btcMinimumRetryFailure = {
    result: false,
    code: "BOT_INVALID_ARGUMENT",
    message: "less than min investment",
    data: { minInvestment: "0.0000202", maxInvestment: "0.1", slippage: "0.0002" },
  };
  const btcUiCandidate = "0.00002982";
  const btcAvailable = "0.000029829662258251153";
  const btcFallback = getPrecisionOnlyCreateFallback(
    btcPrecisionOnlyFailure,
    btcMinimumRetryFailure,
    btcUiCandidate,
    btcAvailable,
    true,
  );
  if (!btcFallback || btcFallback.submittedInvestment !== btcUiCandidate) {
    throw new Error("self-test staged coin-margined precision-only create fallback failed");
  }
  if (getPrecisionOnlyCreateFallback(
    btcPrecisionOnlyFailure, btcMinimumRetryFailure, "0.00002", btcAvailable, true
  ) !== null) {
    throw new Error("self-test must reject original candidate below minimum");
  }
  if (getPrecisionOnlyCreateFallback(
    btcPrecisionOnlyFailure, btcMinimumRetryFailure, btcUiCandidate, "0.00002981", true
  ) !== null) {
    throw new Error("self-test must never create above available quote balance");
  }
  if (getPrecisionOnlyCreateFallback(
    btcPrecisionOnlyFailure, btcMinimumRetryFailure, btcUiCandidate, btcAvailable, false
  ) !== null) {
    throw new Error("self-test precision fallback must be coin-margined only");
  }
  const unrelatedFailure = {
    ...btcPrecisionOnlyFailure,
    message: "grid profit per volume less than 0",
  };
  if (getPrecisionOnlyCreateFallback(
    unrelatedFailure, btcMinimumRetryFailure, btcUiCandidate, btcAvailable, true
  ) !== null) {
    throw new Error("self-test must not bypass non-precision validation failures");
  }
  const missingBounds = { result: false, message: "less than min investment", data: {} };
  if (getPrecisionOnlyCreateFallback(
    btcPrecisionOnlyFailure, missingBounds, btcUiCandidate, btcAvailable, true
  ) !== null) {
    throw new Error("self-test must not try create without exchange min/max bounds");
  }

  // Exchange-provided futures-grid investment bounds and gradual leverage reduction.
  const testBounds = readFuturesGridInvestmentBounds({
    result: true,
    data: { min_investment: "2.50", max_investment: "100.00" },
  });
  if (testBounds.minInvestment !== 2.5 || testBounds.maxInvestment !== 100) {
    throw new Error(`self-test investment bounds: ${JSON.stringify(testBounds)}`);
  }
  if (!exceedsExchangeMaxInvestment("100.01", testBounds.maxInvestment)) {
    throw new Error("self-test max-investment overflow detection failed");
  }
  if (exceedsExchangeMaxInvestment("100.00", testBounds.maxInvestment)) {
    throw new Error("self-test max-investment boundary should be accepted");
  }
  if (stepDownLeverage(20) !== 19 || stepDownLeverage(2) !== 1 || stepDownLeverage(1) !== 1) {
    throw new Error("self-test leverage step-down failed");
  }

  // Pionex can return its maximum inside a FailedWithData/result:false response.
  const failedWithData = {
    result: false,
    data: { min_investment: "2.50", max_investment: "100.00" },
    message: "investment exceeds maximum",
  };
  if (!shouldAttemptLeverageFallback(failedWithData, "100.01")) {
    throw new Error("self-test failed-with-data-max-investment-fallback failed");
  }
  if (shouldAttemptLeverageFallback(failedWithData, "100.00")) {
    throw new Error("self-test failed-with-data max-investment equality boundary failed");
  }
  if (shouldAttemptLeverageFallback({ result: false, data: { min_investment: "2.50" } }, "100.01")) {
    throw new Error("self-test missing max-investment must not trigger leverage fallback");
  }
  const nestedFailedWithData = {
    result: false,
    data: { data: { minInvestment: "2.5", maxInvestment: "100" } },
  };
  if (!shouldAttemptLeverageFallback(nestedFailedWithData, "120")) {
    throw new Error("self-test nested failed-with-data max-investment fallback failed");
  }

  if (!isQuotePrecisionError("top not match quote precision")) {
    throw new Error("self-test isQuotePrecisionError top failed");
  }
  if (!isQuotePrecisionError("bottom not match quote precision")) {
    throw new Error("self-test isQuotePrecisionError bottom failed");
  }
  if (isQuotePrecisionError("quote_investment not match spending precision")) {
    throw new Error("self-test isQuotePrecisionError false positive");
  }
  // Step-down: fewer decimals than input. IEEE toFixed(4.1015, 3) → "4.101" (not 4.102).
  const stepped = formatPrice(4.1015, 3);
  if (stepped !== "4.101" && stepped !== "4.102") {
    throw new Error(`self-test formatPrice step-down: got ${stepped}`);
  }
  if (priceDecimals(stepped) > 3) {
    throw new Error(`self-test formatPrice still too precise: ${stepped}`);
  }
  if (priceDecimals("4.10", "3.34") !== 2) {
    throw new Error(`self-test priceDecimals bot-only: got ${priceDecimals("4.10", "3.34")}`);
  }

  // Geometric recenter: preserve ratio, geo-center on price.
  // Template 144/64 = 2.25, sqrt = 1.5 → around 100 becomes 150 / 66.666...
  const geoR = recenterRange(100, "144", "64", 8, "geometric");
  if (geoR.mode !== "geometric") {
    throw new Error(`self-test geo recenter mode: got ${geoR.mode}`);
  }
  if (geoR.top !== "150") {
    throw new Error(`self-test geo recenter top: got ${geoR.top}`);
  }
  const geoBottom = parseFloat(geoR.bottom);
  if (!(Math.abs(geoBottom - 100 / 1.5) < 1e-8)) {
    throw new Error(`self-test geo recenter bottom: got ${geoR.bottom}`);
  }
  const geoErr = midError(geoR.top, geoR.bottom, 100, "geometric");
  if (!(geoErr != null && geoErr < 1e-6)) {
    throw new Error(`self-test geo midError: got ${geoErr}`);
  }
  // Arithmetic mid of a geo-centered range is NOT the price — must not use it.
  const arithErrOnGeo = midError(geoR.top, geoR.bottom, 100, "arithmetic");
  if (!(arithErrOnGeo != null && arithErrOnGeo > 0.01)) {
    throw new Error(`self-test arith midError on geo range should be large: got ${arithErrOnGeo}`);
  }
  // PEPE incident: 350-grid geometric template must keep ratio, not arithmetic width.
  const pepe = recenterRange(
    0.0000036902,
    "0.0000051758",
    "0.0000032522",
    10,
    "geometric",
  );
  if (pepe.mode !== "geometric") {
    throw new Error(`self-test PEPE recenter mode: got ${pepe.mode}`);
  }
  const pepeRatioOld = 0.0000051758 / 0.0000032522;
  const pepeRatioNew = parseFloat(pepe.top) / parseFloat(pepe.bottom);
  if (Math.abs(pepeRatioNew - pepeRatioOld) / pepeRatioOld > 1e-4) {
    throw new Error(
      `self-test PEPE ratio drift: old=${pepeRatioOld} new=${pepeRatioNew} top=${pepe.top} bottom=${pepe.bottom}`,
    );
  }
  const pepeErr = midError(pepe.top, pepe.bottom, 0.0000036902, "geometric");
  if (!(pepeErr != null && pepeErr < MAX_MID_ERR)) {
    throw new Error(`self-test PEPE geo midError: got ${pepeErr}`);
  }
  // Arithmetic still preserves absolute width.
  const ar = recenterRange(10, "12", "8", 4, "arithmetic");
  if (ar.mode !== "arithmetic-ui" || ar.top !== "12" || ar.bottom !== "8") {
    throw new Error(`self-test arith recenter: mode=${ar.mode} top=${ar.top} bottom=${ar.bottom}`);
  }
  if (copyRow(350) !== 350) {
    throw new Error(`self-test copyRow 350: got ${copyRow(350)}`);
  }
  if (copyRow(175) !== 175) {
    throw new Error(`self-test copyRow 175: got ${copyRow(175)}`);
  }
  if (copyRow("350") !== 350) {
    throw new Error(`self-test copyRow "350": got ${copyRow("350")}`);
  }
  if (copyRow(1) !== 60 || copyRow(null) !== 60) {
    throw new Error("self-test copyRow fallback to 60 failed");
  }
  if (copyRow(999) !== 500) {
    throw new Error(`self-test copyRow cap: got ${copyRow(999)}`);
  }

  console.log("self-test ok");
}

if (process.argv.includes("--self-test")) {
  selfTest();
  process.exit(0);
}

const API_KEY = process.env.PIONEX_API_KEY;
const API_SECRET = process.env.PIONEX_API_SECRET;
if (!API_KEY || !API_SECRET) {
  console.error("Set PIONEX_API_KEY and PIONEX_API_SECRET");
  process.exit(1);
}

async function pionex(method, path, query = "", body = "", signed = true) {
  await waitForGap();
  let url;
  const headers = {};
  if (signed) {
    const { signature, queryString } = await sign(method, path, query, body);
    url = `https://api.pionex.com${path}${queryString}`;
    headers["PIONEX-KEY"] = API_KEY;
    headers["PIONEX-SIGNATURE"] = signature;
  } else {
    url = query ? `https://api.pionex.com${path}?${query}` : `https://api.pionex.com${path}`;
  }
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(url, { method, headers, body: body || undefined });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.response = { data };
    throw err;
  }
  return data;
}

const signedGet = (path, query = "") => pionex("GET", path, query, "", true);
const publicGet = (path, query = "") => pionex("GET", path, query, "", false);
const signedPost = (path, bodyObj) => pionex("POST", path, "", JSON.stringify(bodyObj), true);
function freeQuoteFromBalances(bal, quote) {
  let free = 0;
  const roots = [
    bal?.data?.botAccount?.detail,
    bal?.botAccount?.detail,
    bal?.data?.mainAccount?.detail,
    bal?.mainAccount?.detail,
    bal?.data?.accounts,
  ];
  for (const root of roots) {
    if (!root) continue;
    const blocks = Array.isArray(root) ? root : [root];
    for (const block of blocks) {
      const list = block?.list || block?.balances || (Array.isArray(block) ? block : null);
      if (!list) continue;
      for (const item of list) {
        if (item?.coin === quote || item?.currency === quote) {
          const f = toNum(item.free ?? item.available ?? item.balance);
          if (f != null && f > free) free = f;
        }
      }
    }
  }
  return free;
}

async function resolveCurrentPrice(base, quote, d) {
  const bare = String(base).replace(/\.PERP$/i, "");
  const symbols = [
    `${bare}_${quote}_PERP`,
    `${bare}_${quote}`,
    `${base}_${quote}`,
    `${bare}${quote}`,
  ];
  for (const sym of symbols) {
    try {
      const tick = await publicGet("/api/v1/market/tickers", `symbol=${sym}`);
      const row =
        tick?.data?.tickers?.[0] ||
        tick?.tickers?.[0] ||
        tick?.data?.[0] ||
        tick?.data;
      const px = toNum(row?.close ?? row?.last ?? row?.price ?? row?.c);
      if (px > 0) return { price: px, source: `ticker:${sym}` };
    } catch (_) {}
  }
  const closed = toNum(d.closedPrice ?? d.closePrice ?? d.closed_price);
  if (closed > 0) return { price: closed, source: "bot.closedPrice" };
  const open = toNum(d.openPrice ?? d.open_price ?? d.initPrice);
  if (open > 0) return { price: open, source: "bot.openPrice" };
  return { price: null, source: null };
}

async function loadMarketSpec(base, quote) {
  const bare = String(base).replace(/\.PERP$/i, "");
  const symbol = `${bare}_${quote}_PERP`;
  try {
    const info = await publicGet("/api/v1/common/symbols", `symbols=${symbol}`);
    const row = info?.data?.symbols?.[0];
    if (row) {
      return {
        marketSymbol: row.symbol || symbol,
        quotePrecision: toNum(row.quotePrecision),
        quoteStep: row.quoteStep != null ? String(row.quoteStep) : null,
      };
    }
  } catch (_) {}
  return { marketSymbol: symbol, quotePrecision: null, quoteStep: null };
}

function actorMeta() {
  return {
    githubAccount: process.env.GITHUB_REPOSITORY_OWNER || null,
    githubRepo: process.env.GITHUB_REPOSITORY || null,
  };
}

async function loadFuturesDetail(buOrderId, fallback) {
  if (!buOrderId) return fallback || {};
  try {
    const det = await signedGet(
      "/api/v1/bot/orders/futuresGrid/order",
      `buOrderId=${buOrderId}`,
    );
    return det?.data?.buOrderData || det?.buOrderData || fallback || {};
  } catch (_) {
    return fallback || {};
  }
}

function samePair(a, b) {
  return (
    String(a?.base || "").toUpperCase() === String(b?.base || "").toUpperCase() &&
    String(a?.quote || "").toUpperCase() === String(b?.quote || "").toUpperCase()
  );
}

function isTransientCreateError(raw) {
  const code = String(raw?.code || "").toUpperCase();
  const msg = String(raw?.message || "").toLowerCase();
  return (
    code === "BOT_INTERNAL_ERROR" ||
    msg.includes("internal error") ||
    msg.includes("timeout") ||
    msg.includes("try again")
  );
}

function exchangeReason(...responses) {
  for (const raw of responses) {
    if (!raw || typeof raw !== "object") continue;
    const code = raw.code != null && raw.code !== "" ? String(raw.code) : null;
    const msg = raw.message != null && raw.message !== "" ? String(raw.message) : null;
    if (code && msg) return `${code} — ${msg}`;
    if (code) return code;
    if (msg) return msg;
  }
  return null;
}

async function run() {
  const runningResult = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, pionex);
  const runningAll = runningResult.orders;
  console.log("BOT_ORDERS status=running pages=" + runningResult.pages + " futures_grid=" + runningAll.length + " hasMore=" + runningResult.hasMore);
  if (runningResult.hasMore && runningAll.length === 0) {
    return { message: "Running-bot list is paginated but first page is empty — skip safely" };
  }
  if (runningAll.length) {
    return {
      message: "Already running — skip (restart-only mode)",
      ids: runningAll.map((b) => b.buOrderId),
      pairs: runningAll.map((b) => `${b.base}_${b.quote}`),
    };
  }

  const finishedResult = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, pionex);
  const finished = finishedResult.orders;
  console.log("BOT_ORDERS status=finished pages=" + finishedResult.pages + " futures_grid=" + finished.length + " hasMore=" + finishedResult.hasMore + " newestFirst=" + finishedResult.newestFirst);
  if (finishedResult.hasMore && finishedResult.newestFirst !== true) {
    return { message: "Finished-order list is paginated but newest-first order is unverified — skip safely" };
  }
  if (!finished.length) return { message: "No finished futures-grid bots found (Pionex status=finished)" };

  const lastBot = finished.sort((a, b) => (b.closeTime || 0) - (a.closeTime || 0))[0];
  const { base, quote } = lastBot;

  const twin = runningAll.find((b) => samePair(b, lastBot));
  if (twin) {
    return {
      message: "Running twin for pair — skip",
      pair: `${base}_${quote}`,
      twinId: twin.buOrderId,
    };
  }

  const d = await loadFuturesDetail(lastBot.buOrderId, lastBot.buOrderData || {});

  const extracted = extractProfit(lastBot, d);
  const profit = extracted.profit;
  if (profit == null) {
    return {
      message: "Could not read last bot profit — skip",
      pair: `${base}_${quote}`,
      lastBotId: lastBot.buOrderId,
      profitDebug: extracted,
    };
  }
  if (!(profit > 0)) {
    return {
      message: "Last bot was not profitable — skip restart",
      pair: `${base}_${quote}`,
      lastBotId: lastBot.buOrderId,
      profit,
      profitSource: extracted.source,
      profitDebug: extracted,
    };
  }

  const bal = await signedGet("/api/v1/wallet/balancesFull");
  const freeNum = freeQuoteFromBalances(bal, quote);
  if (!(freeNum > 0)) {
    return { message: "No balance", pair: `${base}_${quote}`, lastProfit: profit };
  }
  if ((quote === "USDT" || quote === "USDC") && freeNum < MIN_QUOTE_INVEST) {
    return {
      message: "Free quote below minimum — skip",
      pair: `${base}_${quote}`,
      free: freeNum,
      min: MIN_QUOTE_INVEST,
      lastProfit: profit,
    };
  }
  const { price: currentPrice, source: priceSource } = await resolveCurrentPrice(base, quote, d);
  if (!(currentPrice > 0)) {
    return {
      message: "Could not resolve current price — skip create (refusing uncentered grid)",
      pair: `${base}_${quote}`,
      lastProfit: profit,
    };
  }

  const market = await loadMarketSpec(base, quote);
  // Probe at high decimal precision, then let checkParams provide the actual
  // quote_investment spending limit. market.quotePrecision applies to grid prices.
  let investmentPrecision = MAX_QUOTE_INVESTMENT_DECIMALS;
  let investment = roundInvestment(freeNum, quote, investmentPrecision);
  const gridType = String(d.grid_type || d.gridType || "geometric").toLowerCase();
  const templateRow = Number(d.row);
  const rowCount = copyRow(d.row);
  // Prefer bot top/bottom (already exchange-validated). currentPrice often
  // carries extra float digits from closedPrice and inflates quote precision.
  let decimals = priceDecimals(d.top, d.bottom);
  if (decimals === 0) decimals = priceDecimals(String(currentPrice));
  if (market.quotePrecision > 0) {
    decimals = decimals > 0
      ? Math.min(decimals, market.quotePrecision)
      : market.quotePrecision;
  }
  const oldTop = String(d.top);
  const oldBottom = String(d.bottom);
  const oldMid = rangeMid(oldTop, oldBottom, gridType);

  const recentered = recenterRange(currentPrice, oldTop, oldBottom, decimals, gridType);
  if (!recentered.ok) {
    return {
      message: "Recenter failed — skip create",
      pair: `${base}_${quote}`,
      currentPrice,
      priceSource,
      ...market,
      oldRange: { top: oldTop, bottom: oldBottom, mid: oldMid, gridType, row: templateRow },
    };
  }

  let top = recentered.top;
  let bottom = recentered.bottom;
  let newMid = rangeMid(top, bottom, gridType);
  let midErr = midError(top, bottom, currentPrice, gridType);
  if (midErr != null && midErr > MAX_MID_ERR) {
    return {
      message: "Recenter mid off price — skip create",
      pair: `${base}_${quote}`,
      currentPrice,
      priceSource,
      ...market,
      newMid,
      midErr,
      range: { top, bottom, gridType, row: rowCount },
    };
  }

  const { profitStop, lossStop } = resolveRestartStops(d.profitStop, d.lossStop);

  const isCoinMargined = quote !== "USDT" && quote !== "USDC";
  const rawTrend = String(d.trend || d.Trend || "no_trend").toLowerCase();
  const trend =
    rawTrend === "long" || rawTrend === "short" || rawTrend === "no_trend"
      ? rawTrend
      : "no_trend";
  let leverage = Math.max(1, Math.floor(Number(d.leverage) || 20));

  const buildCreateBuOrderData = () => {
    const buOrderData = {
      top,
      bottom,
      row: rowCount,
      grid_type: gridType,
      trend,
      leverage,
      quoteInvestment: investment,
      profitStopType: d.profitStopType || "profit_ratio",
      profitStop,
      profitStopDelay: Number(d.profitStopDelay) || 0,
      lossStopType: d.lossStopType || "profit_ratio",
      lossStop,
      lossStopDelay: Number(d.lossStopDelay) || 0,
    };
    if (isCoinMargined) {
      buOrderData.extraMargin = "0";
      buOrderData.investmentFrom = "USER";
      buOrderData.investCoin = quote;
      buOrderData.cateType = "FUTURE_GRID_COIN_MARGINED";
    }
    return buOrderData;
  };

  const buildCheckBuOrderData = () => {
    const buOrderData = {
      top,
      bottom,
      row: rowCount,
      grid_type: gridType,
      trend,
      leverage,
      quote_investment: investment,
      extra_margin: false,
    };
    if (isCoinMargined) {
      buOrderData.invest_coin = quote;
      buOrderData.investment_from = "USER";
      buOrderData.cate_type = "FUTURE_GRID_COIN_MARGINED";
    }
    return buOrderData;
  };

  let checkRaw = null;
  let lastCheckBody = null;
  let precisionOnlyCreateFallback = null;
  try {
    lastCheckBody = { base, quote, buOrderData: buildCheckBuOrderData() };
    checkRaw = await signedPost("/api/v1/bot/orders/futuresGrid/checkParams", lastCheckBody);
  } catch (e) {
    checkRaw = e.response?.data || { message: e.message, result: false };
  }

  let requestedInvestment = toNum(investment);
  const initialInvestmentBounds = readFuturesGridInvestmentBounds(checkRaw);
  const leverageFallback = {
    applied: false,
    templateLeverage: leverage,
    selectedLeverage: leverage,
    availableCapital: freeNum,
    requestedInvestment: investment,
    maxInvestment: initialInvestmentBounds.maxInvestment,
    steps: [],
  };

  // A successful checkParams response must expose max_investment. Do not send a
  // create request when the exchange's applicable capital ceiling is unknown.
  if (!checkRaw || typeof checkRaw.result !== "boolean") {
    return {
      message: "checkParams returned no validation status — skip create",
      pair: `${base}_${quote}`,
      lastProfit: profit,
      investment,
      leverage,
      leverageFallback,
      checkBody: lastCheckBody,
      checkResult: checkRaw,
    };
  }

  if (requestedInvestment == null) {
    return {
      message: "Invalid requested investment — skip create",
      pair: `${base}_${quote}`,
      investment,
      leverage,
      leverageFallback,
      checkBody: lastCheckBody,
      checkResult: checkRaw,
    };
  }

  // A successful checkParams response must expose max_investment. FailedWithData
  // responses may also expose the cap; those bounds must still drive leverage
  // reduction instead of being discarded by the result:false status.
  if (checkRaw.result === true && initialInvestmentBounds.maxInvestment == null) {
    return {
      message: "checkParams did not return max_investment — skip create",
      pair: `${base}_${quote}`,
      availableCapital: freeNum,
      investment,
      leverage,
      leverageFallback,
      lastProfit: profit,
      checkBody: lastCheckBody,
      checkResult: checkRaw,
    };
  }

  if (shouldAttemptLeverageFallback(checkRaw, requestedInvestment)) {
    let bounds = initialInvestmentBounds;

    // Keep the full investment and every other grid parameter fixed. Reduce
    // leverage one integer level at a time, rechecking after each step. This
    // also handles Pionex FailedWithData responses (result:false) when they
    // include an authoritative max_investment that the request exceeds.
    while (
      shouldAttemptLeverageFallback(checkRaw, requestedInvestment) &&
      leverage > MIN_FUTURES_GRID_LEVERAGE
    ) {
      const previousLeverage = leverage;
      const previousMaxInvestment = bounds.maxInvestment;
      leverage = stepDownLeverage(leverage);
      if (leverage === previousLeverage) break;

      try {
        lastCheckBody = { base, quote, buOrderData: buildCheckBuOrderData() };
        checkRaw = await signedPost(
          "/api/v1/bot/orders/futuresGrid/checkParams",
          lastCheckBody,
        );
      } catch (e) {
        checkRaw = e.response?.data || { message: e.message, result: false };
      }

      if (!checkRaw || typeof checkRaw.result !== "boolean") {
        return {
          message: "checkParams returned no validation status after leverage adjustment — skip create",
          pair: `${base}_${quote}`,
          availableCapital: freeNum,
          investment,
          leverage,
          leverageFallback,
          lastProfit: profit,
          checkBody: lastCheckBody,
          checkResult: checkRaw,
        };
      }

      const nextBounds = readFuturesGridInvestmentBounds(checkRaw);
      const step = {
        fromLeverage: previousLeverage,
        toLeverage: leverage,
        requestedInvestment: investment,
        maxInvestmentBefore: previousMaxInvestment,
        maxInvestmentAfter: nextBounds.maxInvestment,
        validationResult: checkRaw.result,
        validationMessage: checkRaw.message || null,
      };
      leverageFallback.applied = true;
      leverageFallback.selectedLeverage = leverage;
      leverageFallback.maxInvestment = nextBounds.maxInvestment;
      leverageFallback.steps.push(step);
      console.log(JSON.stringify({ leverageFallbackStep: step }));

      if (nextBounds.maxInvestment == null) {
        return {
          message: "checkParams did not return max_investment after leverage adjustment — skip create",
          pair: `${base}_${quote}`,
          availableCapital: freeNum,
          investment,
          leverage,
          leverageFallback,
          lastProfit: profit,
          checkBody: lastCheckBody,
          checkResult: checkRaw,
        };
      }
      bounds = nextBounds;
    }

    leverageFallback.selectedLeverage = leverage;
    leverageFallback.maxInvestment = bounds.maxInvestment;
    if (shouldAttemptLeverageFallback(checkRaw, requestedInvestment)) {
      return {
        message: "Available capital exceeds Pionex max_investment at 1x leverage — skip create",
        pair: `${base}_${quote}`,
        availableCapital: freeNum,
        investment,
        maxInvestment: bounds.maxInvestment,
        leverage,
        leverageFallback,
        lastProfit: profit,
        newRange: { top, bottom, mid: newMid, gridType, row: rowCount },
        templateRow,
        checkBody: lastCheckBody,
        checkResult: checkRaw,
      };
    }
  }

  if (checkRaw && checkRaw.result === false) {
    const msg = String(checkRaw.message || "");
    const minInv = toNum(checkRaw.data?.min_investment ?? checkRaw.data?.minInvestment);
    if (minInv != null && minInv > freeNum) {
      const reason = exchangeReason(checkRaw);
      return {
        message: reason
          ? `Below exchange min investment — skip (${reason})`
          : "Below exchange min investment — skip",
        pair: `${base}_${quote}`,
        free: freeNum,
        minInvestment: minInv,
        lastProfit: profit,
        leverageFallback,
        checkBody: lastCheckBody,
        checkResult: checkRaw,
      };
    }
    // Spending precision — re-round and retry once
    const spendDp = parseSpendingPrecision(msg);
    if (spendDp != null) {
      const precisionRejectedInvestment = investment;
      const precisionFailure = checkRaw;
      const initialBounds = readFuturesGridInvestmentBounds(precisionFailure);
      console.log(JSON.stringify({
        quoteInvestmentPrecisionProbe: {
          pair: `${base}_${quote}`,
          isCoinMargined,
          originalInvestment: precisionRejectedInvestment,
          availableCapital: freeNum,
          validatorMessage: msg,
          validatorMaxDecimals: spendDp,
          returnedMinInvestment: initialBounds.minInvestment,
          returnedMaxInvestment: initialBounds.maxInvestment,
        },
      }));

      investmentPrecision = Math.min(investmentPrecision, spendDp);
      investment = roundInvestment(freeNum, quote, investmentPrecision);
      requestedInvestment = toNum(investment);
      leverageFallback.requestedInvestment = investment;
      leverageFallback.investmentPrecision = investmentPrecision;

      try {
        lastCheckBody = { base, quote, buOrderData: buildCheckBuOrderData() };
        checkRaw = await signedPost("/api/v1/bot/orders/futuresGrid/checkParams", lastCheckBody);
      } catch (_) {}

      precisionOnlyCreateFallback = getPrecisionOnlyCreateFallback(
        precisionFailure,
        checkRaw,
        precisionRejectedInvestment,
        freeNum,
        isCoinMargined,
      );

      if (precisionOnlyCreateFallback) {
        // The validator's permitted decimal count rounded this balance down
        // below min_investment. The original amount is still inside the live
        // balance and the exchange-returned min/max, so let create validate it.
        investment = precisionRejectedInvestment;
        requestedInvestment = toNum(investment);
        leverageFallback.requestedInvestment = investment;
        leverageFallback.precisionFallbackCheckParamsMaxDecimals = spendDp;
        console.log(JSON.stringify({
          precisionOnlyCreateFallback,
          action: "attempt_create_with_original_quote_investment",
        }));
      }
    }
    // Quote price precision (top/bottom) — step down decimals and re-center
    // until the exchange accepts (future-proof for any pair/tick size).
    if (checkRaw && checkRaw.result === false && isQuotePrecisionError(String(checkRaw.message || ""))) {
      for (let dp = Math.max(0, decimals - 1); dp >= 0; dp--) {
        const again = recenterRange(currentPrice, oldTop, oldBottom, dp, gridType);
        if (!again.ok) continue;
        top = again.top;
        bottom = again.bottom;
        decimals = dp;
        newMid = rangeMid(top, bottom, gridType);
        midErr = midError(top, bottom, currentPrice, gridType);
        try {
          lastCheckBody = { base, quote, buOrderData: buildCheckBuOrderData() };
          checkRaw = await signedPost("/api/v1/bot/orders/futuresGrid/checkParams", lastCheckBody);
        } catch (_) {}
        if (checkRaw && checkRaw.result !== false) break;
        if (!isQuotePrecisionError(String(checkRaw?.message || ""))) break;
      }
    }
    if (checkRaw && checkRaw.result === false && !precisionOnlyCreateFallback) {
      const reason = exchangeReason(checkRaw);
      const minInvestmentRaw =
        checkRaw.data?.min_investment ?? checkRaw.data?.minInvestment;
      const minInvestment = toNum(minInvestmentRaw);
      if (
        /less than min investment/i.test(String(checkRaw.message || "")) &&
        minInvestment != null &&
        minInvestment <= freeNum &&
        toNum(investment) < minInvestment
      ) {
        const minimumAtSpendingPrecision = ceilDecimalString(
          minInvestmentRaw,
          investmentPrecision,
        );
        const minimumAtSpendingPrecisionNum = toNum(minimumAtSpendingPrecision);
        if (
          minimumAtSpendingPrecisionNum != null &&
          minimumAtSpendingPrecisionNum > freeNum
        ) {
          return {
            message: "No valid quote investment fits the available balance at Pionex spending precision — skip create",
            pair: `${base}_${quote}`,
            lastProfit: profit,
            currentPrice,
            priceSource,
            ...market,
            availableCapital: freeNum,
            requestedInvestment: investment,
            investmentPrecision,
            minInvestment,
            minimumAtSpendingPrecision,
            additionalCapitalRequired: minimumAtSpendingPrecisionNum - freeNum,
            newRange: { top, bottom, mid: newMid, gridType, row: rowCount },
            templateRow,
            isCoinMargined,
            leverage,
            leverageFallback,
            checkBody: lastCheckBody,
            checkResult: checkRaw,
          };
        }
      }
      return {
        message: reason
          ? `checkParams failed — skip create (${reason})`
          : "checkParams failed — skip create",
        pair: `${base}_${quote}`,
        lastProfit: profit,
        currentPrice,
        priceSource,
        ...market,
        newRange: { top, bottom, mid: newMid, gridType, row: rowCount },
        templateRow,
        investment,
        investmentPrecision,
        isCoinMargined,
        leverage,
        leverageFallback,
        checkBody: lastCheckBody,
        checkResult: checkRaw,
      };
    }
  }

  const createBody = { base, quote, note: BOT_NOTE, buOrderData: buildCreateBuOrderData() };
  let raw = null;
  for (let attempt = 1; attempt <= CREATE_RETRIES; attempt++) {
    raw = await signedPost("/api/v1/bot/orders/futuresGrid/create", createBody);
    const orderTry = raw?.data || raw;
    const okTry = Boolean(orderTry?.buOrderId) && raw?.result !== false;
    if (okTry) break;
    if (attempt < CREATE_RETRIES && isTransientCreateError(raw)) {
      await sleep(CREATE_RETRY_MS * attempt);
      continue;
    }
    break;
  }

  const order = raw?.data || raw || {};
  const ok = Boolean(order.buOrderId) && raw?.result !== false;
  const createdTop = order?.buOrderData?.top || top;
  const createdBottom = order?.buOrderData?.bottom || bottom;
  const failReason = ok ? null : exchangeReason(raw, checkRaw);
  return {
    message: ok
      ? precisionOnlyCreateFallback
        ? "BOT CREATED (precision-only checkParams mismatch; create accepted original quote amount)"
        : "BOT CREATED (last bot was profitable, range recentered)"
      : failReason
        ? `CREATE FAILED: ${failReason}`
        : "CREATE FAILED",
    pair: `${base}_${quote}`,
    lastBotId: lastBot.buOrderId,
    lastProfit: profit,
    profitSource: extracted.source,
    profitDebug: extracted,
    recentered: true,
    recenterMode: recentered.mode,
    currentPrice,
    priceSource,
    ...market,
    oldRange: { top: oldTop, bottom: oldBottom, mid: oldMid, gridType, row: templateRow },
    newRange: { top, bottom, mid: newMid, gridType, row: rowCount, priceDecimals: decimals },
    templateRow,
    createdRange: {
      top: createdTop,
      bottom: createdBottom,
      mid: rangeMid(createdTop, createdBottom, gridType),
    },
    midErrorPct: midErr != null ? midErr * 100 : null,
    investment,
    investmentPrecision,
    freeBefore: freeNum,
    leverage,
    leverageFallback,
    precisionOnlyCreateFallback,
    maxInvestment: readFuturesGridInvestmentBounds(checkRaw).maxInvestment,
    tp: profitStop,
    sl: lossStop,
    note: BOT_NOTE,
    buOrderId: order.buOrderId || null,
    status: order.status || null,
    checkResult: checkRaw,
    createResult: raw,
  };
}

run()
  .then((result) => {
    const out = { ...actorMeta(), ...result };
    console.log(JSON.stringify(out, null, 2));
    if (
      out.message === "CREATE FAILED" ||
      String(out.message || "").startsWith("CREATE FAILED") ||
      out.message === "Error"
    ) {
      process.exit(1);
    }
  })
  .catch((e) => {
    console.error(
      JSON.stringify(
        {
          ...actorMeta(),
          message: "Error",
          status: e.status || null,
          error: e.response?.data || e.message,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  });
