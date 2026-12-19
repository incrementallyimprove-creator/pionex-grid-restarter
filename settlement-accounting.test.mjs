import assert from "node:assert/strict";
import { decideProfitability, evaluateSettlement } from "./settlement-accounting.mjs";

const q = (overrides = {}) => ({
  quote: "ETH", investmentFrom: "USER", investCoin: "ETH",
  quoteInvestment: "0.0016", extraMargin: "0", openQuotePrice: "2000",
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
r = evaluateSettlement(q({ closeSellModel: "TO_QUOTE", investCoin: "USDT", quoteInvestment: "0.0016", usdtInvestment: "3.2", openQuotePrice: "2000", unlockQuoteAmount: "0.0017" }), {});
assert.equal(r.status, "profit");
assert.equal(r.conversion, "quoteInvestment reconciled to usdtInvestment through openQuotePrice");
assert.equal(r.investmentField, "quoteInvestment");
assert.equal(r.investedAmount, 0.0016, "TO_QUOTE must compare BTC/ETH proceeds against converted quote-asset principal");

r = evaluateSettlement(q({ investmentFrom: "FUTURE_GRID_BONUS" }), {});
assert.equal(r.status, "unknown");
assert.match(r.reason, /not explicitly confirmed as user-funded/);
r = evaluateSettlement(q({ investmentFrom: undefined }), {});
assert.equal(r.status, "unknown", "missing funding source is not assumed to be user capital");
r = evaluateSettlement(q({ investCoin: "ETH", uiInvestCoin: "USDT" }), {});
assert.equal(r.status, "unknown", "conflicting currency declarations must fail closed");
r = evaluateSettlement(q({ profitWithdrawn: "0", profitWithdrawnU: "0.00001" }), {});
assert.equal(r.status, "unknown", "user-only withdrawn profit must not be hidden by a zero aggregate field");
r = evaluateSettlement(q({ closeSellModel: "TO_QUOTE", investCoin: "USDT", quoteInvestment: "0.0016", usdtInvestment: "3.2", openQuotePrice: "0" }), {});
assert.equal(r.status, "unknown", "zero conversion price is invalid when both quote and USDT investment fields must reconcile");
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

// Incident regression: ETH/BTC Coin-M grid initially funded in USDT.
// Pionex records the quote-asset principal separately from its USDT equivalent.
// A TO_QUOTE close returns BTC, so compare unlockQuoteAmount with quoteInvestment;
// reconcile (do not equate) the USDT amount via openQuotePrice.
const ethBtcUsdtFunded = {
  base: "ETH",
  quote: "BTC",
  cateType: "FUTURE_GRID_COIN_MARGINED",
  investmentFrom: "USER",
  investCoin: "USDT",
  uiInvestCoin: "USDT",
  quoteInvestment: "0.00100000",
  usdtInvestment: "100.00",
  openQuotePrice: "100000",
  extraMargin: "0",
  closeSellModel: "TO_QUOTE",
  unlockQuoteAmount: "0.00110000",
};
r = evaluateSettlement(ethBtcUsdtFunded, {});
assert.equal(r.status, "profit", "USDT-funded ETH/BTC Coin-M TO_QUOTE should be evaluated in BTC");
assert.equal(r.returnCurrency, "BTC");
assert.equal(r.investmentField, "quoteInvestment");
assert.equal(r.investedAmount, 0.001);
assert.ok(Math.abs(r.profitAmount - 0.0001) < 1e-12);

// Same funding record, but close-to-USDT must compare USDT proceeds with
// usdtInvestment (not quoteInvestment's BTC-denominated number).
r = evaluateSettlement({
  ...ethBtcUsdtFunded,
  closeSellModel: "TO_USDT",
  unlockUsdtAmount: "101.00",
}, {});
assert.equal(r.status, "profit", "ETH/BTC Coin-M TO_USDT should compare in USDT");
assert.equal(r.returnCurrency, "USDT");
assert.equal(r.investmentField, "usdtInvestment");
assert.equal(r.investedAmount, 100);
assert.equal(r.profitAmount, 1);

// Break-even and loss remain ineligible; a positive sharing or stale field
// cannot override the actual same-currency return comparison.
r = evaluateSettlement({ ...ethBtcUsdtFunded, unlockQuoteAmount: "0.00100000" }, {});
assert.equal(r.status, "not_profitable", "ETH/BTC settlement at exact BTC break-even is not profitable");
r = evaluateSettlement({ ...ethBtcUsdtFunded, unlockQuoteAmount: "0.00099000" }, {});
assert.equal(r.status, "not_profitable", "ETH/BTC settlement below BTC principal is not profitable");

// Different denominations must reconcile through openQuotePrice. A raw-value
// comparison (0.001 BTC versus 100 USDT) is invalid; inconsistent conversion
// metadata must still fail closed.
r = evaluateSettlement({ ...ethBtcUsdtFunded, usdtInvestment: "101.00" }, {});
assert.equal(r.status, "unknown", "inconsistent quote-to-USDT investment fields must fail closed");
r = evaluateSettlement({ ...ethBtcUsdtFunded, openQuotePrice: undefined }, {});
assert.equal(r.status, "unknown", "two-denomination investment fields require the conversion price to reconcile");
r = evaluateSettlement({ ...ethBtcUsdtFunded, investCoin: "BTC", uiInvestCoin: "BTC" }, {});
assert.equal(r.status, "profit", "coin-funded ETH/BTC must retain the same BTC-denominated settlement comparison");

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
  { profit: null, netPnlVerified: false, reason: "incomplete PnL" },
  { status: "unknown", reason: "missing settlement fields" },
);
assert.equal(gate.passed, false, "incomplete settlement and PnL evidence must fail closed");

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
assert.equal(r.status, "unknown", "USDT-funded TO_QUOTE baselines must reconcile before conversion");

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
