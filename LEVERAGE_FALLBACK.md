# Futures-grid maximum-investment leverage fallback

The restarter normally copies the leverage from the last profitable finished futures-grid bot and invests the full available quote balance (rounded down to the accepted spending precision).

## Quote-investment precision

The futures symbol's `quotePrecision` and `quoteStep` metadata govern accepted grid prices; they do not define the bot endpoint's `quote_investment` spending precision. The restarter initially floors the available balance to an eight-decimal candidate, then treats the explicit `max N decimal places` response from `futuresGrid/checkParams` as the authoritative spending limit. It re-rounds down to that limit and rechecks; it never rounds the requested investment up or above the available quote balance.

A `min_investment` value can contain more decimal places than the validator permits for `quote_investment`. When the next amount representable at the permitted spending precision would exceed the available balance, the restarter skips creation and reports the available balance, minimum investment, permitted precision, and next valid increment. It does not bypass `checkParams`, overdraw the balance, or create with an amount Pionex rejected.

Before creating a replacement, it submits the recentered grid parameters and requested investment to Pionex `futuresGrid/checkParams`. The current check payload uses `extra_margin=false`, so Pionex's `max_investment` is the maximum **trading capital** for that exact parameter set, rather than an auto-split amount that includes an extra-margin reserve.

Pionex can return `min_investment` / `max_investment` with a `FailedWithData` validation response (`result=false`), not only with a successful validation response. The restarter therefore reads the returned maximum independently of the result flag. When the full requested investment exceeds that maximum, it lowers leverage by exactly one integer level and calls `checkParams` again after every step. This continues until the full amount fits or leverage reaches 1x.

The original investment and all other grid parameters remain unchanged: price range, grid type, row count, trend, take-profit and stop-loss settings. Only leverage is adjusted. The restarter creates a bot only when the final `checkParams` response is successful and the full requested capital is within the exchange maximum.

The restarter skips creation when the exchange does not return a usable maximum where one is required, validation still fails, or the full amount remains above the maximum at 1x leverage. It does not silently cap the investment, change grid geometry, or modify an already-running bot.

The selected leverage, original leverage, available/requested capital, final exchange maximum, and each attempted leverage step are included in the run output for auditability.
