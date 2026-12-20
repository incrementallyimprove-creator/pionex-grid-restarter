// Conservative settlement accounting for completed Pionex futures-grid orders.
// Only compare a documented returned-currency amount with a same-currency
// user-capital baseline. Ambiguous accounting is UNKNOWN, never guessed.

function parseDecimal(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const raw = String(value).trim();
  const match = raw.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/);
  if (!match || (!match[2] && !match[3])) return null;
  const exponent = Number(match[4] || 0);
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 30) return null;
  const digitsText = (match[2] || "") + (match[3] || "");
  if (digitsText.length > 80) return null;
  let numerator;
  try { numerator = BigInt(digitsText || "0"); } catch { return null; }
  if (match[1] === "-") numerator = -numerator;
  const scale = (match[3] || "").length - exponent;
  if (scale <= 0) return { n: numerator * (10n ** BigInt(-scale)), d: 1n };
  return { n: numerator, d: 10n ** BigInt(scale) };
}

function add(a, b) { return { n: a.n * b.d + b.n * a.d, d: a.d * b.d }; }
function multiply(a, b) { return { n: a.n * b.n, d: a.d * b.d }; }
function divide(a, b) {
  if (b.n === 0n) return null;
  const sign = b.n < 0n ? -1n : 1n;
  return { n: a.n * b.d * sign, d: a.d * (b.n * sign) };
}
function compare(a, b) {
  const delta = a.n * b.d - b.n * a.d;
  return delta > 0n ? 1 : delta < 0n ? -1 : 0;
}
function asNumber(value) { return Number(value.n) / Number(value.d); }

function sameFieldValue(a, b) {
  const left = parseDecimal(a), right = parseDecimal(b);
  if (left && right) return compare(left, right) === 0;
  return String(a) === String(b);
}

function findValue(roots, aliases) {
  const wanted = new Set(aliases.map((x) => x.toLowerCase()));
  const hits = [];
  for (const root of roots) {
    if (!root || typeof root !== "object") continue;
    const queue = [{ value: root, depth: 0 }];
    const seen = new Set();
    for (let i = 0; i < queue.length && i < 2500; i++) {
      const current = queue[i];
      if (!current.value || typeof current.value !== "object" || seen.has(current.value)) continue;
      seen.add(current.value);
      for (const [key, value] of Object.entries(current.value)) {
        if (wanted.has(key.toLowerCase()) && value != null && value !== "") hits.push({ value, field: key });
        if (value && typeof value === "object" && current.depth < 5) queue.push({ value, depth: current.depth + 1 });
      }
    }
  }
  if (!hits.length) return { found: false, value: null, field: null, conflict: false };
  const first = hits[0];
  const conflict = hits.some((hit) => !sameFieldValue(first.value, hit.value));
  return { found: true, value: first.value, field: first.field, conflict,
    conflictingFields: conflict ? hits.map((hit) => hit.field) : [] };
}

function normalizedString(hit) {
  return hit.found && !hit.conflict ? String(hit.value).trim().toUpperCase() : null;
}

function nonZeroOrInvalid(roots, aliases) {
  let present = false;
  for (const alias of aliases) {
    const hit = findValue(roots, [alias]);
    if (!hit.found) continue;
    present = true;
    if (hit.conflict) return { present, nonZero: false, invalid: true, field: hit.field };
    const amount = parseDecimal(hit.value);
    if (!amount || amount.n < 0n) return { present, nonZero: false, invalid: true, field: hit.field };
    if (amount.n !== 0n) return { present, nonZero: true, invalid: false, field: hit.field };
  }
  return { present, nonZero: false, invalid: false, field: null };
}

function unknown(reason, diagnostics = {}) {
  return { status: "unknown", passed: null, reason, ...diagnostics };
}

/**
 * Evaluate a completed order's actual returned funds against its investment.
 * The order's quote asset identifies the quote currency.
 *
 * Pionex documents openQuotePrice as the average quote-to-USDT investment
 * price. It is used only when an explicit currency conversion is required.
 * We deliberately fail closed for extra margin, withdrawn profit, ambiguous
 * profit sharing, and bonus funding because the public schema does not fully specify
 * their currency/netting relationship to the unlock amount.
 */
