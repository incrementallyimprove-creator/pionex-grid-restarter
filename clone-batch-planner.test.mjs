import assert from "node:assert/strict";
import {
  futuresGridPairBotLimit,
  planFuturesGridCloneBatch,
} from "./clone-batch-planner.mjs";

assert.equal(futuresGridPairBotLimit("BTC.PERP", "USDT"), null);
assert.equal(futuresGridPairBotLimit("ETH", "USDT"), null);
assert.equal(futuresGridPairBotLimit("ETH.PERP", "BTC"), null);
assert.equal(futuresGridPairBotLimit("BNB.PERP", "USDT"), 20);
assert.equal(futuresGridPairBotLimit("SOL.PERP", "USDT"), 20);
assert.equal(futuresGridPairBotLimit("ADA", "USDT"), 20);
assert.equal(futuresGridPairBotLimit("XRP.PERP", "USDT"), 20);
assert.equal(futuresGridPairBotLimit("DOGE", "USDT"), 20);
assert.equal(futuresGridPairBotLimit("ada", "btc"), 5);
assert.equal(futuresGridPairBotLimit("SOL", "BTC"), 5);

const common = {
  availableInvestment: "250",
  maximumInvestment: "100",
  minimumInvestment: "10",
  pairLimit: 5,
  pairLimitSource: "published_pair_limit",
  leverage: 5,
  minimumLeverage: 1,
  decimals: 2,
};

const threeClones = planFuturesGridCloneBatch(common);
assert.equal(threeClones.action, "create_batch");
assert.equal(threeClones.cloneCount, 3);
assert.equal(threeClones.investmentPerClone, "83.33");
assert.equal(threeClones.totalInvestment, "249.99");
assert.equal(threeClones.bufferApplied, false);
assert.equal(threeClones.leverage, 5);

const atPairLimit = planFuturesGridCloneBatch({ ...common, availableInvestment: "500" });
assert.equal(atPairLimit.action, "create_batch");
assert.equal(atPairLimit.cloneCount, 5);
assert.equal(atPairLimit.investmentPerClone, "100.00");
assert.equal(atPairLimit.bufferApplied, false);

const pairLimitReached = planFuturesGridCloneBatch({ ...common, availableInvestment: "501" });
assert.equal(pairLimitReached.action, "reduce_leverage");
assert.equal(pairLimitReached.leverageReductionActivated, true);
assert.equal(pairLimitReached.bufferApplied, true);
assert.equal(pairLimitReached.deployableInvestment, "450.90");
assert.equal(pairLimitReached.reservedInvestment, "50.10");

const firstReducedLeverage = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "501",
  maximumInvestment: "125",
  leverage: 4,
  leverageReductionActivated: true,
});
assert.equal(firstReducedLeverage.action, "create_batch");
assert.equal(firstReducedLeverage.cloneCount, 4);
assert.equal(firstReducedLeverage.investmentPerClone, "112.72");
assert.equal(firstReducedLeverage.totalInvestment, "450.88");
assert.equal(firstReducedLeverage.unusedInvestment, "50.12");
assert.equal(firstReducedLeverage.bufferApplied, true);
assert.equal(firstReducedLeverage.leverage, 4);

const furtherReductionRequired = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1000",
  leverageReductionActivated: true,
});
assert.equal(furtherReductionRequired.action, "reduce_leverage");
assert.equal(furtherReductionRequired.deployableInvestment, "900.00");

const minimumLeverageCapacityBound = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1000",
  leverage: 1,
  minimumLeverage: 1,
  leverageReductionActivated: true,
});
assert.equal(minimumLeverageCapacityBound.action, "create_batch");
assert.equal(minimumLeverageCapacityBound.cloneCount, 5);
assert.equal(minimumLeverageCapacityBound.investmentPerClone, "100.00");
assert.equal(minimumLeverageCapacityBound.totalInvestment, "500.00");
assert.equal(minimumLeverageCapacityBound.unusedInvestment, "500.00");
assert.equal(minimumLeverageCapacityBound.bufferApplied, true);

const minimumLeverageAlreadySelected = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "501",
  leverage: 1,
  minimumLeverage: 1,
});
assert.equal(minimumLeverageAlreadySelected.action, "create_batch");
assert.equal(minimumLeverageAlreadySelected.cloneCount, 5);
assert.equal(minimumLeverageAlreadySelected.totalInvestment, "450.90");
assert.equal(minimumLeverageAlreadySelected.bufferApplied, true);

const noPublishedPairLimitFallback = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "2500",
  maximumInvestment: "100",
  pairLimit: null,
  pairLimitSource: "unknown_assumed_20",
  leverage: 5,
});
assert.equal(noPublishedPairLimitFallback.action, "reduce_leverage");
assert.equal(noPublishedPairLimitFallback.pairLimit, 20);
assert.equal(noPublishedPairLimitFallback.effectiveCloneLimit, 20);
assert.equal(noPublishedPairLimitFallback.pairLimitSource, "unknown_assumed_20");

