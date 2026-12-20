import assert from "node:assert/strict";
import { decideProfitability, evaluateSettlement } from "./settlement-accounting.mjs";

const q = (overrides = {}) => ({
  quote: "ETH", investmentFrom: "USER", investCoin: "ETH",
  quoteInvestment: "0.0016", extraMargin: "0",
  closeSellModel: "TO_QUOTE", unlockQuoteAmount: "0.00164", ...overrides,
});

let r = evaluateSettlement(q(), {});
assert.equal(r.status, "profit");
assert.equal(r.returnCurrency, "ETH");
assert.ok(Math.abs(r.profitAmount - 0.00004) < 1e-12);

r = evaluateSettlement(q({ unlockQuoteAmount: "0.0015" }), {});
assert.equal(r.status, "not_profitable");
assert.ok(r.profitAmount < 0);
r = evaluateSettlement(q({ unlockQuoteAmount: "0.0016" }), {});
assert.equal(r.status, "not_profitable", "break-even is not positive profitability");

r = evaluateSettlement(q({ closeSellModel: "TO_USDT", unlockUsdtAmount: "3.4", usdtInvestment: "3.2" }), {});
assert.equal(r.status, "profit");
assert.equal(r.investedAmount, 3.2);
assert.equal(r.returnCurrency, "USDT");
r = evaluateSettlement(q({ closeSellModel: "TO_USDT", unlockUsdtAmount: "3.4", usdtInvestment: undefined, openQuotePrice: "2000" }), {});
assert.equal(r.status, "profit");
assert.equal(r.investedAmount, 3.2);
assert.equal(r.conversion, "quoteInvestment * openQuotePrice");
assert.equal(r.investmentField, "quoteInvestment", "diagnostics must name the baseline actually used when a zero USDT field is ignored");
r = evaluateSettlement(q({ closeSellModel: "TO_USDT", unlockUsdtAmount: "3.4", usdtInvestment: "0", openQuotePrice: "2000" }), {});
assert.equal(r.status, "profit", "zero non-applicable USDT field falls back to documented quote conversion");
assert.equal(r.investedAmount, 3.2);
r = evaluateSettlement(q({
  closeSellModel: "TO_QUOTE",
  investCoin: "USDT",
  quoteInvestment: "0.0016",
  usdtInvestment: "3.2",
  openQuotePrice: "2000",
  unlockQuoteAmount: "0.0017",
}), {});
assert.equal(r.status, "profit", "TO_QUOTE must compare BTC/quote return against quoteInvestment even when USDT was the funding currency");
assert.equal(r.investedAmount, 0.0016);
assert.equal(r.investmentField, "quoteInvestment");

r = evaluateSettlement(q({
  closeSellModel: "TO_QUOTE",
  investCoin: "USDT",
  quoteInvestment: undefined,
  usdtInvestment: "3.2",
  openQuotePrice: "2000",
  unlockQuoteAmount: "0.0017",
}), {});
assert.equal(r.status, "profit", "USDT-only principal converts to quote when quoteInvestment is absent");
assert.equal(r.investedAmount, 0.0016);
assert.equal(r.investmentField, "usdtInvestment");
assert.equal(r.conversion, "usdtInvestment / openQuotePrice");

r = evaluateSettlement(q({
  closeSellModel: "TO_QUOTE",
  investCoin: "USDT",
  quoteInvestment: undefined,
  usdtInvestment: "3.2",
  openQuotePrice: "0",
  unlockQuoteAmount: "0.0017",
}), {});
assert.equal(r.status, "unknown", "a required USDT-to-quote conversion still requires a positive openQuotePrice");

r = evaluateSettlement(q({
  closeSellModel: "TO_QUOTE",
  investCoin: "USDT",
  quoteInvestment: undefined,
  usdtInvestment: "3.2",
  openQuotePrice: "2000",
  unlockQuoteAmount: "0.0017",
}), {});
assert.equal(r.status, "profit", "USDT-only principal can be converted to quote with a valid opening conversion price");
assert.equal(r.investedAmount, 0.0016);
assert.equal(r.conversion, "USDT investment / openQuotePrice");

