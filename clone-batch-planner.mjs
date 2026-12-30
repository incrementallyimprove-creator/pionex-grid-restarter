const NO_PAIR_COUNT_LIMIT = new Set([
  "BTC/USDT",
  "ETH/USDT",
  "BNB/USDT",
  "ETH/BTC",
]);

function parseDecimal(value) {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
    return null;
  }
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
  if (parsed.scale <= decimals) {
    return parsed.coefficient * (10n ** BigInt(decimals - parsed.scale));
  }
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
 * Pionex Futures Grid FAQ pair limits:
 * BTC/USDT, ETH/USDT, BNB/USDT and ETH/BTC have no pair-count limit;
 * all other coin pairs are limited to five running Futures Grid bots.
 * null means Pionex publishes no fixed pair-count ceiling for that pair.
 */
export function futuresGridPairBotLimit(base, quote) {
  const pair = `${normalizePairPart(base)}/${normalizePairPart(quote)}`;
  return NO_PAIR_COUNT_LIMIT.has(pair) ? null : 5;
}

/**
 * Plan one same-parameter Futures Grid clone batch using exact decimal
 * arithmetic. The caller must probe Pionex checkParams at each leverage and
 * pass the exchange-returned min/max bounds.
 *
 * Leverage is reduced by the caller only when a finite per-pair clone ceiling
 * prevents the available capital from fitting. The 10% buffer is applied only
 * at minimum leverage after that finite pair ceiling has been reached.
 *
 * For pairs without a fixed count ceiling, Pionex's published account-wide
 * investment tiers are respected: >20 bots require >50 USDT per bot and >50
 * bots require >200 USDT per bot. If the live quote/USD rate is unavailable,
 * the planner conservatively stays at 20 clones rather than guessing.
 */
export function planFuturesGridCloneBatch({
  availableInvestment,
  maximumInvestment,
  minimumInvestment,
  pairLimit = null,
  leverage,
  minimumLeverage = 1,
  quoteToUsdtRate = null,
  decimals = 8,
  bufferBps = 1000,
} = {}) {
  const leverageNumber = Number(leverage);
  const minimumLeverageNumber = Number(minimumLeverage);
  if (
    !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18 ||
    !Number.isSafeInteger(leverageNumber) || leverageNumber < 1 ||
    !Number.isSafeInteger(minimumLeverageNumber) || minimumLeverageNumber < 1 ||
    leverageNumber < minimumLeverageNumber ||
    !Number.isSafeInteger(bufferBps) || bufferBps < 0 || bufferBps >= 10_000 ||
    (pairLimit !== null && (!Number.isSafeInteger(pairLimit) || pairLimit < 1))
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

  const requiredCount = ceilDiv(availableUnits, maximumUnits);
  if (requiredCount > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { action: "skip", reason: "required clone count exceeds safe integer range" };
  }
  const requiredCountNumber = Number(requiredCount);

  if (pairLimit !== null && requiredCount > BigInt(pairLimit)) {
    if (leverageNumber > minimumLeverageNumber) {
      return {
        action: "reduce_leverage",
        reason: "available capital exceeds the aggregate exchange maximum for the pair clone limit",
        requiredCloneCount: requiredCountNumber,
        pairLimit,
        leverage: leverageNumber,
        requiredInvestmentPerClone: fromUnits(ceilDiv(availableUnits, BigInt(pairLimit)), decimals),
        maximumInvestment: fromUnits(maximumUnits, decimals),
      };
    }

    const bufferedUnits = (maximumUnits * BigInt(10_000 - bufferBps)) / 10_000n;
    const totalUnits = bufferedUnits * BigInt(pairLimit);
    if (bufferedUnits < minimumUnits || bufferedUnits <= 0n || totalUnits <= 0n) {
      return {
        action: "skip",
        reason: "10% buffered per-clone maximum is below the exchange minimum",
        pairLimit,
        maximumInvestment: fromUnits(maximumUnits, decimals),
        bufferedInvestment: fromUnits(bufferedUnits, decimals),
        minimumInvestment: fromUnits(minimumUnits, decimals),
      };
    }
    return {
      action: "create_batch",
      cloneCount: pairLimit,
      investmentPerClone: fromUnits(bufferedUnits, decimals),
      totalInvestment: fromUnits(totalUnits, decimals),
      unusedInvestment: fromUnits(availableUnits - totalUnits, decimals),
      maximumInvestment: fromUnits(maximumUnits, decimals),
      minimumInvestment: fromUnits(minimumUnits, decimals),
      pairLimit,
      leverage: leverageNumber,
      bufferApplied: true,
      bufferBps,
      accountTier: "pair-limited",
    };
  }

  let cloneCount = requiredCountNumber;
  let perCloneUnits = availableUnits / requiredCount;
  let accountTier = "up-to-20";
  if (cloneCount > 50) {
    const above200 = exceedsUsdThreshold(perCloneUnits, decimals, quoteToUsdtRate, 200);
    if (above200 === null) {
      cloneCount = 20;
      perCloneUnits = maximumUnits;
      accountTier = "conservative-20-cap-quote-usd-rate-unavailable";
    } else if (!above200) {
      const maxAbove50 = exceedsUsdThreshold(maximumUnits, decimals, quoteToUsdtRate, 50);
      if (maxAbove50) {
        cloneCount = 50;
        perCloneUnits = maximumUnits;
        accountTier = "up-to-50-at-more-than-50-usdt";
      } else {
        cloneCount = 20;
        perCloneUnits = maximumUnits;
        accountTier = "up-to-20-because-maximum-is-not-over-50-usdt";
      }
    } else {
      accountTier = "more-than-50-over-200-usdt-per-bot";
    }
  } else if (cloneCount > 20) {
    const above50 = exceedsUsdThreshold(perCloneUnits, decimals, quoteToUsdtRate, 50);
    if (above50 === null || !above50) {
      cloneCount = 20;
      perCloneUnits = maximumUnits;
      accountTier = above50 === null
        ? "conservative-20-cap-quote-usd-rate-unavailable"
        : "up-to-20-because-tier-minimum-not-met";
    } else {
      accountTier = "21-to-50-over-50-usdt-per-bot";
    }
  }

  if (perCloneUnits < minimumUnits || perCloneUnits <= 0n) {
    const fullCount = availableUnits / maximumUnits;
    if (fullCount <= 0n) {
      return {
        action: "skip",
        reason: "no clone can meet the exchange minimum investment",
        availableInvestment: fromUnits(availableUnits, decimals),
        minimumInvestment: fromUnits(minimumUnits, decimals),
      };
    }
    cloneCount = Number(fullCount);
    perCloneUnits = maximumUnits;
  }

  const totalUnits = perCloneUnits * BigInt(cloneCount);
  if (totalUnits > availableUnits) {
    return { action: "skip", reason: "clone-batch plan would exceed available capital" };
  }
  if (pairLimit !== null && cloneCount > pairLimit) {
    return { action: "skip", reason: "clone-batch plan exceeds the pair-specific exchange limit" };
  }

  return {
    action: "create_batch",
    cloneCount,
    investmentPerClone: fromUnits(perCloneUnits, decimals),
    totalInvestment: fromUnits(totalUnits, decimals),
    unusedInvestment: fromUnits(availableUnits - totalUnits, decimals),
    maximumInvestment: fromUnits(maximumUnits, decimals),
    minimumInvestment: fromUnits(minimumUnits, decimals),
    pairLimit,
    leverage: leverageNumber,
    bufferApplied: false,
    bufferBps: 0,
    accountTier,
  };
}