export function evaluateSettlement(bot, detail) {
  const roots = [detail, bot];
  const closeModeHit = findValue(roots, ["closeSellModel", "close_sell_model"]);
  if (closeModeHit.conflict) return unknown("close sell mode conflicts across order payloads");
  const closeMode = normalizedString(closeModeHit);
  if (closeMode !== "TO_QUOTE" && closeMode !== "TO_USDT") {
    return unknown("close sell model is missing or unsupported", { closeSellModel: closeMode });
  }

  const investSourceHit = findValue(roots, ["investmentFrom", "investment_from"]);
  if (investSourceHit.conflict) return unknown("investment source conflicts across order payloads");
  const investmentFrom = normalizedString(investSourceHit);
  if (investmentFrom !== "USER") {
    return unknown("investment source is not explicitly confirmed as user-funded", { investmentFrom });
  }

  const blockers = [
    ["extraMargin", ["extraMargin", "extra_margin"]],
    ["extraBalance", ["extraBalance", "extra_balance"]],
    ["profitExited", ["profitExited", "profit_exited"]],
    ["withdrawnProfit", ["profitWithdrawn", "profitWithdrawnU", "profitWithdrawnC", "profitWithdrawnP", "profit_withdrawn"]],
    ["sharedProfit", ["sharedProfit", "shared_profit"]],
    ["bonusRecovery", ["bonusBackUsdt", "bonusBackQuote", "bonusFee", "bonus_back_usdt", "bonus_back_quote", "bonus_fee"]],
    ["bonusFeeRatio", ["bonusFeeRatio", "bonus_fee_ratio"]],
  ];
  for (const [label, aliases] of blockers) {
    const state = nonZeroOrInvalid(roots, aliases);
    if (state.invalid) return unknown(label + " field is malformed", { accountingBlocker: label, field: state.field });
    if (state.nonZero) return unknown(label + " is non-zero and its netting/currency basis is not safely established", { accountingBlocker: label, field: state.field });
  }
  const bonusIdHit = findValue(roots, ["bonusId", "bonus_id"]);
  if (bonusIdHit.conflict) return unknown("bonus identifier conflicts across order payloads");
  if (bonusIdHit.found && String(bonusIdHit.value).trim() !== "") {
    return unknown("bonus identifier is present; settlement may include non-user capital", { accountingBlocker: "bonusId" });
  }
  for (const [label, aliases] of [
    ["investInTriggers", ["investInTriggers", "invest_in_triggers"]],
    ["investOutTriggers", ["investOutTriggers", "invest_out_triggers"]],
  ]) {
    const triggersHit = findValue(roots, aliases);
    if (triggersHit.conflict) return unknown(label + " conflict across order payloads");
    if (triggersHit.found &&
        (Array.isArray(triggersHit.value) ? triggersHit.value.length > 0 : String(triggersHit.value).trim() !== "")) {
      return unknown(label + " are present and their executed capital is not independently reconciled", { accountingBlocker: label });
    }
  }
  const shareRatioHit = findValue(roots, ["shareRatio", "share_ratio"]);
  if (shareRatioHit.conflict) return unknown("profit-sharing ratio conflicts across order payloads");
  if (shareRatioHit.found) {
    const shareRatio = parseDecimal(shareRatioHit.value);
    if (!shareRatio) {
      return unknown("profit-sharing ratio is malformed", { accountingBlocker: "shareRatio", shareRatio: shareRatioHit.value });
    }
    const ratioIsOne = compare(shareRatio, { n: 1n, d: 1n }) === 0;
    const ratioIsZero = compare(shareRatio, { n: 0n, d: 1n }) === 0;
    if (!ratioIsOne && !ratioIsZero) {
      return unknown("profit-sharing ratio is neither 1.0 nor explicitly zero", { accountingBlocker: "shareRatio", shareRatio: shareRatioHit.value });
    }
    if (ratioIsZero) {
      // A zero ratio is only safe when the closed-order payload independently
      // confirms that no profit was shared. The general blocker above already
      // rejects malformed, negative, conflicting, or non-zero sharedProfit;
      // this additional presence check prevents missing data from being
      // mistaken for an explicit zero.
      const sharedProfitHit = findValue(roots, ["sharedProfit", "shared_profit"]);
      if (!sharedProfitHit.found || sharedProfitHit.conflict) {
        return unknown("zero profit-sharing ratio requires an explicit zero shared-profit amount", {
          accountingBlocker: "shareRatio",
          shareRatio: shareRatioHit.value,
          sharedProfit: sharedProfitHit.value ?? null,
        });
      }
      const sharedProfit = parseDecimal(sharedProfitHit.value);
      if (!sharedProfit || sharedProfit.n !== 0n) {
        return unknown("zero profit-sharing ratio requires an explicit zero shared-profit amount", {
          accountingBlocker: "shareRatio",
          shareRatio: shareRatioHit.value,
          sharedProfit: sharedProfitHit.value ?? null,
        });
      }
    }
  }
  const quoteHit = findValue(roots, ["quote", "quoteCoin", "quote_coin"]);
  if (quoteHit.conflict) return unknown("order quote currency conflicts across order payloads");
  const quote = quoteHit.found ? String(quoteHit.value).trim().toUpperCase() : null;
  if (!quote) return unknown("order quote currency is unavailable for settlement comparison");
  const investCoinHit = findValue(roots, ["investCoin", "invest_coin"]);
  const uiInvestCoinHit = findValue(roots, ["uiInvestCoin", "ui_invest_coin"]);
  const categoryHit = findValue(roots, ["cateType", "cate_type"]);

  // Pionex defines investCoin as the API investment currency. uiInvestCoin is
  // separate frontend-recorded metadata ("stored only"), so a difference
  // between these fields is not a financial contradiction and must not veto
  // settlement. Never substitute uiInvestCoin when investCoin is absent.
  if (investCoinHit.conflict) {
    return unknown("API investment currency conflicts across order payloads");
  }
  if (categoryHit.conflict) {
    return unknown("contract category conflicts across order payloads");
  }
  const investCoin = normalizedString(investCoinHit);
  const frontendRecordedInvestmentCurrency = normalizedString(uiInvestCoinHit);
  const contractCategory = normalizedString(categoryHit);

  if (!investCoin) {
    return unknown(
      "authoritative API investment currency is unavailable; uiInvestCoin is frontend-recorded metadata only",
      { frontendRecordedInvestmentCurrency, contractCategory, quote },
    );
  }
  if (investCoin !== "USDT" && (!quote || investCoin !== quote)) {
    return unknown("API investment currency cannot be matched unambiguously to the order quote currency", {
      investCoin, frontendRecordedInvestmentCurrency, contractCategory, quote,
    });
  }

  const returnAliases = closeMode === "TO_QUOTE"
    ? ["unlockQuoteAmount", "unlock_quote_amount"]
    : ["unlockUsdtAmount", "unlock_usdt_amount"];
  const returnHit = findValue(roots, returnAliases);
  if (returnHit.conflict) return unknown("returned settlement amount conflicts across order payloads", { returnField: returnAliases[0] });
  const returned = returnHit.found ? parseDecimal(returnHit.value) : null;
  if (!returned || returned.n < 0n) {
    return unknown("the return amount for the selected close mode is missing or invalid", {
      closeSellModel: closeMode, returnField: returnAliases[0], returnValue: returnHit.value ?? null,
    });
  }

  const quoteInvestmentHit = findValue(roots, ["quoteInvestment", "quote_investment"]);
  const usdtInvestmentHit = findValue(roots, ["usdtInvestment", "usdt_investment"]);
  if (quoteInvestmentHit.conflict || usdtInvestmentHit.conflict) return unknown("investment baseline conflicts across order payloads");
  const quoteInvestmentRaw = quoteInvestmentHit.found ? parseDecimal(quoteInvestmentHit.value) : null;
  const usdtInvestmentRaw = usdtInvestmentHit.found ? parseDecimal(usdtInvestmentHit.value) : null;
  if ((quoteInvestmentHit.found && (!quoteInvestmentRaw || quoteInvestmentRaw.n < 0n)) ||
      (usdtInvestmentHit.found && (!usdtInvestmentRaw || usdtInvestmentRaw.n < 0n))) {
    return unknown("investment baseline contains a malformed or negative amount", {
      quoteInvestment: quoteInvestmentHit.value ?? null, usdtInvestment: usdtInvestmentHit.value ?? null,
    });
  }
  // Zero can mean that the non-applicable currency field was returned but not
  // populated. Treat it as unavailable and use the explicit currency-matched
  // field or documented conversion instead of rejecting an otherwise valid
  // baseline.
  const quoteInvestment = quoteInvestmentRaw?.n > 0n ? quoteInvestmentRaw : null;
  const usdtInvestment = usdtInvestmentRaw?.n > 0n ? usdtInvestmentRaw : null;

  const openPriceHit = findValue(roots, ["openQuotePrice", "open_quote_price"]);
  if (openPriceHit.conflict) return unknown("opening quote conversion price conflicts across order payloads");
  const openPrice = openPriceHit.found ? parseDecimal(openPriceHit.value) : null;
  let invested;
  let baselineCurrency;
  let conversion = "none";
  let investmentField;

  // Pionex exposes the same principal in two denominations for non-USDT
  // quote markets: quoteInvestment is the quote-asset amount and
  // usdtInvestment is its USDT equivalent. openQuotePrice is the quote-to-USDT
  // conversion price. These amounts must never be compared directly.
  //
  // Prefer the field already denominated in the return currency. When both
  // amounts are present and a conversion price is available, reconcile them
  // exactly. If only the other denomination is available, convert it using
  // openQuotePrice. With a USDT quote, both fields share the same denomination
  // and must agree directly.
  if (quote === "USDT") {
    if (quoteInvestment && usdtInvestment &&
        compare(quoteInvestment, usdtInvestment) !== 0) {
      return unknown("quoteInvestment and usdtInvestment disagree for a USDT quote order");
    }
    if (closeMode === "TO_QUOTE") {
      baselineCurrency = "USDT";
      invested = quoteInvestment || usdtInvestment;
      investmentField = quoteInvestment ? "quoteInvestment" : "usdtInvestment";
    } else {
      baselineCurrency = "USDT";
      invested = usdtInvestment || quoteInvestment;
      investmentField = usdtInvestment ? "usdtInvestment" : "quoteInvestment";
    }
  } else if (closeMode === "TO_QUOTE") {
    baselineCurrency = quote;
    if (quoteInvestment) {
      invested = quoteInvestment;
      investmentField = "quoteInvestment";
      if (usdtInvestment && openPrice &&
          compare(usdtInvestment, multiply(quoteInvestment, openPrice)) !== 0) {
        return unknown("usdtInvestment conflicts with quoteInvestment × openQuotePrice");
      }
      if (usdtInvestment && !openPrice) {
        conversion = "quoteInvestment selected; USDT cross-check unavailable without openQuotePrice";
      } else if (usdtInvestment && openPrice) {
        conversion = "quoteInvestment validated against usdtInvestment via openQuotePrice";
      }
    } else if (usdtInvestment && openPrice && openPrice.n > 0n) {
      invested = divide(usdtInvestment, openPrice);
      investmentField = "usdtInvestment";
      conversion = "usdtInvestment / openQuotePrice";
    } else {
      return unknown("quote-denominated investment unavailable; USDT fallback requires a valid openQuotePrice", {
        usdtInvestment: usdtInvestmentHit.value ?? null,
        quoteInvestment: quoteInvestmentHit.value ?? null,
        openQuotePrice: openPriceHit.value ?? null,
      });
    }
  } else {
    baselineCurrency = "USDT";
    if (usdtInvestment) {
      invested = usdtInvestment;
      investmentField = "usdtInvestment";
      if (quoteInvestment && openPrice &&
          compare(usdtInvestment, multiply(quoteInvestment, openPrice)) !== 0) {
        return unknown("usdtInvestment conflicts with quoteInvestment × openQuotePrice");
      }
      if (quoteInvestment && !openPrice) {
        conversion = "usdtInvestment selected; quote cross-check unavailable without openQuotePrice";
      } else if (quoteInvestment && openPrice) {
        conversion = "usdtInvestment validated against quoteInvestment via openQuotePrice";
      }
    } else if (quoteInvestment && openPrice && openPrice.n > 0n) {
      invested = multiply(quoteInvestment, openPrice);
      investmentField = "quoteInvestment";
      conversion = "quoteInvestment * openQuotePrice";
    } else {
      return unknown("USDT-denominated investment unavailable; quote fallback requires a valid openQuotePrice", {
        quoteInvestment: quoteInvestmentHit.value ?? null,
        usdtInvestment: usdtInvestmentHit.value ?? null,
        openQuotePrice: openPriceHit.value ?? null,
      });
    }
  }

  if (!invested || invested.n <= 0n) return unknown("computed invested capital is invalid");
  const comparison = compare(returned, invested);
  const difference = add(returned, { n: -invested.n, d: invested.d });
  return {
    status: comparison > 0 ? "profit" : "not_profitable",
    passed: comparison > 0,
    reason: comparison > 0
      ? "returned settlement exceeds user-funded investment"
      : "returned settlement does not exceed user-funded investment",
    closeSellModel: closeMode,
    returnField: returnHit.field,
    returnAmount: asNumber(returned),
    returnCurrency: baselineCurrency,
    investmentField,
    investedAmount: asNumber(invested),
    investmentCurrency: baselineCurrency,
    apiInvestmentCurrency: investCoin,
    frontendRecordedInvestmentCurrency,
    contractCategory,
    profitAmount: asNumber(difference),
    conversion,
    investmentFrom: investmentFrom || "USER (API field omitted; no bonus/lock evidence)",
    sourceFields: {
      closeSellModel: closeModeHit.field,
      return: returnHit.field,
      investment: investmentField === "usdtInvestment"
        ? usdtInvestmentHit.field
        : quoteInvestmentHit.field,
      openQuotePrice: openPriceHit.found ? openPriceHit.field : null,
    },
  };
}

