# Futures-grid maximum-investment leverage fallback

The restarter normally copies the leverage from the last profitable finished futures-grid bot and invests the full available quote balance (rounded down to the accepted spending precision).

## Quote-investment precision

The futures symbol's `quotePrecision` and `quoteStep` metadata govern accepted grid prices; they do not define the bot endpoint's `quote_investment` spending precision. The restarter initially floors the available balance to an eight-decimal candidate, then reads the explicit `max N decimal places` response from `futuresGrid/checkParams` as a separate validation constraint.

For ordinary quote-funded paths, it re-rounds down to the accepted spending precision and rechecks. For coin-margined quotes only, there is a narrow exception: when the *only* `checkParams` rejection is `quote_investment not match spending precision`, and the original balance-floored candidate is within the exchange-returned `min_investment` / `max_investment` and does not exceed the actual available balance, it submits that original amount to the create endpoint. This tests the same amount the UI permits without inflating the balance. The create response is recorded as the final authority; if create rejects it, the restarter reports that exact error and does not claim success.

All other validation failures remain fail-closed. The fallback cannot bypass a minimum/maximum bound, overspend the balance, or bypass a separate grid-price, leverage, range, or strategy validation error.

Before creating a replacement, it submits the recentered grid parameters and requested investment to Pionex `futuresGrid/checkParams`. The current check payload uses `extra_margin=false`, so Pionex's `max_investment` is the maximum **trading capital** for that exact parameter set, rather than an auto-split amount that includes an extra-margin reserve.

Pionex can return `min_investment` / `max_investment` with a `FailedWithData` validation response (`result=false`), not only with a successful validation response. The restarter therefore reads the returned maximum independently of the result flag. When the full requested investment exceeds that maximum, it lowers leverage by exactly one integer level and calls `checkParams` again after every step. This continues until the full amount fits or leverage reaches 1x.

The original investment and all other grid parameters remain unchanged: price range, grid type, row count, trend, take-profit and stop-loss settings. Only leverage is adjusted. The restarter creates a bot only when the final `checkParams` response is successful and the full requested capital is within the exchange maximum.

The restarter skips creation when the exchange does not return a usable maximum where one is required, validation still fails, or the full amount remains above the maximum at 1x leverage. It does not silently cap the investment, change grid geometry, or modify an already-running bot.

The selected leverage, original leverage, available/requested capital, final exchange maximum, and each attempted leverage step are included in the run output for auditability.
