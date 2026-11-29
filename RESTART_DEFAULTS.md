# Restart fallback TP / SL defaults

The restarter copies the take-profit and stop-loss from the last profitable finished futures-grid bot **as a value/type pair**.

## Fallback values and units

Only when a template's stop value is missing or empty, the restarter uses:
- Take profit: `0.0015` with `profitStopType="profit_ratio"` = **+0.15%**.
- Stop loss: `-0.51` with `lossStopType="profit_ratio"` = **−51%**.

Pionex's `profit_ratio` values are fractional ratios, not percentage-point numbers. Therefore `-0.51` means −51% when and only when its paired type is `profit_ratio`. Do **not** change this to `-51` while retaining `profit_ratio`; that would mean −5,100%.

## Value/type pairing rules

- If a template stop value is present, preserve its value and its explicit supported type (`price`, `price_limit`, `profit_amount`, or `profit_ratio`).
- If a template stop value is missing, use the fallback value **and force its type to `profit_ratio`**. A stale template type such as `price` must not be copied onto the fallback value.
- A present template value without a supported explicit type is ambiguous; skip creation rather than guessing its unit.
- A `price_limit` template stop must also have its corresponding positive limit price; otherwise skip creation.
- Positive `profit_ratio` / `profit_amount` stop-loss values are normalized to negative values. Absolute `price` stop values remain positive and are never negated.
- TP and SL are resolved independently; a missing TP does not overwrite a valid SL, and vice versa.

## Persisted-setting verification

After Pionex accepts a create request, the restarter polls the created order's detail endpoint and compares the persisted TP/SL value and type pairs against the exact intended settings. A create acknowledgement alone is not treated as proof that either protection is active. If either pair is absent or mismatched after the verification attempts, the run reports **BOT CREATED BUT TAKE-PROFIT / STOP-LOSS CONFIGURATION NOT VERIFIED** and exits unsuccessfully for immediate review. It does not silently claim the bot is protected and it does not automatically cancel or alter an already-running bot.

The repository also includes a read-only audit workflow that reports the persisted TP/SL fields for currently running futures-grid bots.

## Existing running bots

This restarter is restart-only: it does not modify an already-running bot. The read-only audit found the current running bot has `lossStopType="price"` with `lossStop=null`, and `profitStopType="profit_ratio"` with `profitStop=null`. Neither stop value is persisted, so neither trigger can be counted as configured. This code fix only protects future creations. The existing bot needs a separate, deliberate correction in the Pionex UI; the restarter will not pretend the current bot has been repaired or change an already-running bot.

The self-test suite covers missing and partial defaults, preservation of explicit ratio and price settings, stale-type replacement, missing-type rejection, and missing `price_limit` data.