r = evaluateSettlement(q({
  closeSellModel: "TO_USDT",
  investCoin: "USDT",
  quoteInvestment: "0.0016",
  usdtInvestment: "3.2",
  openQuotePrice: "2000",
  unlockUsdtAmount: "3.3",
}), {});
assert.equal(r.status, "profit", "TO_USDT must compare returned USDT with the USDT principal even when quoteInvestment differs numerically");
assert.equal(r.investedAmount, 3.2);
assert.equal(r.investmentField, "usdtInvestment");

r = evaluateSettlement(q({
  closeSellModel: "TO_USDT",
  investCoin: "USDT",
  quoteInvestment: "0.0016",
  usdtInvestment: undefined,
  openQuotePrice: "2000",
  unlockUsdtAmount: "3.3",
}), {});
assert.equal(r.status, "profit", "quote-only principal converts into USDT when usdtInvestment is absent");
assert.equal(r.investedAmount, 3.2);
assert.equal(r.investmentField, "quoteInvestment");
assert.equal(r.conversion, "quoteInvestment * openQuotePrice");

r = evaluateSettlement(q({
  closeSellModel: "TO_USDT",
  investCoin: "USDT",
  quoteInvestment: undefined,
  usdtInvestment: undefined,
  openQuotePrice: "2000",
  quote: "ETH",
  unlockUsdtAmount: "3.3",
}), {});
assert.equal(r.status, "unknown", "missing both investment denominations must not be inferred from price alone");

r = evaluateSettlement(q({ investmentFrom: "FUTURE_GRID_BONUS" }), {});
assert.equal(r.status, "unknown");
assert.match(r.reason, /not explicitly confirmed as user-funded/);
r = evaluateSettlement(q({ investmentFrom: undefined }), {});
assert.equal(r.status, "unknown", "missing funding source is not assumed to be user capital");
r = evaluateSettlement(
  { quote: "BTC" },
  {
    closeSellModel: "TO_QUOTE",
    unlockQuoteAmount: "0.00164",
    buOrderData: {
      quoteInvestment: "0.0016",
      usdtInvestment: "160",
      openQuotePrice: "100000",
      investCoin: "BTC",
      uiInvestCoin: "USDT",
      cateType: "FUTURE_GRID_COIN_MARGINED",
      investmentFrom: "USER",
    },
  },
);
assert.equal(r.status, "profit", "a coin-margined order must not be rejected because frontend-recorded USDT differs from API investment currency BTC");
assert.equal(r.investedAmount, 0.0016);
assert.equal(r.returnCurrency, "BTC");
assert.equal(r.apiInvestmentCurrency, "BTC");
assert.equal(r.frontendRecordedInvestmentCurrency, "USDT");
assert.equal(r.contractCategory, "FUTURE_GRID_COIN_MARGINED");

r = evaluateSettlement(
  { investmentFrom: "USER", investCoin: "USDT", quoteInvestment: "100", usdtInvestment: "100", closeSellModel: "TO_USDT", unlockUsdtAmount: "101" },
  {},
);
assert.equal(r.status, "unknown", "settlement must not assume a quote denomination when the order quote currency is missing");
assert.match(r.reason, /order quote currency is unavailable/);

