# Agent instructions

This repository automates a real Pionex futures-grid restarter. Treat every change as production-sensitive: a successful live run can create a leveraged bot. These instructions apply to coding agents and automated maintenance tasks.

## Read first

1. Read this file, then [AGENT_LEARNINGS.md](./AGENT_LEARNINGS.md).
2. Read the focused document for the area being changed:
   - [RESTART_DEFAULTS.md](./RESTART_DEFAULTS.md) — take-profit / stop-loss value-and-type rules.
   - [LEVERAGE_FALLBACK.md](./LEVERAGE_FALLBACK.md) — Futures Grid clone batching, pair limits, leverage fallback, and spending precision.
   - [SCHEDULE_RELIABILITY.md](./SCHEDULE_RELIABILITY.md) — historical scheduling observations and constraints.
   - [WORKFLOW_ACCOUNTS.md](./WORKFLOW_ACCOUNTS.md) — API secret names and per-account workflow behavior.
3. Read [SECURITY_REVIEW.md](./SECURITY_REVIEW.md) before changing any workflow, exchange request, or create/retry behavior.
4. Inspect current source, tests, and workflow YAML on the target branch. Do not assume an old incident note, previous agent report, or commit description still matches current code.

## Operational safety — mandatory

- **Never dispatch a live trading workflow for testing or verification.** Do not call workflow_dispatch for .github/workflows/main.yml; it reaches Pionex and can create a bot. The duplicate manual live workflow has been removed.
- The routine tests-only workflow is .github/workflows/tests.yml. It runs syntax checks and local self-tests; use it for CI verification. Its manual dispatch is the safe workflow dispatch in this repository.
- The external cron-job.org dispatcher owns live-run timing. Do not add, remove, or change schedules, dispatch frequency, concurrency, or external-dispatch assumptions unless the user explicitly authorizes that scope.
- Do not use Pionex credentials, call trading endpoints, create/adjust/cancel bots, or modify existing bots to validate a code change.
- A successful GitHub Actions run can mean the restarter deliberately skipped. Distinguish workflow/job success from a passed profitability gate and from successful bot creation.
- Plan all same-parameter Futures Grid clones before the first create. All clones in a batch must share one leverage; never attempt to change leverage on a running bot.
- Preserve the global running-bot guard between workflow runs. The same-run clone exception applies only to IDs created by that run; any unexpected running bot stops further creates.
- Resolve an accurate exchange pair-count limit when available; otherwise use a conservative 20-clone fallback. Once the applicable clone capacity is exhausted, activate a mandatory 10% reserve from available capital before the first create and retain it at every lower leverage probe. Never spend the reserve to add another clone.
- The LIVE workflow's read-only previous-run guard requires only actions:read. If GitHub run history cannot be checked, skip creation; do not broaden token permissions to write.
- Preserve restart-only behavior: an already-running bot is not to be adjusted by this restarter.
- Keep failures conservative. Missing, stale, malformed, contradictory, or unreconciled financial evidence must not be converted into a profitability pass.

## Change and verification discipline

1. Reproduce the issue from current source, fixtures, and logs. Separate observed facts from hypotheses and proposed API interpretations.
2. Trace the entire decision path, not only the first failing condition: order discovery, closed-order detail, field extraction, accounting, stop-loss/liquidation veto, profitability decision, and restart eligibility.
3. Prefer small, isolated, auditable changes. Keep accounting logic pure and testable where practical. Do not replace exact decimal arithmetic with floating-point comparisons.
4. Add regression tests for the reported case and nearby missing, malformed, conflicting, stale, and boundary cases. Include a test proving existing safety vetoes still win.
5. Run the exact local checks used by .github/workflows/tests.yml:
   ~~~sh
   node --check pionex-restarter.mjs
   node --check pionex-bot-orders.mjs
   node --check settlement-accounting.mjs
   node --check hv-gate.mjs
   node --check inspect-running-stops.mjs
   node --check pionex-account-enabled.mjs
   node --check pionex-account-config.mjs
   node --check pionex-account-enabled.test.mjs
   node --check pionex-account-config.test.mjs
   node --check investment-cap.mjs
   node --check investment-cap.test.mjs
   node --check clone-batch-planner.mjs
   node --check clone-batch-planner.test.mjs
   node --check github-run-safety.mjs
   node --check github-run-safety.test.mjs
   node --check clone-batch-planner.mjs
   node --check clone-batch-planner.test.mjs
   node --check github-run-safety.mjs
   node --check github-run-safety.test.mjs
   node --check workflow-safety.test.mjs
   node pionex-restarter.mjs --self-test
   node pionex-bot-orders.test.mjs
   node settlement-accounting.test.mjs
   node pionex-account-enabled.test.mjs
   node pionex-account-config.test.mjs
   node investment-cap.test.mjs
   node clone-batch-planner.test.mjs
   node github-run-safety.test.mjs
   node clone-batch-planner.test.mjs
   node github-run-safety.test.mjs
   node workflow-safety.test.mjs
   ~~~
6. Inspect the final diff and confirm no workflow, schedule, secret, credential, or unrelated trading behavior changed. For documentation-only changes, still check links, commands, workflow names, and claims against the current repository.
7. Report exactly what changed, the commit/branch, tests actually run and their outcomes, and anything not verified. Never claim a fix is deployed or live-verified when only a local test or documentation change was completed.

## Repository conventions

- The project uses Node.js ES modules and standalone node:assert/strict test scripts; follow the existing pattern unless the repository has since changed. There is no runtime source-patching step: the exact committed source must be the source run in production.
- There is no root README or package manifest in the current layout. Use this file as the agent entry point and keep domain-specific explanations in focused Markdown documents rather than inventing a package script.
- Keep agent knowledge in [AGENT_LEARNINGS.md](./AGENT_LEARNINGS.md). Record durable, verified lessons and explicitly label unresolved hypotheses/open issues.
- Avoid unnecessary human handoffs. Inspect the available repository permissions, connector capabilities, and safe automation paths before declaring a task blocked; never bypass the live-trading safety boundary to avoid a handoff.


## Additional red-team safeguards

- Never dispatch a workflow that can create a bot. Keep the LIVE `main.yml` workflow serialized with `cancel-in-progress: false`; an active create/verify sequence must not be cancelled by a newer dispatch.
- Never add a legacy workflow that writes directly to `main`. Trading-code edits must go through a branch, a pull request, the tests-only workflow, and a reviewed merge.
- A completed-order profitability decision requires successfully retrieved authoritative order detail. Do not silently fall back to a list-summary object when the detail endpoint fails.
- Use only a live ticker for recentering. Historical open/close prices from a completed bot are not substitutes for current prices.
- Do not use total balance as spendable capital. Require explicit `free` or `available` balance fields.
- Require explicit, supported template grid type, row count, trend, and leverage. Do not silently invent strategy settings.
- Unknown bot types or missing close timestamps must not be treated as known futures-grid records.
- Treat a create POST as non-idempotent. Never retry a transient/timeout create result automatically; report an ambiguous outcome and let read-only order discovery resolve it.
- Assume this repository's Actions logs and artifacts are public while the repository is public. Do not print or upload account-specific balances, position identifiers, settlement amounts, or full PnL payloads.

