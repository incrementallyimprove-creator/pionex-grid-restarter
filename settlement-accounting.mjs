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

function findValue(roots, aliases) {
  const wanted = new Set(aliases.map((x) => x.toLowerCase()));
  for (const root of roots) {
    if (!root || typeof root !== "object") continue;
    const queue = [{ value: root, depth: 0 }];
    const seen = new Set();
    for (let i = 0; i < queue.length && i < 2500; i++) {
      const current = queue[i];
      if (!current.value || typeof current.value !== "object" || seen.has(current.value)) continue;
      seen.add(current.value);
      for (const [key, value] of Object.entries(current.value)) {
        if (wanted.has(key.toLowerCase()) && value != null && value !== "") {
          return { found: true, value, field: key };
        }
        if (value && typeof value === "object" && current.depth < 5) {
          queue.push({ value, depth: current.depth + 1 });
        }
      }
    }
  }
  return { found: false, value: null, field: null };
}

function normalizedString(hit) {
  return hit.found ? String(hit.value).trim().toUpperCase() : null;
}

function nonZeroOrInvalid(roots, aliases) {
  let present = false;
  for (const alias of aliases) {
    const hit = findValue(roots, [alias]);
    if (!hit.found) continue;
    present = true;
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
 * We deliberately fail closed for extra margin, withdrawn profit, profit
 * sharing, and bonus funding because the public schema does not fully specify
 * their currency/netting relationship to the unlock amount.
 */
export function evaluateSettlement(bot, detail) {
  const roots = [detail, bot];
  const closeModeHit = findValue(roots, ["closeSellModel", "close_sell_model"]);
  const closeMode = normalizedString(closeModeHit);
  if (closeMode !== "TO_QUOTE" && closeMode !== "TO_USDT") {
    return unknown("close sell model is missing or unsupported", { closeSellModel: closeMode });
  }

  const investSourceHit = findValue(roots, ["investmentFrom", "investment_from"]);
  const investmentFrom = normalizedString(investSourceHit);
  if (investmentFrom !== "USER") {
    return unknown("investment source is not explicitly confirmed as user-funded", { investmentFrom });
  }

  const blockers = [
    ["extraMargin", ["extraMargin", "extra_margin"]],
    ["withdrawnProfit", ["profitWithdrawn", "profitWithdrawnU", "profitWithdrawnC", "profitWithdrawnP", "profit_withdrawn"]],
    ["sharedProfit", ["sharedProfit", "shared_profit"]],
    ["bonusRecovery", ["bonusBackUsdt", "bonusBackQuote", "bonusFee", "bonus_back_usdt", "bonus_back_quote", "bonus_fee"]],
  ];
  for (const [label, aliases] of blockers) {
    const state = nonZeroOrInvalid(roots, aliases);
    if (state.invalid) return unknown(label + " field is malformed", { accountingBlocker: label, field: state.field });
    if (state.nonZero) return unknown(label + " is non-zero and its netting/currency basis is not safely established", { accountingBlocker: label, field: state.field });
  }
  const quoteHit = findValue(roots, ["quote", "quoteCoin", "quote_coin"]);
  const quote = quoteHit.found ? String(quoteHit.value).trim().toUpperCase() : null;
  const investCoinHit = findValue(roots, ["investCoin", "invest_coin"]);
  const uiInvestCoinHit = findValue(roots, ["uiInvestCoin", "ui_invest_coin"]);
  const investCoin = normalizedString(investCoinHit) || normalizedString(uiInvestCoinHit);
  if (investCoinHit.found && uiInvestCoinHit.found &&
      normalizedString(investCoinHit) !== normalizedString(uiInvestCoinHit)) {
    return unknown("API and UI investment-currency fields conflict", {
      investCoin: normalizedString(investCoinHit), uiInvestCoin: normalizedString(uiInvestCoinHit),
    });
  }
  if (!investCoin || (investCoin !== "USDT" && (!quote || investCoin !== quote))) {
    return unknown("investment currency cannot be matched unambiguously to the order quote currency", { investCoin, quote });
  }

  const returnAliases = closeMode === "TO_QUOTE"
    ? ["unlockQuoteAmount", "unlock_quote_amount"]
    : ["unlockUsdtAmount", "unlock_usdt_amount"];
  const returnHit = findValue(roots, returnAliases);
  const returned = returnHit.found ? parseDecimal(returnHit.value) : null;
  if (!returned || returned.n < 0n) {
    return unknown("the return amount for the selected close mode is missing or invalid", {
      closeSellModel: closeMode, returnField: returnAliases[0], returnValue: returnHit.value ?? null,
    });
  }

  const quoteInvestmentHit = findValue(roots, ["quoteInvestment", "quote_investment"]);
  const usdtInvestmentHit = findValue(roots, ["usdtInvestment", "usdt_investment"]);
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
  const openPrice = openPriceHit.found ? parseDecimal(openPriceHit.value) : null;
  let invested;
  let baselineCurrency;
  let conversion = "none";

  if (closeMode === "TO_QUOTE") {
    baselineCurrency = quote;
    if (investCoin === quote) {
      if (!quoteInvestment) return unknown("quote-denominated quoteInvestment is unavailable");
      invested = quoteInvestment;
    } else {
      const usdtBase = usdtInvestment || quoteInvestment;
      if (!usdtBase || !openPrice || openPrice.n <= 0n) {
        return unknown("USDT-funded investment cannot be converted to quote without a valid openQuotePrice", {
          usdtInvestment: usdtInvestmentHit.value ?? null,
          quoteInvestment: quoteInvestmentHit.value ?? null,
          openQuotePrice: openPriceHit.value ?? null,
        });
      }
      invested = divide(usdtBase, openPrice);
      conversion = "USDT investment / openQuotePrice";
    }
  } else {
    baselineCurrency = "USDT";
    if (investCoin === "USDT") {
      invested = usdtInvestment || quoteInvestment;
      if (!invested) return unknown("USDT investment baseline is unavailable");
    } else if (usdtInvestment) {
      invested = usdtInvestment;
    } else {
      if (!quoteInvestment || !openPrice || openPrice.n <= 0n) {
        return unknown("quote-funded investment cannot be converted to USDT without a valid openQuotePrice", {
          quoteInvestment: quoteInvestmentHit.value ?? null,
          openQuotePrice: openPriceHit.value ?? null,
        });
      }
      invested = multiply(quoteInvestment, openPrice);
      conversion = "quoteInvestment * openQuotePrice";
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
    investmentField: investCoin === "USDT" ? (usdtInvestmentHit.found ? "usdtInvestment" : "quoteInvestment") : (closeMode === "TO_USDT" && usdtInvestmentHit.found ? "usdtInvestment" : "quoteInvestment"),
    investedAmount: asNumber(invested),
    investmentCurrency: baselineCurrency,
    profitAmount: asNumber(difference),
    conversion,
    investmentFrom: investmentFrom || "USER (API field omitted; no bonus/lock evidence)",
    sourceFields: {
      closeSellModel: closeModeHit.field,
      return: returnHit.field,
      investment: (investCoin === "USDT" || closeMode === "TO_USDT") && usdtInvestment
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
    reason: extracted?.reason || settlement?.reason || "no authoritative profitability evidence",
  };
}