r = evaluateSettlement(q({ investCoin: undefined, uiInvestCoin: "USDT" }), {});
assert.equal(r.status, "unknown", "frontend-only currency metadata must not substitute for a missing authoritative API investment currency");
assert.match(r.reason, /uiInvestCoin is frontend-recorded metadata only/);
r = evaluateSettlement(q({ profitWithdrawn: "0", profitWithdrawnU: "0.00001" }), {});
assert.equal(r.status, "unknown", "user-only withdrawn profit must not be hidden by a zero aggregate field");
r = evaluateSettlement(q({ closeSellModel: "TO_QUOTE", investCoin: "USDT", quoteInvestment: "3.2", openQuotePrice: "0" }), {});
assert.equal(r.status, "unknown", "zero conversion price is invalid");
for (const field of ["extraMargin", "profitWithdrawn", "profitWithdrawnU", "sharedProfit", "bonusFee", "bonusBackQuote"]) {
  r = evaluateSettlement(q({ [field]: "0.0001" }), {});
  assert.equal(r.status, "unknown", field + " must fail closed when non-zero");
}
r = evaluateSettlement(q({ closeSellModel: "TO_USDT", unlockQuoteAmount: "0.0017" }), {});
assert.equal(r.status, "unknown", "never substitute the wrong unlock field");
r = evaluateSettlement(q({ unlockQuoteAmount: "not-a-number" }), {});
assert.equal(r.status, "unknown");
r = evaluateSettlement(q({ quoteInvestment: "0.000000000000000001", unlockQuoteAmount: "0.000000000000000002" }), {});
assert.equal(r.status, "profit", "tiny coin-denominated comparisons retain decimal precision");
r = evaluateSettlement(q({ unlockQuoteAmount: "1e-4", quoteInvestment: "9e-5" }), {});
assert.equal(r.status, "profit", "scientific notation is supported");

console.log("settlement accounting regression tests ok");

// Exercise the exact production gate hierarchy, not just the arithmetic helper.
const decision = (extracted, settlement) => decideProfitability(extracted, settlement);
let gate = decision(
  { profit: -0.0012, tpClose: true, slClose: false, profitabilityPassed: true },
  { status: "not_profitable", reason: "negative settlement return" },
);
assert.equal(gate.passed, true, "confirmed take-profit must override negative ROI and settlement");
assert.equal(gate.status, "take_profit_override");

gate = decision(
  { profit: 0.5, tpClose: true, slClose: true, profitabilityPassed: false, profitabilityReason: "loss_stop" },
  { status: "profit", reason: "stale positive settlement" },
);
assert.equal(gate.passed, false, "stop-loss must veto take-profit and positive settlement");
assert.equal(gate.status, "hard_loss_veto");

gate = decision(
  { profit: -0.2, netPnlVerified: true },
  { status: "profit", reason: "returned settlement exceeds invested" },
);
assert.equal(gate.passed, true, "verified settlement must outrank conflicting PnL");
assert.equal(gate.status, "settlement_return_exceeds_invested");

gate = decision(
  { profit: 0.2, netPnlVerified: true },
  { status: "not_profitable", reason: "returned settlement is below invested" },
);
assert.equal(gate.passed, false, "verified non-profitable settlement must veto positive PnL");
assert.equal(gate.status, "settlement_return_not_above_invested");

gate = decision(
  { profit: 0.2, netPnlVerified: true },
  { status: "unknown", reason: "extra margin basis is ambiguous" },
);
assert.equal(gate.passed, true, "complete positive reconciled PnL is the fallback when settlement is unknown");
assert.equal(gate.status, "verified_positive_net_pnl");

gate = decision(
  { profit: 0, netPnlVerified: true },
  { status: "unknown", reason: "settlement unavailable" },
);
assert.equal(gate.passed, false, "break-even fallback is not positive profitability");

gate = decision(
  { profit: null, netPnlVerified: false, reason: "authoritative net PnL unavailable" },
  { status: "unknown", reason: "selected close-mode return field is missing" },
);
assert.equal(gate.passed, false, "incomplete settlement and PnL evidence must fail closed");
assert.equal(
  gate.reason,
  "selected close-mode return field is missing",
  "the primary settlement-path blocker must be surfaced before the secondary PnL fallback reason",
);

gate = decision(
  { profit: null, netPnlVerified: false, reason: "PnL is unavailable" },
  { status: "unknown", reason: "shareRatio is ambiguous" },
);
assert.equal(gate.reason, "shareRatio is ambiguous",
  "specific settlement accounting blockers must not be masked by a generic PnL diagnostic");

gate = decision(
  { profit: null, netPnlVerified: false, reason: "PnL is unavailable" },
  { status: "unknown" },
);
assert.equal(gate.reason, "PnL is unavailable",
  "use the PnL fallback reason only when settlement supplies no diagnostic");

