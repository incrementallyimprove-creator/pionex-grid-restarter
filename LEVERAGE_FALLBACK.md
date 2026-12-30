# Futures Grid clone batching and leverage fallback

The restarter preserves the last profitable finished Futures Grid bot's strategy
settings, recenters its range once on the live ticker, and plans a complete
same-parameter clone batch before submitting the first create request.

## Pair limits: known value first, conservative fallback otherwise

The dedicated Pionex [Futures Grid Bot FAQ](https://www.pionex.com/blog/futures-grid-bot-faq/)
(published May 10, 2024) states that BTC/USDT, ETH/USDT, BNB/USDT and ETH/BTC
have no published pair-specific cap, while other coin pairs are limited to
**five running bots per pair**.

For the four no-cap pairs, the planner applies the user's conservative
**20-clone fallback**; it never interprets "no limit" as unlimited capacity.
For every other pair, it uses the published five-bot cap. This is intentionally
conservative because the FAQ does not publish an exact higher ceiling for
those four markets. Pionex's live checkParams validation remains authoritative
and can impose stricter account-specific limits.

Available capital is read only from the documented balancesFull response
data.botAccount.detail[] category with type=spot and an explicit free or
available amount. The manual Futures traderAccount, undocumented account
aliases, total balances, and non-spot categories are not spendable inputs.
Every balance, ticker, symbol, order-detail and create response must have an
explicit result:true; create additionally requires a bot order ID.

The Bot API schema distinguishes the Futures Grid create field extraMargin
(string amount) from the checkParams flag extra_margin (boolean). The create
request explicitly sends extraMargin="0" and investmentFrom="USER"; persisted
verification checks the returned amount is exactly zero and funding provenance
is USER. Do not substitute the checkParams boolean field into the create body.

Pionex also documents actual-investment tiers: when the account runs more than
20 bots, each bot's actual investment must be more than 50 USDT; when it runs
more than 50 bots, each bot's actual investment must be more than 200 USDT.
These are investment thresholds, not general bot-count ceilings. They are
applied only when the applicable known clone capacity can exceed 20 and the
quote-to-USDT conversion is verified.

## Preflight leverage and clone-count algorithm

The entire plan is finalized before the first create POST. No clone is created
while leverage or batch size is still being evaluated.

1. Read the exchange's exact per-bot minimum and maximum from the Pionex UI
   futuresGrid/checkParams probe using quote_investment="0" and
   extra_margin=false, with the selected pair, grid range, grid type, row
   count, trend, leverage and margin mode.
2. Resolve the simultaneous-clone limit: use the accurate pair-specific
   exchange limit if known; otherwise use 20.
3. At the template leverage, calculate the minimum number of clones required
   to fit the available capital under the exchange's per-bot maximum.
4. If that count exceeds the applicable clone limit, clone capacity is
   exhausted and leverage-reduction mode activates **before any create**.
5. From activation onward, every leverage probe reserves at least 10% of the
   original available capital. The deployable budget is
   floor(available capital × 0.90) at every lower leverage. The reserve is
   not available to add another clone, even if a small remainder could fit.
6. Step leverage down one permitted integer level at a time, re-query the
   exchange's minimum/maximum at that leverage, and recalculate the entire
   batch against the same 90% deployment budget. Stop at the first (highest)
   lower leverage whose exchange maximum accommodates the budget within the
   clone limit.
7. If minimum leverage is reached and the budget still exceeds aggregate
   exchange capacity, create no more than the permitted clone count at the
   exchange maximum. The unused capital remains idle; the retained reserve is
   therefore at least 10%.
8. If the template is already at minimum leverage when clone capacity is
   exhausted, the 10% reserve still activates. No further leverage step is
   required, but the batch remains subject to the 90% available-capital budget.
9. If any exchange bound, quote conversion required by a >20 account tier,
   spending precision, or full-amount validation is missing or contradictory,
   skip creation. Never guess a maximum or relax the reserve.

The planner uses exact decimal/BigInt arithmetic. It selects the highest
leverage that can accommodate the planned budget; it does not reduce leverage
unnecessarily. Every clone in the final batch uses the same preselected
leverage and strategy parameters.

## Running-bot and create safety

- The existing global restart-only guard remains: if any Futures Grid bot is
  already running when the workflow starts, no new bot is created.
- The only exception is inside the single workflow run that starts with no
  running Futures Grid bots. That run may create the complete precomputed
  batch.
- Before every clone create, the newest running-order page is rechecked.
  Pionex returns newest orders first; running-order createTime ordering must
  be verified, and every ID on that page must belong to this batch. The final
  reconciliation paginates the complete running list once, up to the 100-page
  safety ceiling. Every created ID must either be in that running list or have
  a verified finished status from its per-order detail response. If the final
  list is incomplete or an ID is missing, the run fails closed.
- Every clone is verified from persisted order detail for grid range, row
  count, grid type, trend, leverage, quote investment, margin provenance when
  applicable, and both TP/SL values and types. A verification failure stops
  the remaining batch.
- A create POST is non-idempotent. A transient, timeout, malformed, or
  otherwise ambiguous acknowledgement stops the batch immediately. No create
  retry is attempted.
- A read-only GitHub Actions history guard blocks new creation for 10 minutes
  after a failed LIVE workflow run, allowing order-list reconciliation. It
  requires only the workflow token's actions:read permission. If the GitHub
  history request fails, creation is skipped. This cooldown is shared across
  the three account jobs and is intentionally conservative.
- The reusable account job has a 180-minute timeout to allow a large sequential
  batch to complete. The external cron schedule and live workflow dispatch
  model are unchanged.

## Why leverage is not edited on live clones

The restarter remains restart-only and does not modify existing running bots.
Pionex's documented Futures Grid adjustParams operation does not expose a
leverage-change field. Therefore leverage is selected once, before the first
clone, and applied uniformly to the entire batch. The implementation must
never pretend it can lower the leverage of already-running clones.

## Quote-investment precision

The futures symbol's quotePrecision and quoteStep metadata govern grid prices;
they do not define the bot endpoint's quote_investment spending precision.
The restarter initially floors candidate amounts to its existing eight-decimal
precision, then reads the explicit "max N decimal places" response from
futuresGrid/checkParams.

Precision retries retain the planned per-clone investment budget and must
never restore the full free balance. Coin-margined precision-only create
fallback remains narrow: it is allowed only when the only rejection is
"quote_investment not match spending precision", and the original per-clone
amount remains within the exchange-returned min/max and the planned batch
budget. Any precision adjustment that invalidates the batch plan must fail
closed.

## Verification boundary

The planner and restarter regression behavior are tested offline. The
repository's existing post-merge read-only stop-configuration and HV
verification workflows may query Pionex, but they must not create, modify, or
cancel bots. No live trading mutation is permitted for code verification.
CI success proves only the code and workflow tests passed; it does not prove
that Pionex will accept a live batch or that the exchange's published limits
have not changed.
