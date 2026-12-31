import { BOT_ORDER_STATUS, fetchBotOrders } from "./pionex-bot-orders.mjs";
import { pionexFetch } from "./pionex-account-enabled.mjs";
import { decideProfitability, evaluateSettlement } from "./settlement-accounting.mjs";
import { resolveInvestmentLimit } from "./investment-cap.mjs";
import { futuresGridPairBotLimit, planFuturesGridCloneBatch } from "./clone-batch-planner.mjs";
import { inspectRecentLiveRunFailures } from "./github-run-safety.mjs";

// Pionex futures-grid restarter — GitHub Actions / Node 22
//
// Restart-only (no live adjust):
//   1) any running bot → skip
//   2) restart when either:
//        - a take-profit close is confirmed and no stop-loss/liquidation
//          evidence exists (ROI does not override this close classification), OR
//        - a non-TP close has a positive, complete settlement return compared
//          with invested capital; reconciled net PnL is fallback evidence only.
//      Stop-loss / liquidation are hard vetoes. Grid Profit and realized-only
//      fields alone are insufficient for non-TP closes.
//   3) split available capital into same-parameter clones when the pair allows
//      multiple running Futures Grid bots. Plan the entire batch before creating
//      any bot so every clone uses one common leverage and strategy configuration.
//   4) use the accurately published pair clone limit, or a conservative 20-clone
//      fallback when no reliable limit is known. Once that capacity is exhausted,
//      activate a 10% reserve from available capital and keep it at every lower
//      leverage probe. Select the final common leverage before the first create.
//   5) recenter on live price, copying the template's grid type:
//        geometric → preserve top/bottom ratio (same % per grid)
//        arithmetic → preserve absolute width, UI-symmetric
//   6) copy the template's grid geometry / TP / SL / trend unchanged.
//      Preserve template leverage while the planned clone count fits. If clone
//      capacity is exhausted, reserve 10% of available capital and re-plan at each
//      lower leverage. Never modify a running bot's leverage; the public
//      adjustParams API does not expose that setting.
const FALLBACK_TP = "0.0015"; // +0.15% in Pionex ratio format
const FALLBACK_SL = "-0.51"; // -51% in Pionex ratio format
const MIN_GAP_MS = 220;
const BOT_NOTE = "API: pionex-grid-restarter (GitHub Actions)";
const MAX_MID_ERR = 0.02; // 2% - altcoin volatility + formatPrice rounding on dense geometric grids
const MIN_QUOTE_INVEST = 1; // skip create if free quote below this (USDT/USDC)
const MIN_FUTURES_GRID_LEVERAGE = 1;
const INVESTMENT_SAFETY_BUFFER_BPS = 1000; // Mandatory 10% of available capital after clone-capacity exhaustion.
const UNKNOWN_PAIR_CLONE_LIMIT = 20; // Conservative fallback when no accurate pair limit is available.
const MAX_ONE_X_CAP_ADJUSTMENTS = 3; // Fail closed if repeated exchange validations do not converge.
const API_REQUEST_TIMEOUT_MS = 20_000;
// Bound leverage-probe work even if a stale or malformed template reports an
// absurd leverage value. The exchange remains the authority for actual limits.
const MAX_LEVERAGE_FALLBACK_STEPS = 250;
const VALID_STOP_TYPES = new Set(["price", "profit_amount", "profit_ratio", "price_limit"]);
const MAX_INVESTMENT_EPSILON = 1e-12; // Do not hide one small-quote increment (e.g. 0.00000001 BTC).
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

/** Recognize quote-investment spending precision errors without confusing price precision. */
function isSpendingPrecisionError(msg) {
  const text = String(msg || "");
  return /spending\s+precision/i.test(text) ||
    /quote_investment.{0,80}precision|precision.{0,80}quote_investment/i.test(text);
}

/**
 * Use the exchange-recommended minimum investment's displayed decimal scale
 * only as a fallback when its validator reports a spending-precision error
 * but omits the explicit "max N decimals" value.
 */
function decimalPlacesFromExchangeAmount(value, maxDecimals = MAX_QUOTE_INVESTMENT_DECIMALS) {
  const text = String(value ?? "").trim();
  const match = text.match(/^\+?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i);
  if (!match) return null;
  const fraction = match[2] ?? match[3] ?? "";
  const exponent = Number(match[4] || 0);
  if (!Number.isSafeInteger(exponent)) return null;
  const places = Math.max(0, fraction.length - exponent);
  return Number.isInteger(places) && places <= maxDecimals ? places : null;
}

/**
 * Intentionally disabled: an investment rejected by checkParams for spending
 * precision must never be submitted unchanged to the create endpoint.
 */
function getPrecisionOnlyCreateFallback() {
  return null;
}

/** True when checkParams rejects top/bottom decimal places for the symbol. *//** True when checkParams rejects top/bottom decimal places for the symbol. */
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

/** Multiply a plain positive decimal string by an integer without float drift. */
function multiplyDecimalStringByInteger(value, multiplier, minimumDecimals = 0) {
  const match = String(value ?? "").trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!match || !Number.isSafeInteger(multiplier) || multiplier < 0) return null;
  const fraction = match[2] || "";
  const decimals = Math.max(minimumDecimals, fraction.length);
  const units = BigInt(match[1] + fraction.padEnd(decimals, "0")) * BigInt(multiplier);
  const scale = 10n ** BigInt(decimals);
  if (decimals === 0) return String(units);
  return `${units / scale}.${(units % scale).toString().padStart(decimals, "0")}`;
}

/**
 * Resolve each trigger as an inseparable value + type pair.
 *
 * A missing template value always uses the fallback ratio type too. A stale
 * template type such as "price" must never be attached to a ratio fallback.
 * A present template value is copied only when its explicit type is valid;
 * otherwise creation is blocked instead of guessing its unit.
 */
function resolveRestartStops(
  templateProfitStop,
  templateLossStop,
  templateProfitStopType,
  templateLossStopType,
  templateProfitStopLimitPrice,
  templateLossStopLimitPrice,
) {
  const hasValue = (value) => value != null && String(value).trim() !== "";

  function resolveOne(label, value, type, fallback, isLoss, limitPrice) {
    if (!hasValue(value)) {
      return {
        value: fallback,
        type: "profit_ratio",
        source: "fallback",
        limitPrice: null,
        valid: true,
      };
    }

    const normalizedType = String(type ?? "").trim().toLowerCase();
    if (!VALID_STOP_TYPES.has(normalizedType)) {
      return {
        value: String(value),
        type: normalizedType || null,
        source: "template",
        limitPrice: limitPrice == null || limitPrice === "" ? null : String(limitPrice),
        valid: false,
        error: `${label} has a value but no supported explicit stop type`,
      };
    }

    const numericValue = toNum(value);
    if (numericValue == null || numericValue === 0) {
      return {
        value: String(value),
        type: normalizedType,
        source: "template",
        limitPrice: limitPrice == null || limitPrice === "" ? null : String(limitPrice),
        valid: false,
        error: `${label} value is not a valid non-zero decimal`,
      };
    }

    if (
      (normalizedType === "price" || normalizedType === "price_limit") &&
      numericValue <= 0
    ) {
      return {
        value: String(value),
        type: normalizedType,
        source: "template",
        limitPrice: limitPrice == null || limitPrice === "" ? null : String(limitPrice),
        valid: false,
        error: `${label} price must be positive`,
      };
    }

    if (
      !isLoss &&
      (normalizedType === "profit_ratio" || normalizedType === "profit_amount") &&
      numericValue < 0
    ) {
      return {
        value: String(value),
        type: normalizedType,
        source: "template",
        limitPrice: limitPrice == null || limitPrice === "" ? null : String(limitPrice),
        valid: false,
        error: `${label} profit threshold must be positive`,
      };
    }

    let normalizedValue = String(value);
    if (
      isLoss &&
      (normalizedType === "profit_ratio" || normalizedType === "profit_amount") &&
      numericValue > 0
    ) {
      normalizedValue = String(-Math.abs(numericValue));
    }

    let normalizedLimitPrice = null;
    if (normalizedType === "price_limit") {
      const limit = toNum(limitPrice);
      if (limit == null || limit <= 0) {
        return {
          value: normalizedValue,
          type: normalizedType,
          source: "template",
          limitPrice: limitPrice == null || limitPrice === "" ? null : String(limitPrice),
          valid: false,
          error: `${label} uses price_limit but has no valid limit price`,
        };
      }
      normalizedLimitPrice = String(limitPrice);
    }

    return {
      value: normalizedValue,
      type: normalizedType,
      source: "template",
      limitPrice: normalizedLimitPrice,
      valid: true,
    };
  }

  const profit = resolveOne(
    "take-profit",
    templateProfitStop,
    templateProfitStopType,
    FALLBACK_TP,
    false,
    templateProfitStopLimitPrice,
  );
  const loss = resolveOne(
    "stop-loss",
    templateLossStop,
    templateLossStopType,
    FALLBACK_SL,
    true,
    templateLossStopLimitPrice,
  );
  const errors = [profit.error, loss.error].filter(Boolean);

  return {
    valid: profit.valid && loss.valid,
    errors,
    profitStop: profit.value,
    profitStopType: profit.type,
    profitStopSource: profit.source,
    profitStopLimitPrice: profit.limitPrice,
    lossStop: loss.value,
    lossStopType: loss.type,
    lossStopSource: loss.source,
    lossStopLimitPrice: loss.limitPrice,
  };
}

/** Read the exchange's min/max trading-capital bounds from checkParams. */
function readFuturesGridInvestmentBounds(checkRaw) {
  const data =
    checkRaw?.data?.data && typeof checkRaw.data.data === "object"
      ? checkRaw.data.data
      : checkRaw?.data;
  const minInvestmentRaw = data?.min_investment ?? data?.minInvestment;
  const maxInvestmentRaw = data?.max_investment ?? data?.maxInvestment;
  return {
    minInvestment: toNum(minInvestmentRaw),
    maxInvestment: toNum(maxInvestmentRaw),
    minInvestmentExact: minInvestmentRaw == null ? null : String(minInvestmentRaw),
    maxInvestmentExact: maxInvestmentRaw == null ? null : String(maxInvestmentRaw),
  };
}

/**
 * Read the investment bounds deliberately returned for the Pionex UI range.
 * The caller must send quote_investment="0" with extra_margin=false. In that
 * mode, max_investment is the maximum trading capital shown to the user;
 * estimate_investment is not an allowed-cap field and is never substituted.
 */
function readUiDisplayedInvestmentBounds(rangeRaw) {
  const bounds = readFuturesGridInvestmentBounds(rangeRaw);
  const message = String(rangeRaw?.message || "");
  const valid =
    rangeRaw?.result === false &&
    /less than min investment/i.test(message) &&
    bounds.minInvestment != null &&
    bounds.maxInvestment != null &&
    bounds.minInvestment > 0 &&
    bounds.maxInvestment >= bounds.minInvestment;
  return { ...bounds, valid, message };
}

/** Build the same exact checkParams configuration used by the UI range query. */
function buildUiInvestmentRangeProbeData(checkOrderData) {
  return {
    ...checkOrderData,
    quote_investment: "0",
    extra_margin: false,
  };
}

/** Compare the full requested amount only against the verified UI maximum. */
function shouldAttemptLeverageFallback(rangeRaw, requestedInvestment) {
  const { valid, maxInvestment } = readUiDisplayedInvestmentBounds(rangeRaw);
  return valid &&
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
    if (n != null) return { name, n, raw: v };
  }
  return { name: null, n: null, raw: null };
}

/** Find known PnL fields across response envelopes and nested buOrderData. */
function firstNamedDeep(roots, aliases) {
  const wanted = new Set(aliases.map((key) => String(key).toLowerCase()));
  for (const [prefix, root] of roots) {
    if (!root || typeof root !== "object") continue;
    const queue = [{ value: root, path: prefix, depth: 0 }];
    const seen = new Set();
    let visited = 0;
    for (let i = 0; i < queue.length && visited < 3000; i++) {
      const current = queue[i];
      if (!current.value || typeof current.value !== "object" || seen.has(current.value)) continue;
      seen.add(current.value);
      visited++;
      for (const [key, value] of Object.entries(current.value)) {
        const path = current.path ? current.path + "." + key : key;
        if (wanted.has(String(key).toLowerCase())) {
          const n = toNum(value);
          if (n != null) return { name: path, n, raw: value };
        }
        if (value && typeof value === "object" && current.depth < 6) {
          queue.push({ value, path, depth: current.depth + 1 });
        }
      }
    }
  }
  return { name: null, n: null, raw: null };
}

/** Find a non-empty text/status field in nested response objects. */
function firstTextNamedDeep(roots, aliases) {
  const wanted = new Set(aliases.map((key) => String(key).toLowerCase()));
  for (const [prefix, root] of roots) {
    if (!root || typeof root !== "object") continue;
    const queue = [{ value: root, path: prefix, depth: 0 }];
    const seen = new Set();
    let visited = 0;
    for (let i = 0; i < queue.length && visited < 3000; i++) {
      const current = queue[i];
      if (!current.value || typeof current.value !== "object" || seen.has(current.value)) continue;
      seen.add(current.value);
      visited++;
      for (const [key, value] of Object.entries(current.value)) {
        const path = current.path ? current.path + "." + key : key;
        if (wanted.has(String(key).toLowerCase()) && value != null && String(value).trim() !== "") {
          return { name: path, raw: value };
        }
        if (value && typeof value === "object" && current.depth < 6) {
          queue.push({ value, path, depth: current.depth + 1 });
        }
      }
    }
  }
  return { name: null, raw: null };
}

