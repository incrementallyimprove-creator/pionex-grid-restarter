import assert from "node:assert/strict";
import {
  futuresGridPairBotLimit,
  planFuturesGridCloneBatch,
} from "./clone-batch-planner.mjs";

assert.equal(futuresGridPairBotLimit("BTC.PERP", "USDT"), null);
assert.equal(futuresGridPairBotLimit("ETH", "USDT"), null);
assert.equal(futuresGridPairBotLimit("BNB.PERP", "USDT"), null);
assert.equal(futuresGridPairBotLimit("ETH.PERP", "BTC"), null);
assert.equal(futuresGridPairBotLimit("SOL.PERP", "USDT"), 5);
assert.equal(futuresGridPairBotLimit("ada", "btc"), 5);

const common = {
  availableInvestment: "250",
  maximumInvestment: "100",
  minimumInvestment: "10",
  pairLimit: 5,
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
assert.equal(threeClones.leverage, 5,
  "leverage must remain unchanged while the required clone count is below the pair limit");

const atPairLimit = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "500",
});
assert.equal(atPairLimit.action, "create_batch");
assert.equal(atPairLimit.cloneCount, 5);
assert.equal(atPairLimit.investmentPerClone, "100.00");
assert.equal(atPairLimit.bufferApplied, false,
  "the 10% buffer must not apply when the full capital fits exactly across the pair limit");

const pairLimitReached = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "501",
});
assert.equal(pairLimitReached.action, "reduce_leverage",
  "leverage reduction must begin only after the finite pair clone limit is reached");

const bufferedAtOneX = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "501",
  leverage: 1,
});
assert.equal(bufferedAtOneX.action, "create_batch");
assert.equal(bufferedAtOneX.cloneCount, 5);
assert.equal(bufferedAtOneX.investmentPerClone, "90.00");
assert.equal(bufferedAtOneX.bufferApplied, true);
assert.equal(bufferedAtOneX.totalInvestment, "450.00");
assert.equal(bufferedAtOneX.unusedInvestment, "51.00");

const belowPairLimitNoBuffer = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "450",
  leverage: 1,
});
assert.equal(belowPairLimitNoBuffer.cloneCount, 5);
assert.equal(belowPairLimitNoBuffer.investmentPerClone, "90.00");
assert.equal(belowPairLimitNoBuffer.bufferApplied, false);

const noPairLimit = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1000",
  maximumInvestment: "100",
  pairLimit: null,
  quoteToUsdtRate: "1",
});
assert.equal(noPairLimit.action, "create_batch");
assert.equal(noPairLimit.cloneCount, 10);
assert.equal(noPairLimit.investmentPerClone, "100.00");
assert.equal(noPairLimit.bufferApplied, false,
  "unlimited pairs must not activate the 10% pair-cap buffer");

const twentyBotBoundary = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1000",
  maximumInvestment: "40",
  pairLimit: null,
  quoteToUsdtRate: "1",
});
assert.equal(twentyBotBoundary.cloneCount, 20);
assert.equal(twentyBotBoundary.investmentPerClone, "40.00");
assert.equal(twentyBotBoundary.totalInvestment, "800.00");
assert.match(twentyBotBoundary.accountTier, /up-to-20/);

const twentyOneBotsAboveThreshold = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1260",
  maximumInvestment: "60",
  pairLimit: null,
  quoteToUsdtRate: "1",
});
assert.equal(twentyOneBotsAboveThreshold.cloneCount, 21);
assert.equal(twentyOneBotsAboveThreshold.investmentPerClone, "60.00");
assert.match(twentyOneBotsAboveThreshold.accountTier, /21-to-50/);

const fiftyBotBoundary = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "10200",
  maximumInvestment: "200",
  pairLimit: null,
  quoteToUsdtRate: "1",
});
assert.equal(fiftyBotBoundary.cloneCount, 50);
assert.equal(fiftyBotBoundary.investmentPerClone, "200.00");
assert.match(fiftyBotBoundary.accountTier, /up-to-50/);

const fiftyOneBotsAboveThreshold = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "10251",
  maximumInvestment: "201",
  pairLimit: null,
  quoteToUsdtRate: "1",
});
assert.equal(fiftyOneBotsAboveThreshold.cloneCount, 51);
assert.equal(fiftyOneBotsAboveThreshold.investmentPerClone, "201.00");
assert.match(fiftyOneBotsAboveThreshold.accountTier, /more-than-50/);

const coinQuotedTier = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1260",
  maximumInvestment: "60",
  pairLimit: null,
  quoteToUsdtRate: "1.5",
});
assert.equal(coinQuotedTier.cloneCount, 21,
  "coin-quoted investment must be converted to USDT before applying the 20-bot tier");

const unknownQuoteRate = planFuturesGridCloneBatch({
  ...common,
  availableInvestment: "1260",
  maximumInvestment: "60",
  pairLimit: null,
  quoteToUsdtRate: null,
});
assert.equal(unknownQuoteRate.cloneCount, 20,
  "unknown quote/USD conversion must conservatively stay within the 20-bot tier");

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
]) {
  assert.equal(planFuturesGridCloneBatch(invalid).action, "skip");
}

console.log("Futures Grid clone-batch planner tests ok");
