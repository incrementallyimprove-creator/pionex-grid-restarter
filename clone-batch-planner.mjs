// The dedicated Pionex Futures Grid Bot FAQ (2024-05-10) says these markets
// have no published pair-specific ceiling. The planner still applies the
// user's conservative 20-clone fallback; null never means unlimited.
const NO_PAIR_COUNT_LIMIT = new Set([
  "BTC/USDT",
  "ETH/USDT",
  "BNB/USDT",
  "ETH/BTC",
]);

const UNKNOWN_PAIR_CLONE_LIMIT = 20;
const REQUIRED_LEVERAGE_REDUCTION_BUFFER_BPS = 1000;

function parseDecimal(value) {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") return null;
  const text = String(value).trim();
  const match = text.match(/^([+]?)((?:\d+)?)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
  if (!match || (!match[2] && !match[3])) return null;
  const integerPart = match[2] || "";
  const fractionalPart = match[3] || "";
  const exponent = Number(match[4] || 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) return null;
  const digits = (integerPart + fractionalPart).replace(/^0+(?=\d)/, "") || "0";
  const coefficient = BigInt(digits);
  const scale = fractionalPart.length - exponent;
  if (scale < 0) return { coefficient: coefficient * (10n ** BigInt(-scale)), scale: 0 };
  return { coefficient, scale };
}

function toUnits(value, decimals, rounding = "floor") {
  const parsed = parseDecimal(value);
  if (!parsed || parsed.coefficient < 0n) return null;
  if (parsed.scale <= decimals) return parsed.coefficient * (10n ** BigInt(decimals - parsed.scale));
  const divisor = 10n ** BigInt(parsed.scale - decimals);
  const quotient = parsed.coefficient / divisor;
  const remainder = parsed.coefficient % divisor;
  return rounding === "ceil" && remainder > 0n ? quotient + 1n : quotient;
}

function fromUnits(units, decimals) {
  const fixed = units.toString().padStart(decimals + 1, "0");
  if (decimals === 0) return fixed;
  return fixed.slice(0, -decimals) + "." + fixed.slice(-decimals);
}

function ceilDiv(numerator, denominator) {
  return numerator === 0n ? 0n : (numerator + denominator - 1n) / denominator;
}

function exceedsUsdThreshold(quoteUnits, decimals, quoteToUsdtRate, threshold) {
  const rate = parseDecimal(quoteToUsdtRate);
  if (!rate || rate.coefficient <= 0n) return null;
  const left = quoteUnits * rate.coefficient;
  const right = BigInt(threshold) * (10n ** BigInt(decimals + rate.scale));
  return left > right;
}

function normalizePairPart(value) {
  return String(value || "").trim().toUpperCase().replace(/\.PERP$/i, "");
}

/**
 * Dedicated Pionex Futures Grid Bot FAQ pair limits:
 * - BTC/USDT, ETH/USDT, BNB/USDT and ETH/BTC: no published pair-count cap.
 * - Other coin pairs: maximum five running Futures Grid bots per pair.
 *
 * Source: https://www.pionex.com/blog/futures-grid-bot-faq/
 * (published May 10, 2024). A missing pair cap is never treated as unlimited:
 * the planner resolves null to the conservative 20-clone fallback.
 */
export function futuresGridPairBotLimit(base, quote) {
  const pair = normalizePairPart(base) + "/" + normalizePairPart(quote);
  return NO_PAIR_COUNT_LIMIT.has(pair) ? null : 5;
}

function resolveAccountTierLimit({
  requiredCount,
  averagePerCloneUnits,
  maximumUnits,
  effectivePairLimit,
  decimals,
  quoteToUsdtRate,
}) {
  let limit = effectivePairLimit;
  let accountTier = "up-to-20";
  if (effectivePairLimit <= 20 || requiredCount <= 20) {
    return { limit, accountTier };
  }
  if (requiredCount > 50) {
    const above200 = exceedsUsdThreshold(
      averagePerCloneUnits, decimals, quoteToUsdtRate, 200,
    );
    if (above200 === true) {
      return { limit, accountTier: "more-than-50-over-200-usdt-per-bot" };
    }
    const maximumAbove50 = exceedsUsdThreshold(
      maximumUnits, decimals, quoteToUsdtRate, 50,
    );
    if (maximumAbove50 === true) {
      return {
        limit: Math.min(limit, 50),
        accountTier: "up-to-50-at-more-than-50-usdt",
      };
    }
    return {
      limit: Math.min(limit, 20),
      accountTier: above200 === null || maximumAbove50 === null
        ? "conservative-20-cap-quote-usd-rate-unavailable"
        : "up-to-20-because-tier-minimum-not-met",
    };
  }
  const above50 = exceedsUsdThreshold(
    averagePerCloneUnits, decimals, quoteToUsdtRate, 50,
  );
  if (above50 === true) return { limit, accountTier: "21-to-50-over-50-usdt-per-bot" };
  return {
    limit: Math.min(limit, 20),
    accountTier: above50 === null
      ? "conservative-20-cap-quote-usd-rate-unavailable"
      : "up-to-20-because-tier-minimum-not-met",
  };
}

/**
 * Plan the complete Futures Grid clone batch before the first create.
 *
 * Use an accurate exchange pair limit when known; otherwise null resolves to
 * a conservative 20-clone ceiling. Once the applicable clone capacity is
 * exhausted, reserve 10% of the original available capital before any create.
 * Keep that reserve through every lower leverage probe. Select the highest
 * leverage whose exchange maximum accommodates the 90% deployment budget
 * within the clone limit. At minimum leverage, cap deployment at aggregate
 * exchange capacity and leave the excess idle.
 *
 * Exact decimal/BigInt arithmetic is used throughout. The caller must probe
 * Pionex checkParams at every leverage and pass the exchange-returned bounds.
 */
export function planFuturesGridCloneBatch({
  availableInvestment,
  maximumInvestment,
  minimumInvestment,
  pairLimit = null,
  pairLimitSource = null,
  leverage,
  minimumLeverage = 1,
  quoteToUsdtRate = null,
  decimals = 8,
  bufferBps = REQUIRED_LEVERAGE_REDUCTION_BUFFER_BPS,
  leverageReductionActivated = false,
} = {}) {
  const leverageNumber = Number(leverage);
  const minimumLeverageNumber = Number(minimumLeverage);
  const effectivePairLimit = pairLimit == null ? UNKNOWN_PAIR_CLONE_LIMIT : pairLimit;
  const resolvedPairLimitSource = pairLimitSource ||
    (pairLimit == null ? "unknown_assumed_20" : "known_pair_limit");

  if (
    !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18 ||
    !Number.isSafeInteger(leverageNumber) || leverageNumber < 1 ||
    !Number.isSafeInteger(minimumLeverageNumber) || minimumLeverageNumber < 1 ||
    leverageNumber < minimumLeverageNumber ||
    !Number.isSafeInteger(bufferBps) || bufferBps !== REQUIRED_LEVERAGE_REDUCTION_BUFFER_BPS ||
    !Number.isSafeInteger(effectivePairLimit) || effectivePairLimit < 1
  ) {
    return { action: "skip", reason: "invalid clone-batch planning inputs" };
  }

  const availableUnits = toUnits(availableInvestment, decimals, "floor");
  const maximumUnits = toUnits(maximumInvestment, decimals, "floor");
  const minimumUnits = toUnits(minimumInvestment, decimals, "ceil");
  if (
    availableUnits == null || availableUnits <= 0n ||
    maximumUnits == null || maximumUnits <= 0n ||
    minimumUnits == null || minimumUnits <= 0n
  ) {
    return { action: "skip", reason: "invalid or non-positive exchange investment bounds" };
  }
  if (minimumUnits > maximumUnits) {
    return {
      action: "skip",
      reason: "exchange minimum investment exceeds the exchange maximum investment",
      minimumInvestment: fromUnits(minimumUnits, decimals),
      maximumInvestment: fromUnits(maximumUnits, decimals),
    };
  }
  if (availableUnits < minimumUnits) {
    return {
      action: "skip",
      reason: "available capital is below the exchange minimum investment",
      availableInvestment: fromUnits(availableUnits, decimals),
      minimumInvestment: fromUnits(minimumUnits, decimals),
    };
  }

  const originalRequiredCount = ceilDiv(availableUnits, maximumUnits);
  if (originalRequiredCount > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { action: "skip", reason: "required clone count exceeds safe integer range" };
  }
  const originalAveragePerCloneUnits = availableUnits / originalRequiredCount;
  const initialTier = resolveAccountTierLimit({
    requiredCount: Number(originalRequiredCount),
    averagePerCloneUnits: originalAveragePerCloneUnits,
    maximumUnits,
    effectivePairLimit,
    decimals,
    quoteToUsdtRate,
  });
  const initialCloneLimit = Math.min(effectivePairLimit, initialTier.limit);

  // The reserve activates when either the pair limit or an account investment
  // tier constrains the number of clones required at the current leverage.
  const bufferActivated = Boolean(leverageReductionActivated) ||
    originalRequiredCount > BigInt(initialCloneLimit);
  const deployableUnits = bufferActivated
    ? (availableUnits * BigInt(10_000 - bufferBps)) / 10_000n
    : availableUnits;
  const reservedUnits = availableUnits - deployableUnits;
  const requiredCount = ceilDiv(deployableUnits, maximumUnits);
  if (requiredCount > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { action: "skip", reason: "required clone count exceeds safe integer range" };
  }
  const requiredCountNumber = Number(requiredCount);
  const averagePerCloneUnits = deployableUnits / requiredCount;
  const finalTier = resolveAccountTierLimit({
    requiredCount: requiredCountNumber,
    averagePerCloneUnits,
    maximumUnits,
    effectivePairLimit,
    decimals,
    quoteToUsdtRate,
  });
  const accountTier = finalTier.accountTier;
  const cloneLimit = Math.min(effectivePairLimit, finalTier.limit);

  const initialLeverageStepRequired = bufferActivated && !leverageReductionActivated;
  const capacityStillExceededAfterReserve = requiredCount > BigInt(cloneLimit);
  if (
    (initialLeverageStepRequired || capacityStillExceededAfterReserve) &&
    leverageNumber > minimumLeverageNumber
  ) {
    return {
      action: "reduce_leverage",
      reason: "clone capacity exhausted; reduce leverage and re-plan the 90%-of-available-capital budget",
      requiredCloneCount: Number(initialLeverageStepRequired ? originalRequiredCount : requiredCount),
      initialRequiredCloneCount: Number(originalRequiredCount),
      postReserveRequiredCloneCount: requiredCountNumber,
      pairLimit: effectivePairLimit,
      effectiveCloneLimit: initialLeverageStepRequired ? initialCloneLimit : cloneLimit,
      postReserveCloneLimit: cloneLimit,
      pairLimitSource: resolvedPairLimitSource,
      leverage: leverageNumber,
      minimumLeverage: minimumLeverageNumber,
      leverageReductionActivated: true,
      bufferApplied: true,
      bufferBps,
      availableInvestment: fromUnits(availableUnits, decimals),
      deployableInvestment: fromUnits(deployableUnits, decimals),
      reservedInvestment: fromUnits(reservedUnits, decimals),
      maximumInvestment: fromUnits(maximumUnits, decimals),
      accountTier,
    };
  }

  let cloneCount;
  let perCloneUnits;
  if (requiredCount > BigInt(cloneLimit)) {
    // At minimum leverage, aggregate exchange capacity is the hard stop.
    // The 90% available-capital budget already limits deployment.
    cloneCount = cloneLimit;
    perCloneUnits = maximumUnits;
  } else {
    cloneCount = requiredCountNumber;
    perCloneUnits = deployableUnits / requiredCount;
  }

  if (cloneCount < 1 || perCloneUnits < minimumUnits || perCloneUnits <= 0n) {
    return {
      action: "skip",
      reason: "planned per-clone investment cannot satisfy the exchange minimum",
      availableInvestment: fromUnits(availableUnits, decimals),
      deployableInvestment: fromUnits(deployableUnits, decimals),
      reservedInvestment: fromUnits(reservedUnits, decimals),
      minimumInvestment: fromUnits(minimumUnits, decimals),
      pairLimit: effectivePairLimit,
      effectiveCloneLimit: cloneLimit,
      leverageReductionActivated: bufferActivated,
    };
  }

  const totalUnits = perCloneUnits * BigInt(cloneCount);
  if (totalUnits > deployableUnits || totalUnits > availableUnits) {
    return { action: "skip", reason: "clone-batch plan would exceed the deployable capital budget" };
  }
  if (cloneCount > cloneLimit || cloneCount > effectivePairLimit) {
    return { action: "skip", reason: "clone-batch plan exceeds the applicable exchange clone limit" };
  }

  return {
    action: "create_batch",
    cloneCount,
    investmentPerClone: fromUnits(perCloneUnits, decimals),
    totalInvestment: fromUnits(totalUnits, decimals),
    unusedInvestment: fromUnits(availableUnits - totalUnits, decimals),
    availableInvestment: fromUnits(availableUnits, decimals),
    deployableInvestment: fromUnits(deployableUnits, decimals),
    reservedInvestment: fromUnits(reservedUnits, decimals),
    maximumInvestment: fromUnits(maximumUnits, decimals),
    minimumInvestment: fromUnits(minimumUnits, decimals),
    pairLimit: effectivePairLimit,
    effectiveCloneLimit: cloneLimit,
    pairLimitSource: resolvedPairLimitSource,
    leverage: leverageNumber,
    leverageReductionActivated: bufferActivated,
    bufferApplied: bufferActivated,
    bufferBps: bufferActivated ? bufferBps : 0,
    accountTier,
  };
}
