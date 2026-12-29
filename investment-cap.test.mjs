import assert from "node:assert/strict";
import { resolveInvestmentLimit } from "./investment-cap.mjs";

const base = {
  leverage: 1,
  minimumLeverage: 1,
  maximumInvestment: "100",
  minimumInvestment: "2.5",
  bufferBps: 1000,
  decimals: 8,
};

assert.deepEqual(
  resolveInvestmentLimit({ ...base, requestedInvestment: "100" }),
  { action: "keep", investment: "100" },
  "equality with the exchange maximum must remain unchanged",
);
assert.equal(
  resolveInvestmentLimit({ ...base, requestedInvestment: "99.99999999" }).action,
  "keep",
  "amount below the exact exchange maximum must not be reduced to the 90% buffer",
);
const capped = resolveInvestmentLimit({ ...base, requestedInvestment: "100.00000001" });
assert.equal(capped.action, "cap");
assert.equal(capped.investment, "90.00000000");
assert.equal(capped.bufferedMaximumInvestment, "90.00000000");
assert.equal(
  resolveInvestmentLimit({
    ...base,
    requestedInvestment: "125",
    leverage: 2,
  }).action,
  "reduce_leverage",
  "higher leverage must be reduced before trimming investment",
);
assert.equal(
  resolveInvestmentLimit({
    ...base,
    requestedInvestment: "125",
    maximumInvestment: "0.00002981",
    minimumInvestment: "0.0000202",
    decimals: 8,
  }).investment,
  "0.00002682",
  "small coin-quoted limits must use exact decimal flooring",
);
assert.equal(
  resolveInvestmentLimit({
    ...base,
    requestedInvestment: "101",
    maximumInvestment: "100.001",
    decimals: 2,
  }).investment,
  "90.00",
  "buffered result must be floored, never rounded upward",
);
assert.equal(
  resolveInvestmentLimit({
    ...base,
    requestedInvestment: "101",
    maximumInvestment: "10e1",
  }).investment,
  "90.00000000",
  "scientific notation must be parsed exactly",
);
const belowMinimum = resolveInvestmentLimit({
  ...base,
  requestedInvestment: "100.00000001",
  minimumInvestment: "90.00000001",
});
assert.equal(belowMinimum.action, "skip");
assert.match(belowMinimum.reason, /below the exchange minimum/);

for (const invalid of [
  { requestedInvestment: "NaN", maximumInvestment: "100", leverage: 1 },
  { requestedInvestment: "100", maximumInvestment: "0", leverage: 1 },
  { requestedInvestment: "100", maximumInvestment: "100", leverage: 0 },
  { requestedInvestment: "100", maximumInvestment: "100", leverage: 1, bufferBps: 10000 },
  { requestedInvestment: "100", maximumInvestment: "100", leverage: 1, decimals: 19 },
  { requestedInvestment: "-1", maximumInvestment: "100", leverage: 1 },
]) {
  assert.equal(resolveInvestmentLimit(invalid).action, "skip",
    "malformed or unsafe limit inputs must fail closed");
}

assert.equal(
  resolveInvestmentLimit({
    ...base,
    requestedInvestment: "1000000000",
    maximumInvestment: "1000000000",
    decimals: 8,
  }).action,
  "keep",
  "very large but equal amounts must not overflow",
);

console.log("Buffered 1x exchange investment cap tests ok");
