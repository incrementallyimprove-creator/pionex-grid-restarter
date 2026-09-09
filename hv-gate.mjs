import crypto from "node:crypto";

const HV_LENGTH = 60;
const HV_THRESHOLD = Number(process.env.HV_THRESHOLD ?? "21");
const MIN_GAP_MS = 220;

const API_KEY = process.env.PIONEX_API_KEY;
const API_SECRET = process.env.PIONEX_API_SECRET;

if (!API_KEY || !API_SECRET) {
  console.error("HV_GATE=BLOCK reason=missing_api_credentials");
  process.exit(2);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function populationStdev(values) {
  if (!values.length) return NaN;

  const mean =
    values.reduce((sum, value) => sum + value, 0) / values.length;

  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    values.length;

  return Math.sqrt(variance);
}

function pick(response) {
  return response?.data?.results || response?.results || [];
}

function normalizePart(value) {
  return String(value ?? "")
    .toUpperCase()
    .replace(/\.PERP$/i, "")
    .replace(/_PERP$/i, "")
    .replace(/-PERP$/i, "");
}

function signRequest(queryString) {
  return crypto
    .createHmac("sha256", API_SECRET)
    .update(queryString)
    .digest("hex");
}

async function request(path, params = {}, isPrivate = false) {
  const search = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      search.set(key, String(value));
    }
  }

  if (isPrivate) {
    search.set("timestamp", String(Date.now()));
  }

  const queryString = search.toString();
  const url =
    `https://api.pionex.com${path}` +
    (queryString ? `?${queryString}` : "");

  const headers = {
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0",
    Referer: "https://www.pionex.com/",
    Origin: "https://www.pionex.com/",
  };

  if (isPrivate) {
    headers["PIONEX-KEY"] = API_KEY;
    headers["PIONEX-SIGNATURE"] = signRequest(queryString);
  }

  const response = await fetch(url, { headers });

  const text = await response.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(
      `non_json_response status=${response.status} body=${text.slice(0, 300)}`
    );
  }

  if (!response.ok) {
    throw new Error(
      `http_${response.status} body=${JSON.stringify(json).slice(0, 500)}`
    );
  }

  if (json?.result === false) {
    throw new Error(
      `api_error code=${json?.code ?? "unknown"} message=${json?.message ?? "unknown"}`
    );
  }

  return json;
}

async function getRunningBots() {
  const response = await request(
    "/api/v1/bot/orders",
    {
      status: "RUNNING",
    },
    true
  );

  return pick(response);
}

async function getFinishedBots() {
  const response = await request(
    "/api/v1/bot/orders",
    {
      status: "FINISHED",
    },
    true
  );

  return pick(response);
}

async function getKlines(symbol) {
  await sleep(MIN_GAP_MS);

  return request("/api/v1/market/klines", {
    symbol,
    interval: "1M",
    limit: HV_LENGTH + 1,
  });
}

function getClose(candle) {
  if (Array.isArray(candle)) {
    return Number(candle[4]);
  }

  return Number(
    candle?.close ??
      candle?.closePrice ??
      candle?.c ??
      NaN
  );
}

function getTimestamp(candle) {
  if (Array.isArray(candle)) {
    return Number(candle[0]);
  }

  return Number(
    candle?.time ??
      candle?.timestamp ??
      candle?.openTime ??
      candle?.t ??
      NaN
  );
}

function getBotCloseTime(bot) {
  return Number(
    bot?.closeTime ??
      bot?.closedTime ??
      bot?.updateTime ??
      bot?.updatedTime ??
      bot?.endTime ??
      0
  );
}

function getBotPair(bot) {
  return (
    bot?.symbol ??
    bot?.pair ??
    bot?.market ??
    bot?.ticker ??
    ""
  );
}

