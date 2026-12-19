// Resolve the spendable input currency independently from the futures
// product/margin category. For Coin-M grids, Pionex accepts USDT or the
// market quote asset as the investment input and performs any conversion.
const STABLE_QUOTES = new Set(["USDT", "USDC"]);
const SUPPORTED_CATEGORIES = new Set([
  "FULLY_HEDGING",
  "LOAN_GRID",
  "LEVERAGE_GRID",
  "FUTURE_GRID_COIN_MARGINED",
]);

function normalizeText(value) {
  if (value == null || String(value).trim() === "") return null;
  return String(value).trim().toUpperCase();
}

function readConsistentField(detail, keys, label) {
  const values = keys
    .map((key) => normalizeText(detail?.[key]))
    .filter((value) => value != null);
  const unique = [...new Set(values)];
  if (unique.length > 1) {
    return { valid: false, value: null, reason: label + " aliases conflict" };
  }
  return { valid: true, value: unique[0] ?? null };
}

/**
 * Parse a public Pionex 24h ticker as a conversion reference only when the
 * returned symbol matches and its documented millisecond timestamp is fresh.
 */
export function parseFreshQuoteToUsdtTicker(response, expectedSymbol, nowMs = Date.now(), maxAgeMs = 120_000) {
  const expected = normalizeText(expectedSymbol);
  const row =
    response?.data?.tickers?.[0] ||
    response?.tickers?.[0] ||
    response?.data?.[0] ||
    response?.data;
  const returnedSymbol = normalizeText(row?.symbol);
  const price = Number(row?.close ?? row?.last ?? row?.price ?? row?.c);
  const timestamp = Number(row?.time);
  if (!expected || returnedSymbol !== expected) {
    return { valid: false, reason: "ticker symbol is missing or does not match", symbol: returnedSymbol };
  }
  if (!Number.isFinite(price) || price <= 0) {
    return { valid: false, reason: "ticker price is missing or invalid", symbol: returnedSymbol };
  }
  if (
    !Number.isFinite(timestamp) ||
    timestamp <= 0 ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(maxAgeMs) ||
    maxAgeMs <= 0 ||
    timestamp > nowMs + 5_000 ||
    nowMs - timestamp > maxAgeMs
  ) {
    return { valid: false, reason: "ticker timestamp is missing, future-dated, or stale", symbol: returnedSymbol, timestamp };
  }
  return { valid: true, price, symbol: returnedSymbol, timestamp };
}

/**
 * Determine the actual futures-grid category separately from the currency
 * supplied to fund it. cateType is authoritative when present; older order
 * details without it retain the market-quote fallback used by the restarter.
 *
 * API-supported investment currency is USDT or the market quote asset.
 * If neither investCoin nor uiInvestCoin is returned, Pionex defaults to the
 * quote asset. An explicit conflict is never silently resolved.
 */
export function resolveFuturesGridFunding(detail, rawQuote) {
  const quote = normalizeText(rawQuote);
  if (!quote) {
    return { valid: false, reason: "market quote currency is missing" };
  }

  const categoryField = readConsistentField(detail, ["cateType", "cate_type"], "cateType");
  if (!categoryField.valid) return { valid: false, reason: categoryField.reason };
  const category = categoryField.value;
  if (category && !SUPPORTED_CATEGORIES.has(category)) {
    return { valid: false, reason: "unsupported futures-grid category: " + category };
  }

  const investCoinField = readConsistentField(detail, ["investCoin", "invest_coin"], "investCoin");
  if (!investCoinField.valid) return { valid: false, reason: investCoinField.reason };
  const uiInvestCoinField = readConsistentField(detail, ["uiInvestCoin", "ui_invest_coin"], "uiInvestCoin");
  if (!uiInvestCoinField.valid) return { valid: false, reason: uiInvestCoinField.reason };

  if (
    investCoinField.value &&
    uiInvestCoinField.value &&
    investCoinField.value !== uiInvestCoinField.value
  ) {
    return {
      valid: false,
      reason: "API and UI investment-currency fields conflict",
      investCoin: investCoinField.value,
      uiInvestCoin: uiInvestCoinField.value,
    };
  }

  const investmentCurrency =
    investCoinField.value || uiInvestCoinField.value || quote;
  if (investmentCurrency !== "USDT" && investmentCurrency !== quote) {
    return {
      valid: false,
      reason: "investment currency must be USDT or the market quote asset",
      quote,
      investmentCurrency,
    };
  }

  const isCoinMargined = category
    ? category === "FUTURE_GRID_COIN_MARGINED"
    : !STABLE_QUOTES.has(quote);
  const investmentCurrencySource = investCoinField.value
    ? "investCoin"
    : uiInvestCoinField.value
      ? "uiInvestCoin"
      : "quote-default";

  return {
    valid: true,
    quote,
    category: category || (isCoinMargined ? "FUTURE_GRID_COIN_MARGINED" : null),
    isCoinMargined,
    investmentCurrency,
    investmentCurrencySource,
  };
}

