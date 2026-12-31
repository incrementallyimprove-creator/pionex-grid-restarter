import { BOT_ORDER_STATUS, fetchBotOrders } from "./pionex-bot-orders.mjs";
import { pionexFetch } from "./pionex-account-enabled.mjs";

// TradingView-matched HV safety gate for the futures-grid restarter.
//
// Gate formula (validated against TradingView for the user's setup):
//   HV = 100 * populationStdev(log(C_t / C_{t-1}), 60) * sqrt(365)
//
// The gate:
//   1) finds the most recently closed/finished bot,
//   2) identifies its pair,
//   3) resolves the canonical Pionex PERP symbol dynamically from the public symbol list,
//   4) fetches 61 one-minute futures candles for that canonical symbol,
//   5) calculates 60 one-minute log returns,
//   6) blocks restart when HV >= HV_THRESHOLD.
//
// This file does NOT create, modify, or restart any bot.

const HV_LENGTH = 60;
const HV_THRESHOLD = Number(process.env.HV_THRESHOLD || "21");
const MIN_GAP_MS = 220;
const API_REQUEST_TIMEOUT_MS = 15_000;
const MAX_KLINE_AGE_MS = 180_000;

const API_KEY = process.env.PIONEX_API_KEY;
const API_SECRET = process.env.PIONEX_API_SECRET;
if (!API_KEY || !API_SECRET) {
  console.error("Set PIONEX_API_KEY and PIONEX_API_SECRET");
  process.exit(2);
}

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
  const params = new URLSearchParams(query);
  params.set("timestamp", timestamp);
  const sorted = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const queryString = "?" + new URLSearchParams(sorted).toString();
  return {
    signature: await hmacSha256Hex(API_SECRET, method + path + queryString + body),
    queryString,
  };
}