function parsePair(pair) {
  const raw = String(pair ?? "").toUpperCase();

  // Examples supported:
  // PHA.PERP_USDT
  // IOST.PERP_USDT
  // BTC_PERP_USDT
  // BTC_USDT_PERP
  const cleaned = raw.replace(/\.PERP/g, "_PERP");

  const parts = cleaned
    .split(/[_/:-]+/)
    .map((x) => x.trim())
    .filter(Boolean);

  if (parts.length < 2) {
    throw new Error(`cannot_parse_pair=${pair}`);
  }

  let base;
  let quote;

  if (parts[1] === "PERP") {
    base = parts[0];
    quote = parts[2];
  } else if (parts[parts.length - 1] === "PERP") {
    base = parts[0];
    quote = parts[1];
  } else {
    base = parts[0];
    quote = parts[1];
  }

  base = normalizePart(base);
  quote = normalizePart(quote);

  if (!base || !quote || base === "PERP" || quote === "PERP") {
    throw new Error(`invalid_pair_parts=${pair}`);
  }

  return {
    base,
    quote,
    symbol: `${base}_${quote}_PERP`,
  };
}

async function main() {
  // Safety rule:
  // If a bot is already running, there is no restart to perform.
  // PASS allows the workflow to continue to the normal restarter,
  // which will then detect the running bot and skip it.
  const running = await getRunningBots();

  if (running.length > 0) {
    console.log("HV_GATE=PASS reason=running_bot_exists");
    return 0;
  }

  const finished = await getFinishedBots();

  if (!finished.length) {
    console.log("HV_GATE=BLOCK reason=no_finished_bot");
    return 10;
  }

  finished.sort((a, b) => getBotCloseTime(b) - getBotCloseTime(a));

  const latest = finished[0];

  const pair = getBotPair(latest);

  if (!pair) {
    console.log("HV_GATE=BLOCK reason=no_pair_on_latest_finished_bot");
    return 10;
  }

  const parsed = parsePair(pair);

  const market = await getKlines(parsed.symbol);

  const klines =
    market?.data?.klines ??
    market?.klines ??
    market?.data?.results ??
    market?.results ??
    [];

  if (!Array.isArray(klines) || klines.length < HV_LENGTH + 1) {
    console.log(
      `HV_GATE=BLOCK reason=insufficient_klines count=${klines.length}`
    );
    return 10;
  }

  // Pionex returns newest-first in the observed response.
  // Ordering does not affect standard deviation, but reverse for
  // chronological clarity.
  const candles = [...klines].reverse();

  const closes = candles.map(getClose);

  if (
    closes.length < HV_LENGTH + 1 ||
    closes.some(
      (value) => !Number.isFinite(value) || value <= 0
    )
  ) {
    console.log("HV_GATE=BLOCK reason=invalid_closes");
    return 10;
  }

  const logReturns = [];

  for (let i = 1; i < closes.length; i += 1) {
    const previous = closes[i - 1];
    const current = closes[i];

    const logReturn = Math.log(current / previous);

    if (!Number.isFinite(logReturn)) {
      console.log("HV_GATE=BLOCK reason=invalid_log_return");
      return 10;
    }

    logReturns.push(logReturn);
  }

  if (logReturns.length < HV_LENGTH) {
    console.log(
      `HV_GATE=BLOCK reason=insufficient_returns count=${logReturns.length}`
    );
    return 10;
  }

  // TradingView-matched historical volatility:
  //
  // HV = 100 × population_stdev(
  //        ln(C_t / C_(t-1))
  //      ) × sqrt(365)
  //
  // Population stdev => divisor N, not N - 1.
  const recentReturns = logReturns.slice(-HV_LENGTH);

  const sd = populationStdev(recentReturns);

  if (!Number.isFinite(sd)) {
    console.log("HV_GATE=BLOCK reason=invalid_standard_deviation");
    return 10;
  }

  const hv = 100 * sd * Math.sqrt(365);

  const lastCandle = candles[candles.length - 1];
  const lastClose = getClose(lastCandle);
  const lastTimestamp = getTimestamp(lastCandle);

  console.log(`pair=${parsed.base}_${parsed.quote}`);
  console.log(`symbol=${parsed.symbol}`);
  console.log(`HV_60_1m=${hv.toFixed(6)}`);
  console.log(`threshold=${HV_THRESHOLD}`);
  console.log(`last_close=${lastClose}`);
  console.log(`last_timestamp=${lastTimestamp}`);

  if (hv < HV_THRESHOLD) {
    console.log("gate=PASS");
    return 0;
  }

  console.log("gate=BLOCK");
  return 10;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(
      `HV_GATE=BLOCK reason=error message=${error?.message ?? String(error)}`
    );
    process.exit(10);
  });