/** Fields for POST /futuresGrid/create, retaining the selected input coin. */
export function buildCreateFundingFields(funding) {
  if (!funding?.valid) throw new Error("Cannot build create fields from invalid funding configuration");
  const fields = {};
  if (funding.isCoinMargined) {
    fields.extraMargin = "0";
    fields.investmentFrom = "USER";
    fields.investCoin = funding.investmentCurrency;
    fields.cateType = "FUTURE_GRID_COIN_MARGINED";
  } else {
    if (funding.investmentCurrencySource !== "quote-default") {
      fields.investCoin = funding.investmentCurrency;
    }
    if (funding.category) fields.cateType = funding.category;
  }
  return fields;
}

/** Fields for POST /futuresGrid/checkParams, with the same denomination. */
export function buildCheckFundingFields(funding) {
  if (!funding?.valid) throw new Error("Cannot build check fields from invalid funding configuration");
  // CheckFuturesGridParamsOrderData documents extra_margin and
  // quote_investment, but not invest_coin/cate_type/investment_from.
  // quote_investment is always supplied in the market's quote currency.
  return { extra_margin: false };
}

/**
 * Convert an available funding balance into the quote-denominated
 * quoteInvestment required by Futures Grid create/checkParams. This is a
 * numeric sizing calculation only; Pionex still performs the actual funding
 * conversion when create receives investCoin=USDT.
 */
export function convertFundingAmountToQuote(rawAmount, rawFundingCurrency, rawQuote, rawQuoteToUsdtPrice) {
  const amount = Number(rawAmount);
  const fundingCurrency = normalizeText(rawFundingCurrency);
  const quote = normalizeText(rawQuote);
  if (!Number.isFinite(amount) || amount <= 0 || !fundingCurrency || !quote) {
    return { valid: false, reason: "funding amount or currency is invalid" };
  }
  if (fundingCurrency === quote) {
    return { valid: true, quoteInvestment: amount, conversion: "none", quoteToUsdtPrice: null };
  }
  if (fundingCurrency !== "USDT") {
    return { valid: false, reason: "only USDT-to-quote funding conversion is supported" };
  }
  if (quote === "USDT") {
    return { valid: true, quoteInvestment: amount, conversion: "none", quoteToUsdtPrice: 1 };
  }
  const quoteToUsdtPrice = Number(rawQuoteToUsdtPrice);
  if (!Number.isFinite(quoteToUsdtPrice) || quoteToUsdtPrice <= 0) {
    return { valid: false, reason: "a valid live quote-to-USDT price is required" };
  }
  const quoteInvestment = amount / quoteToUsdtPrice;
  if (!Number.isFinite(quoteInvestment) || quoteInvestment <= 0) {
    return { valid: false, reason: "converted quote investment is invalid" };
  }
  return {
    valid: true,
    quoteInvestment,
    conversion: "USDT funding balance / live quote-to-USDT price",
    quoteToUsdtPrice,
  };
}

/**
 * Return only explicitly free/available funds for the requested input currency.
 * Never use total balance as spendable capital. Mirrors the previous restarter
 * search behavior but lets the caller select USDT for a USDT-funded Coin-M bot.
 */
export function getFreeBalanceFromBalances(balance, rawCurrency) {
  const currency = normalizeText(rawCurrency);
  if (!currency) return 0;
  let free = 0;
  const roots = [
    balance?.data?.botAccount?.detail,
    balance?.botAccount?.detail,
    balance?.data?.mainAccount?.detail,
    balance?.mainAccount?.detail,
    balance?.data?.accounts,
  ];
  for (const root of roots) {
    if (!root) continue;
    const blocks = Array.isArray(root) ? root : [root];
    for (const block of blocks) {
      const list = block?.list || block?.balances || (Array.isArray(block) ? block : null);
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const coin = normalizeText(item?.coin ?? item?.currency);
        if (coin !== currency) continue;
        const amount = Number(item?.free ?? item?.available);
        if (Number.isFinite(amount) && amount > free) free = amount;
      }
    }
  }
  return free;
}
