import assert from "node:assert/strict";
import {
  buildCheckFundingFields,
  buildCheckOrderData,
  buildCreateFundingFields,
  buildCreateOrderData,
  convertFundingAmountToQuote,
  getFreeBalanceFromBalances,
  isBelowStableQuoteMinimum,
  parseFreshQuoteToUsdtTicker,
  resolveFuturesGridFunding,
} from "./futures-grid-funding.mjs";

// Exact use case: ETH/BTC is Coin-M, but the user's investment input is USDT.
const ethBtcUsdt = resolveFuturesGridFunding({
  cateType: "FUTURE_GRID_COIN_MARGINED",
  investCoin: "USDT",
  uiInvestCoin: "USDT",
}, "BTC");
assert.equal(ethBtcUsdt.valid, true);
assert.equal(ethBtcUsdt.isCoinMargined, true);
assert.equal(ethBtcUsdt.quote, "BTC");
assert.equal(ethBtcUsdt.investmentCurrency, "USDT");
assert.equal(ethBtcUsdt.investmentCurrencySource, "investCoin");
assert.deepEqual(buildCreateFundingFields(ethBtcUsdt), {
  extraMargin: "0",
  investmentFrom: "USER",
  investCoin: "USDT",
  cateType: "FUTURE_GRID_COIN_MARGINED",
});
assert.deepEqual(buildCheckFundingFields(ethBtcUsdt), {
  extra_margin: false,
}, "checkParams receives quote-denominated investment, not create-only funding fields");

// Complete production request payloads: quoteInvestment stays in BTC,
// while create separately preserves the USDT funding input and Coin-M category.
const createPayload = buildCreateOrderData({
  top: "0.035",
  bottom: "0.030",
  row: 60,
  grid_type: "geometric",
  trend: "no_trend",
  leverage: 67,
  quoteInvestment: "0.001",
  profitStopType: "profit_ratio",
  profitStop: "0.0015",
  lossStopType: "profit_ratio",
  lossStop: "-0.51",
}, ethBtcUsdt);
assert.equal(createPayload.quoteInvestment, "0.001");
assert.equal(createPayload.investCoin, "USDT");
assert.equal(createPayload.cateType, "FUTURE_GRID_COIN_MARGINED");
assert.equal(createPayload.investmentFrom, "USER");
assert.equal(createPayload.extraMargin, "0");

const checkPayload = buildCheckOrderData({
  top: "0.035",
  bottom: "0.030",
  row: 60,
  grid_type: "geometric",
  trend: "no_trend",
  leverage: 67,
  quote_investment: "0.001",
}, ethBtcUsdt);
assert.equal(checkPayload.quote_investment, "0.001");
assert.equal(checkPayload.extra_margin, false);
assert.equal("invest_coin" in checkPayload, false);
assert.equal("cate_type" in checkPayload, false);
assert.equal("investment_from" in checkPayload, false);

// Coin-funded ETH/BTC keeps BTC as the input currency and remains Coin-M.
const ethBtcBtc = resolveFuturesGridFunding({
  cate_type: "FUTURE_GRID_COIN_MARGINED",
  invest_coin: "BTC",
}, "BTC");
assert.equal(ethBtcBtc.valid, true);
assert.equal(ethBtcBtc.isCoinMargined, true);
assert.equal(ethBtcBtc.investmentCurrency, "BTC");
assert.equal(buildCreateFundingFields(ethBtcBtc).investCoin, "BTC");
assert.deepEqual(buildCheckFundingFields(ethBtcBtc), { extra_margin: false });

// Legacy detail without cateType still infers the Coin-M category from a
// non-stable quote, while preserving an explicit USDT funding selection.
const legacyEthBtc = resolveFuturesGridFunding({ investCoin: "USDT" }, "BTC");
assert.equal(legacyEthBtc.isCoinMargined, true);
assert.equal(legacyEthBtc.investmentCurrency, "USDT");
assert.equal(buildCreateFundingFields(legacyEthBtc).cateType, "FUTURE_GRID_COIN_MARGINED");

// Stablecoin-quoted USDT Futures keeps the existing default behavior.
const usdtMarket = resolveFuturesGridFunding({}, "USDT");
assert.equal(usdtMarket.valid, true);
assert.equal(usdtMarket.isCoinMargined, false);
assert.equal(usdtMarket.investmentCurrency, "USDT");
assert.deepEqual(buildCreateFundingFields(usdtMarket), {});
assert.deepEqual(buildCheckFundingFields(usdtMarket), { extra_margin: false });

// An explicit Coin-M cateType is authoritative even when the quote is stable,
// which avoids classifying the product solely from its funding currency.
const explicitCoinM = resolveFuturesGridFunding({
  cateType: "FUTURE_GRID_COIN_MARGINED",
  investCoin: "USDT",
}, "USDT");
assert.equal(explicitCoinM.valid, true);
assert.equal(explicitCoinM.isCoinMargined, true);