/** Find explicit true flags in nested API response objects. */
function firstTrueNamedDeep(roots, aliases) {
  const wanted = new Set(aliases.map((key) => String(key).toLowerCase()));
  for (const [prefix, root] of roots) {
    if (!root || typeof root !== "object") continue;
    const queue = [{ value: root, path: prefix, depth: 0 }];
    const seen = new Set();
    let visited = 0;
    for (let i = 0; i < queue.length && visited < 3000; i++) {
      const current = queue[i];
      if (!current.value || typeof current.value !== "object" || seen.has(current.value)) continue;
      seen.add(current.value);
      visited++;
      for (const [key, value] of Object.entries(current.value)) {
        const path = current.path ? current.path + "." + key : key;
        if (
          wanted.has(String(key).toLowerCase()) &&
          (value === true || value === 1 || String(value).toLowerCase() === "true" || String(value) === "1")
        ) {
          return { name: path, raw: value };
        }
        if (value && typeof value === "object" && current.depth < 6) {
          queue.push({ value, path, depth: current.depth + 1 });
        }
      }
    }
  }
  return { name: null, raw: null };
}

/** Half-unit represented by a decimal string's final displayed digit. */
function decimalHalfUnit(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw || toNum(raw) === 0) return 0;
  const match = raw.match(/^[+-]?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i);
  if (!match) return 0;
  const decimals = (match[2] ?? match[3] ?? "").length;
  const exponent = Number(match[4] || 0);
  const halfUnit = 0.5 * (10 ** (exponent - decimals));
  return Number.isFinite(halfUnit) ? halfUnit : 0;
}

/** Check a rounded total against the combined half-unit precision envelope. */
function pnlReconciles(reported, components) {
  if (!reported || !Array.isArray(components) || !components.length) return false;
  const expected = components.reduce((sum, hit) => sum + hit.n, 0);
  const tolerance =
    decimalHalfUnit(reported.raw) +
    components.reduce((sum, hit) => sum + decimalHalfUnit(hit.raw), 0) +
    1e-15;
  return Math.abs(reported.n - expected) <= Math.max(tolerance, 1e-12);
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

/** Copy an explicitly reported integer row count; never invent a strategy default. */
function copyRow(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < ROW_MIN) return null;
  return Math.min(ROW_MAX, n);
}

/**
 * Resolve every strategy-defining template parameter explicitly. Missing or
 * unknown settings must not silently become 60 rows, 20x, no_trend, or
 * geometric mode: that would create a different strategy from the template.
 */
function resolveTemplateSettings(detail) {
  const gridType = String(detail?.grid_type ?? detail?.gridType ?? "").trim().toLowerCase();
  const trend = String(detail?.trend ?? detail?.Trend ?? "").trim().toLowerCase();
  const rowCount = copyRow(detail?.row);
  const templateLeverage = Number(detail?.leverage);
  const errors = [];

  if (gridType !== "geometric" && gridType !== "arithmetic") {
    errors.push("grid type is missing or unsupported");
  }
  if (!["long", "short", "no_trend"].includes(trend)) {
    errors.push("trend is missing or unsupported");
  }
  if (rowCount == null) {
    errors.push("row count is missing or invalid");
  }
  if (!Number.isSafeInteger(templateLeverage) ||
      templateLeverage < MIN_FUTURES_GRID_LEVERAGE ||
      templateLeverage > MAX_LEVERAGE_FALLBACK_STEPS) {
    errors.push("template leverage is missing, invalid, or exceeds the bounded fallback-probe limit");
  }

  return {
    valid: errors.length === 0,
    errors,
    gridType,
    trend,
    rowCount,
    templateLeverage,
  };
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

/** Hard-loss close: stop-loss or forced liquidation. Never copy, even if a stale total looks green. */
function isStopLossClose(bot, d) {
  const riskStatus = firstTextNamedDeep(
    [["data", d], ["bot", bot]],
    ["riskStatus", "risk_status"],
  );
  if (String(riskStatus.raw || "").toUpperCase() === "LIQUIDATION") return true;
  const liquidationTriggered = firstTrueNamedDeep(
    [["data", d], ["bot", bot]],
    ["liquidationTriggered", "liquidation_triggered"],
  );
  if (liquidationTriggered.name) return true;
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
      r === "force_liquidation" ||
      r === "liquidation" ||
      r.includes("loss_stop") ||
      r.includes("stop_loss") ||
      r.includes("force_liquidation") ||
      r.includes("liquidation"),
  );
}

/**
 * Decide profitability using the Pionex UI accounting identity:
 *   totalProfit = gridProfit + currentTrendPnL
 *   currentTrendPnL = totalTrendPnL + signed fundingFee
 *
 * Prefer explicit totalProfit, but reconcile it against available components
 * for non-take-profit closes. A confirmed take-profit close passes regardless
 * of reported ROI or PnL completeness, unless stop-loss/liquidation evidence
 * is also present. Stop-loss and forced liquidation are hard vetoes.
 * Grid Profit and realized-only fields never authorize non-TP restarts alone.
 */