r = evaluateSettlement(
  { quote: "ETH" },
  {
    data: {
      status: "finished",
      closeSellModel: "TO_USDT",
      unlockUsdtAmount: "3.3",
      buOrderData: {
        quoteInvestment: "0.0016",
        investCoin: "ETH",
        investmentFrom: "USER",
        openQuotePrice: "2000",
      },
    },
  },
);
assert.equal(r.status, "profit", "nested Pionex detail payload must be evaluated");
assert.equal(r.returnCurrency, "USDT");
assert.equal(r.investedAmount, 3.2);


r = evaluateSettlement(q({ extraBalance: "0.0001" }), {});
assert.equal(r.status, "unknown", "extraBalance must not be omitted from committed capital");
r = evaluateSettlement(q({ profitExited: "0.0001" }), {});
assert.equal(r.status, "unknown", "exited profit must be reconciled before comparing unlocked proceeds");
r = evaluateSettlement(q({ bonusId: "bonus-123" }), {});
assert.equal(r.status, "unknown", "bonus identifiers must block user-capital settlement comparison");
r = evaluateSettlement(q({ investInTriggers: [{ quoteInvestment: "0.5" }] }), {});
assert.equal(r.status, "unknown", "investment triggers must be reconciled before settlement is trusted");
r = evaluateSettlement(q({ unlockQuoteAmount: "0.0017" }), {
  buOrderData: { unlockQuoteAmount: "0.0016" },
});
assert.equal(r.status, "unknown", "conflicting envelope and nested settlement values must fail closed");
r = evaluateSettlement(q({ quoteInvestment: "0.0017" }), {
  buOrderData: { quoteInvestment: "0.0016" },
});
assert.equal(r.status, "unknown", "conflicting capital baselines must fail closed");
r = evaluateSettlement(q({ closeSellModel: "TO_USDT", unlockUsdtAmount: "3.4", usdtInvestment: "3.2", openQuotePrice: "2100" }), {});
assert.equal(r.status, "unknown", "USDT principal must reconcile with the documented quote conversion");

r = evaluateSettlement(q({ closeSellModel: "TO_QUOTE", quote: "USDT", investCoin: "USDT", quoteInvestment: "3.2", usdtInvestment: "3.1", unlockQuoteAmount: "3.3" }), {});
assert.equal(r.status, "unknown", "USDT quote investment fields must reconcile");
r = evaluateSettlement(q({ closeSellModel: "TO_QUOTE", investCoin: "USDT", quoteInvestment: "3.2", usdtInvestment: "3.1", openQuotePrice: "2000", unlockQuoteAmount: "0.0017" }), {});
assert.equal(r.status, "profit", "USDT-funded TO_QUOTE uses the explicit USDT principal rather than comparing unlike investment fields");
assert.equal(r.investedAmount, 0.00155, "the selected USDT amount is converted into quote units using openQuotePrice");
assert.equal(r.investmentField, "usdtInvestment");

r = evaluateSettlement(q({ investOutTriggers: [{ reduceNum: 1 }] }), {});
assert.equal(r.status, "unknown", "investment reductions must be reconciled before settlement is trusted");
r = evaluateSettlement(q({ bonusFeeRatio: "0.2" }), {});
assert.equal(r.status, "unknown", "bonus fee ratios must not be silently ignored");


// A zero profit-sharing ratio is acceptable only when sharedProfit is
// explicitly present and exactly zero. Passing this guard only allows the
// normal returned-capital comparison to run; it does not itself pass profit.
r = evaluateSettlement(q({ shareRatio: "0", sharedProfit: "0" }), {});
assert.equal(r.status, "profit", "explicit zero share ratio plus explicit zero shared profit should permit settlement evaluation");
assert.equal(r.passed, true);
assert.equal(r.returnAmount, 0.00164);
assert.equal(r.investedAmount, 0.0016);

