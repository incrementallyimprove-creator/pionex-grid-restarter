# Futures-grid maximum-investment leverage fallback

The restarter normally copies the leverage from the last profitable finished futures-grid bot and invests the full available quote balance (rounded down to the accepted spending precision).

Before creating a replacement, it submits the recentered grid parameters and requested investment to Pionex `futuresGrid/checkParams`. The current check payload uses `extra_margin=false`, so Pionex's `max_investment` is the maximum **trading capital** for that exact parameter set, rather than an auto-split amount that includes an extra-margin reserve.

When the requested investment exceeds the returned maximum, the restarter lowers leverage by exactly one integer level and calls `checkParams` again. It stops at the first successful validation where the full requested amount is within the exchange maximum. The original investment, price range, grid type, row count, trend, and stop parameters remain unchanged.

The restarter skips creation when the exchange does not return a usable maximum, validation fails, or the full amount remains above the maximum at 1x leverage. It does not silently cap the investment, change grid geometry, or modify an already-running bot.

The selected leverage, original leverage, available/requested capital, final exchange maximum, and each attempted leverage step are included in the run output for auditability.
