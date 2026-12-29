# Futures-grid maximum-investment leverage fallback

The restarter normally copies the leverage from the last profitable finished
futures-grid bot and starts with the full available free quote balance, floored
to the candidate investment precision.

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

## Automatic leverage reduction and the 1x safety cap

The amount compared with the UI maximum is the entire balance-floored quote
investment. If it exceeds the displayed `max_investment`, the restarter
reduces leverage by exactly one integer level, then repeats the zero-investment
UI range probe using the new leverage. It never reduces leverage below 1x.

If the full investment still exceeds the verified UI maximum at **1x**, the
restarter does not skip solely because of the excess. It caps the one intended
bot's investment at **90% of the exact exchange-returned `max_investment`**:

`buffered_cap = floor(max_investment × 0.90, accepted_quote_investment_precision)`

The 10% buffer is floored, never rounded upward. The comparison and cap
calculation use exact decimal/BigInt arithmetic rather than binary floating
point. The precision is the current exchange-accepted spending precision (up
to the restarter's existing eight-decimal candidate precision).

The same cap applies if the subsequent full-amount `checkParams` response
contains a stricter `max_investment` than the zero-investment UI range. After
any cap adjustment, the restarter repeats both the UI range probe and the
mandatory full-amount validation using the reduced amount. It allows only a
small bounded number of cap adjustments; a non-converging or malformed
exchange response fails closed.

The exchange's `min_investment` remains mandatory. If the buffered 1x amount
is below the minimum, rounds to zero, or cannot be represented safely at the
accepted spending precision, creation is skipped. Other strategy validation
errors remain fail-closed.

**Only the capped amount is submitted.** The balance left above that amount
remains idle in the account. The workflow does not create a second bot, split
the remainder, or retry later to consume the excluded funds. It also does not
change the price range, grid type, row count, trend, take-profit, or stop-loss
settings to bypass the capital ceiling.

## Quote-investment precision

The futures symbol's `quotePrecision` and `quoteStep` metadata govern accepted
grid prices; they do not define the bot endpoint's `quote_investment` spending
precision. The restarter initially floors the available balance to an
eight-decimal candidate, then reads the explicit `max N decimal places`
response from `futuresGrid/checkParams` as a separate validation constraint.

For ordinary quote-funded paths, it re-rounds down to the accepted spending
precision and rechecks. This precision retry retains the current investment
budget, including any 1x safety cap; it must never restore the excluded balance.
For coin-margined quotes only, there is a narrow exception: when the *only*
`checkParams` rejection is `quote_investment not match spending precision`,
and the original balance-floored candidate is within the exchange-returned
`min_investment` / `max_investment` and does not exceed the actual available
balance, it submits that original amount to the create endpoint. This tests the
same amount the UI permits without inflating the balance. The create response
is recorded as the final authority; if create rejects it, the restarter reports
that exact error and does not claim success.

All other validation failures remain fail-closed. The precision fallback cannot
bypass the verified UI maximum, exceed the capped investment budget, overspend
the balance, or bypass a separate grid-price, leverage, range, or strategy
validation error.
