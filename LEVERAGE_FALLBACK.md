# Futures-grid maximum-investment leverage fallback

The restarter normally copies the leverage from the last profitable finished futures-grid bot and invests the full available quote balance (rounded down to the accepted spending precision).

Before creating a replacement, it submits the recentered grid parameters and requested investment to Pionex `futuresGrid/checkParams`. The current check payload uses `extra_margin=false`, so Pionex's `max_investment` is the maximum **trading capital** for that exact parameter set, rather than an auto-split amount that includes an extra-margin reserve.

Pionex can return `min_investment` / `max_investment` with a `FailedWithData` validation response (`result=false`), not only with a successful validation response. The restarter therefore reads the returned maximum independently of the result flag. When the full requested investment exceeds that maximum, it lowers leverage by exactly one integer level and calls `checkParams` again after every step. This continues until the full amount fits or leverage reaches 1x.

The original investment and all other grid parameters remain unchanged: price range, grid type, row count, trend, take-profit and stop-loss settings. Only leverage is adjusted. The restarter creates a bot only when the final `checkParams` response is successful and the full requested capital is within the exchange maximum.

The restarter skips creation when the exchange does not return a usable maximum where one is required, validation still fails, or the full amount remains above the maximum at 1x leverage. It does not silently cap the investment, change grid geometry, or modify an already-running bot.

The selected leverage, original leverage, available/requested capital, final exchange maximum, and each attempted leverage step are included in the run output for auditability.
