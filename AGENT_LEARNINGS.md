# Agent learning notes

This is the repository's durable engineering memory for future agents. It records verified architecture, operational boundaries, failure patterns, and open issues. Treat incident notes as dated evidence, not proof that the current code still behaves the same way: re-check relevant source and workflows before acting.

## 1. System map

| Path | Responsibility |
| --- | --- |
| pionex-restarter.mjs | Main restarter: discovers bots, applies restart eligibility, selects/copies a template, validates intended settings, and creates a replacement when eligible. |
| pionex-bot-orders.mjs | Finished/running order retrieval and order-detail / profit extraction helpers. |
| settlement-accounting.mjs | Pure settlement-return comparison and the profitability decision hierarchy. |
| hv-gate.mjs | High-volatility safety gate used before the live restarter. |
| pionex-account-config.mjs | Credential-pair presence and enabled-peer duplicate-key checks before any Pionex request. |
| investment-cap.mjs | Exact-decimal decision helper for leverage reduction and the buffered 1x exchange maximum. |
| *.test.mjs | Standalone regression tests for helper modules. The main restarter also has a --self-test mode. |
| .github/workflows/tests.yml | Tests-only CI workflow. |
| .github/workflows/main.yml | LIVE workflow, invoked by the external dispatcher; runs offline checks, then starts up to three independent account runners in parallel. |
| .github/workflows/_pionex-account.yml | Reusable live workflow for one account's credential check, HV gate, restarter, and redacted summary. |
| .github/workflows/zizmor.yml | Offline workflow security analysis. |

Useful focused documentation: [RESTART_DEFAULTS.md](./RESTART_DEFAULTS.md), [LEVERAGE_FALLBACK.md](./LEVERAGE_FALLBACK.md), and [SCHEDULE_RELIABILITY.md](./SCHEDULE_RELIABILITY.md).

## 2. Financial-accounting invariants

### Grid profit is not total profitability

Pionex exposes multiple profit concepts. A positive gridProfit is only a component and must not be treated as proof that the user's total capital grew. A summary field such as totalRealizedProfit, a shared-profit amount, and the actual unlocked return can describe different accounting concepts or scopes. Inspect the complete closed-order detail payload and reconcile principal and return on a like-for-like basis.

Do not infer a win from a positive grid component alone. Do not infer a loss from a single stale or contradictory aggregate either. Use the existing hierarchy and require authoritative, reconciled evidence.

### Settlement comparison must use actual returned proceeds

The evaluator in settlement-accounting.mjs is designed to compare the return field selected by the close mode with user-funded principal expressed in the same currency:

- closeSellModel=TO_QUOTE: use unlockQuoteAmount; baseline must be in the order's quote currency.
- closeSellModel=TO_USDT: use unlockUsdtAmount; baseline must be in USDT.
- Use the documented openQuotePrice conversion only when investment and return currencies differ and the required values reconcile.
- Never substitute the other unlock field merely because the selected one is missing.
- Preserve exact decimal / BigInt rational arithmetic. A floating-point comparison can misclassify tiny coin-denominated returns.
- A settlement pass means returned proceeds are strictly greater than invested principal. Equality is break-even, not profit.

The evaluator intentionally fails closed when it cannot establish that capital is user-funded or when extra capital, withdrawals, bonus funding, triggers, sharing, or other fields make the netting basis ambiguous. Re-check the current blocker list before changing it; do not remove a blocker merely to make a sample pass.

### Keep the profitability decision hierarchy intact

The current pure decision function in decideProfitability distinguishes hard-loss evidence, a confirmed take-profit close, a verified settlement comparison, and reconciled net-PnL fallback. In particular:

1. Stop-loss / liquidation evidence must veto a positive-looking stale profit or settlement field.
2. A confirmed take-profit close may pass despite a negative ROI/settlement figure only when there is no hard-loss evidence.
3. A verified settlement comparison takes precedence over contradictory PnL summaries.
4. A verified non-profitable settlement must not be overridden by a positive PnL summary.
5. Fall back to PnL only when it is marked complete and reconciled; otherwise remain unknown / skip.

