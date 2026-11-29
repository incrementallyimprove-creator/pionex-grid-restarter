# Futures-grid maximum-investment leverage fallback

The restarter normally copies the leverage from the last profitable finished futures-grid bot and invests the full available quote balance (rounded down to the accepted spending precision).

## Use the exact Pionex UI investment maximum

Before creating a replacement, the restarter makes a separate request to Pionex
`POST /api/v1/bot/orders/futuresGrid/checkParams` using the exact intended
symbol, price range, grid type, row count, trend, leverage, and margin mode.
For the range probe it explicitly sends:

- `quote_investment: "0"`
- `extra_margin: false`

Pionex responds to the zero-investment request with the validation message
`less than min investment` and partial data containing the same
`min_investment` / `max_investment` range shown by the UI. The restarter uses
only `max_investment` from this UI range response as the user-visible maximum
allowed investment. It does **not** substitute `estimate_investment`, account
equity, a generic instrument limit, an estimate, or an auto-split amount.

With `extra_margin=false`, Pionex defines the UI maximum as **trading capital**.
The range probe retains the same manual-investment settings as the eventual
create request (including coin-margined `invest_coin`, `investment_from`, and
`cate_type` fields). If the expected UI range response or either bound is
missing, the restarter fails closed and does not create a bot.

## Automatic leverage reduction

The amount compared with the UI maximum is the entire balance-floored quote
investment. If it exceeds the displayed `max_investment`, the restarter reduces
leverage by exactly one integer level, then repeats the zero-investment UI range
probe using the new leverage. This continues until the entire investment fits
the UI maximum or leverage reaches 1x.

The restarter never trims the investment to make it fit, and never changes the
price range, grid type, row count, trend, take-profit, or stop-loss settings to
bypass the capital ceiling. At 1x, if the full amount still exceeds the UI
maximum, it skips creation.

After the UI maximum fits, the restarter performs a second `checkParams`
request using the full intended investment. This validation is mandatory before
create. If that full-amount response exposes a stricter `max_investment`, the
restarter steps leverage down and repeats the UI range probe at that lower
leverage. Other parameter validation errors remain fail-closed.

The selected leverage, original leverage, available/requested capital, each
UI-displayed minimum/maximum, each attempted leverage step, and the final full
amount validation result are included in the run output for auditability.

## Quote-investment precision

The futures symbol's `quotePrecision` and `quoteStep` metadata govern accepted
grid prices; they do not define the bot endpoint's `quote_investment` spending
precision. The restarter initially floors the available balance to an
eight-decimal candidate, then reads the explicit `max N decimal places`
response from `futuresGrid/checkParams` as a separate validation constraint.

For ordinary quote-funded paths, it re-rounds down to the accepted spending
precision and rechecks. For coin-margined quotes only, there is a narrow
exception: when the *only* `checkParams` rejection is
`quote_investment not match spending precision`, and the original
balance-floored candidate is within the exchange-returned
`min_investment` / `max_investment` and does not exceed the actual available
balance, it submits that original amount to the create endpoint. This tests
the same amount the UI permits without inflating the balance. The create
response is recorded as the final authority; if create rejects it, the
restarter reports that exact error and does not claim success.

All other validation failures remain fail-closed. The precision fallback cannot
bypass the verified UI maximum, overspend the balance, or bypass a separate
grid-price, leverage, range, or strategy validation error.