async function request(method, path, query = "", body = "", signed = true) {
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
    headers["Accept"] = "application/json";
    headers["User-Agent"] = "Mozilla/5.0";
    headers["Referer"] = "https://www.pionex.com/";
    headers["Origin"] = "https://www.pionex.com/";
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

function timestampMillis(value) {
  if (value == null || value === "") return null;
  let numeric = Number(value);
  if (!Number.isFinite(numeric)) numeric = Date.parse(String(value));
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  // Pionex timestamps are normally milliseconds; accept Unix seconds too.
  return numeric < 1e12 ? numeric * 1000 : numeric;
}

function populationStdev(values) {
  if (!values.length) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, x) => sum + (x - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function normalizePart(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\.PERP$/i, "")
    .replace(/_PERP$/i, "")
    .replace(/-PERP$/i, "");
}

function normalizeName(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function symbolList(r) {
  return Array.isArray(r?.data?.symbols) ? r.data.symbols : [];
}

function extractBotSymbol(bot) {
  const values = [bot?.symbol, bot?.displaySymbol, bot?.contractSymbol, bot?.pair];
  for (const value of values) {
    const s = String(value || "").trim();
    if (s) return s.toUpperCase();
  }
  return null;
}

async function resolveCanonicalPerpSymbol(lastBot, base, quote) {
  const symbolsResponse = await request(
    "GET",
    "/api/v1/common/symbols",
    "type=PERP&status=TRADING",
    "",
    false,
  );

  if (!symbolsResponse?.result) {
    throw new Error("common symbols response was not successful");
  }

  const symbols = symbolList(symbolsResponse);
  if (!symbols.length) {
    throw new Error("no TRADING PERP symbols returned by common symbols endpoint");
  }

  const botSymbol = extractBotSymbol(lastBot);
  const normalizedBotSymbol = normalizePart(botSymbol);
  if (normalizedBotSymbol) {
    const direct = symbols.find((x) => normalizePart(x?.symbol) === normalizedBotSymbol);
    if (direct?.symbol) {
      return { symbol: String(direct.symbol), source: "finished-bot-symbol" };
    }
  }

  const candidates = symbols.filter((x) => {
    const xQuote = normalizePart(x?.quoteCurrency);
    const xBase = normalizePart(x?.baseCurrency);
    return xQuote === quote && (xBase === base || normalizeName(x?.name) === normalizeName(base));
  });

  if (candidates.length === 1) {
    return { symbol: String(candidates[0].symbol), source: "base/quote-or-name" };
  }

  const nameMatches = candidates.filter((x) => normalizeName(x?.name) === normalizeName(base));
  if (nameMatches.length === 1) {
    return { symbol: String(nameMatches[0].symbol), source: "display-name" };
  }

  const exactConstructed = symbols.filter(
    (x) => normalizePart(x?.symbol) === `${base}_${quote}_PERP`,
  );
  if (exactConstructed.length === 1) {
    return { symbol: String(exactConstructed[0].symbol), source: "canonical-construction" };
  }

  throw new Error(
    `cannot resolve canonical PERP symbol for bot pair ${base}_${quote}; candidates=${candidates
      .map((x) => x?.symbol)
      .filter(Boolean)
      .join(",") || "none"}`,
  );
}

async function main() {
  if (!Number.isFinite(HV_THRESHOLD) || !(HV_THRESHOLD > 0)) {
    throw new Error(`Invalid HV_THRESHOLD=${HV_THRESHOLD}`);
  }

  const verifyFinishedOnly = process.argv.includes("--verify-finished");
  if (!verifyFinishedOnly) {
    const runningResult = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, request);
    const running = runningResult.orders;
    console.log("BOT_ORDERS status=running pages=" + runningResult.pages + " futures_grid=" + running.length + " hasMore=" + runningResult.hasMore);
    if (runningResult.hasMore && running.length === 0) {
      console.log("HV_GATE=BLOCK reason=running_orders_incomplete");
      return 10;
    }
    if (running.length) {
      console.log("HV_GATE=PASS reason=running_bot_exists");
      console.log("The restarter will independently skip because a futures-grid bot is already running.");
      return 0;
    }
  } else {
    console.log("HV_GATE_MODE=verify_finished_only (read-only; running-bot check bypassed for diagnosis)");
  }

  const finishedResult = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, request);
  const finished = finishedResult.orders;
  console.log("BOT_ORDERS status=finished pages=" + finishedResult.pages + " futures_grid=" + finished.length + " hasMore=" + finishedResult.hasMore + " newestFirst=" + finishedResult.newestFirst);
  if (finishedResult.hasMore && finishedResult.newestFirst !== true) {
    console.log("HV_GATE=BLOCK reason=finished_order_newest_first_unverified");
    return 10;
  }
  if (!finished.length) {
    console.log("HV_GATE=BLOCK reason=no_finished_bots status=finished");
    return 10;
  }

  const lastBot = finished.sort((a, b) => (b.closeTime || 0) - (a.closeTime || 0))[0];
  const base = normalizePart(lastBot?.base);
  const quote = normalizePart(lastBot?.quote);
  if (!base || !quote) {
    console.log("HV_GATE=BLOCK reason=cannot_identify_pair");
    return 10;
  }

  const resolved = await resolveCanonicalPerpSymbol(lastBot, base, quote);
  const symbol = resolved.symbol;

  const market = await request(
    "GET",
    "/api/v1/market/klines",
    `symbol=${encodeURIComponent(symbol)}&interval=1M&limit=61`,
    "",
    false,
  );

  if (!market?.result || !Array.isArray(market?.data?.klines)) {
    console.log(`HV_GATE=BLOCK reason=invalid_klines_response symbol=${symbol} resolveSource=${resolved.source}`);
    return 10;
  }

  const rows = market.data.klines.slice(0, HV_LENGTH + 1);
  if (rows.length < HV_LENGTH + 1) {
    console.log(`HV_GATE=BLOCK reason=insufficient_klines symbol=${symbol} rows=${rows.length}`);
    return 10;
  }

  const latest = rows[0];
  const latestTimestamp = timestampMillis(latest?.time ?? latest?.timestamp);
  const ageMs = latestTimestamp == null ? null : Date.now() - latestTimestamp;
  if (latestTimestamp == null || ageMs < -60_000 || ageMs > MAX_KLINE_AGE_MS) {
    console.log(`HV_GATE=BLOCK reason=stale_or_missing_latest_kline_timestamp symbol=${symbol} latestTimestamp=${latestTimestamp} ageMs=${ageMs}`);
    return 10;
  }

  const timestamps = rows.map((row) => timestampMillis(row?.time ?? row?.timestamp));
  if (timestamps.some((time) => time == null) ||
      timestamps.some((time, index) => index > 0 &&
        (timestamps[index - 1] <= time || timestamps[index - 1] - time > 120_000))) {
    console.log(`HV_GATE=BLOCK reason=invalid_or_gapped_kline_timestamps symbol=${symbol}`);
    return 10;
  }

  const closes = rows.map((row) => Number(row?.close));
  if (closes.some((close) => !Number.isFinite(close) || close <= 0)) {
    console.log(`HV_GATE=BLOCK reason=invalid_closes symbol=${symbol} closes=${closes.filter((close) => Number.isFinite(close) && close > 0).length}`);
    return 10;
  }

  // Pionex returns newest first; the standard deviation is invariant to reversing
  // the return series, so computing adjacent ratios in the returned order is fine.
  const returns = [];
  for (let i = 1; i < closes.length; i++) {
    returns.push(Math.log(closes[i] / closes[i - 1]));
  }

  const recentReturns = returns.slice(0, HV_LENGTH);
  const sd = populationStdev(recentReturns);
  const hv = 100 * sd * Math.sqrt(365);

  const latestClose = Number(latest.close);
  const latestTime = latest.time ?? latest.timestamp ?? null;

  console.log(`pair=${base}_${quote}`);
  console.log(`symbol=${symbol}`);
  console.log(`symbolResolution=${resolved.source}`);
  console.log(`HV_60_1m=${hv.toFixed(6)}`);
  console.log(`threshold=${HV_THRESHOLD}`);
  console.log(`last_close=${latestClose}`);
  console.log(`last_timestamp=${latestTime}`);
  console.log(`last_timestamp_age_seconds=${(ageMs / 1000).toFixed(1)}`);
  console.log(`gate=${hv < HV_THRESHOLD ? "PASS" : "BLOCK"}`);
  if (hv < HV_THRESHOLD) {
    console.log("HV_GATE=PASS reason=hv_below_threshold");
    return 0;
  }
  console.log(`HV_GATE=BLOCK reason=high_volatility hv=${hv.toFixed(6)} threshold=${HV_THRESHOLD}`);
  return 10;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    const data = err?.response?.data;
    const apiCode = data?.code ?? data?.errorCode ?? data?.error_code ?? "unknown";
    const apiMessage = data?.message ?? data?.msg ?? err?.message ?? String(err);
    const httpStatus = err?.status ?? data?.status ?? "unknown";
    console.error(`HV_GATE=BLOCK reason=error httpStatus=${httpStatus} apiCode=${apiCode} apiMessage=${apiMessage}`);
    process.exit(10);
  });