const unknownPairBelowFallback = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1900",
  maximumInvestment: "100",
  pairLimit: null,
});
assert.equal(unknownPairBelowFallback.action, "create_batch");
assert.equal(unknownPairBelowFallback.cloneCount, 19);
assert.equal(unknownPairBelowFallback.pairLimit, 20);
assert.equal(unknownPairBelowFallback.bufferApplied, false);

const knownLargerPairLimit = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1260",
  maximumInvestment: "60",
  pairLimit: 30,
  pairLimitSource: "accurately_inferred",
  quoteToUsdtRate: "1",
});
assert.equal(knownLargerPairLimit.action, "create_batch");
assert.equal(knownLargerPairLimit.cloneCount, 21);
assert.equal(knownLargerPairLimit.pairLimit, 30);
assert.equal(knownLargerPairLimit.pairLimitSource, "accurately_inferred");
assert.match(knownLargerPairLimit.accountTier, /21-to-50/);

const knownLargerLimitUnknownQuoteRate = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1260",
  maximumInvestment: "60",
  pairLimit: 30,
  quoteToUsdtRate: null,
});
assert.equal(knownLargerLimitUnknownQuoteRate.action, "reduce_leverage");
assert.equal(knownLargerLimitUnknownQuoteRate.effectiveCloneLimit, 20);
assert.equal(knownLargerLimitUnknownQuoteRate.postReserveCloneLimit, 30);
assert.equal(knownLargerLimitUnknownQuoteRate.requiredCloneCount, 21);
assert.equal(knownLargerLimitUnknownQuoteRate.postReserveRequiredCloneCount, 19);
assert.equal(knownLargerLimitUnknownQuoteRate.bufferApplied, true);
const knownLargerAfterStepDown = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1260",
  maximumInvestment: "65",
  pairLimit: 30,
  quoteToUsdtRate: null,
  leverage: 4,
  leverageReductionActivated: true,
});
assert.equal(knownLargerAfterStepDown.action, "create_batch");
assert.equal(knownLargerAfterStepDown.cloneCount, 18);
assert.equal(knownLargerAfterStepDown.bufferApplied, true);
assert.equal(knownLargerAfterStepDown.reservedInvestment, "126.00");

const fiftyOneBotTierBoundary = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "10251",
  maximumInvestment: "201",
  pairLimit: 60,
  quoteToUsdtRate: "1",
});
assert.equal(fiftyOneBotTierBoundary.action, "create_batch");
assert.equal(fiftyOneBotTierBoundary.cloneCount, 51);
assert.match(fiftyOneBotTierBoundary.accountTier, /more-than-50/);

const fiftyOneBotsAtOnly200UsdEach = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "10200",
  maximumInvestment: "201",
  pairLimit: 60,
  quoteToUsdtRate: "1",
  leverage: 1,
  minimumLeverage: 1,
});
assert.equal(fiftyOneBotsAtOnly200UsdEach.action, "create_batch");
assert.equal(fiftyOneBotsAtOnly200UsdEach.cloneCount, 46);
assert.equal(fiftyOneBotsAtOnly200UsdEach.bufferApplied, true);
assert.equal(fiftyOneBotsAtOnly200UsdEach.effectiveCloneLimit, 60);
assert.equal(fiftyOneBotsAtOnly200UsdEach.reservedInvestment, "1020.00");

const coinQuotedTier = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1260",
  maximumInvestment: "60",
  pairLimit: 30,
  quoteToUsdtRate: "1.5",
});
assert.equal(coinQuotedTier.action, "create_batch");
assert.equal(coinQuotedTier.cloneCount, 21);

const precisionFloor = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "0.000029829662258251153",
  maximumInvestment: "0.00001000",
  minimumInvestment: "0.00000202",
  pairLimit: 5,
  leverage: 5,
  decimals: 8,
});
assert.equal(precisionFloor.action, "create_batch");
assert.equal(precisionFloor.cloneCount, 3);
assert.ok(Number(precisionFloor.totalInvestment) <= 0.000029829662258251153);

const belowMinimum = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1",
  maximumInvestment: "100",
  minimumInvestment: "2",
  pairLimit: 5,
});
assert.equal(belowMinimum.action, "skip");

for (const invalid of [
  { ...common, leverage: 0 },
  { ...common, maximumInvestment: "0" },
  { ...common, availableInvestment: "-1" },
  { ...common, decimals: 19 },
  { ...common, pairLimit: 0 },
  { ...common, bufferBps: 0 },
  { ...common, bufferBps: 500 },
]) {
  assert.equal(planFuturesGridCloneBatch(invalid).action, "skip");
}

console.log("Futures Grid clone-batch planner tests ok");