function extractProfit(bot, d) {
  const roots = [["data", d], ["bot", bot]];
  const gridHit = firstNamedDeep(roots, ["gridProfit", "grid_profit"]);
  const currentTrendHit = firstNamedDeep(roots, [
    "currentTrendPnL", "currentTrendPnl", "currentTrendProfit",
    "trendPnL", "trendPnl", "trend_pnl", "trendProfit", "trend_profit",
  ]);
  const totalTrendHit = firstNamedDeep(roots, [
    "totalTrendPnL", "totalTrendPnl", "total_trend_pnl",
    "totalTrendProfit", "total_trend_profit",
  ]);
  const fundingHit = firstNamedDeep(roots, [
    "fundingFee", "funding_fee", "fundingFeePayment", "funding_fee_payment",
    "totalFundingFee", "total_funding_fee",
  ]);
  const floatHit = firstNamedDeep(roots, [
    "floatProfit", "floatingProfit", "floatPnL", "floatPnl",
    "unrealizedProfit", "unrealizedPnL", "unrealizedPnl",
    "totalFloatProfit", "total_float_profit",
  ]);
  const totalProfitHit = firstNamedDeep(roots, ["totalProfit", "total_profit"]);
  // Retained for diagnostics only: not a standalone net-PnL input.
  const realizedHit = firstNamedDeep(roots, [
    "realizedProfit", "realized_profit", "totalRealizedProfit", "total_realized_profit",
  ]);

  const grid = gridHit.n;
  const currentTrend = currentTrendHit.n;
  const totalTrend = totalTrendHit.n;
  const fundingFee = fundingHit.n;
  const floatPnL = floatHit.n;
  const total = totalProfitHit.n;
  const realized = realizedHit.n;

  // Pionex UI accounting identity:
  // Total Profit = Grid Profit + Current trend PnL
  // Current trend PnL = Total trend PnL + signed Funding Fee.
  // Never apply abs() to funding: payments reduce PnL; receipts increase it.
  const trendFromParts =
    totalTrend != null && fundingFee != null ? totalTrend + fundingFee : null;
  const trendConflict =
    currentTrend != null &&
    trendFromParts != null &&
    !pnlReconciles(currentTrendHit, [totalTrendHit, fundingHit]);

  const trend = currentTrend != null ? currentTrend : trendFromParts;
  const composed = grid != null && trend != null ? grid + trend : null;
  const gridPlusFloat =
    grid != null && floatPnL != null ? grid + floatPnL : null;
  const tpClose = isTakeProfitClose(bot, d);
  const liquidationTriggeredHit = firstTrueNamedDeep(
    [["data", d], ["bot", bot]],
    ["liquidationTriggered", "liquidation_triggered"],
  );
  const slClose = isStopLossClose(bot, d);
  const closeReason = [
    d?.reasonBy, d?.reason_by, d?.closeReason, d?.close_reason,
    bot?.reasonBy, bot?.reason_by,
  ].find((value) => value != null && String(value).trim() !== "") ?? null;

  const componentHits = grid != null && trend != null
    ? [
        gridHit,
        currentTrend != null ? currentTrendHit : totalTrendHit,
        ...(currentTrend != null ? [] : [fundingHit]),
      ]
    : grid != null && floatPnL != null
      ? [gridHit, floatHit]
      : [];

  const totalConflict =
    total != null &&
    componentHits.length > 0 &&
    !pnlReconciles(totalProfitHit, componentHits);

  const debug = {
    ...profitishFields(bot, "bot."),
    ...profitishFields(d, "data."),
    closeReason,
    totalProfitSource: totalProfitHit.name,
    gridProfitSource: gridHit.name,
    currentTrendPnLSource: currentTrendHit.name,
    totalTrendPnLSource: totalTrendHit.name,
    fundingFeeSource: fundingHit.name,
    realizedOnlySource: realizedHit.name,
    liquidationTriggeredSource: liquidationTriggeredHit.name,
    pnlBreakdown: {
      totalProfit: total,
      gridProfit: grid,
      currentTrendPnL: currentTrend,
      totalTrendPnL: totalTrend,
      fundingFee,
      derivedCurrentTrendPnL: trendFromParts,
      derivedTotalProfit: composed,
      floatPnL,
      realizedOnlyPnL: realized,
      fundingConvention: "signed: positive=credit, negative=payment",
      totalReconcilesWithComponents:
        total != null && componentHits.length > 0 ? !totalConflict : null,
      trendComponentsReconcile:
        currentTrend != null && trendFromParts != null ? !trendConflict : null,
    },
    netPnlEvidence: tpClose
      ? "take-profit close override"
      : total != null
        ? "explicit totalProfit"
        : composed != null
          ? currentTrend != null
            ? "gridProfit + currentTrendPnL"
            : "gridProfit + totalTrendPnL + fundingFee"
          : gridPlusFloat != null
            ? "gridProfit + float PnL"
            : "missing",
    tpClose,
    slClose,
    totalConflict,
    trendConflict,
  };

  if (slClose) {
    const reasonValues = [
      d?.reasonBy, d?.reason_by, d?.closeReason, d?.close_reason,
      bot?.reasonBy, bot?.reason_by,
    ].map((value) => String(value || "").toLowerCase());
    const liquidationReason = reasonValues.some((value) => value.includes("liquidation"));
    const riskStatusHit = firstTextNamedDeep(
      [["data", d], ["bot", bot]],
      ["riskStatus", "risk_status"],
    );
    const riskStatusLiquidation =
      String(riskStatusHit.raw || "").toUpperCase() === "LIQUIDATION";
    const hardLossSource =
      liquidationTriggeredHit.name || liquidationReason || riskStatusLiquidation
        ? "force_liquidation"
        : "loss_stop";
    return {
      profit: 0, source: hardLossSource, grid, trend, currentTrend,
      totalTrend, fundingFee, floatPnL, total, realized, tpClose, slClose,
      profitabilityPassed: false,
      profitabilityReason: hardLossSource,
      netPnlVerified: true,
      veto: [{ source: hardLossSource, n: 0 }],
      debug,
    };
  }

  // A confirmed take-profit close is itself sufficient restart evidence.
  // This deliberately precedes PnL conflict checks: ROI can be negative after
  // conversion/fees or because the displayed PnL fields are stale/ambiguous.
  // Explicit stop-loss or liquidation evidence above always takes precedence.
  if (tpClose) {
    const reportedProfit = total ?? composed ?? gridPlusFloat;
    const reportedSource = total != null
      ? totalProfitHit.name
      : composed != null
        ? (currentTrend != null
            ? "composed:grid+currentTrendPnL"
            : "composed:grid+totalTrendPnL+fundingFee")
        : gridPlusFloat != null
          ? "composed:grid+float"
          : "take-profit-close";
    return {
      profit: reportedProfit,
      source: reportedSource,
      tpClose,
      slClose,
      profitabilityPassed: true,
      profitabilityReason: "take-profit close; no stop-loss/liquidation evidence",
      netPnlVerified:
        reportedProfit != null && !trendConflict && !totalConflict,
      pnlConflict: trendConflict || totalConflict,
      grid, trend, currentTrend, totalTrend, fundingFee, floatPnL, total,
      realized, debug,
    };
  }

  // Contradictory components indicate stale or semantically different fields.
  // Do not guess even when one side happens to be positive.
  if (trendConflict || totalConflict) {
    return {
      profit: null, source: null, grid, trend, currentTrend,
      totalTrend, fundingFee, floatPnL, total, realized, tpClose, slClose,
      netPnlVerified: false,
      reason: trendConflict
        ? "current trend PnL does not reconcile with total trend PnL plus funding fee"
        : "explicit totalProfit does not reconcile with its PnL components",
      debug,
    };
  }

  // A manual close is not inherently a loss. Trust a complete, reconciled
  // net result regardless of whether reasonBy is user_cancel or another close.
  if (total != null) {
    return {
      profit: total, source: totalProfitHit.name, grid, trend, currentTrend,
      totalTrend, fundingFee, floatPnL, total, realized, tpClose,
      netPnlVerified: true, debug,
    };
  }

  if (composed != null) {
    return {
      profit: composed,
      source: currentTrend != null
        ? "composed:grid+currentTrendPnL"
        : "composed:grid+totalTrendPnL+fundingFee",
      grid, trend, currentTrend, totalTrend, fundingFee, floatPnL, total,
      realized, tpClose, netPnlVerified: true, debug,
    };
  }

  if (gridPlusFloat != null) {
    return {
      profit: gridPlusFloat, source: "composed:grid+float",
      grid, trend, currentTrend, totalTrend, fundingFee, floatPnL, total,
      realized, tpClose, netPnlVerified: true, debug,
    };
  }

  return {
    profit: null, source: null, grid, trend, currentTrend, totalTrend,
    fundingFee, floatPnL, total, realized, tpClose,
    netPnlVerified: false,
    reason: "authoritative net PnL unavailable; positive gridProfit or realized-only PnL alone is insufficient",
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
  const missingRestartStops = resolveRestartStops(null, "", "price", "price");
  if (
    !missingRestartStops.valid ||
    missingRestartStops.profitStop !== "0.0015" ||
    missingRestartStops.profitStopType !== "profit_ratio" ||
    missingRestartStops.lossStop !== "-0.51" ||
    missingRestartStops.lossStopType !== "profit_ratio" ||
    missingRestartStops.profitStopSource !== "fallback" ||
    missingRestartStops.lossStopSource !== "fallback"
  ) {
    throw new Error(`self-test missing restart-stop fallback must replace stale price types with ratio types: ${JSON.stringify(missingRestartStops)}`);
  }

  const copiedRestartStops = resolveRestartStops(
    "0.0042", "-0.37", "profit_ratio", "profit_ratio"
  );
  if (
    !copiedRestartStops.valid ||
    copiedRestartStops.profitStop !== "0.0042" ||
    copiedRestartStops.profitStopType !== "profit_ratio" ||
    copiedRestartStops.lossStop !== "-0.37" ||
    copiedRestartStops.lossStopType !== "profit_ratio"
  ) {
    throw new Error(`self-test explicit template stop value/type preservation failed: ${JSON.stringify(copiedRestartStops)}`);
  }

  const partialRestartStops = resolveRestartStops("", "0.44", "price", "profit_ratio");
  if (
    !partialRestartStops.valid ||
    partialRestartStops.profitStop !== "0.0015" ||
    partialRestartStops.profitStopType !== "profit_ratio" ||
    partialRestartStops.lossStop !== "-0.44" ||
    partialRestartStops.lossStopType !== "profit_ratio"
  ) {
    throw new Error(`self-test partial restart-stop fallback/type correction failed: ${JSON.stringify(partialRestartStops)}`);
  }

  const copiedPriceStop = resolveRestartStops(
    "0.0042", "0.00125", "profit_ratio", "price"
  );
  if (
    !copiedPriceStop.valid ||
    copiedPriceStop.lossStop !== "0.00125" ||
    copiedPriceStop.lossStopType !== "price"
  ) {
    throw new Error("self-test must preserve a positive absolute-price stop without negating it");
  }

  const intendedFallbackPairs = resolveRestartStops(null, null, "price", "price");
  const observedUnprotectedBot = verifyPersistedStopConfiguration({
    status: "running",
    profitStopType: "profit_ratio",
    profitStop: null,
    lossStopType: "price",
    lossStop: null,
  }, intendedFallbackPairs);
  if (observedUnprotectedBot.verified) {
    throw new Error("self-test must reject the observed live-bot state with missing stop values");
  }
  const persistedFallbackPairs = verifyPersistedStopConfiguration({
    status: "running",
    profitStopType: "profit_ratio",
    profitStop: "0.0015",
    lossStopType: "profit_ratio",
    lossStop: "-0.51",
  }, intendedFallbackPairs);
  if (!persistedFallbackPairs.verified) {
    throw new Error(`self-test must accept correctly persisted fallback TP/SL pairs: ${JSON.stringify(persistedFallbackPairs)}`);
  }

  const expectedPersistedClone = {
    ...intendedFallbackPairs,
    base: "BTC",
    quote: "USDT",
    gridType: "arithmetic",
    trend: "long",
    row: 20,
    leverage: 3,
    quoteInvestment: "100",
    extraMargin: "0",
    investmentFrom: "USER",
  };
  const correctlyPersistedClone = verifyPersistedStopConfiguration({
    base: "BTC",
    quote: "USDT",
    gridType: "arithmetic",
    trend: "long",
    row: 20,
    leverage: 3,
    quoteInvestment: "100",
    extraMargin: "0",
    investmentFrom: "USER",
    profitStopType: "profit_ratio",
    profitStop: "0.0015",
    lossStopType: "profit_ratio",
    lossStop: "-0.51",
  }, expectedPersistedClone);
  if (!correctlyPersistedClone.verified) {
    throw new Error(`self-test must accept exact pair and no-extra-margin persisted settings: ${JSON.stringify(correctlyPersistedClone)}`);
  }
  const matchingOrderIdClone = verifyPersistedStopConfiguration({
    buOrderId: "order-123",
    base: "BTC",
    quote: "USDT",
    gridType: "arithmetic",
    trend: "long",
    row: 20,
    leverage: 3,
    quoteInvestment: "100",
    extraMargin: "0",
    investmentFrom: "USER",
    profitStopType: "profit_ratio",
    profitStop: "0.0015",
    lossStopType: "profit_ratio",
    lossStop: "-0.51",
  }, { ...expectedPersistedClone, buOrderId: "order-123" });
  if (!matchingOrderIdClone.verified) {
    throw new Error("self-test must accept a matching returned order ID");
  }
  const mismatchedOrderIdClone = verifyPersistedStopConfiguration({
    buOrderId: "order-999",
    base: "BTC",
    quote: "USDT",
    gridType: "arithmetic",
    trend: "long",
    row: 20,
    leverage: 3,
    quoteInvestment: "100",
    extraMargin: "0",
    investmentFrom: "USER",
    profitStopType: "profit_ratio",
    profitStop: "0.0015",
    lossStopType: "profit_ratio",
    lossStop: "-0.51",
  }, { ...expectedPersistedClone, buOrderId: "order-123" });
  if (mismatchedOrderIdClone.verified) {
    throw new Error("self-test must reject persisted details for a different order ID");
  }
  if (!isConfirmedCreateAck({ result: true, data: { buOrderId: "order-123" } })) {
    throw new Error("self-test must accept a confirmed create acknowledgement");
  }
  if (isConfirmedCreateAck({ data: { buOrderId: "order-123" } }) ||
      isConfirmedCreateAck({ result: false, data: { buOrderId: "order-123" } })) {
    throw new Error("self-test must reject create acknowledgements without result:true");
  }
  if (!isAmbiguousCreateAck({ data: { buOrderId: "order-123" } }) ||
      !isAmbiguousCreateAck({ result: false, data: { buOrderId: "order-123" } }) ||
      !isAmbiguousCreateAck({ result: true, data: {} }) ||
      isAmbiguousCreateAck({ result: false, data: {} })) {
    throw new Error("self-test must classify missing, contradictory and ID-bearing create acknowledgements as ambiguous");
  }

  const unexpectedMarginClone = verifyPersistedStopConfiguration({
    base: "BTC",
    quote: "USDT",
    gridType: "arithmetic",
    trend: "long",
    row: 20,
    leverage: 3,
    quoteInvestment: "100",
    extraMargin: "1",
    investmentFrom: "USER",
    profitStopType: "profit_ratio",
    profitStop: "0.0015",
    lossStopType: "profit_ratio",
    lossStop: "-0.51",
  }, expectedPersistedClone);
  if (unexpectedMarginClone.verified) {
    throw new Error("self-test must reject persisted extra-margin settings that differ from the create request");
  }
  const wrongPairClone = verifyPersistedStopConfiguration({
    base: "ETH",
    quote: "USDT",
    gridType: "arithmetic",
    trend: "long",
    row: 20,
    leverage: 3,
    quoteInvestment: "100",
    extraMargin: "0",
    investmentFrom: "USER",
    profitStopType: "profit_ratio",
    profitStop: "0.0015",
    lossStopType: "profit_ratio",
    lossStop: "-0.51",
  }, expectedPersistedClone);
  if (wrongPairClone.verified) {
    throw new Error("self-test must reject persisted bot details for a different pair");
  }

  const missingTemplateType = resolveRestartStops(
    "0.0042", "-0.37", "", "profit_ratio"
  );
  if (missingTemplateType.valid || !missingTemplateType.errors.some((x) => x.includes("take-profit"))) {
    throw new Error("self-test must fail closed when a template value has no supported type");
  }

  const missingLimitPrice = resolveRestartStops(
    "150", "80", "price_limit", "price_limit"
  );
  if (missingLimitPrice.valid || missingLimitPrice.errors.length !== 2) {
    throw new Error("self-test must fail closed when price-limit stop types have no limit prices");
  }
  // Pionex detail response: PnL lives beside buOrderData, where TP/SL
  // configuration lives. Preserve both so a green UI result is not discarded.
  const wrappedProfitDetail = extractFuturesGridOrderData({
    result: true,
    data: {
      status: "finished",
      reasonBy: "manual",
      gridProfit: "0.0000381",
      trendProfit: "0.0000010",
      totalProfit: "0.0000391",
      buOrderData: {
        profitStop: "0.0015",
        profitStopType: "profit_ratio",
        lossStop: "-0.51",
        lossStopType: "profit_ratio",
      },
    },
  });
  if (
    wrappedProfitDetail?.gridProfit !== "0.0000381" ||
    wrappedProfitDetail?.trendProfit !== "0.0000010" ||
    wrappedProfitDetail?.totalProfit !== "0.0000391" ||
    wrappedProfitDetail?.profitStop !== "0.0015" ||
    wrappedProfitDetail?.lossStop !== "-0.51"
  ) {
    throw new Error(
      "self-test wrapped futures-grid detail must retain outer PnL and nested TP/SL fields: " +
      JSON.stringify(wrappedProfitDetail),
    );
  }
  assertEq(
    "screenshot-green-wrapped-detail",
    extractProfit({}, wrappedProfitDetail),
    { profit: 0.0000391, source: "data.totalProfit" },
  );
  // Settlement-only details must survive even when TP/SL fields are absent.
  const settlementOnlyDetail = extractFuturesGridOrderData({
    result: true,
    data: {
      status: "finished",
      closeSellModel: "TO_QUOTE",
      unlockQuoteAmount: "0.00164",
      buOrderData: {
        quoteInvestment: "0.0016",
        investCoin: "ETH",
        investmentFrom: "USER",
      },
    },
  });
  if (
    settlementOnlyDetail?.unlockQuoteAmount !== "0.00164" ||
    settlementOnlyDetail?.quoteInvestment !== "0.0016" ||
    settlementOnlyDetail?.investCoin !== "ETH"
  ) {
    throw new Error("self-test settlement-only detail must retain unlock and investment fields: " + JSON.stringify(settlementOnlyDetail));
  }
  const coinMarginedInvestmentMetadata = extractFuturesGridOrderData({
    result: true,
    data: {
      buOrderData: {
        investCoin: "BTC",
        uiInvestCoin: "USDT",
        cateType: "FUTURE_GRID_COIN_MARGINED",
      },
    },
  });
  if (
    coinMarginedInvestmentMetadata?.investCoin !== "BTC" ||
    coinMarginedInvestmentMetadata?.uiInvestCoin !== "USDT" ||
    coinMarginedInvestmentMetadata?.cateType !== "FUTURE_GRID_COIN_MARGINED"
  ) {
    throw new Error("self-test coin-margined detail must preserve API investment currency, frontend metadata, and contract category separately");
  }
  assertEq(
    "screenshot-grid-plus-trend-reconciles-to-total",
    extractProfit(
      {},
      {
        gridProfit: "0.0000381",
        currentTrendPnL: "0.0000010",
        totalProfit: "0.0000391",
      },
    ),
    { profit: 0.0000391, source: "data.totalProfit" },
  );
  // Post-close screenshot: manually cancelled, but complete net PnL is positive.
  const manualCloseScreenshot = extractProfit(
    {},
    {
      status: "finished",
      reasonBy: "user_cancel",
      gridProfit: "0.0000382",
      currentTrendPnL: "0.00000166",
      totalTrendPnL: "0.0000016",
      fundingFeePayment: "0.0000000565",
      totalProfit: "0.0000399",
    },
  );
  assertEq(
    "manual-close-screenshot-total-profit-reconciles",
    manualCloseScreenshot,
    { profit: 0.0000399, source: "data.totalProfit" },
  );
  if (manualCloseScreenshot.debug.pnlBreakdown.totalReconcilesWithComponents !== true) {
    throw new Error("self-test manual-close screenshot must reconcile all displayed PnL components");
  }
  if (manualCloseScreenshot.debug.pnlBreakdown.trendComponentsReconcile !== true) {
    throw new Error("self-test current trend must equal total trend plus signed funding");
  }
  assertEq(
    "manual-close-with-negative-current-trend-is-unprofitable",
    extractProfit(
      {},
      {
        reasonBy: "user_cancel",
        gridProfit: "0.0000382",
        currentTrendPnL: "-0.00005",
      },
    ),
    { profit: -0.0000118, source: "composed:grid+currentTrendPnL" },
  );
  assertEq(
    "conflicting-total-and-component-pnl-is-unknown",
    extractProfit(
      {},
      {
        reasonBy: "user_cancel",
        gridProfit: "0.0000382",
        currentTrendPnL: "0.00000166",
        totalProfit: "-0.0002",
      },
    ),
    { profit: null, source: null },
  );
  assertEq(
    "conflicting-trend-components-are-unknown",
    extractProfit(
      {},
      {
        gridProfit: "0.5",
        currentTrendPnL: "0.25",
        totalTrendPnL: "0.2",
        fundingFeePayment: "-0.1",
      },
    ),
    { profit: null, source: null },
  );

  assertEq(
    "positive-grid-and-negative-realized-only-is-unverified",
    extractProfit(
      {},
      { gridProfit: "0.4318644156", totalRealizedProfit: "-2.2622086066621066" },
    ),
    { profit: null, source: null },
  );
  // Exact SOL/ETH incident from the pre-fix Actions run:
  // gridProfit was green, totalRealizedProfit negative, close reason user_cancel.
  assertEq(
    "sol-eth-user-cancel-with-positive-grid",
    extractProfit(
      {},
      {
        gridProfit: "0.000038268311",
        totalRealizedProfit: "-0.000311509999999939",
        reasonBy: "user_cancel",
      },
    ),
    { profit: null, source: null },
  );
  assertEq(
    "explicit-negative-total-profit-still-vetoes",
    extractProfit(
      {},
      { gridProfit: "0.000038268311", totalProfit: "-0.00031151" },
    ),
    { profit: -0.00031151, source: "data.totalProfit" },
  );
  assertEq(
    "grid-only-positive-is-not-enough",
    extractProfit({}, { gridProfit: "0.4318644156" }),
    { profit: null, source: null },
  );
  assertEq(
    "grid-plus-zero-float-is-a-complete-positive-result",
    extractProfit({}, { gridProfit: "0.5", floatProfit: "0" }),
    { profit: 0.5, source: "composed:grid+float" },
  );
  assertEq(
    "grid-plus-negative-float-vetoes",
    extractProfit({}, { gridProfit: "0.5", floatProfit: "-2.0" }),
    { profit: -1.5, source: "composed:grid+float" },
  );
  assertEq(
    "grid-plus-negative-trend-with-zero-funding-vetoes",
    extractProfit(
      {},
      { gridProfit: "0.5", totalTrendPnL: "-2.0", fundingFeePayment: "0" },
    ),
    { profit: -1.5, source: "composed:grid+totalTrendPnL+fundingFee" },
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
    "composed-when-current-trend-is-explicit",
    extractProfit({}, { gridProfit: "0.5", currentTrendPnL: "0.25" }),
    { profit: 0.75, source: "composed:grid+currentTrendPnL" },
  );
  assertEq(
    "unprefixed-trendProfit-is-current-and-not-double-counted",
    extractProfit(
      {},
      { gridProfit: "0.5", trendProfit: "0.25", fundingFeePayment: "0.05" },
    ),
    { profit: 0.75, source: "composed:grid+currentTrendPnL" },
  );
  assertEq(
    "total-trend-plus-funding-derives-current-trend",
    extractProfit(
      {},
      { gridProfit: "0.5", totalTrendPnL: "0.2", fundingFeePayment: "0.05" },
    ),
    { profit: 0.75, source: "composed:grid+totalTrendPnL+fundingFee" },
  );
  assertEq(
    "negative-funding-payment-reduces-total-pnl",
    extractProfit(
      {},
      { gridProfit: "0.5", totalTrendPnL: "0.2", fundingFeePayment: "-0.8" },
    ),
    { profit: -0.1, source: "composed:grid+totalTrendPnL+fundingFee" },
  );
  assertEq(
    "missing-funding-fee-does-not-assume-zero",
    extractProfit({}, { gridProfit: "0.5", totalTrendPnL: "0.25" }),
    { profit: null, source: null },
  );
  assertEq(
    "zero-total-is-not-profitable",
    extractProfit({}, { gridProfit: "0.5", totalProfit: "0" }),
    { profit: 0, source: "data.totalProfit" },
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
    { profit: null, source: "take-profit-close" },
  );
  assertEq(
    "take-profit-close-does-not-override-negative-complete-net-pnl",
    extractProfit(
      {},
      {
        gridProfit: "0.00879809",
        currentTrendPnL: "-0.01",
        reasonBy: "profit_stop",
      },
    ),
    { profit: -0.00120191, source: "composed:grid+currentTrendPnL" },
  );
  assertEq(
    "nested-buOrderData-pnl-fields-are-found",
    extractProfit(
      {},
      {
        buOrderData: {
          gridProfit: "0.0000382",
          totalTrendPnL: "0.0000016",
          fundingFeePayment: "0.0000000565",
        },
      },
    ),
    {
      profit: 0.0000398565,
      source: "composed:grid+totalTrendPnL+fundingFee",
    },
  );
  assertEq(
    "totalRealized-only-does-not-establish-net-profit",
    extractProfit(
      {},
      { gridProfit: "0.00879809", totalRealizedProfit: "-1.3587" },
    ),
    { profit: null, source: null },
  );
  assertEq(
    "tp-close-zero-grid-still-wins",
    extractProfit({}, { gridProfit: "0", reasonBy: "profit_stop" }),
    { profit: null, source: "take-profit-close" },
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
  assertEq(
    "force-liquidation-vetoes-stale-positive-total",
    extractProfit(
      {},
      {
        gridProfit: "0.5",
        totalProfit: "1.2",
        reasonBy: "force_liquidation",
      },
    ),
    { profit: 0, source: "force_liquidation" },
  );
  const negativeRoiTakeProfit = extractProfit(
    {},
    {
      gridProfit: "0.00879809",
      currentTrendPnL: "-0.01",
      totalProfit: "-0.00120191",
      reasonBy: "profit_stop",
    },
  );
  if (negativeRoiTakeProfit.profitabilityPassed !== true) {
    throw new Error("self-test take-profit close must pass even with negative total ROI/PnL");
  }
  const conflictingTakeProfit = extractProfit(
    {},
    {
      gridProfit: "0.8",
      currentTrendPnL: "0.2",
      totalProfit: "-0.1",
      reasonBy: "profit_stop",
    },
  );
  if (conflictingTakeProfit.profitabilityPassed !== true) {
    throw new Error("self-test take-profit close must pass despite conflicting PnL fields");
  }
  const missingPnlTakeProfit = extractProfit({}, { reasonBy: "profit_stop" });
  if (missingPnlTakeProfit.profitabilityPassed !== true || missingPnlTakeProfit.profit !== null) {
    throw new Error("self-test take-profit close must pass without fabricating a PnL amount");
  }
  const takeProfitWithLiquidationFlag = extractProfit(
    {},
    {
      reasonBy: "profit_stop",
      totalProfit: "0.5",
      buOrderData: { liquidationTriggered: true },
    },
  );
  if (
    takeProfitWithLiquidationFlag.profitabilityPassed === true ||
    takeProfitWithLiquidationFlag.source !== "force_liquidation"
  ) {
    throw new Error("self-test liquidationTriggered must veto even a take-profit reason");
  }
  const takeProfitWithoutLiquidationFlag = extractProfit(
    {},
    {
      reasonBy: "profit_stop",
      totalProfit: "-0.5",
      buOrderData: { liquidationTriggered: false },
    },
  );
  if (takeProfitWithoutLiquidationFlag.profitabilityPassed !== true) {
    throw new Error("self-test false liquidationTriggered must not block take-profit override");
  }
  const takeProfitWithLiquidationRiskStatus = extractProfit(
    {},
    { reasonBy: "profit_stop", totalProfit: "0.5", riskStatus: "LIQUIDATION" },
  );
  if (takeProfitWithLiquidationRiskStatus.profitabilityPassed === true ||
      takeProfitWithLiquidationRiskStatus.source !== "force_liquidation") {
    throw new Error("self-test LIQUIDATION riskStatus must veto take-profit override");
  }
  const riskOnlyDetail = extractFuturesGridOrderData({
    result: true,
    data: { status: "finished", buOrderData: { riskStatus: "LIQUIDATION" } },
  });
  if (riskOnlyDetail?.riskStatus !== "LIQUIDATION") {
    throw new Error("self-test riskStatus must survive detail extraction without other fields");
  }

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
  if (!isSpendingPrecisionError("quote_investment not match spending precision")) {
    throw new Error("self-test spending precision error recognition failed");
  }
  if (isSpendingPrecisionError("top price not match quote precision")) {
    throw new Error("self-test must not treat grid price precision as investment precision");
  }
  if (decimalPlacesFromExchangeAmount("0.0000202") !== 7 ||
      decimalPlacesFromExchangeAmount("2.5000") !== 4 ||
      decimalPlacesFromExchangeAmount("1.2e-7") !== 8 ||
      decimalPlacesFromExchangeAmount("1e-9") !== null ||
      decimalPlacesFromExchangeAmount("not-a-number") !== null) {
    throw new Error("self-test exchange minimum investment precision fallback failed");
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

  // A precision-only validator rejection must never authorize an unnormalized create.
  const btcPrecisionOnlyFailure = {
    result: false,
    code: "BOT_INVALID_ARGUMENT",
    message: "quote_investment not match spending precision: max 5 decimal places",
  };
  if (getPrecisionOnlyCreateFallback(
    btcPrecisionOnlyFailure, { result: false, message: "less than min investment" },
    "0.00002982", "0.000029829662258251153", true
  ) !== null) {
    throw new Error("Precision-rejected original amount must never bypass the normalized check");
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

  // The UI investment-range query is made with quote_investment=0 and
  // extra_margin=false. Only its explicit max_investment defines the UI cap.
  const uiProbeData = buildUiInvestmentRangeProbeData({
    top: "100",
    bottom: "50",
    row: 75,
    grid_type: "arithmetic",
    trend: "long",
    leverage: 5,
    quote_investment: "200",
    extra_margin: true,
    invest_coin: "BTC",
    investment_from: "USER",
    cate_type: "FUTURE_GRID_COIN_MARGINED",
  });
  if (
    uiProbeData.quote_investment !== "0" ||
    uiProbeData.extra_margin !== false ||
    uiProbeData.leverage !== 5 ||
    uiProbeData.top !== "100" ||
    uiProbeData.bottom !== "50" ||
    uiProbeData.row !== 75 ||
    uiProbeData.grid_type !== "arithmetic" ||
    uiProbeData.trend !== "long" ||
    uiProbeData.invest_coin !== "BTC" ||
    uiProbeData.investment_from !== "USER" ||
    uiProbeData.cate_type !== "FUTURE_GRID_COIN_MARGINED"
  ) {
    throw new Error("self-test UI range probe must preserve grid/risk settings and force zero/manual investment");
  }

  const uiDisplayedRange = {
    result: false,
    message: "less than min investment",
    data: {
      min_investment: "2.50",
      max_investment: "100.00",
      estimate_investment: "999999",
    },
  };
  const uiBounds = readUiDisplayedInvestmentBounds(uiDisplayedRange);
  if (!uiBounds.valid || uiBounds.minInvestment !== 2.5 || uiBounds.maxInvestment !== 100) {
    throw new Error("self-test UI-displayed investment bounds parsing failed");
  }
  if (!shouldAttemptLeverageFallback(uiDisplayedRange, "100.01")) {
    throw new Error("self-test UI maximum overflow detection failed");
  }
  if (shouldAttemptLeverageFallback(uiDisplayedRange, "100.00")) {
    throw new Error("self-test UI maximum equality boundary should be accepted");
  }
  if (!exceedsExchangeMaxInvestment("0.00002982", "0.00002981")) {
    throw new Error("self-test small BTC UI-cap overflow must not be hidden by an oversized epsilon");
  }
  if (exceedsExchangeMaxInvestment("0.00002981", "0.00002981")) {
    throw new Error("self-test small BTC UI-cap equality should be accepted");
  }
  if (shouldAttemptLeverageFallback(uiDisplayedRange, "99.99")) {
    throw new Error("self-test amount below UI maximum should not reduce leverage");
  }
  if (readUiDisplayedInvestmentBounds({
    result: true,
    data: { min_investment: "2.50", max_investment: "100.00" },
  }).valid) {
    throw new Error("self-test UI range must require the expected zero-investment validation response");
  }
  if (readUiDisplayedInvestmentBounds({
    result: false,
    message: "investment exceeds maximum",
    data: { min_investment: "2.50", max_investment: "100.00" },
  }).valid) {
    throw new Error("self-test UI range must require the UI's less-than-minimum response");
  }
  if (readUiDisplayedInvestmentBounds({
    result: false,
    message: "less than min investment",
    data: { min_investment: "2.50", estimate_investment: "100.00" },
  }).valid) {
    throw new Error("self-test must never substitute estimate_investment for max_investment");
  }
  if (shouldAttemptLeverageFallback({
    result: false,
    message: "less than min investment",
    data: { min_investment: "2.50" },
  }, "100.01")) {
    throw new Error("self-test missing UI max_investment must not trigger fallback");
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
  if (copyRow(1) !== null || copyRow(null) !== null || copyRow(2.5) !== null) {
    throw new Error("self-test missing, invalid, or fractional row counts must fail closed");
  }
  if (copyRow(999) !== 500) {
    throw new Error(`self-test copyRow cap: got ${copyRow(999)}`);
  }

  const validTemplateSettings = resolveTemplateSettings({
    grid_type: "geometric", row: 250, trend: "no_trend", leverage: 67,
  });
  if (!validTemplateSettings.valid ||
      validTemplateSettings.gridType !== "geometric" ||
      validTemplateSettings.rowCount !== 250 ||
      validTemplateSettings.trend !== "no_trend" ||
      validTemplateSettings.templateLeverage !== 67) {
    throw new Error("self-test explicitly reported template strategy settings were not preserved");
  }
  for (const invalidTemplate of [
    { row: 250, trend: "no_trend", leverage: 67 },
    { grid_type: "geometric", trend: "no_trend", leverage: 67 },
    { grid_type: "geometric", row: 250, leverage: 67 },
    { grid_type: "geometric", row: 250, trend: "no_trend" },
    { grid_type: "unknown", row: 250, trend: "no_trend", leverage: 67 },
    { grid_type: "geometric", row: 250, trend: "sideways", leverage: 67 },
    { grid_type: "geometric", row: 250, trend: "no_trend", leverage: 0 },
    { grid_type: "geometric", row: 250, trend: "no_trend", leverage: 1000000 },
  ]) {
    if (resolveTemplateSettings(invalidTemplate).valid) {
      throw new Error("self-test missing or unsupported template strategy settings must fail closed");
    }
  }

  const balanceWithFree = {
    result: true,
    data: { botAccount: { detail: [{ type: "spot", list: [{ coin: "USDT", free: "12.5", balance: "100" }] }] } },
  };
  if (freeQuoteFromBalances(balanceWithFree, "USDT") !== 12.5) {
    throw new Error("self-test free quote must use the explicit free amount");
  }
  const balanceWithoutFree = {
    result: true,
    data: { botAccount: { detail: [{ type: "spot", list: [{ coin: "USDT", balance: "100" }] }] } },
  };
  if (freeQuoteFromBalances(balanceWithoutFree, "USDT") !== 0) {
    throw new Error("self-test total balance must never be treated as free capital");
  }
  const undocumentedMainAccountOnly = {
    result: true,
    data: { mainAccount: { detail: { list: [{ coin: "USDT", free: "999" }] } } },
  };
  if (freeQuoteFromBalances(undocumentedMainAccountOnly, "USDT") !== 0) {
    throw new Error("self-test must not spend an undocumented mainAccount balance");
  }
  const traderAccountOnly = {
    result: true,
    data: { traderAccount: { detail: [{ balances: [{ coin: "USDT", free: "999" }] }] } },
  };
  if (freeQuoteFromBalances(traderAccountOnly, "USDT") !== 0) {
    throw new Error("self-test must not spend manual Futures trader-account balance");
  }
  const failedBalanceResponse = {
    result: false,
    data: { botAccount: { detail: [{ type: "spot", list: [{ coin: "USDT", free: "999" }] }] } },
  };
  if (freeQuoteFromBalances(failedBalanceResponse, "USDT") !== 0) {
    throw new Error("self-test must not use balance data from an unsuccessful API response");
  }
  const missingBalanceSuccessFlag = {
    data: { botAccount: { detail: [{ type: "spot", list: [{ coin: "USDT", free: "999" }] }] } },
  };
  if (freeQuoteFromBalances(missingBalanceSuccessFlag, "USDT") !== 0) {
    throw new Error("self-test must require explicit result:true for balance data");
  }
  const conflictingAccountAliases = {
    result: true,
    data: {
      botAccount: { detail: [
        { type: "spot", list: [{ coin: "USDT", free: "12.5" }] },
        { type: "trader", list: [{ coin: "USDT", free: "999" }] },
      ] },
      mainAccount: { detail: { list: [{ coin: "USDT", free: "999" }] } },
    },
  };
  if (freeQuoteFromBalances(conflictingAccountAliases, "USDT") !== 12.5) {
    throw new Error("self-test must use only the documented Bot/Spot account balance");
  }
  const nonSpotCategoryOnly = {
    result: true,
    data: { botAccount: { detail: [{ type: "trader", list: [{ coin: "USDT", free: "999" }] }] } },
  };
  if (freeQuoteFromBalances(nonSpotCategoryOnly, "USDT") !== 0) {
    throw new Error("self-test must ignore non-spot categories inside balancesFull");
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
  const res = await pionexFetch(url, {
    method,
    headers,
    body: body || undefined,
    signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
  });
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
  if (bal?.result !== true) return 0;
  let free = 0;
  // Futures Grid robots draw from Pionex's documented Bot (Spot) account.
  // balancesFull distinguishes that account from the manual Futures
  // traderAccount. Require the documented detail[] -> type:"spot" -> list
  // shape; do not infer spendable capital from undocumented aliases/categories.
  const spotDetails = bal?.data?.botAccount?.detail;
  if (!Array.isArray(spotDetails)) return 0;
  for (const block of spotDetails) {
    if (String(block?.type || "").trim().toLowerCase() !== "spot") continue;
    const list = block?.list;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const itemCoin = String(item?.coin ?? item?.currency ?? "").trim().toUpperCase();
      if (itemCoin === String(quote).trim().toUpperCase()) {
        // Total balance can include locked funds. Only an explicit free /
        // available field is spendable capital; never substitute balance.
        const f = toNum(item.free ?? item.available);
        if (f != null && f > free) free = f;
      }
    }
  }
  return free;
}

async function resolveCurrentPrice(base, quote) {
  const bare = String(base).replace(/\.PERP$/i, "");
  const symbols = [
    `${bare}_${quote}_PERP`,
    `${bare}_${quote}`,
    `${base}_${quote}`,
    `${bare}${quote}`,
  ];
  for (const sym of symbols) {
    try {
      const tick = await publicGet("/api/v1/market/tickers", `symbol=${encodeURIComponent(sym)}`);
      if (tick?.result !== true) continue;
      const row =
        tick?.data?.tickers?.[0] ||
        tick?.tickers?.[0] ||
        tick?.data?.[0] ||
        tick?.data;
      const px = toNum(row?.close ?? row?.last ?? row?.price ?? row?.c);
      if (px > 0) return { price: px, source: `ticker:${sym}` };
    } catch (_) {}
  }
  // A prior bot's open/close price is historical, not a current market quote.
  // If every live ticker symbol fails, skip creation instead of centering a new
  // grid on stale data (which would make the mid-error guard meaningless).
  return { price: null, source: null };
}

async function loadMarketSpec(base, quote) {
  const bare = String(base).replace(/\.PERP$/i, "");
  const symbol = `${bare}_${quote}_PERP`;
  try {
    const info = await publicGet("/api/v1/common/symbols", `symbols=${symbol}`);
    if (info?.result !== true) throw new Error("Pionex symbol response missing result:true");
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

function extractFuturesGridOrderData(response) {
  if (!response || typeof response !== "object" || response.result !== true) return null;
  const candidates = [
    response?.data?.buOrderData,
    response?.data?.data?.buOrderData,
    response?.buOrderData,
    response?.data?.data,
    response?.data,
  ];
  const stopConfig = candidates.find((candidate) =>
    candidate && typeof candidate === "object" && !Array.isArray(candidate) &&
    ("lossStop" in candidate || "lossStopType" in candidate ||
     "profitStop" in candidate || "profitStopType" in candidate)
  );
  // Settlement fields may be present even when the response omits TP/SL
  // configuration. Preserve those fields instead of discarding the detail.
  const settlementKeys = new Set([
    "closeSellModel", "close_sell_model", "unlockQuoteAmount", "unlock_quote_amount",
    "unlockUsdtAmount", "unlock_usdt_amount", "quoteInvestment", "quote_investment",
    "usdtInvestment", "usdt_investment", "investCoin", "invest_coin",
    "uiInvestCoin", "ui_invest_coin", "cateType", "cate_type", "uiExtraData", "ui_extra_data",
    "shareRatio", "share_ratio", "sharedProfit", "shared_profit",
    "extraMargin", "extra_margin", "extraBalance", "extra_balance",
    "profitExited", "profit_exited", "profitWithdrawn", "profit_withdrawn",
    "profitWithdrawnU", "profitWithdrawnC", "profitWithdrawnP",
    "bonusId", "bonus_id", "bonusBackUsdt", "bonusBackQuote",
    "bonusFeeRatio", "bonusFee", "investInTriggers", "investOutTriggers",
    "openQuotePrice", "open_quote_price", "investmentFrom", "investment_from",
    "riskStatus", "risk_status", "liquidationTriggered", "liquidation_triggered",
  ]);
  const settlementPayload = candidates.find((candidate) =>
    candidate && typeof candidate === "object" && !Array.isArray(candidate) &&
    Object.keys(candidate).some((key) => settlementKeys.has(key))
  );
  if (!stopConfig && !settlementPayload) return null;

  // Pionex can place PnL/settlement metadata on the detail envelope while
  // putting TP/SL and investment fields in buOrderData. Merge outer-to-inner
  // so the most specific nested fields win and no settlement evidence is lost.
  const roots = [
    response,
    response?.data,
    response?.data?.data,
  ].filter((value) =>
    value && typeof value === "object" && !Array.isArray(value)
  );
  return Object.assign({}, ...roots, settlementPayload, stopConfig);
}

function stopValueMatches(actualValue, expectedValue) {
  const actual = toNum(actualValue);
  const expected = toNum(expectedValue);
  if (actual == null || expected == null) return false;
  const tolerance = Math.max(1e-12, Math.abs(expected) * 1e-9);
  return Math.abs(actual - expected) <= tolerance;
}

/** Verify both persisted stop value/type pairs; a create acknowledgement is not enough. */
function verifyPersistedStopConfiguration(actual, expected) {
  const checks = [
    {
      field: "profitStopType",
      expected: expected.profitStopType,
      actual: actual?.profitStopType ?? null,
      passed: String(actual?.profitStopType || "") === String(expected.profitStopType || ""),
    },
    {
      field: "profitStop",
      expected: expected.profitStop,
      actual: actual?.profitStop ?? null,
      passed: stopValueMatches(actual?.profitStop, expected.profitStop),
    },
    {
      field: "lossStopType",
      expected: expected.lossStopType,
      actual: actual?.lossStopType ?? null,
      passed: String(actual?.lossStopType || "") === String(expected.lossStopType || ""),
    },
    {
      field: "lossStop",
      expected: expected.lossStop,
      actual: actual?.lossStop ?? null,
      passed: stopValueMatches(actual?.lossStop, expected.lossStop),
    },
  ];
  if (expected.profitStopType === "price_limit") {
    checks.push({
      field: "profitStopLimitPrice",
      expected: expected.profitStopLimitPrice,
      actual: actual?.profitStopLimitPrice ?? null,
      passed: stopValueMatches(actual?.profitStopLimitPrice, expected.profitStopLimitPrice),
    });
  }
  if (expected.lossStopType === "price_limit") {
    checks.push({
      field: "lossStopLimitPrice",
      expected: expected.lossStopLimitPrice,
      actual: actual?.lossStopLimitPrice ?? null,
      passed: stopValueMatches(actual?.lossStopLimitPrice, expected.lossStopLimitPrice),
    });
  }
  const optionalStringChecks = [
    ["base", expected.base, actual?.base],
    ["quote", expected.quote, actual?.quote],
    ["gridType", expected.gridType, actual?.gridType ?? actual?.grid_type],
    ["trend", expected.trend, actual?.trend],
    ["investmentFrom", expected.investmentFrom, actual?.investmentFrom ?? actual?.investment_from],
    ["investCoin", expected.investCoin, actual?.investCoin ?? actual?.invest_coin],
    ["cateType", expected.cateType, actual?.cateType ?? actual?.cate_type],
  ];
  for (const [field, expectedValue, actualValue] of optionalStringChecks) {
    if (expectedValue == null) continue;
    checks.push({
      field,
      expected: expectedValue,
      actual: actualValue ?? null,
      passed: String(actualValue ?? "").toUpperCase() === String(expectedValue).toUpperCase(),
    });
  }
  if (expected.buOrderId != null) {
    const actualId = actual?.buOrderId ?? actual?.orderId ?? actual?.id;
    if (actualId != null) {
      checks.push({
        field: "buOrderId",
        expected: expected.buOrderId,
        actual: actualId,
        passed: String(actualId) === String(expected.buOrderId),
      });
    }
  }
  const optionalNumericChecks = [
    ["top", expected.top, actual?.top],
    ["bottom", expected.bottom, actual?.bottom],
    ["quoteInvestment", expected.quoteInvestment, actual?.quoteInvestment ?? actual?.quote_investment],
  ];
  for (const [field, expectedValue, actualValue] of optionalNumericChecks) {
    if (expectedValue == null) continue;
    checks.push({
      field,
      expected: expectedValue,
      actual: actualValue ?? null,
      passed: stopValueMatches(actualValue, expectedValue),
    });
  }
  if (expected.row != null) {
    checks.push({
      field: "row",
      expected: expected.row,
      actual: actual?.row ?? null,
      passed: Number(actual?.row) === Number(expected.row),
    });
  }
  if (expected.leverage != null) {
    checks.push({
      field: "leverage",
      expected: expected.leverage,
      actual: actual?.leverage ?? null,
      passed: Number(actual?.leverage) === Number(expected.leverage),
    });
  }
  if (expected.extraMargin != null) {
    // The create API defines extraMargin as an amount string, not a boolean.
    const expectedExtraMargin = toNum(expected.extraMargin);
    const actualExtraMargin = actual?.extraMargin ?? actual?.extra_margin;
    const actualExtraMarginAmount = toNum(actualExtraMargin);
    checks.push({
      field: "extraMargin",
      expected: expected.extraMargin,
      actual: actualExtraMargin ?? null,
      passed: expectedExtraMargin != null &&
        actualExtraMarginAmount != null &&
        actualExtraMarginAmount === expectedExtraMargin,
    });
  }
  return {
    verified: checks.every((check) => check.passed),
    status: actual?.status ?? null,
    checks,
  };
}

async function verifyCreatedStopConfiguration(buOrderId, expected, maxAttempts = 10) {
  const attempts = [];
  let lastActual = null;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await signedGet(
        "/api/v1/bot/orders/futuresGrid/order",
        `buOrderId=${buOrderId}`,
      );
      if (response?.result !== true) {
        throw new Error("Pionex created-order detail response missing result:true");
      }
      lastActual = extractFuturesGridOrderData(response);
      const verification = verifyPersistedStopConfiguration(lastActual, expected);
      attempts.push({
        attempt,
        status: verification.status || response?.data?.status || null,
        verified: verification.verified,
      });
      if (verification.verified) {
        return { ...verification, attempts, error: null };
      }
    } catch (error) {
      lastError = error?.response?.data || error?.message || String(error);
      attempts.push({ attempt, verified: false, error: lastError });
    }
    if (attempt < maxAttempts) await sleep(600);
  }
  return {
    ...verifyPersistedStopConfiguration(lastActual, expected),
    attempts,
    error: lastError,
  };
}

async function loadFuturesDetail(buOrderId) {
  if (!buOrderId) {
    throw new Error("Finished order has no buOrderId; refusing to evaluate summary-only profitability");
  }
  const response = await signedGet(
    "/api/v1/bot/orders/futuresGrid/order",
    `buOrderId=${encodeURIComponent(buOrderId)}`,
  );
  if (response?.result !== true) {
    throw new Error("Authoritative finished-order detail response missing result:true");
  }
  const detail = extractFuturesGridOrderData(response);
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    throw new Error("Authoritative finished-order detail is unavailable; refusing to evaluate summary-only profitability");
  }
  const returnedId = detail.buOrderId ?? detail.orderId ?? detail.id;
  if (returnedId != null && String(returnedId) !== String(buOrderId)) {
    throw new Error("Finished-order detail ID does not match the selected order; refusing settlement evaluation");
  }
  return detail;
}

function samePair(a, b) {
  return (
    String(a?.base || "").toUpperCase() === String(b?.base || "").toUpperCase() &&
    String(a?.quote || "").toUpperCase() === String(b?.quote || "").toUpperCase()
  );
}

function isConfirmedCreateAck(raw) {
  const order = raw?.data || raw || {};
  return raw?.result === true && Boolean(order?.buOrderId);
}

function isAmbiguousCreateAck(raw) {
  const order = raw?.data || raw || {};
  // Explicit result:false with no order ID is a definitive rejection. Any
  // missing/contradictory envelope or ID-bearing rejection is ambiguous.
  return raw?.result !== false || Boolean(order?.buOrderId);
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
  if (process.env.GITHUB_ACTIONS === "true") {
    let liveRunSafety;
    try {
      liveRunSafety = await inspectRecentLiveRunFailures({
        repository: process.env.GITHUB_REPOSITORY,
        token: process.env.GITHUB_TOKEN,
        currentRunId: process.env.GITHUB_RUN_ID,
      });
    } catch (error) {
      return {
        message: "GitHub live-run history safety check failed — skip create",
        safetyCheckError: error?.message || String(error),
      };
    }
    if (liveRunSafety.blocked) {
      return {
        message: "Recent failed live workflow run is inside the reconciliation cooldown — skip create",
        previousConclusion: liveRunSafety.previousConclusion,
        ageMs: liveRunSafety.ageMs ?? null,
        cooldownMs: liveRunSafety.cooldownMs ?? null,
      };
    }
  }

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
  if (!finished.length) return { message: "No finished futures-grid bots found (Pionex status=finished)" };
  if (finishedResult.newestFirst !== true) {
    return {
      message: "Finished-order close-time ordering is missing or unverified — skip safely",
      pages: finishedResult.pages,
      hasMore: finishedResult.hasMore,
    };
  }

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

  const d = await loadFuturesDetail(lastBot.buOrderId);

  const extracted = extractProfit(lastBot, d);
  const settlement = evaluateSettlement(lastBot, d);
  const settlementKnown = settlement.status === "profit" || settlement.status === "not_profitable";
  const profit = settlementKnown ? settlement.profitAmount : extracted.profit;
  const profitSource = settlementKnown
    ? `settlement:${settlement.returnField} vs ${settlement.investmentField}`
    : extracted.source;

  const profitabilityDecision = decideProfitability(extracted, settlement);

  if (!profitabilityDecision.passed) {
    // The operator-visible reason contains only fixed diagnostic text from
    // the pure accounting decision (no amounts, balances, or bot identifiers).
    const diagnosticReason = String(
      profitabilityDecision.reason || settlement.reason || extracted.reason || "authoritative financial evidence unavailable",
    ).replace(/[\r\n]+/g, " ").slice(0, 180);
    const gateMessage = profitabilityDecision.status === "unknown_or_not_profitable"
      ? "Could not verify profitability gate — skip restart"
      : "Last bot was not profitable — skip restart";
    return {
      message: diagnosticReason ? `${gateMessage}: ${diagnosticReason}` : gateMessage,
      pair: `${base}_${quote}`,
      lastBotId: lastBot.buOrderId,
      profitabilityStatus: profitabilityDecision.status,
      profitabilityReason: profitabilityDecision.reason,
      profit,
      profitSource,
      profitDebug: { ...extracted, settlement },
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
  const { price: currentPrice, source: priceSource } = await resolveCurrentPrice(base, quote);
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
  // The precision fallback must never restore funds excluded by a 1x cap.
  let investmentBudget = investment;
  const templateSettings = resolveTemplateSettings(d);
  if (!templateSettings.valid) {
    return {
      message: "Template strategy settings are incomplete or unsupported — skip create",
      pair: `${base}_${quote}`,
      lastBotId: lastBot.buOrderId,
      lastProfit: profit,
      templateSettings,
    };
  }
  const {
    gridType,
    rowCount,
    trend,
    templateLeverage,
  } = templateSettings;
  const templateRow = Number(d.row);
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

  const resolvedStops = resolveRestartStops(
    d.profitStop,
    d.lossStop,
    d.profitStopType,
    d.lossStopType,
    d.profitStopLimitPrice,
    d.lossStopLimitPrice,
  );
  if (!resolvedStops.valid) {
    return {
      message: "Template TP/SL settings are ambiguous — skip create",
      pair: `${base}_${quote}`,
      lastBotId: lastBot.buOrderId,
      lastProfit: profit,
      templateStopConfig: {
        profitStop: d.profitStop ?? null,
        profitStopType: d.profitStopType ?? null,
        lossStop: d.lossStop ?? null,
        lossStopType: d.lossStopType ?? null,
      },
      resolvedStops,
    };
  }
  const {
    profitStop,
    profitStopType,
    profitStopLimitPrice,
    profitStopSource,
    lossStop,
    lossStopType,
    lossStopLimitPrice,
    lossStopSource,
  } = resolvedStops;
  console.log(JSON.stringify({
    restartStopConfiguration: {
      template: {
        profitStop: d.profitStop ?? null,
        profitStopType: d.profitStopType ?? null,
        lossStop: d.lossStop ?? null,
        lossStopType: d.lossStopType ?? null,
      },
      resolved: resolvedStops,
      ratioConvention: "profit_ratio uses fractional ratios: 0.0015 = +0.15%; -0.51 = -51%",
    },
  }));

  const isCoinMargined = quote !== "USDT" && quote !== "USDC";
  let leverage = templateLeverage;

  const buildCreateBuOrderData = () => {
    const buOrderData = {
      top,
      bottom,
      row: rowCount,
      grid_type: gridType,
      trend,
      leverage,
      quoteInvestment: investment,
      extraMargin: "0",
      investmentFrom: "USER",
      profitStopType,
      profitStop,
      profitStopDelay: Number(d.profitStopDelay) || 0,
      lossStopType,
      lossStop,
      lossStopDelay: Number(d.lossStopDelay) || 0,
      ...(profitStopType === "price_limit" ? { profitStopLimitPrice } : {}),
      ...(lossStopType === "price_limit" ? { lossStopLimitPrice } : {}),
    };
    if (isCoinMargined) {
      buOrderData.investCoin = quote;
      buOrderData.cateType = "FUTURE_GRID_COIN_MARGINED";
    }
    return buOrderData;
  };

  const buildCheckBuOrderData = (quoteInvestment = investment) => {
    const buOrderData = {
      top,
      bottom,
      row: rowCount,
      grid_type: gridType,
      trend,
      leverage,
      quote_investment: String(quoteInvestment),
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
  let lastUiRangeBody = null;
  let precisionOnlyCreateFallback = null;
  let requestedInvestment = toNum(investment);
  const pairLimit = futuresGridPairBotLimit(base, quote);
  const effectivePairLimit = pairLimit ?? UNKNOWN_PAIR_CLONE_LIMIT;
  const pairLimitSource = pairLimit == null ? "unknown_assumed_20" : "published_pair_limit";
  let quoteToUsdtRate = quote === "USDT" ? "1" : null;
  if (effectivePairLimit > 20 && quote !== "USDT") {
    const quoteUsd = await resolveCurrentPrice(quote, "USDT");
    if (quoteUsd.price > 0) quoteToUsdtRate = String(quoteUsd.price);
  }
  let cloneBatch = null;
  let leverageReductionActivated = false;
  let stricterFullCheckMax = null;
  let clonePlanAdjustments = 0;
  const leverageFallback = {
    applied: false,
    templateLeverage: leverage,
    selectedLeverage: leverage,
    availableCapital: freeNum,
    requestedInvestment: investment,
    pairLimit,
    effectivePairLimit,
    pairLimitSource,
    leverageReductionActivated: false,
    quoteToUsdtRateAvailable: quoteToUsdtRate != null,
    cloneBatch: null,
    maxInvestment: null,
    uiDisplayedMinInvestment: null,
    uiDisplayedMinInvestmentExact: null,
    uiDisplayedMaxInvestment: null,
    fullAmountCheckMaxInvestment: null,
    limitSource: "Pionex UI range: futuresGrid/checkParams quote_investment=0 and extra_margin=false; max_investment only",
    marginMode: "manual (extra_margin=false)",
    rangeProbes: [],
    steps: [],
    investmentCap: {
      applied: false,
      bufferBps: INVESTMENT_SAFETY_BUFFER_BPS,
      adjustmentCount: 0,
      events: [],
      finalInvestment: investment,
    },
  };

  const recordCloneBatch = (plan, source) => {
    cloneBatch = {
      ...plan,
      finalInvestmentPerClone: plan.investmentPerClone,
      finalTotalInvestment: plan.totalInvestment,
    };
    investment = plan.investmentPerClone;
    investmentBudget = investment;
    requestedInvestment = toNum(investment);
    leverageFallback.requestedInvestment = investment;
    leverageFallback.selectedLeverage = leverage;
    leverageFallback.leverageReductionActivated = Boolean(plan.leverageReductionActivated);
    leverageFallback.cloneBatch = cloneBatch;
    leverageFallback.investmentCap.finalInvestment = investment;
    if (plan.bufferApplied) {
      const event = {
        source,
        leverage,
        publishedPairLimit: pairLimit,
        effectivePairLimit: plan.pairLimit,
        pairLimitSource: plan.pairLimitSource,
        cloneCount: plan.cloneCount,
        previousInvestment: freeNum,
        finalInvestment: investment,
        exchangeMaxInvestment: plan.maximumInvestment,
        minimumInvestment: plan.minimumInvestment,
        bufferBps: plan.bufferBps,
        availableCapital: freeNum,
        deployableCapital: plan.deployableInvestment,
        reservedCapital: plan.reservedInvestment,
        totalInvestment: plan.totalInvestment,
        idleCapitalEstimate: plan.unusedInvestment,
      };
      leverageFallback.investmentCap.applied = true;
      leverageFallback.investmentCap.adjustmentCount += 1;
      leverageFallback.investmentCap.events.push(event);
      console.log(JSON.stringify({ leverageReductionSafetyBuffer: event }));
    }
    return requestedInvestment != null && requestedInvestment > 0;
  };

  if (requestedInvestment == null || requestedInvestment <= 0) {
    return {
      message: "Invalid requested investment — skip create",
      pair: `${base}_${quote}`,
      investment,
      leverage,
      leverageFallback,
      lastProfit: profit,
    };
  }

  // Query the same zero-investment range that Pionex displays in its UI.
  // The range query deliberately uses quote_investment="0", extra_margin=false
  // and every other current grid setting unchanged. This exposes the
  // user-visible min/max trading-capital range without substituting
  // estimate_investment or an inferred/margin-adjusted amount.
  while (true) {
    const uiRangeData = buildUiInvestmentRangeProbeData(buildCheckBuOrderData("0"));
    lastUiRangeBody = { base, quote, buOrderData: uiRangeData };
    let uiRangeRaw;
    try {
      uiRangeRaw = await signedPost(
        "/api/v1/bot/orders/futuresGrid/checkParams",
        lastUiRangeBody,
      );
    } catch (e) {
      uiRangeRaw = e.response?.data || { message: e.message, result: false };
    }

    const uiBounds = readUiDisplayedInvestmentBounds(uiRangeRaw);
    const probeAudit = {
      leverage,
      requestedInvestment: investment,
      availableCapital: freeNum,
      quoteInvestmentQuery: uiRangeData.quote_investment,
      extraMargin: uiRangeData.extra_margin,
      minInvestment: uiBounds.minInvestment,
      maxInvestment: uiBounds.maxInvestment,
      validUiRangeResponse: uiBounds.valid,
      validationResult: uiRangeRaw?.result ?? null,
      validationMessage: uiRangeRaw?.message || null,
    };
    leverageFallback.rangeProbes.push(probeAudit);
    console.log(JSON.stringify({ uiDisplayedInvestmentRange: probeAudit }));

    if (!uiBounds.valid) {
      return {
        message: "Pionex UI-displayed investment maximum unavailable — skip create",
        pair: `${base}_${quote}`,
        availableCapital: freeNum,
        investment,
        leverage,
        leverageFallback,
        lastProfit: profit,
        uiRangeBody: lastUiRangeBody,
        uiRangeResult: uiRangeRaw,
      };
    }

    leverageFallback.uiDisplayedMinInvestment = uiBounds.minInvestment;
    leverageFallback.uiDisplayedMinInvestmentExact = uiBounds.minInvestmentExact;
    leverageFallback.uiDisplayedMaxInvestment = uiBounds.maxInvestment;
    leverageFallback.maxInvestment = uiBounds.maxInvestment;

    const uiMaximum = uiBounds.maxInvestmentExact ?? uiBounds.maxInvestment;
    const effectiveMaximum = stricterFullCheckMax != null &&
      exceedsExchangeMaxInvestment(uiMaximum, stricterFullCheckMax)
      ? stricterFullCheckMax
      : uiMaximum;
    const clonePlan = planFuturesGridCloneBatch({
      availableInvestment: freeNum,
      maximumInvestment: effectiveMaximum,
      minimumInvestment: uiBounds.minInvestmentExact ?? uiBounds.minInvestment,
      pairLimit: effectivePairLimit,
      pairLimitSource,
      leverage,
      minimumLeverage: MIN_FUTURES_GRID_LEVERAGE,
      quoteToUsdtRate,
      decimals: investmentPrecision,
      bufferBps: INVESTMENT_SAFETY_BUFFER_BPS,
      leverageReductionActivated,
    });
    if (clonePlan.action === "skip") {
      return {
        message: "Pionex Futures Grid clone batch cannot satisfy exchange investment limits — skip create",
        pair: `${base}_${quote}`,
        availableCapital: freeNum,
        leverage,
        clonePlan,
        leverageFallback,
        lastProfit: profit,
        uiRangeBody: lastUiRangeBody,
        uiRangeResult: uiRangeRaw,
      };
    }
    if (clonePlan.action === "reduce_leverage") {
      leverageReductionActivated = true;
      leverageFallback.leverageReductionActivated = true;
      const previousLeverage = leverage;
      leverage = stepDownLeverage(leverage);
      stricterFullCheckMax = null;
      const step = {
        source: "clone_capacity_exhausted",
        fromLeverage: previousLeverage,
        toLeverage: leverage,
        requiredCloneCount: clonePlan.requiredCloneCount,
        initialRequiredCloneCount: clonePlan.initialRequiredCloneCount,
        postReserveRequiredCloneCount: clonePlan.postReserveRequiredCloneCount,
        pairLimit: clonePlan.pairLimit,
        effectiveCloneLimit: clonePlan.effectiveCloneLimit,
        postReserveCloneLimit: clonePlan.postReserveCloneLimit,
        deployableCapital: clonePlan.deployableInvestment,
        reservedCapital: clonePlan.reservedInvestment,
        availableCapital: freeNum,
        uiDisplayedMaxInvestment: uiBounds.maxInvestment,
      };
      leverageFallback.applied = true;
      leverageFallback.selectedLeverage = leverage;
      leverageFallback.steps.push(step);
      console.log(JSON.stringify({ leverageFallbackStep: step }));
      continue;
    }
    if (!recordCloneBatch(clonePlan, "ui_displayed_max_investment")) {
      return {
        message: "Invalid per-clone investment in batch plan — skip create",
        pair: `${base}_${quote}`,
        clonePlan,
        leverageFallback,
        lastProfit: profit,
      };
    }
    const uiLimit = resolveInvestmentLimit({
      requestedInvestment: investment,
      maximumInvestment: effectiveMaximum,
      minimumInvestment: uiBounds.minInvestmentExact ?? uiBounds.minInvestment,
      leverage,
      minimumLeverage: MIN_FUTURES_GRID_LEVERAGE,
      bufferBps: INVESTMENT_SAFETY_BUFFER_BPS,
      decimals: investmentPrecision,
    });
    if (uiLimit.action !== "keep") {
      return {
        message: "Clone batch planner and exchange investment-limit guard disagree — skip create",
        pair: `${base}_${quote}`,
        investment,
        clonePlan,
        investmentLimitDecision: uiLimit,
        leverageFallback,
        lastProfit: profit,
      };
    }

    // The full-investment validator remains mandatory after the UI range fits.
    // If it exposes a stricter maximum, re-plan the entire clone batch against
    // that maximum and repeat both validations before any create.
    lastCheckBody = { base, quote, buOrderData: buildCheckBuOrderData() };
    try {
      checkRaw = await signedPost(
        "/api/v1/bot/orders/futuresGrid/checkParams",
        lastCheckBody,
      );
    } catch (e) {
      checkRaw = e.response?.data || { message: e.message, result: false };
    }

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

    const fullCheckBounds = readFuturesGridInvestmentBounds(checkRaw);
    leverageFallback.fullAmountCheckMaxInvestment = fullCheckBounds.maxInvestment;
    leverageFallback.selectedLeverage = leverage;

    if (fullCheckBounds.maxInvestment != null) {
      const uiMaximum = uiBounds.maxInvestmentExact ?? uiBounds.maxInvestment;
      const fullMaximum = fullCheckBounds.maxInvestmentExact ?? fullCheckBounds.maxInvestment;
      const effectiveMaximum = exceedsExchangeMaxInvestment(uiMaximum, fullMaximum)
        ? fullMaximum
        : uiMaximum;
      const fullPlan = planFuturesGridCloneBatch({
        availableInvestment: freeNum,
        maximumInvestment: effectiveMaximum,
        minimumInvestment: fullCheckBounds.minInvestmentExact ??
          fullCheckBounds.minInvestment ?? uiBounds.minInvestmentExact ?? uiBounds.minInvestment,
        pairLimit: effectivePairLimit,
        pairLimitSource,
        leverage,
        minimumLeverage: MIN_FUTURES_GRID_LEVERAGE,
        quoteToUsdtRate,
        decimals: investmentPrecision,
        bufferBps: INVESTMENT_SAFETY_BUFFER_BPS,
        leverageReductionActivated,
      });
      if (fullPlan.action === "skip") {
        return {
          message: "Full-amount check produced unsafe clone-batch investment bounds — skip create",
          pair: `${base}_${quote}`,
          availableCapital: freeNum,
          investment,
          uiDisplayedMaxInvestment: uiBounds.maxInvestment,
          fullAmountCheckMaxInvestment: fullCheckBounds.maxInvestment,
          leverage,
          clonePlan: fullPlan,
          leverageFallback,
          lastProfit: profit,
          checkBody: lastCheckBody,
          checkResult: checkRaw,
        };
      }
      if (fullPlan.action === "reduce_leverage") {
        leverageReductionActivated = true;
        leverageFallback.leverageReductionActivated = true;
        const previousLeverage = leverage;
        leverage = stepDownLeverage(leverage);
        stricterFullCheckMax = null;
        const step = {
          source: "stricter_full_check_clone_capacity_exhausted",
          fromLeverage: previousLeverage,
          toLeverage: leverage,
          requiredCloneCount: fullPlan.requiredCloneCount,
          initialRequiredCloneCount: fullPlan.initialRequiredCloneCount,
          postReserveRequiredCloneCount: fullPlan.postReserveRequiredCloneCount,
          pairLimit: fullPlan.pairLimit,
          effectiveCloneLimit: fullPlan.effectiveCloneLimit,
          postReserveCloneLimit: fullPlan.postReserveCloneLimit,
          deployableCapital: fullPlan.deployableInvestment,
          reservedCapital: fullPlan.reservedInvestment,
          uiDisplayedMaxInvestment: uiBounds.maxInvestment,
          fullAmountCheckMaxInvestment: fullCheckBounds.maxInvestment,
          validationResult: checkRaw.result,
          validationMessage: checkRaw.message || null,
        };
        leverageFallback.applied = true;
        leverageFallback.selectedLeverage = leverage;
        leverageFallback.steps.push(step);
        console.log(JSON.stringify({ leverageFallbackStep: step }));
        continue;
      }
      const investmentChanged = fullPlan.investmentPerClone !== investment ||
        fullPlan.cloneCount !== cloneBatch?.cloneCount;
      if (!recordCloneBatch(fullPlan, "stricter_full_amount_check_max_investment")) {
        return {
          message: "Full-amount clone-batch investment could not be applied safely — skip create",
          pair: `${base}_${quote}`,
          clonePlan: fullPlan,
          leverageFallback,
          lastProfit: profit,
        };
      }
      if (effectiveMaximum !== uiMaximum) stricterFullCheckMax = fullMaximum;
      if (investmentChanged) {
        clonePlanAdjustments += 1;
        if (clonePlanAdjustments > MAX_ONE_X_CAP_ADJUSTMENTS) {
          return {
            message: "Full-amount clone-batch plan did not converge within the adjustment limit — skip create",
            pair: `${base}_${quote}`,
            clonePlan: fullPlan,
            leverageFallback,
            lastProfit: profit,
          };
        }
        continue;
      }
    }

    // The UI range query is the source of the allowed ceiling. The full check
    // may omit max_investment on a successful response; it still has to accept
    // the requested investment before the create endpoint is called.
    break;
  }

  if (checkRaw && checkRaw.result === false) {
    const msg = String(checkRaw.message || "");
    const minInv = toNum(checkRaw.data?.min_investment ?? checkRaw.data?.minInvestment);
    if (
      /less than min investment/i.test(msg) &&
      minInv != null &&
      minInv > toNum(investment)
    ) {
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
    const parsedSpendDp = parseSpendingPrecision(msg);
    const exchangeRecommendedMinimum =
      checkRaw.data?.min_investment ??
      checkRaw.data?.minInvestment ??
      leverageFallback.uiDisplayedMinInvestmentExact;
    const fallbackSpendDp = parsedSpendDp == null && isSpendingPrecisionError(msg)
      ? decimalPlacesFromExchangeAmount(exchangeRecommendedMinimum)
      : null;
    const spendDp = parsedSpendDp ?? fallbackSpendDp;
    const spendingPrecisionSource = parsedSpendDp != null
      ? "pair-specific_checkParams_explicit_spending_precision"
      : fallbackSpendDp != null
        ? "exchange_recommended_minimum_investment_decimal_scale_fallback"
        : null;
    if (isSpendingPrecisionError(msg) && spendDp == null) {
      const precisionFallbackFailure = {
        pair: `${base}_${quote}`,
        quoteCurrency: quote,
        validatorMessage: msg,
        exchangeRecommendedMinimum: exchangeRecommendedMinimum == null
          ? null : String(exchangeRecommendedMinimum),
        fallbackPrecision: null,
        action: "skip_create_missing_trustworthy_exchange_minimum_precision",
      };
      console.log(JSON.stringify({ quoteInvestmentPrecisionFallback: precisionFallbackFailure }));
      return {
        message: "Pionex spending precision could not be parsed and the exchange-recommended minimum has no usable decimal scale — skip create",
        pair: `${base}_${quote}`,
        precisionFallback: precisionFallbackFailure,
        leverageFallback,
        checkBody: lastCheckBody,
        checkResult: checkRaw,
      };
    }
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
          validatorMaxDecimals: parsedSpendDp,
          selectedMaxDecimals: spendDp,
          precisionSource: spendingPrecisionSource,
          exchangeRecommendedMinimum: exchangeRecommendedMinimum == null
            ? null : String(exchangeRecommendedMinimum),
          returnedMinInvestment: initialBounds.minInvestment,
          returnedMaxInvestment: initialBounds.maxInvestment,
        },
      }));

      investmentPrecision = Math.min(investmentPrecision, spendDp);
      investment = roundInvestment(investmentBudget, quote, investmentPrecision);
      console.log(JSON.stringify({
        quoteInvestmentPrecisionNormalized: {
          pair: `${base}_${quote}`,
          quoteCurrency: quote,
          marginCurrency: isCoinMargined ? quote : "USDT/USDC quote margin",
          source: spendingPrecisionSource,
          exchangeRecommendedMinimum: exchangeRecommendedMinimum == null
            ? null : String(exchangeRecommendedMinimum),
          originalInvestment: precisionRejectedInvestment,
          normalizedInvestment: investment,
          maxDecimals: spendDp,
          availableCapital: String(freeNum),
          validatorMessage: msg,
        },
      }));
      requestedInvestment = toNum(investment);
      leverageFallback.requestedInvestment = investment;
      leverageFallback.investmentPrecision = investmentPrecision;
      if (cloneBatch) {
        cloneBatch = {
          ...cloneBatch,
          investmentPerClone: investment,
          finalInvestmentPerClone: investment,
          finalTotalInvestment: multiplyDecimalStringByInteger(
            investment,
            cloneBatch.cloneCount,
            investmentPrecision,
          ),
          precisionAdjusted: true,
        };
        leverageFallback.cloneBatch = cloneBatch;
        leverageFallback.investmentCap.finalInvestment = investment;
      }

      if (cloneBatch) {
        const precisionPlan = planFuturesGridCloneBatch({
          availableInvestment: freeNum,
          maximumInvestment: cloneBatch.maximumInvestment,
          minimumInvestment: cloneBatch.minimumInvestment,
          pairLimit: effectivePairLimit,
          pairLimitSource,
          leverage,
          minimumLeverage: MIN_FUTURES_GRID_LEVERAGE,
          quoteToUsdtRate,
          decimals: investmentPrecision,
          bufferBps: INVESTMENT_SAFETY_BUFFER_BPS,
          leverageReductionActivated,
        });
        if (
          precisionPlan.action !== "create_batch" ||
          precisionPlan.cloneCount !== cloneBatch.cloneCount ||
          precisionPlan.investmentPerClone !== investment
        ) {
          return {
            message: "Spending-precision adjustment changed the safe clone plan — skip create",
            pair: `${base}_${quote}`,
            availableCapital: freeNum,
            investment,
            investmentPrecision,
            priorCloneBatch: cloneBatch,
            precisionClonePlan: precisionPlan,
            leverageFallback,
            checkBody: lastCheckBody,
            checkResult: checkRaw,
          };
        }
        cloneBatch = {
          ...precisionPlan,
          finalInvestmentPerClone: investment,
          finalTotalInvestment: multiplyDecimalStringByInteger(
            investment,
            precisionPlan.cloneCount,
            investmentPrecision,
          ),
          precisionAdjusted: true,
        };
        leverageFallback.cloneBatch = cloneBatch;
        leverageFallback.investmentCap.finalInvestment = investment;
      }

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
        leverageFallback.precisionFallbackCheckParamsMaxDecimals = parsedSpendDp;
      leverageFallback.precisionFallbackSelectedMaxDecimals = spendDp;
      leverageFallback.precisionFallbackSource = spendingPrecisionSource;
        if (cloneBatch) {
          cloneBatch = {
            ...cloneBatch,
            investmentPerClone: investment,
            finalInvestmentPerClone: investment,
            finalTotalInvestment: multiplyDecimalStringByInteger(
              investment,
              cloneBatch.cloneCount,
              investmentPrecision,
            ),
            precisionOnlyCreateFallback: true,
          };
          leverageFallback.cloneBatch = cloneBatch;
          leverageFallback.investmentCap.finalInvestment = investment;
        }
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
    if (checkRaw && checkRaw.result === false) {
      const reason = exchangeReason(checkRaw);
      const minInvestmentRaw =
        checkRaw.data?.min_investment ?? checkRaw.data?.minInvestment;
      const minInvestment = toNum(minInvestmentRaw);
      if (
        /less than min investment/i.test(String(checkRaw.message || "")) &&
        minInvestment != null &&
        minInvestment > toNum(investment)
      ) {
        const minimumAtSpendingPrecision = ceilDecimalString(
          minInvestmentRaw,
          investmentPrecision,
        );
        const minimumAtSpendingPrecisionNum = toNum(minimumAtSpendingPrecision);
        if (
          minimumAtSpendingPrecisionNum != null &&
          minimumAtSpendingPrecisionNum > toNum(investment)
        ) {
          return {
            message: "No valid per-clone investment fits the planned batch allocation at Pionex spending precision — skip create",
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
            additionalCapitalRequired: minimumAtSpendingPrecisionNum - toNum(investment),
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

  if (checkRaw?.result !== true) {
    return {
      message: "Final Pionex checkParams validation is not explicitly successful — skip create",
      pair: `${base}_${quote}`,
      investment,
      investmentPrecision,
      leverageFallback,
      checkBody: lastCheckBody,
      checkResult: checkRaw,
    };
  }

  if (!cloneBatch || cloneBatch.action !== "create_batch" ||
      !Number.isSafeInteger(cloneBatch.cloneCount) || cloneBatch.cloneCount < 1) {
    return {
      message: "Clone batch was not safely planned — skip create",
      pair: `${base}_${quote}`,
      cloneBatch,
      leverageFallback,
      lastBotId: lastBot.buOrderId,
    };
  }

  const createdBotIds = [];
  const cloneVerifications = [];
  let lastOrder = null;
  let lastRaw = null;
  let lastStopConfigVerification = null;

  for (let cloneIndex = 0; cloneIndex < cloneBatch.cloneCount; cloneIndex += 1) {
    // The first iteration requires an empty running list. Later iterations may
    // see only bot IDs already created by this exact serialized workflow run.
    let finalRunningResult;
    try {
      // Only the newest page is needed here: any external bot created since
      // the previous check must be newest. The final reconciliation paginates
      // the complete running list once after the batch.
      finalRunningResult = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, pionex);
    } catch (error) {
      return {
        message: createdBotIds.length
          ? "PARTIAL BOT BATCH CREATED — running-order recheck failed; remaining creates stopped"
          : "Could not verify running-order list before create — skip safely",
        pair: `${base}_${quote}`,
        createdBotCount: createdBotIds.length,
        intendedCloneCount: cloneBatch.cloneCount,
        createdBotIds,
        error: error?.message || String(error),
        cloneBatch,
        leverageFallback,
      };
    }
    const createdIdSet = new Set(createdBotIds.map(String));
    const unexpectedRunning = finalRunningResult.orders.filter((item) =>
      !item?.buOrderId || !createdIdSet.has(String(item.buOrderId))
    );
    const runningPageOrderVerified = finalRunningResult.orders.length === 0
      ? !finalRunningResult.hasMore
      : finalRunningResult.newestFirst === true;
    if (!runningPageOrderVerified || unexpectedRunning.length > 0) {
      return {
        message: createdBotIds.length
          ? "PARTIAL BOT BATCH CREATED — newest running-order page was not verifiable or an unexpected running bot appeared; remaining creates stopped"
          : unexpectedRunning.length
            ? "A futures-grid bot appeared during validation — skip create"
            : "Newest running-order page could not be verified — skip safely",
        pair: `${base}_${quote}`,
        createdBotCount: createdBotIds.length,
        intendedCloneCount: cloneBatch.cloneCount,
        createdBotIds,
        unexpectedRunningCount: unexpectedRunning.length,
        cloneBatch,
        leverageFallback,
      };
    }

    const createBody = { base, quote, note: BOT_NOTE, buOrderData: buildCreateBuOrderData() };
    let raw;
    try {
      // Create is non-idempotent. Any transport/transient ambiguity stops the
      // batch immediately; never retry or submit another clone after ambiguity.
      raw = await signedPost("/api/v1/bot/orders/futuresGrid/create", createBody);
    } catch (error) {
      const errorPayload = error?.response?.data || {
        message: error?.message || String(error),
        status: error?.status ?? null,
        outcome: "unknown_after_create_request",
      };
      return {
        message: "CREATE OUTCOME UNKNOWN — request may have reached Pionex; remaining clone creates stopped and automatic retry is disabled",
        pair: `${base}_${quote}`,
        createdBotCount: createdBotIds.length,
        intendedCloneCount: cloneBatch.cloneCount,
        createdBotIds,
        lastBotId: lastBot.buOrderId,
        leverage,
        investment,
        createResult: errorPayload,
        cloneBatch,
        leverageFallback,
      };
    }

    if (raw?.result === false && isTransientCreateError(raw)) {
      return {
        message: "CREATE OUTCOME UNKNOWN — Pionex returned a transient create error; remaining clone creates stopped and automatic retry is disabled",
        pair: `${base}_${quote}`,
        createdBotCount: createdBotIds.length,
        intendedCloneCount: cloneBatch.cloneCount,
        createdBotIds,
        lastBotId: lastBot.buOrderId,
        leverage,
        investment,
        createResult: raw,
        cloneBatch,
        leverageFallback,
      };
    }

    const order = raw?.data || raw || {};
    // The Pionex API envelope defines result:boolean. An order ID without an
    // explicit result:true is not a confirmed create acknowledgement.
    const ok = isConfirmedCreateAck(raw);
    if (!ok) {
      const reason = exchangeReason(raw, checkRaw);
      if (isAmbiguousCreateAck(raw)) {
        return {
          message: "CREATE OUTCOME UNKNOWN — Pionex response did not confirm a successful create acknowledgement; remaining clone creates stopped and automatic retry is disabled",
          pair: `${base}_${quote}`,
          createdBotCount: createdBotIds.length,
          intendedCloneCount: cloneBatch.cloneCount,
          createdBotIds,
          failedCloneIndex: cloneIndex + 1,
          lastBotId: lastBot.buOrderId,
          suspectedBotId: order?.buOrderId || null,
          leverage,
          investment,
          createResult: raw,
          cloneBatch,
          leverageFallback,
        };
      }
      return {
        message: createdBotIds.length
          ? `PARTIAL BOT BATCH CREATED — Pionex rejected clone ${cloneIndex + 1} of ${cloneBatch.cloneCount}${reason ? `: ${reason}` : ""}`
          : reason ? `CREATE FAILED: ${reason}` : "CREATE FAILED",
        pair: `${base}_${quote}`,
        createdBotCount: createdBotIds.length,
        intendedCloneCount: cloneBatch.cloneCount,
        createdBotIds,
        failedCloneIndex: cloneIndex + 1,
        lastBotId: lastBot.buOrderId,
        lastProfit: profit,
        profitSource,
        profitabilityStatus: profitabilityDecision.status,
        profitabilityReason: profitabilityDecision.reason,
        leverage,
        investment,
        createResult: raw,
        cloneBatch,
        leverageFallback,
      };
    }

    createdBotIds.push(String(order.buOrderId));
    lastOrder = order;
    lastRaw = raw;
    const expectedCloneConfiguration = {
      ...resolvedStops,
      buOrderId: order.buOrderId,
      base,
      quote,
      top,
      bottom,
      row: rowCount,
      gridType,
      trend,
      leverage,
      quoteInvestment: investment,
      extraMargin: "0",
      investmentFrom: "USER",
      ...(isCoinMargined
        ? {
            investCoin: quote,
            cateType: "FUTURE_GRID_COIN_MARGINED",
          }
        : {}),
    };
    lastStopConfigVerification = await verifyCreatedStopConfiguration(
      order.buOrderId,
      expectedCloneConfiguration,
    );
    cloneVerifications.push({
      cloneIndex: cloneIndex + 1,
      verified: lastStopConfigVerification.verified,
      status: lastStopConfigVerification.status,
      checks: lastStopConfigVerification.checks,
      attempts: lastStopConfigVerification.attempts,
    });
    if (!lastStopConfigVerification.verified) {
      return {
        message: "BOT CREATED BUT STRATEGY / TAKE-PROFIT / STOP-LOSS CONFIGURATION NOT VERIFIED — remaining clone creates stopped",
        pair: `${base}_${quote}`,
        createdBotCount: createdBotIds.length,
        intendedCloneCount: cloneBatch.cloneCount,
        createdBotIds,
        lastBotId: lastBot.buOrderId,
        lastProfit: profit,
        profitSource,
        profitabilityStatus: profitabilityDecision.status,
        profitabilityReason: profitabilityDecision.reason,
        leverage,
        investment,
        cloneBatch,
        cloneVerifications,
        stopConfigVerification: lastStopConfigVerification,
        createResult: raw,
        leverageFallback,
      };
    }
  }

  let finalOrderVisibility;
  try {
    const finalRunningResult = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, pionex, { maxPages: 100 });
    const runningIds = new Set(
      finalRunningResult.orders
        .map((item) => item?.buOrderId)
        .filter(Boolean)
        .map(String),
    );
    const finishedVerifiedIds = new Set(
      cloneVerifications
        .filter((item) => item.verified &&
          String(item.status || "").toLowerCase() === BOT_ORDER_STATUS.FINISHED)
        .map((item) => createdBotIds[item.cloneIndex - 1])
        .filter(Boolean)
        .map(String),
    );
    const missingCreatedIds = createdBotIds.filter((id) =>
      !runningIds.has(String(id)) && !finishedVerifiedIds.has(String(id))
    );
    const createdIdSet = new Set(createdBotIds.map(String));
    const unexpectedRunningAfterBatch = finalRunningResult.orders.filter((item) =>
      !item?.buOrderId || !createdIdSet.has(String(item.buOrderId))
    );
    finalOrderVisibility = {
      runningOrderCount: finalRunningResult.orders.length,
      finishedDetailVerifiedCount: finishedVerifiedIds.size,
      missingCreatedIds,
      unexpectedRunningCount: unexpectedRunningAfterBatch.length,
      runningListComplete: !finalRunningResult.hasMore,
      everyCreatedIdReconciled: missingCreatedIds.length === 0,
    };
    if (
      finalRunningResult.hasMore ||
      missingCreatedIds.length > 0 ||
      unexpectedRunningAfterBatch.length > 0
    ) {
      return {
        message: "BOT CREATED BUT RUNNING-ORDER VISIBILITY NOT VERIFIED — batch complete but exchange order-list reconciliation is incomplete",
        pair: `${base}_${quote}`,
        createdBotCount: createdBotIds.length,
        intendedCloneCount: cloneBatch.cloneCount,
        createdBotIds,
        finalOrderVisibility,
        cloneBatch,
        leverageFallback,
        cloneVerifications,
      };
    }
  } catch (error) {
    return {
      message: "BOT CREATED BUT RUNNING-ORDER VISIBILITY NOT VERIFIED — final exchange order-list check failed",
      pair: `${base}_${quote}`,
      createdBotCount: createdBotIds.length,
      intendedCloneCount: cloneBatch.cloneCount,
      createdBotIds,
      finalOrderVisibilityError: error?.message || String(error),
      cloneBatch,
      leverageFallback,
      cloneVerifications,
    };
  }

  const createdTop = lastOrder?.buOrderData?.top || top;
  const createdBottom = lastOrder?.buOrderData?.bottom || bottom;
  return {
    message: `BOT CREATED (${createdBotIds.length} same-parameter Futures Grid clones; all persisted settings verified)`,
    pair: `${base}_${quote}`,
    lastBotId: lastBot.buOrderId,
    lastProfit: profit,
    profitSource,
    profitabilityStatus: profitabilityDecision.status,
    profitabilityReason: profitabilityDecision.reason,
    profitDebug: { ...extracted, settlement },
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
    totalInvestment: cloneBatch.finalTotalInvestment ?? cloneBatch.totalInvestment,
    unusedInvestment: cloneBatch.unusedInvestment,
    cloneCount: createdBotIds.length,
    createdBotIds,
    cloneBatch,
    investmentPrecision,
    freeBefore: freeNum,
    leverage,
    leverageFallback,
    spendingPrecisionValidation: {
      source: "pair-specific futuresGrid/checkParams response",
      quoteCurrency: quote,
      maxDecimals: investmentPrecision,
      normalizedInvestment: investment,
      availableCapital: String(freeNum),
      validatorResult: checkRaw?.result ?? null,
    },
    maxInvestment: leverageFallback.uiDisplayedMaxInvestment,
    uiDisplayedMinInvestment: leverageFallback.uiDisplayedMinInvestment,
    uiDisplayedMaxInvestment: leverageFallback.uiDisplayedMaxInvestment,
    fullAmountCheckMaxInvestment: leverageFallback.fullAmountCheckMaxInvestment,
    investmentLimitSource: leverageFallback.limitSource,
    tp: profitStop,
    tpType: profitStopType,
    tpSource: profitStopSource,
    sl: lossStop,
    slType: lossStopType,
    slSource: lossStopSource,
    resolvedStops,
    stopConfigVerification: lastStopConfigVerification,
    cloneVerifications,
    finalOrderVisibility,
    note: BOT_NOTE,
    buOrderId: lastOrder?.buOrderId || null,
    status: lastOrder?.status || null,
    checkResult: checkRaw,
    createResult: lastRaw,
  };
}

run()
  .then((result) => {
    const out = { ...actorMeta(), ...result };
    console.log(JSON.stringify(out, null, 2));
    if (
      out.message === "CREATE FAILED" ||
      String(out.message || "").startsWith("CREATE FAILED") ||
      String(out.message || "").includes("NOT VERIFIED") ||
      String(out.message || "").includes("CREATE OUTCOME UNKNOWN") ||
      String(out.message || "").includes("PARTIAL BOT BATCH CREATED") ||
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
