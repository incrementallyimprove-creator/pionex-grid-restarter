function parseNonNegativeDecimal(value) {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
    return null;
  }
  const text = String(value).trim();
  const match = text.match(/^([+]?)(\\d*)(?:\\.(\\d*))?(?:e([+-]?\\d+))?$/i);
  if (!match || (!match[2] && !match[3])) return null;

  const integerPart = match[2] || "";
  const fractionalPart = match[3] || "";
  const exponent = Number(match[4] || 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) return null;

  const digits = (integerPart + fractionalPart).replace(/^0+(?=\\d)/, "") || "0";
  const coefficient = BigInt(digits);
  const scale = fractionalPart.length - exponent;
  if (scale < 0) {
    return { coefficient: coefficient * (10n ** BigInt(-scale)), scale: 0 };
  }
  return { coefficient, scale };
}

function compareDecimals(left, right) {
  const scale = Math.max(left.scale, right.scale);
  const leftValue = left.coefficient * (10n ** BigInt(scale - left.scale));
  const rightValue = right.coefficient * (10n ** BigInt(scale - right.scale));
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

function formatUnits(units, decimals) {
  const fixed = units.toString().padStart(decimals + 1, "0");
  if (decimals === 0) return fixed;
  return fixed.slice(0, -decimals) + "." + fixed.slice(-decimals);
}

/**
 * Resolve the exchange investment ceiling without floating-point arithmetic.
 *
 * Above the exact max, leverage is stepped down until minimumLeverage. At
 * minimum leverage only, the maximum is reduced by the configured buffer and
 * floored to the permitted quote precision. The returned cap never exceeds
 * the exchange maximum. This function never splits or reallocates a remainder.
 */
export function resolveInvestmentLimit({
  requestedInvestment,
  maximumInvestment,
  minimumInvestment = null,
  leverage,
  minimumLeverage = 1,
  bufferBps = 1000,
  decimals = 8,
} = {}) {
  const requested = parseNonNegativeDecimal(requestedInvestment);
  const maximum = parseNonNegativeDecimal(maximumInvestment);
  const minimum = minimumInvestment == null
    ? null
    : parseNonNegativeDecimal(minimumInvestment);
  const leverageNumber = Number(leverage);
  const minimumLeverageNumber = Number(minimumLeverage);

  if (
    !requested || requested.coefficient <= 0n ||
    !maximum || maximum.coefficient <= 0n ||
    (minimumInvestment != null && (!minimum || minimum.coefficient <= 0n)) ||
    !Number.isSafeInteger(leverageNumber) || leverageNumber < 1 ||
    !Number.isSafeInteger(minimumLeverageNumber) || minimumLeverageNumber < 1 ||
    leverageNumber < minimumLeverageNumber ||
    !Number.isSafeInteger(bufferBps) || bufferBps < 0 || bufferBps >= 10_000 ||
    !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18
  ) {
    return { action: "skip", reason: "invalid investment limit inputs" };
  }

  if (compareDecimals(requested, maximum) <= 0) {
    return { action: "keep", investment: String(requestedInvestment) };
  }

  if (leverageNumber > minimumLeverageNumber) {
    return {
      action: "reduce_leverage",
      reason: "requested investment exceeds the exchange maximum above minimum leverage",
      requestedInvestment: String(requestedInvestment),
      maximumInvestment: String(maximumInvestment),
    };
  }

  const numerator = maximum.coefficient *
    BigInt(10_000 - bufferBps) *
    (10n ** BigInt(decimals));
  const denominator = (10n ** BigInt(maximum.scale)) * 10_000n;
  const bufferedUnits = numerator / denominator;
  if (bufferedUnits <= 0n) {
    return { action: "skip", reason: "buffered exchange maximum rounds to zero" };
  }

  const bufferedInvestment = formatUnits(bufferedUnits, decimals);
  const bufferedDecimal = parseNonNegativeDecimal(bufferedInvestment);
  if (
    !bufferedDecimal ||
    (minimum && compareDecimals(bufferedDecimal, minimum) < 0) ||
    compareDecimals(bufferedDecimal, maximum) > 0 ||
    compareDecimals(bufferedDecimal, requested) >= 0
  ) {
    return {
      action: "skip",
      reason: "buffered exchange maximum is below the exchange minimum or is not safely investable",
      maximumInvestment: String(maximumInvestment),
      bufferedMaximumInvestment: bufferedInvestment,
      minimumInvestment: minimumInvestment == null ? null : String(minimumInvestment),
    };
  }

  return {
    action: "cap",
    investment: bufferedInvestment,
    requestedInvestment: String(requestedInvestment),
    maximumInvestment: String(maximumInvestment),
    bufferedMaximumInvestment: bufferedInvestment,
    minimumInvestment: minimumInvestment == null ? null : String(minimumInvestment),
    bufferBps,
    decimals,
  };
}
