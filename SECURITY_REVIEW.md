# Red-team security review — 2026-12-19

## Executive summary

A source-and-workflow review of the public Pionex futures-grid restarter identified several high-impact failure modes around live-run cancellation, non-idempotent create retries, stale market data, incomplete order evidence, strategy-default substitution, balance classification, workflow supply chain, and public CI output.

This review branch hardens the code and CI where the behavior could be changed and regression-tested safely. No Pionex credentials were read, no trading endpoint was called, and no bot was created, modified, cancelled, or inspected during this review. The only external operations were read-only GitHub repository metadata/file reads and branch/commit/PR operations.

**Important:** this is a code/workflow red-team review, not a penetration test of Pionex, GitHub account security, or exchange-side behavior. No live trade execution or production API test was performed.

## Scope and method

Reviewed the current main-branch source, unit/self-tests, workflow definitions, repository metadata and recent CI configuration. Threat-modelled:

- non-idempotent exchange mutations and ambiguous HTTP outcomes;
- order-type and close-time selection, pagination, and detail completeness;
- settlement and profitability evidence;
- free capital, market data and strategy parameter provenance;
- concurrency, live workflow permissions, direct-push paths and public artifacts;
- third-party Actions references and agent change discipline.

Findings were confirmed against current repository code and workflow YAML. Where an exchange contract or live behavior was not independently verified, it is listed as a residual question rather than treated as fact.

## Findings and remediation

| ID | Severity | Finding | Change in this branch |
| --- | --- | --- | --- |
| RT-01 | Critical operational risk | The LIVE workflow used cancel-in-progress=true. A later dispatch could cancel a job during create/verification and leave an uncertain exchange-side outcome. | Set live concurrency to cancel-in-progress=false; queued/replaced pending dispatches cannot interrupt the active create/verify path. |
| RT-02 | High | A transient error from the non-idempotent create POST was retried up to three times. If the exchange accepted the first request but its response was lost, retries could create duplicate bots. | Removed automatic create retries. An HTTP/network/timeout ambiguity now returns CREATE OUTCOME UNKNOWN, exits unsuccessfully, and requires read-only order reconciliation before any later retry. |
| RT-03 | High | The finished-order detail loader swallowed API failures and used list-summary data as a fallback. That could hide detail-only stop-loss/liquidation or settlement fields. | Require successfully fetched authoritative order detail. Missing ID, failed response, invalid detail shape or mismatched detail ID fails closed. |
| RT-04 | High | Live ticker failures fell back to the completed bot's historical close/open price, which is not a current market price. | Removed historical price fallbacks. If no live ticker is available, the restarter skips creation. |
| RT-05 | High | Missing template row/grid type/trend/leverage values silently became guessed defaults (60 rows, geometric, no-trend, 20x). That can create a materially different strategy from the profitable template. | Added explicit template-setting validation. Missing, unsupported or invalid strategy-defining values now skip creation. |
| RT-06 | High | freeQuoteFromBalances could treat total balance as spendable when explicit free/available capital was missing. Locked funds could therefore be mistaken for investable funds. | Only explicit free or available fields count as available capital. |
| RT-07 | High | A second running bot could appear after the initial running-bot check while balances, prices and parameters were being prepared. | Added a second read-only running-order check immediately before create; any running bot or incomplete running-order page blocks create. |
| RT-08 | Medium | Missing buOrderType was treated as futures_grid, and finished-order ordering could substitute createTime for closeTime. | Unknown type metadata now fails closed; only explicit futures-grid entries are selected. Finished-order template selection requires valid newest-first close-time evidence. |
| RT-09 | Medium | API requests had no hard timeout, so a job could stall until the workflow timeout/cancellation boundary. | Added explicit request timeouts to restarter, HV gate and read-only stop audit requests. |
| RT-10 | High | Three dispatchable/legacy workflows duplicated the live execution path or committed trading-code edits directly to main with contents: write and git push. | Removed the duplicate live/reference workflow and both direct-push hotfix workflows. Trading changes should flow through branches, PRs and CI. |
| RT-11 | High | The public LIVE workflow printed the full JSON run output and uploaded detailed run artifacts containing account-specific balances, bot identifiers and settlement/PnL values. | Removed full-output printing and artifact uploads; only a redacted status message remains in logs and summaries. Existing historical public logs/artifacts may remain available until GitHub expires or removes them. |
| RT-12 | Medium | Main had no explicit token permission declaration, and the remaining Actions were pinned only to mutable major-version tags. | Added least-privilege read-only token permissions, pinned the active Actions to verified full commit SHAs, added weekly Dependabot Actions updates, and added an offline zizmor workflow. |
| RT-13 | Medium | A separate runtime script modified pionex-restarter.mjs during live execution. CI and the committed source were not guaranteed to be the exact same program. | Removed runtime source patching from live and regression workflows and deleted the patch script. Production now runs the committed source tested by CI. |
| RT-14 | High | The read-only stop audit printed each running bot ID, market pair and exact persisted TP/SL values to public Actions logs. | Changed the audit to emit aggregate configuration coverage counts only; added a workflow-policy regression assertion against per-bot identifiers, pairs and stop values. |