r = evaluateSettlement(q({ shareRatio: "0", sharedProfit: "0", unlockQuoteAmount: "0.0016" }), {});
assert.equal(r.status, "not_profitable", "zero/zero sharing fields must not turn break-even settlement into profit");

r = evaluateSettlement(q({ shareRatio: "0" }), {});
assert.equal(r.status, "unknown", "zero share ratio with missing sharedProfit must fail closed");
assert.match(r.reason, /requires an explicit zero shared-profit amount/);

r = evaluateSettlement(q({ shareRatio: "0", sharedProfit: "0.0000000001" }), {});
assert.equal(r.status, "unknown", "non-zero sharedProfit must remain a blocker");

r = evaluateSettlement(q({ shareRatio: "0", sharedProfit: "not-a-number" }), {});
assert.equal(r.status, "unknown", "malformed sharedProfit must remain a blocker");

r = evaluateSettlement(q({ shareRatio: "0", sharedProfit: "-0.0001" }), {});
assert.equal(r.status, "unknown", "negative sharedProfit must remain a blocker");

r = evaluateSettlement(q({ shareRatio: "0", sharedProfit: "0" }), {
  buOrderData: { sharedProfit: "0.0001" },
});
assert.equal(r.status, "unknown", "conflicting sharedProfit values across payload envelopes must fail closed");

r = evaluateSettlement(q({ shareRatio: "0" }), {
  buOrderData: { shared_profit: "0" },
});
assert.equal(r.status, "profit", "an explicit zero shared_profit alias in nested order detail is valid evidence");

r = evaluateSettlement(q({ shareRatio: "0", sharedProfit: "0" }), {
  buOrderData: { shareRatio: "1" },
});
assert.equal(r.status, "unknown", "conflicting share ratios across payload envelopes must fail closed");

r = evaluateSettlement(q({ shareRatio: "0.5", sharedProfit: "0" }), {});
assert.equal(r.status, "unknown", "unsupported fractional sharing ratios must fail closed");

r = evaluateSettlement(q({ shareRatio: "malformed", sharedProfit: "0" }), {});
assert.equal(r.status, "unknown", "malformed sharing ratios must fail closed");

r = evaluateSettlement(q({ shareRatio: "-0.1", sharedProfit: "0" }), {});
assert.equal(r.status, "unknown", "negative sharing ratios must fail closed");

r = evaluateSettlement(q({ shareRatio: "1" }), {});
assert.equal(r.status, "profit", "existing explicit 1.0 ratio behavior must remain unchanged when sharedProfit is omitted");

r = evaluateSettlement(q({ shareRatio: "1", sharedProfit: "0" }), {});
assert.equal(r.status, "profit", "explicit 1.0 ratio plus explicit zero sharedProfit remains accepted");

r = evaluateSettlement(q({ shareRatio: 0, sharedProfit: 0 }), {});
assert.equal(r.status, "profit", "numeric zero sharing fields must be handled the same as string values");

r = evaluateSettlement(q({ shareRatio: "0", share_ratio: "0", sharedProfit: "0", shared_profit: "0" }), {});
assert.equal(r.status, "profit", "consistent duplicate API aliases must remain acceptable");

const zeroShareDecision = decideProfitability(
  { profit: null, tpClose: false, slClose: false, netPnlVerified: false },
  evaluateSettlement(q({ shareRatio: "0", sharedProfit: "0" }), {}),
);
assert.equal(zeroShareDecision.passed, true, "verified positive settlement must now pass even when aggregate net PnL is unavailable");
assert.equal(zeroShareDecision.status, "settlement_return_exceeds_invested");

const zeroShareHardLossDecision = decideProfitability(
  { profit: null, tpClose: false, slClose: true, profitabilityPassed: false, profitabilityReason: "loss_stop" },
  evaluateSettlement(q({ shareRatio: "0", sharedProfit: "0" }), {}),
);
assert.equal(zeroShareHardLossDecision.passed, false, "stop-loss evidence must still veto a positive settlement result");
assert.equal(zeroShareHardLossDecision.status, "hard_loss_veto");

console.log("profit-sharing ratio regression tests ok");