/**
 * Apply the restart profitability hierarchy in one pure, testable function.
 * Hard-loss evidence always vetoes; confirmed take-profit is next; a complete
 * settlement comparison outranks PnL; reconciled net PnL is fallback only.
 */
export function decideProfitability(extracted, settlement) {
  const profit = extracted?.profit;
  const hardLossVeto =
    extracted?.profitabilityPassed === false || extracted?.slClose === true;
  const takeProfitOverride =
    extracted?.profitabilityPassed === true && extracted?.tpClose === true;

  if (hardLossVeto) {
    return {
      passed: false,
      status: "hard_loss_veto",
      reason: extracted?.profitabilityReason || "stop-loss/liquidation",
    };
  }
  if (takeProfitOverride) {
    return {
      passed: true,
      status: "take_profit_override",
      reason: "take-profit close; no stop-loss/liquidation evidence",
    };
  }
  if (settlement?.status === "profit") {
    return {
      passed: true,
      status: "settlement_return_exceeds_invested",
      reason: settlement.reason,
    };
  }
  if (settlement?.status === "not_profitable") {
    return {
      passed: false,
      status: "settlement_return_not_above_invested",
      reason: settlement.reason,
    };
  }
  if (extracted?.netPnlVerified === true && profit != null && profit > 0) {
    return {
      passed: true,
      status: "verified_positive_net_pnl",
      reason: "positive complete and reconciled net PnL; settlement comparison unavailable",
    };
  }
  if (extracted?.netPnlVerified === true && profit != null) {
    return {
      passed: false,
      status: "verified_non_positive_net_pnl",
      reason: "complete and reconciled net PnL is not positive; settlement comparison unavailable",
    };
  }
  return {
    passed: false,
    status: "unknown_or_not_profitable",
    // The settlement comparison is the primary capital-return test. When it
    // is UNKNOWN, surface its precise blocker before the secondary PnL fallback
    // diagnostic; otherwise the fallback reason can mask the actual failure.
    reason: settlement?.reason || extracted?.reason || "no authoritative profitability evidence",
  };
}