## Other controls preserved

The red-team changes do not weaken the existing financial eligibility design:

- settlement still compares the close-mode-specific returned funds with user-funded principal on a same-currency basis;
- exact decimal arithmetic is retained;
- the zero profit-sharing ratio remains eligible only when explicit shared profit is zero;
- bonus, additional margin, withdrawn/exited profit and unreconciled capital-trigger blockers remain;
- stop-loss/liquidation evidence remains an unconditional veto;
- confirmed take-profit behavior remains subordinate to the hard-loss veto;
- template TP/SL values and types remain paired and are verified after creation;
- the high-volatility gate remains a prerequisite.

The HV gate was additionally hardened to reject non-finite thresholds, missing/stale latest candles, invalid closes, out-of-order timestamps and excessive one-minute candle gaps.

## Automated checks added or expanded

The branch updates the tests-only workflow to run:

- JavaScript syntax checks for the trading, order, settlement, HV, audit and workflow-policy scripts;
- restarter self-tests;
- bot-order pagination and selection regression tests;
- settlement accounting regression tests;
- workflow safety policy tests enforcing read-only workflow permissions, non-cancelling live concurrency, absence of legacy workflows/direct pushes, no public full-output artifact, committed-source parity, immutable 40-character action pins, disabled checkout credential persistence, and aggregate-only stop-audit output.

A separate zizmor workflow runs offline, with its action pinned by SHA and scanner version fixed. It is intended to identify workflow-level risks not covered by the repository's focused policy test.

## Residual risks requiring owner action

### 1. Protect main and require reviews/status checks

The repository rulesets API returned an empty list. The legacy branch-protection endpoint returned 403 (the connected GitHub integration is not allowed to read it), so the exact branch-protection state could not be independently confirmed in this review. The branch should be treated as requiring owner-side verification; this review cannot configure repository-level protection through the available GitHub interface.

Recommended settings:

- require pull requests before merging;
- require at least one approval (or a deliberate owner-controlled exception for emergency response);
- require the tests-only workflow and zizmor status checks;
- dismiss stale approvals after new commits;
- require conversation resolution;
- block force pushes and branch deletion;
- restrict who can push directly to main.

GitHub documents branch protection and required status checks here:
https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches

### 2. Restrict Pionex secrets

Move Pionex credentials to a protected GitHub Environment restricted to the main branch and the LIVE workflow. Review who can edit Actions workflows/secrets, disable unnecessary pull-request secret access, use the narrowest available API key permissions, and apply exchange IP restrictions where supported. This review did not read or modify secrets and cannot verify their scopes.

### 3. Cross-run create ambiguity

Removing retries and adding a final running-order check prevents the most direct duplicate-create path. It cannot fully eliminate the race where Pionex accepts a create request but the response is lost and the newly created bot is not yet visible in the running-order list at the next external dispatch. A durable, non-sensitive create-intent/idempotency latch or an exchange-supported idempotency key would be needed to close that residual window completely. Do not retry an ambiguous create merely because one immediate order-list read is empty.

### 4. Public repository visibility and historical exposure

The current LIVE output no longer publishes full settlement/account/account-position detail, and the stop audit now reports aggregates only. This cannot retroactively erase data already written to public Actions logs/artifacts or the existing public SCHEDULE_RELIABILITY.md history and Git commit history, which contain historical order IDs, pairs and PnL observations. Review existing artifacts and logs, redact historical documentation as appropriate, and make the repository private if account-related history should not be publicly discoverable.