When editing the hierarchy, update tests that exercise the production decision function, not just the arithmetic helper. Re-read the current implementation because extraction booleans and status fields determine which branch executes.

## 3. Profit-sharing ratio: resolved false-rejection incident

**Status: fixed on main in commit [4906dadd](https://github.com/incrementallyimprove-creator/pionex-grid-restarter/commit/4906dadd85e7aaaca931c79e7de18bd97721c332) on 2026-12-19.** The regression suite passed before merge, and the natural live dispatcher subsequently created the replacement and confirmed it running.

### Observed failure and root cause

The live restarter repeatedly selected the correct finished SOL/ETH order (bot `42fa97c0-f787-4956-9567-d135851412ff`) but skipped because the accounting guard accepted only `shareRatio=1.0`. The closed-order payload explicitly reported `shareRatio=0` and `sharedProfit=0`. Aggregate net PnL was unavailable, so the settlement-return comparison was the valid evidence path.

The original guard rejected ratio zero before comparing actual returned funds with invested principal. Order discovery was correct; the issue was an overly restrictive eligibility condition.

### Implemented rule

- Explicit `shareRatio=1.0`: preserve prior behavior, including the prior treatment of an omitted `sharedProfit`.
- Explicit `shareRatio=0`: continue only when the payload also contains an explicit, parseable `sharedProfit=0`.
- Missing, malformed, negative, conflicting, or non-zero `sharedProfit`: fail closed.
- Conflicting, malformed, negative, or other unsupported ratios: fail closed.
- Passing this guard only enables the ordinary settlement checks. It does not itself declare the bot profitable.

All other controls remain intact: user-funded investment provenance, quote/USDT currency matching, same-currency return/principal comparison, exact decimal arithmetic, additional-capital and withdrawal blockers, bonus and investment-trigger checks, stop-loss/liquidation vetoes, and the confirmed take-profit hierarchy.

### Regression coverage and production verification

The updated `settlement-accounting.test.mjs` covers explicit zero/zero, zero/missing, zero/non-zero, malformed and negative shared-profit values, conflicting values across payload envelopes, nested aliases, unsupported ratios, existing ratio-one behavior, numeric and string zero representations, break-even settlement, and the hard-loss veto.

- PR: [#1](https://github.com/incrementallyimprove-creator/pionex-grid-restarter/pull/1).
- Tests-only PR workflow: run [#64](https://github.com/incrementallyimprove-creator/pionex-grid-restarter/actions/runs/50470683257) passed syntax checks, restarter self-tests, bot-order regression tests, and settlement-accounting regression tests.
- Main commit: `4906dadd85e7aaaca931c79e7de18bd97721c332`.
- First live run on the fixed commit: [run 50470810948](https://github.com/incrementallyimprove-creator/pionex-grid-restarter/actions/runs/50470810948), 2026-12-19 09:28:20 UTC. The actual `TO_QUOTE` settlement compared `unlockQuoteAmount=0.001683034907 ETH` with `quoteInvestment=0.00168282 ETH`, establishing a positive difference of `0.000000214907 ETH`. The workflow reported `BOT CREATED` and the Pionex create response was accepted.
- Replacement bot: `e9437577-36b8-4fd6-9e13-4e5aab7a4443`, `SOL.PERP_ETH`. The copied template used 67x leverage, 250 geometric grid rows, TP +1%, and SL −51%; the returned persisted TP/SL fields were verified.
- Follow-up live run: [run 50470891466](https://github.com/incrementallyimprove-creator/pionex-grid-restarter/actions/runs/50470891466), 2026-12-19 09:29:18 UTC. It found exactly one running futures-grid bot with the new ID and returned `Already running — skip (restart-only mode)`. This confirms the restarter recognized the replacement and did not create a duplicate on the next dispatch.

The live workflow was not manually dispatched. The existing external dispatcher naturally invoked the already-configured live workflow after the main-branch change. Never manually dispatch the live workflow for tests.
 
## 4. Closed-order triage lessons

When a run says it cannot verify profitability:

1. Read exact run output and identify selected order ID, pair, close status/reason, and the condition that caused the skip.
2. Confirm whether a running bot exists. This restarter is restart-only; an already-running bot ends the flow without modifying it.
3. If no bot is running, verify finished-order list selection, pagination order, and detail response. Do not assume a search/lookup failure occurred just because the profitability check failed.
4. Compare the close-mode-specific unlock amount with the user's invested principal. Grid profit and total-PnL summaries are diagnostic context, not substitutes for this comparison.
5. If any inputs conflict or are incomplete, keep the result unknown and identify the exact fields needed. Do not weaken the accounting gate to force a restart.

This separates four different failure classes: discovery failure, detail retrieval failure, accounting ambiguity, and a verified non-profitable result. They require different fixes.

## 5. Workflow safety matrix

| Workflow | Purpose / behavior | Safe for routine verification? |
| --- | --- | --- |
| .github/workflows/tests.yml | Syntax checks, regression tests and workflow safety policy; no Pionex credentials or trading steps. | **Yes** |
| .github/workflows/zizmor.yml | Offline workflow security analysis. | **Yes** |
| .github/workflows/main.yml | Live workflow_dispatch entry point used by the external dispatcher; runs the HV gate and then the restarter against Pionex. | **No** |
| .github/workflows/pionex-restarter.yml | Manual/reference workflow that also contains Pionex gate and restarter steps. | **No** |
| Root pionex-restarter.yml | Reference/configuration note, not the workflow executed by Actions. | Not a test workflow |

The external cron is intentionally outside GitHub Actions scheduling in the current configuration. Do not add or change a schedule, or dispatch a live workflow, as part of a routine fix. The former duplicate manual live workflow and direct-push hotfix workflows have been removed; verify the current workflow directory rather than relying on stale historical filenames.

## 6. Durable lessons from prior incidents

- A workflow can exit successfully after an intentional skip. Read the job summary and script output; never equate green CI with a profitable last bot.
- A selected finished bot can be correct even when the final accounting gate rejects it. Trace each stage independently.
- Positive grid profit can coexist with negative or otherwise unverified total economics. Require same-currency principal/return reconciliation.
- Stale positive aggregate PnL must not override explicit stop-loss evidence.
- A take-profit close is a distinct event reason and may be the intended override even when a summary ROI is negative; keep it subordinate to hard-loss evidence.
- Pionex settings sent to create endpoints are not necessarily persisted. Use the existing post-create TP/SL verification design; do not claim a protection is active from an acknowledgement alone.
- Keep value/type pairs together for TP/SL fields. The meaning of -0.51 depends on profit_ratio; see [RESTART_DEFAULTS.md](./RESTART_DEFAULTS.md).
- Use the exact Pionex UI max_investment response and documented leverage fallback; do not replace it with an estimate or silently trim the user's full investment. See [LEVERAGE_FALLBACK.md](./LEVERAGE_FALLBACK.md).

## 7. Red-team hardening (2026-12-19)

A production-safety review identified and hardened several fail-open or operationally ambiguous paths. The changes are documented in the dedicated `SECURITY_REVIEW.md` report and are subject to CI on the review branch.

Important invariants introduced by that review:

- Fetch the authoritative finished-order detail successfully before evaluating profitability; no list-summary fallback after a detail request failure.
- Require an actual live ticker before recentering; historical open/close prices from an old bot are not current market data.
- Use only explicit free/available quote balance, never total balance as a spendable fallback.
- Require explicit supported grid type, row count, trend, and leverage; do not silently invent a default strategy.
- Require known futures-grid order type and verified close-time ordering for finished-order selection.
- Bound Pionex HTTP requests with timeouts.
- Never automatically retry a non-idempotent create POST when the outcome is ambiguous. Return an explicit unknown outcome and reconcile read-only order state before retrying.
- Recheck running orders immediately before create; skip if any running bot appears or the list is incomplete.
- Keep live workflow runs serialized without cancelling active create/verification work, grant the workflow token read-only repository permissions, and do not publish detailed account-specific logs/artifacts.
- Run the exact committed source in production. Runtime code patching outside the committed/tested source was removed.

The red-team pass did not configure branch protection. The repository rulesets endpoint returned an empty list, while the connected integration was denied access to the legacy branch-protection endpoint; the exact protection state therefore remains unverified and is owner-side work. Also review action SHA pinning and Pionex secret/environment restrictions as described in `SECURITY_REVIEW.md`.

## 8. API investment currency vs. frontend-recorded currency (2026-12-20)

The current Pionex Futures Grid API documentation distinguishes three separate order fields:

- `investCoin`: API investment currency (USDT or the market's quote currency).
- `uiInvestCoin`: frontend-recorded investment-currency metadata, explicitly documented as stored only.
- `cateType`: product category, including `FUTURE_GRID_COIN_MARGINED`.

Do not treat `investCoin` and `uiInvestCoin` as competing financial declarations. Use `investCoin` for the settlement currency logic; retain `uiInvestCoin` only as diagnostic metadata. If `investCoin` is absent, do not silently substitute the frontend-only field. Keep the product category independent from either currency field.

The evaluator now has regression coverage for a coin-margined BTC-quoted order whose API investment currency is BTC while the frontend-recorded currency is USDT. It compares BTC returned proceeds with the BTC-denominated investment baseline, while retaining the existing exact-decimal, user-funding, sharing, bonus, withdrawal, and loss-veto rules.

**Incident certainty:** the 2026-12-19/20 Actions history confirms the ETH_BTC market reached the profitability gate and was skipped as unverified. The public workflow intentionally suppresses detailed settlement payloads, and the screenshot truncates the order ID; therefore the precise historical order ID and exact field mismatch cannot be independently proven from retained logs. The API/UI currency-field mismatch is a confirmed source-code defect and a plausible incident cause, not a fully confirmed historical root cause.

Source: [Pionex Futures Grid API documentation](https://www.pionex.com/docs/api-docs/bot-api/futures-grid) — `investCoin`, `uiInvestCoin`, `cateType`, and close-settlement fields.

## 9. Settlement diagnostic priority (2026-12-20)

After the API/UI investment-currency separation was merged, repeated naturally dispatched LIVE runs on commit `be6b0023e951b1d551f79df852e284e024221603` continued to discover finished Futures Grid orders and pass the HV gate, but stopped at the profitability gate. Their public status message said only that authoritative net PnL was unavailable.

The code review found an observability defect in `decideProfitability`: when both the settlement evaluator and PnL fallback were UNKNOWN, it preferred `extracted.reason` over `settlement.reason`. This surfaced the secondary PnL fallback explanation and concealed the primary settlement-accounting blocker.

The decision policy is unchanged. For UNKNOWN outcomes, the diagnostic reason now prioritizes the close-mode-specific settlement comparison and falls back to the PnL explanation only when settlement has no reason. This does not convert an UNKNOWN result into an eligibility pass; it makes the next read-only workflow outcome actionable without publishing account amounts or bot identifiers.

Regression tests verify settlement diagnostic priority, fallback behavior when no settlement reason exists, and continued fail-closed handling. The underlying reason the live ETH/BTC settlement comparison is UNKNOWN remains unconfirmed until a subsequent natural run reports its specific settlement blocker.

## 10. USDT-funded coin-quoted Futures Grid settlement conversion (2026-12-20)

After PR #9 was deployed, the natural LIVE run at 2026-12-20 11:09:20 UTC continued to discover ETH_BTC_PERP and pass the HV gate but rejected settlement with:
`quoteInvestment and usdtInvestment disagree for a USDT-funded order`.

The first correction selected the settlement principal in the same currency as the returned funds, but the next natural LIVE run then rejected with:
`usdtInvestment conflicts with quoteInvestment × openQuotePrice`.

The second rejection exposed a separate invalid assumption: Pionex documents `openQuotePrice` as the **average** quote-to-USDT price for investment. It is not documented as an exact accounting identity between the recorded investment amounts. A strict equality against this average can reject valid orders due to the actual investment/conversion process. The return must be compared directly with the available principal field in the same denomination.

Current settlement policy:
- `TO_QUOTE`: compare `unlockQuoteAmount` with `quoteInvestment` whenever quoteInvestment is available. If absent, convert a USDT-only principal by dividing by a valid positive `openQuotePrice`.
- `TO_USDT`: compare `unlockUsdtAmount` with `usdtInvestment` whenever usdtInvestment is available. If absent, convert quoteInvestment by multiplying by a valid positive `openQuotePrice`.
- Do not require quoteInvestment and usdtInvestment to reconcile exactly through openQuotePrice when the same-currency principal is already available. This average-price cross-check is not an authoritative equality in the Pionex schema.
- For a USDT-quoted market, quoteInvestment and usdtInvestment are same-denomination amounts and must agree when both are present.
- Missing quote currency, missing same-currency principal without a valid convertible counterpart, or a missing/non-positive conversion price when conversion is required remains UNKNOWN.

The decision policy, strict positive-return threshold, loss/take-profit precedence, user-funding provenance, exact-decimal arithmetic, and all extra-capital/withdrawal/bonus/sharing blockers remain unchanged.

Source: [Pionex Futures Grid API documentation](https://www.pionex.com/docs/api-docs/bot-api/futures-grid), field definitions for `quoteInvestment`, `usdtInvestment`, `openQuotePrice`, `closeSellModel`, `unlockQuoteAmount`, and `unlockUsdtAmount`.

**Verification status:** regression fixtures cover differing denominated amounts, direct same-currency comparisons in both close modes, USDT-only / quote-only fallback conversion, required positive conversion price, same-currency USDT quote equality, and missing quote currency. Historical production settlement amounts remain private and are not written to public logs. Do not mark the incident fully resolved until a naturally dispatched LIVE run on the merged commit proceeds through profitability and the restarter's normal creation-verification flow.

## 11. Three-account parallel API workflow configuration (2026-12-29)

The live `main.yml` workflow calls `_pionex-account.yml` once for each of
three independent Pionex accounts. Account 1 preserves the existing
`PIONEX_API_KEY` / `PIONEX_API_SECRET` pair; account 2 preserves
`PIONEX_API_KEY_0` / `PIONEX_API_SECRET_0`; account 3 uses
`PIONEX_API_KEY_1` / `PIONEX_API_SECRET_1`. Enable flags are
`PIONEX_ACCOUNT_ENABLED`, `PIONEX_ACCOUNT_ENABLED_0`, and
`PIONEX_ACCOUNT_ENABLED_1`, with exact string `1` required.

All account jobs depend only on the shared offline tests job; there are no
account-to-account dependency edges. Account jobs can therefore run in
parallel, and one account's invalid credentials, API error, HV block, or
intentional skip does not block the other account jobs. Workflow-level
concurrency remains serialized across distinct live dispatches to protect
create/verification sequences.

Each account receives only peer enable flags and peer API keys for a
non-logging duplicate-key check. It compares its own key with another peer
only when that peer's enable secret is exactly `1`. Identical key strings
(with surrounding whitespace ignored) cause the current job to skip before
API access. Missing or partial own credential pairs also skip before API
access. This is a key-string duplicate guard, not proof that different keys
belong to different Pionex accounts; operators must supply credential pairs
from genuinely separate accounts.

The credential helper only checks pair presence and duplicate-key strings; it
does not authenticate. Each complete pair is handled by that account's own
fail-closed HV gate before its restarter runs. Public Actions output must not
include API values or full HV gate diagnostics. Detailed account-specific live
output is not uploaded. The tests-only workflow covers account peer logic and
the workflow isolation policy. The live workflow remains
`workflow_dispatch`-only for the existing external dispatcher; never
manually dispatch it for verification.

See [WORKFLOW_ACCOUNTS.md](./WORKFLOW_ACCOUNTS.md) for all three exact secret
names and owner setup steps.

## 12. One-times leverage investment safety cap (2026-12-29; historical)

> This records the former single-bot behavior. It is superseded by section 13 for multi-clone deployment.


The restarter still uses the zero-investment
`futuresGrid/checkParams` response with `extra_margin=false` to obtain the
Pionex UI's exact `max_investment`. Above 1x, an over-limit investment causes
one integer leverage reduction followed by a fresh UI range probe. Leverage
never falls below 1x.

At 1x, if the full requested amount still exceeds the exchange's exact
maximum, `investment-cap.mjs` computes a 10% buffered cap using exact decimal
arithmetic and floors it to the currently accepted quote-investment spending
precision. The result is checked against the exchange minimum and cannot
exceed the exchange maximum. The same rule applies if the subsequent
full-amount validation provides a stricter maximum. A cap adjustment triggers
a fresh UI probe and mandatory full-amount validation before create.

Only the capped amount is submitted for the one intended bot. The excluded
remainder remains idle; there is no split, second bot, or remainder
reinvestment. Precision retries use the current capped investment budget and
must not restore the full free balance. A cap below the minimum, invalid
exchange bounds, malformed values, or a non-converging repeated full-check
maximum remains fail-closed.

Regression coverage lives in `investment-cap.test.mjs` and the main
restarter's production-path integration. It covers equality/below/above-max
boundaries, integer leverage stepping, scientific notation, tiny coin-quoted
amounts, floor-only rounding, minimum-investment rejection, malformed inputs,
and large amounts. CI verification is the tests-only workflow; do not dispatch
the live workflow to test this behavior. No live Pionex behavior is inferred
from offline tests.

## 13. Multi-clone Futures Grid deployment (2026-12-30)

> Initial implementation notes; superseded by section 15 for clone-limit fallback and leverage-reduction reserve behavior.

The Pionex Futures Grid FAQ documents no pair-count ceiling for BTC/USDT,
ETH/USDT, BNB/USDT and ETH/BTC, and a five-running-bot ceiling for other coin
pairs. It also documents actual-investment thresholds: more than 50 USDT per
bot when running more than 20 bots, and more than 200 USDT per bot when
running more than 50 bots. Source:
https://www.pionex.com/blog/futures-grid-bot-faq/. The earlier assumption that
Pionex published no pair limits was incorrect; the FAQ is the basis for the
mapping in `clone-batch-planner.mjs`.

The restarter plans a complete same-parameter batch before the first
non-idempotent create. For finite pair limits, leverage is stepped down one
integer level at a time only after the required clone count reaches the pair
ceiling. If the ceiling is still exceeded at 1x, each clone is capped at 90%
of the exchange-returned maximum. This 10% buffer is not used before the pair
ceiling is reached and is not used for pairs without a fixed pair-count
ceiling.

For no-limit pairs, clone count is derived from the per-clone exchange maximum
and the published >20/>50 actual-investment tiers. A non-USDT quote must have
a verified quote-to-USDT rate before exceeding 20 clones; otherwise the
planner conservatively stays within 20. The global restart-only guard remains:
the workflow starts a batch only when no Futures Grid bot is running, permits
additional creates only inside that same run, and stops if an unexpected
running bot appears.

Pionex does not document leverage modification through the Futures Grid
`adjustParams` operation. The batch therefore selects one final leverage
before creating any clone; it never claims to lower leverage on already
running bots. Each accepted clone is verified for persisted grid settings,
leverage, investment, margin provenance when applicable, and TP/SL values
and types. Before reporting success, every created ID must either be visible
in the paginated running-order list or have a verified `finished` status from
its per-order detail response. Per-clone rechecks use only the newest running-order page, validate descending createTime, and stop if ordering cannot be verified or an unexpected bot appears. Final reconciliation paginates up to 100 pages and fails closed if incomplete. The account job timeout is 180 minutes to give large batches a single-run window.

A read-only GitHub Actions history check adds a 10-minute cooldown after a
failed LIVE workflow run to reduce the risk of a second create after an
ambiguous response. It uses actions:read only, fails closed if history cannot
be checked, and applies across all three account jobs. This is a conservative
cooldown, not a durable idempotency latch; the residual risk remains that an
exchange-accepted order could stay invisible longer than the cooldown. A
persistent intent latch or exchange idempotency key would be needed to close
that residual window completely without a time-based assumption.

Regression tests were added in `clone-batch-planner.test.mjs` and
`github-run-safety.test.mjs`, and workflow policy assertions were added to
`workflow-safety.test.mjs`. The tests-only workflow is the verification path.
No live Pionex trading mutation is performed during testing. The repository's pre-existing read-only stop/HV verification workflows may query Pionex and must be distinguished from trading mutations. The PR's
latest CI result must be inspected before describing the feature as deployed
or live-verified.

## 14. Updating this document

Add a learning only when supported by current code, a reproducible test, a
workflow run, or a clearly identified user-provided incident record. Include:

- date and affected component;
- observed symptom and evidence;
- confirmed root cause, or an explicit hypothesis label;
- safety invariants that must remain unchanged;
- regression coverage added or still missing;
- verification actually performed and what remains unverified.

When a previously open issue is fixed, update its status with the commit or PR
and the tests that prove it. Do not silently rewrite an unresolved incident as
solved.


## 15. Preflight clone capacity and persistent leverage-reduction reserve (2026-12-30)

The earlier clone planner treated a missing published pair-count ceiling as
unlimited and applied a 10% per-bot exchange-maximum haircut only at 1x. That
did not match the clarified operating rule and could allow too many planned
clones or fail to preserve a capital reserve at intermediate leverage levels.

The planner now uses a known pair-specific limit when accurately established;
when no reliable limit exists, it assumes 20 simultaneous clones. This is a
conservative planning fallback, not a claim about Pionex's actual global
maximum. Existing documented five-bot pair limits remain lower and take
precedence. Pionex's >20/>50 investment thresholds remain applicable only
when a reliably known capacity exceeds 20 and quote-to-USDT conversion is
available.

Capacity exhaustion activates a persistent leverageReductionActivated state
before any create. The deployable budget becomes 90% of the original available
capital and remains 90% through every subsequent leverage probe. The reserve
is calculated from available capital, not from the exchange's per-bot maximum.
The planner re-queries exchange bounds at each lower leverage and selects the
first (highest) leverage whose maximum fits the deployable budget within the
applicable clone limit. If minimum leverage is already selected or is reached
while aggregate capacity remains insufficient, the planner uses no more than
the exchange's aggregate maximum and leaves the additional capital idle; the
uninvested amount remains at least 10%.

The whole plan remains preflight-only: no create request is permitted until
clone count, common leverage, per-clone investment, exact exchange bounds,
spending precision and full-amount validation agree. All clones use one
leverage; no live bot is adjusted. The existing sequential create, per-clone
verification, newest-page checks, final reconciliation, and ambiguous-create
no-retry safeguards remain unchanged.

Regression tests cover the exact 10% reserve at intermediate leverage,
repeated leverage reductions, a 1x template, a 1x capacity ceiling, unknown
pair fallback, known higher limits, account-tier boundaries, decimal precision,
and invalid inputs. Verification must use the tests-only workflow; never
dispatch the live trading workflow. No live Pionex mutation is allowed for
code verification.


## 16. Current Pionex pair limits and failed-run guard coverage (2026-12-30)

The previous red-team revision misclassified a generic 2021 grid-bot
article as a current Futures Grid pair-limit source. It is not product-specific
and must not drive the Futures Grid pair table. The code was reverted to the
dedicated Pionex Futures Grid Bot FAQ (published May 10, 2024): BTC/USDT,
ETH/USDT, BNB/USDT and ETH/BTC have no published pair-specific cap; other coin
pairs are limited to five. Apply the conservative 20-clone fallback to the
four no-cap pairs, never unlimited capacity. Use five for other pairs. The
dedicated FAQ is more recent and more product-specific than the conflicting
2023 Futures Grid Neutral article; live checkParams validation remains
authoritative.

The 10-minute cross-run guard now requests 100 completed workflow runs rather
than 20 and fails closed on malformed workflow-run entries. Tests cover a
failure among the 100 returned runs and malformed history. This does not
eliminate the residual time-based cooldown gap or replace an exchange
idempotency key / durable create-intent latch.

Source: https://www.pionex.com/blog/futures-grid-bot-faq/ (published May 10, 2024).

Verification must remain tests-only. Never dispatch the LIVE workflow to
test these changes; no trading mutation is permitted during code review.


## 17. Pionex balancesFull account isolation and API envelope validation (2026-12-30)

The current Pionex Wallet Open API schema for GET /api/v1/wallet/balancesFull
distinguishes botAccount (Bot/Spot account) from traderAccount (manual Futures
account). Futures Grid robots use the Primary/Main account rather than the
separate manual Futures account. Spendable capital must therefore come only
from the documented data.botAccount.detail[] category whose type is spot,
and only from an explicit free or available field. Do not substitute balance,
manual Futures funds, undocumented mainAccount/accounts aliases, or arbitrary
categories. Require result:true; otherwise capital is zero and creation
skips. Taking the maximum rather than summing multiple same-coin entries is
deliberately conservative.

Require explicit result:true on public ticker/symbol data and private
finished/created order detail. A create is accepted only with both
result:true and data.buOrderId. An ID-like field without the explicit
success envelope, including result:false with an ID, is ambiguous and must
stop the batch, exit nonzero and activate the cross-run cooldown. Never retry a non-idempotent create.

Persisted clone verification includes base/quote, investmentFrom=USER and
extraMargin amount zero in addition to the existing strategy and stop fields.
The create API defines extraMargin as a string amount; checkParams uses the
separate extra_margin boolean. Always send extraMargin="0" on create rather
than confusing the two fields.
The order-list parser likewise requires result:true; results:null is the
documented empty-list representation, while {} is malformed and must fail
closed.

Sources:
- https://github.com/pionex-official/pionex-open-api/blob/main/openapi_wallet.yaml
- https://www.pionex.com/blog/pionex_neutral_futures_grid/
- https://www.pionex.com/docs/api-docs/bot-api/general-info/basic-info
- https://github.com/pionex-official/pionex-open-api/blob/main/openapi_bot.yaml

Verification remains tests-only. Do not manually dispatch the live workflow.

## 2026-12-30 follow-up — fail-safe workflow outcome reporting

A red-team review found that the reusable account workflow's success classifier
used the broad pattern `created.*bot`. That pattern also matched the JSON field
`createdBotCount`, which is present in failure and partial-batch results,
including a zero count. As a result, a failed create could be publicly reported
as though every planned clone had been created and verified. This was an
observability defect, not proof that the underlying create operation succeeded.

The workflow now reads the actual GitHub Actions outcome of the restarter step.
Any non-zero exit is reported as potentially partial or ambiguous and requires
Pionex order reconciliation before another attempt. The full-batch success
message is recognized only from the top-level terminal `BOT CREATED (...)`
message, not nested fields or prior create acknowledgements. Raw exchange
message lines are no longer emitted to public Actions logs.

Regression assertions were added to `workflow-safety.test.mjs`. The tests-only
workflow and zizmor completed successfully on commit
`3bd62b5069d31df3e42916045660b2b5eb261700` (tests run 52810964151;
zizmor run 52810964034). No LIVE workflow was dispatched by this review.

Residual environment observation: a naturally triggered account job returned
Pionex's message that a coin was unavailable for a U.S. IP. This is consistent
with a hosted-runner egress/geolocation restriction, but the exact network
egress location and whether the restriction affects other markets are not
established here. Do not retry around this restriction or change runner
infrastructure without verifying the permitted operating region and an
authorized non-U.S. runner. The create path remains fail-closed.