// The API permits USDT or the quote asset, not an arbitrary base coin.
assert.equal(resolveFuturesGridFunding({ investCoin: "ETH" }, "BTC").valid, false);
assert.equal(resolveFuturesGridFunding({ investCoin: "BTC", uiInvestCoin: "USDT" }, "BTC").valid, false);
assert.equal(resolveFuturesGridFunding({ cateType: "NOT_A_CATEGORY" }, "BTC").valid, false);
assert.equal(resolveFuturesGridFunding({ cateType: "LEVERAGE_GRID", cate_type: "FUTURE_GRID_COIN_MARGINED" }, "BTC").valid, false);

// checkParams is quote-denominated. Convert the spendable USDT amount to
// the quote asset for validation/sizing, while create still carries investCoin=USDT.
const convertedBtc = convertFundingAmountToQuote("100", "USDT", "BTC", "100000");
assert.equal(convertedBtc.valid, true);
assert.equal(convertedBtc.quoteInvestment, "0.001");
assert.equal(convertedBtc.quoteInvestmentNumber, 0.001);
assert.equal(convertedBtc.conversion, "USDT funding balance / live quote-to-USDT price (exact rational, floored)");
const unchangedBtc = convertFundingAmountToQuote("0.001", "BTC", "BTC", 100000);
assert.equal(unchangedBtc.valid, true);
assert.equal(unchangedBtc.quoteInvestment, "0.001");
assert.equal(unchangedBtc.quoteInvestmentNumber, 0.001);
assert.equal(unchangedBtc.conversion, "none");
const unchangedUsdt = convertFundingAmountToQuote("100", "USDT", "USDT", null);
assert.equal(unchangedUsdt.valid, true);
assert.equal(unchangedUsdt.quoteInvestment, "100");
assert.equal(unchangedUsdt.quoteInvestmentNumber, 100);
assert.equal(convertFundingAmountToQuote("100", "USDT", "BTC", 0).valid, false,
  "missing conversion rates must fail closed instead of guessing");
assert.equal(convertFundingAmountToQuote("100", "ETH", "BTC", 100000).valid, false,
  "unsupported input-currency conversions must fail closed");

// Stable minimum is meaningful only when input and quote units match.
assert.equal(isBelowStableQuoteMinimum("USDT", "USDT", "0.5", 1), true);
assert.equal(isBelowStableQuoteMinimum("USDT", "USDT", "1", 1), false);
assert.equal(isBelowStableQuoteMinimum("BTC", "USDT", "0.5", 1), false,
  "USDT-funded BTC-quote Coin-M uses Pionex's BTC-denominated checkParams minimum");
assert.equal(isBelowStableQuoteMinimum("BTC", "BTC", "0.000001", 1), false);
assert.equal(isBelowStableQuoteMinimum("USDT", "USDC", "0.5", 1), false);

// Pionex spot tickers must match the requested pair and carry a fresh
// millisecond timestamp. Missing/stale/mismatched data must not size a bot.
const now = 1_000_000;
const goodTicker = parseFreshQuoteToUsdtTicker({
  result: true,
  data: { tickers: [{ symbol: "BTC_USDT", close: "100000", time: "950000" }] },
}, "BTC_USDT", now);
assert.equal(goodTicker.valid, true);
assert.equal(goodTicker.price, 100000);
assert.equal(goodTicker.timestamp, 950000);
assert.equal(parseFreshQuoteToUsdtTicker({
  data: { tickers: [{ symbol: "BTC_USDT", close: "100000", time: "700000" }] },
}, "BTC_USDT", now).valid, false, "stale ticker must fail closed");
assert.equal(parseFreshQuoteToUsdtTicker({
  data: { tickers: [{ symbol: "ETH_USDT", close: "2000", time: "950000" }] },
}, "BTC_USDT", now).valid, false, "a different symbol must fail closed");
assert.equal(parseFreshQuoteToUsdtTicker({
  data: { tickers: [{ symbol: "BTC_USDT", close: "100000" }] },
}, "BTC_USDT", now).valid, false, "a missing ticker timestamp must fail closed");
assert.equal(parseFreshQuoteToUsdtTicker({
  data: { tickers: [{ symbol: "BTC_USDT", close: "100000", time: "1006000" }] },
}, "BTC_USDT", now).valid, false, "a future-dated ticker must fail closed");

// Balance lookup follows funding currency, not market quote/margin currency.
const balances = {
  data: {
    botAccount: {
      detail: {
        list: [
          { coin: "USDT", free: "125.5", balance: "200" },
          { coin: "BTC", free: "0.001", balance: "0.5" },
          { coin: "ETH", balance: "10" },
        ],
      },
    },
  },
};
assert.equal(getFreeBalanceFromBalances(balances, ethBtcUsdt.investmentCurrency), 125.5);
assert.equal(getFreeBalanceFromBalances(balances, ethBtcBtc.investmentCurrency), 0.001);
assert.equal(getFreeBalanceFromBalances(balances, "ETH"), 0, "total balance must not be used as free funds");

console.log("futures-grid funding-currency regression tests ok");