### 5. Action/runtime supply chain

Current active workflow action references have been SHA-pinned and Dependabot is configured to propose updates. Review Dependabot PRs rather than auto-merging them; verify action provenance/release notes and re-run workflow security checks on each update. The zizmor scanner is an additional signal, not a guarantee of safety.

### 6. Pionex API semantics

The code-level review cannot prove the exchange's consistency delay, whether the order-list endpoint exposes every newly accepted order immediately, or whether every close-mode/settlement field has the assumed semantics for all margin modes. Those require official API confirmation or controlled, read-only exchange observations. Until verified, the code should remain fail-closed.

## Safe verification boundary

The only workflow suitable for routine PR verification is .github/workflows/tests.yml. The zizmor.yml, hv-regression.yml and stop-config-audit.yml workflows are intended for static or read-only audit tasks. The canonical .github/workflows/main.yml is LIVE and must never be manually dispatched for testing.

No trading workflow was dispatched as part of this red-team review.


## 2026-12-30 follow-up — same-run clone batching

The restarter now plans the full clone batch before the first create POST.
For finite pair limits, leverage is stepped down only after the required clone
count reaches the documented pair ceiling; the final leverage is selected
before any clone is created, so every clone in the batch receives the same
leverage. The 10% maximum-investment buffer is reserved for the 1x case after
that finite pair ceiling is reached. Pairs without a documented pair-count
ceiling use the published >20/>50 investment tiers instead.

The global restart-only guard remains unchanged between runs. A batch can
create additional clones only in the same execution that starts with no
running Futures Grid bots. Before each additional create, the running list is
rechecked and any unexpected bot or incomplete list stops the batch. Every
accepted clone is verified for persisted strategy settings, leverage,
investment, margin provenance where applicable, and TP/SL value/type pairs.
A failed or ambiguous create/verification stops all remaining creates.

The per-clone recheck reads only the newest running-order page and validates
its createTime ordering; any newly created unexpected bot must appear there.
The final reconciliation paginates the running-order list up to the shared
100-page reader ceiling. Each created ID must either be visible as running or
have a verified `finished` status from its per-order detail response; the
restarter does not scan the account's unbounded finished-order history.

A read-only GitHub Actions history guard now checks recent failed LIVE runs.
It uses only `actions:read`, blocks creation for 10 minutes after a failed
LIVE run, and fails closed if the history API cannot be checked. The guard is
shared across all three account jobs, so a failure in one account temporarily
pauses creation in the others. This is deliberate conservative coupling.

**Residual risk:** the cooldown reduces but does not eliminate the cross-run
ambiguous-create window. It is time-based rather than a durable create-intent
latch; if Pionex accepts a create but keeps the bot invisible longer than the
cooldown, a later run could still be eligible to create. A durable latch or an
exchange-supported idempotency key would be needed to close that window
without relying on an exchange-consistency assumption. The code must continue
to fail closed on ambiguous create responses and never retry them.

The reusable account job timeout is 180 minutes to permit a large sequential
batch. The external cron schedule, live dispatch model, account enable
secrets, Pionex credentials, and account concurrency isolation were not
changed. The clone planner and restarter regression suite are verified offline.
The repository's existing post-merge read-only stop-configuration and HV
verification workflows also ran and passed; they may query Pionex but do not
create, modify, or cancel bots. No live trading mutation was performed.


## 2026-12-30 follow-up — clone-capacity preflight and persistent reserve

The batch planner now resolves the accurately known pair-specific clone limit
or uses a conservative 20-clone fallback when the limit is unknown. The
fallback is a planning guard, not a claim about Pionex's actual account-wide
maximum. Once clone capacity is exhausted, the planner activates a 10% reserve
from available capital before any create request and retains that reserve
through every subsequent leverage probe. The reserve is not a per-bot haircut
and is not available for squeezing in another clone.

