# Futures Grid clone batching and leverage fallback

The restarter preserves the last profitable finished Futures Grid bot's strategy
settings, recenters its range once on the live ticker, and plans a complete
same-parameter clone batch before submitting the first create request.

## Pionex-documented pair and account limits

The Pionex [Futures Grid Bot FAQ](https://www.pionex.com/blog/futures-grid-bot-faq/)
states that there is no pair-count limit for:

- BTC/USDT
- ETH/USDT
- BNB/USDT
- ETH/BTC

It states a maximum of **five running Futures Grid bots per pair** for other
coin pairs. The same FAQ states investment tiers: when the account runs more
than 20 bots, each bot's actual investment must be more than 50 USDT; when it
runs more than 50 bots, each bot's actual investment must be more than 200
USDT. These are investment thresholds, not universal account-wide bot-count
ceilings.

The pair mapping is centralized in `clone-batch-planner.mjs` and covered by
`clone-batch-planner.test.mjs`. It is based on the published FAQ, not a
guessed or arbitrary limit. Re-check the FAQ before changing this mapping if
Pionex updates its rules. The exchange may still reject a create earlier; any
such rejection stops the batch and is never retried automatically.

## Batch planning and leverage selection

Before any create POST, the restarter obtains the exact Pionex UI
`max_investment` and `min_investment` using
`futuresGrid/checkParams` with `quote_investment: "0"` and
`extra_margin: false`, preserving the selected pair, grid range, grid type,
row count, trend, leverage and margin mode.

The batch planner uses exact decimal/BigInt arithmetic:

1. It determines the number of clones needed to allocate the available free
   quote balance without exceeding the per-bot exchange maximum.
2. If the pair has a finite five-bot ceiling and the balance would require more
   than five clones at the template leverage, leverage is reduced one integer
   level at a time. The complete batch is replanned at each level.
3. No bot is created until the final clone count, per-clone investment and
   common leverage have been validated. Every clone therefore receives the
   same strategy parameters and leverage.
4. For pairs without a fixed pair-count ceiling, the planner creates as many
   clones as the per-bot maximum and Pionex's >20/>50 actual-investment tiers
   permit. If the quote-to-USDT conversion cannot be verified for a non-USDT
   quote, it conservatively stays within 20 clones rather than guessing.
5. The 10% exchange buffer is applied **only** when a finite pair-count ceiling
   has been reached and leverage is already 1x. Each clone is then capped at
   90% of the exact exchange-returned maximum, floored to accepted spending
   precision. Any remainder stays idle.

The planner does not use a hardcoded total clone cap for the four pairs for
which Pionex publishes no pair-count ceiling. The account-level 20/50
investment thresholds still apply.

## Running-bot and create safety

- The existing global restart-only guard remains: if any Futures Grid bot is
  already running when the workflow starts, no new bot is created.
- The only exception is inside the single workflow run that starts with no
  running Futures Grid bots. That run may create the complete planned batch.
- Before every clone create, the newest running-order page is rechecked.
  Pionex returns newest orders first; running-order `createTime` ordering must
  be verified, and every ID on that page must belong to this batch. This keeps
  the per-clone guard efficient even for large batches. The final reconciliation
  paginates the complete running list once, up to the 100-page safety ceiling.
  Every created ID must either be in that running list or have a verified
  `finished` status from its per-order detail response. If the final list is
  incomplete or an ID is missing, the run fails closed.
- Every clone is verified from persisted order detail for grid range, row
  count, grid type, trend, leverage, quote investment, margin provenance when
  applicable, and both TP/SL values and types. A verification failure stops
  the remaining batch.
- Before success, the restarter paginates the running-order list (up to the
  bot-order reader's 100-page safety ceiling). Every created ID must either be
  in that running list or have a verified `finished` status from its
  per-order detail response. If the list is incomplete or an ID is missing,
  the run fails closed. This avoids scanning unbounded historical finished
  orders while still reconciling clones that close during the batch.
- A create POST is non-idempotent. A transient, timeout, malformed, or
  otherwise ambiguous acknowledgement stops the batch immediately. No create
  retry is attempted.
- A read-only GitHub Actions history guard blocks new creation for 10 minutes
  after a failed LIVE workflow run, allowing order-list reconciliation. It
  requires only the workflow token's `actions:read` permission. If the GitHub
  history request fails, creation is skipped. This cooldown is shared across
  the three account jobs and is intentionally conservative.
- The reusable account job has a 180-minute timeout to allow a large sequential
  batch to complete. The external cron schedule and live workflow dispatch
  model are unchanged.

## Why leverage is not edited on live clones

The restarter remains restart-only and does not modify existing running bots.
Pionex's documented Futures Grid `adjustParams` operation does not expose a
leverage-change field. Therefore leverage is selected once, before the first
clone is created, and applied uniformly to the entire batch. The implementation
must never pretend it can lower the leverage of already-running clones.

## Quote-investment precision

The futures symbol's `quotePrecision` and `quoteStep` metadata govern grid
prices; they do not define the bot endpoint's `quote_investment` spending
precision. The restarter initially floors candidate amounts to its existing
eight-decimal precision, then reads the explicit `max N decimal places`
response from `futuresGrid/checkParams`.

Precision retries retain the planned per-clone investment budget and must
never restore the full free balance. Coin-margined precision-only create
fallback remains narrow: it is allowed only when the only rejection is
`quote_investment not match spending precision`, and the original per-clone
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
