import assert from "node:assert/strict";
import { evaluateSettlement } from "./settlement-accounting.mjs";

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
r = evaluateSettlement(q({ closeSellModel: "TO_QUOTE", investCoin: "USDT", quoteInvestment: "3.2", usdtInvestment: "3.2", openQuotePrice: "2000", unlockQuoteAmount: "0.0017" }), {});
assert.equal(r.status, "profit");
assert.equal(r.conversion, "USDT investment / openQuotePrice");
assert.equal(r.investedAmount, 0.0016);

r = evaluateSettlement(q({ investmentFrom: "FUTURE_GRID_BONUS" }), {});
assert.equal(r.status, "unknown");
assert.match(r.reason, /not explicitly confirmed as user-funded/);
r = evaluateSettlement(q({ investmentFrom: undefined }), {});
assert.equal(r.status, "unknown", "missing funding source is not assumed to be user capital");
r = evaluateSettlement(q({ shareRatio: "0.9" }), {});
assert.equal(r.status, "unknown", "non-neutral profit sharing requires separate accounting");
r = evaluateSettlement(q({ shareRatio: "1" }), {});
assert.equal(r.status, "profit", "neutral profit-sharing ratio is acceptable");
r = evaluateSettlement(q({ investCoin: "ETH", uiInvestCoin: "USDT" }), {});
assert.equal(r.status, "unknown", "conflicting currency declarations must fail closed");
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