At each leverage level, the workflow re-queries the Pionex UI minimum and
maximum, replans the entire batch against the 90% deployment budget, and
selects the highest leverage that fits within the applicable clone limit.
At minimum leverage, if aggregate exchange capacity is still lower than the
90% budget, the workflow creates no more than that aggregate capacity and
leaves the excess idle. If already at 1x when capacity is exhausted, the
reserve still activates.

The code path is preflight-only: no create request occurs until UI bounds,
full-amount validation, spending precision and the planner agree. Existing
no-retry behavior for ambiguous create outcomes, per-clone persisted-setting
verification, and final order reconciliation remain mandatory. Offline tests
do not establish live Pionex acceptance or current exchange policy. No live
trading workflow may be dispatched for verification.


## 2026-12-30 follow-up — current Pionex bot-count guidance and cooldown hardening

The previous revision mistakenly treated a generic 2021 grid-bot article as
a current Futures Grid pair-limit source. That was incorrect: the article is
not product-specific. The pair table was reverted to the dedicated Pionex
Futures Grid Bot FAQ (published May 10, 2024): BTC/USDT, ETH/USDT, BNB/USDT
and ETH/BTC have no published pair-specific cap; other coin pairs have a
five-running-bot cap. The planner applies the conservative 20-clone fallback
to the four no-cap pairs and five to all other pairs. It does not infer a
higher limit from the generic article or from vague wording elsewhere.

The dedicated FAQ is more recent and product-specific than the conflicting
2023 Futures Grid Neutral article. Pionex's live checkParams validation remains
authoritative and may reject a lower count for account-specific reasons.

Source: https://www.pionex.com/blog/futures-grid-bot-faq/

The cross-run failed-LIVE history guard now requests up to 100 recent workflow
runs rather than 20. It also fails closed if GitHub returns malformed run
entries instead of silently ignoring them. Regression tests cover a failure
at the end of a dense 100-entry history and malformed response objects.
This improves the guard's coverage but is still a time-based cooldown, not
a durable idempotency key or create-intent latch.

No live trading workflow was dispatched. All changes remain subject to the
tests-only workflow; no live Pionex create/modify/cancel operation is used for
verification.


## 2026-12-30 follow-up — authoritative balance source and explicit API success

The Pionex Wallet API's current balancesFull schema distinguishes botAccount
(Bot/Spot account) from traderAccount (manual Futures account). Pionex's
Futures Grid help also states that Futures Grid robot strategies use the
Primary/Main account rather than the separate manual Futures account. The
prior parser accepted undocumented mainAccount and accounts aliases and
scanned arbitrary categories. That could select funds from a different
account/category than the one the bot create flow can spend.

The parser now requires result:true, the documented
data.botAccount.detail[] shape, category type=spot, and an explicit free or
available amount. It never uses total balance, undocumented account aliases,
non-spot categories, or the manual Futures traderAccount. If the schema is
missing, malformed, or unsuccessful, spendable capital is zero and the
workflow skips.

The same explicit-success requirement now applies to live ticker and symbol
reads, finished/created order details, and create acknowledgements. A create
is accepted only when the response has result:true and a bot order ID. A
missing success flag, even with an ID-like field, is treated as ambiguous:
the batch stops, exits nonzero and activates the existing cooldown. The
existing no-retry rule remains.

Persisted clone verification now also checks the returned base/quote pair,
investmentFrom=USER, and extraMargin equal to false/zero. This closes a gap
where a clone could have correct leverage/grid/TP/SL but a different pair,
funding provenance or margin-reservation setting.

The official Bot API schema uses extraMargin as a string amount on create,
while checkParams uses extra_margin as a boolean. The create request now sends
extraMargin="0" and investmentFrom="USER" explicitly; persisted verification
compares the returned extraMargin amount to zero. This avoids confusing the
two API fields. The Bot API documentation labels the API as Beta, so schema
changes remain a residual exchange dependency; unknown responses fail closed.

Sources:
- https://github.com/pionex-official/pionex-open-api/blob/main/openapi_wallet.yaml
- https://www.pionex.com/blog/pionex_neutral_futures_grid/
- https://www.pionex.com/docs/api-docs/bot-api/general-info/basic-info
- https://github.com/pionex-official/pionex-open-api/blob/main/openapi_bot.yaml

All new paths have offline self-test / workflow-safety coverage. No live
trading workflow was dispatched and no trading mutation was performed.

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
