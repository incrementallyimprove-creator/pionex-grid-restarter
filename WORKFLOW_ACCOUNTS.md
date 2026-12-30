# Pionex workflow account setup

The live workflow supports three independent Pionex API accounts. It creates
three separate account jobs. All three jobs depend only on the common offline
safety checks, so they can run in parallel in the same workflow run. A failure
or skip in one account does not block the other account jobs.

## Exact account enable secrets

Add GitHub Actions **repository secrets** under **Settings → Secrets and
variables → Actions → Repository secrets**:

| Account | Enable secret | Exact value required |
| --- | --- | --- |
| Account 1 | `PIONEX_ACCOUNT_ENABLED` (matches unsuffixed API key/secret) | `1` |
| Account 2 | `PIONEX_ACCOUNT_ENABLED_0` (matches API key/secret suffix `_0`) | `1` |
| Account 3 | `PIONEX_ACCOUNT_ENABLED_1` (matches API key/secret suffix `_1`) | `1` |

An account is enabled if and only if its corresponding secret is the exact
string `1`. Every other value disables that account: `0`, `true`, `yes`,
an empty value, a missing secret, whitespace, or any other text. The three
switches do not affect one another.

The reusable account runner compares the enable secret before credential
validation, the HV gate, or the restarter. The Node.js request gateway
independently checks the same per-run value immediately before every outbound
Pionex HTTP request. This covers the HV gate, restarter, and read-only
stop-audit request paths. Disabled accounts make zero Pionex API requests.

## API credential secrets

Configure credentials separately under **Settings → Secrets and variables
→ Actions → Repository secrets**:

| Account | API key secret | API secret secret | Required |
| --- | --- | --- | --- |
| Account 1 (existing) | `PIONEX_API_KEY` | `PIONEX_API_SECRET` | Optional as a pair |
| Account 2 (existing) | `PIONEX_API_KEY_0` | `PIONEX_API_SECRET_0` | Optional as a pair |
| Account 3 (new) | `PIONEX_API_KEY_1` | `PIONEX_API_SECRET_1` | Optional as a pair |

Both credential values must be present for an enabled account to run. Do not
put credential values in this repository, workflow files, or issue comments.
A missing or partial pair is skipped before any Pionex API request.

## Parallel execution and duplicate-key guard

- The three account jobs start independently after the common offline test job
  succeeds. They are parallel; account 2 and account 3 do not wait for account 1.
- Each account receives the enable flags and API keys of its two peers solely
  for a non-logging duplicate-key check.
- A peer is considered active only when its enable secret is exactly `1`.
  An account is skipped before API access when its own API key exactly matches
  (after trimming surrounding whitespace) either enabled peer's API key.
- If an enabled peer has a missing or blank API key, that peer's own credential
  check skips it; an incomplete peer does not block unrelated accounts.
- Invalid credentials are caught by that account's own HV gate. An account API
  error or HV block does not prevent the other account jobs from running.
- The duplicate-key check detects identical API key strings only. It cannot
  prove that two different keys belong to different Pionex accounts. Configure
  each credential pair for a genuinely separate Pionex account.

Workflow-level concurrency remains serialized across separate live workflow
dispatches so a newer dispatch cannot cancel an in-progress create/verification
sequence. The three account jobs are parallel within one dispatch.

## Safe verification

Pull requests run the tests-only workflow and offline zizmor analysis. Those
checks do not use Pionex credentials. The live workflow is
`.github/workflows/main.yml`, with `workflow_dispatch` as the compatibility
entry point for the existing external dispatcher; never manually dispatch it
for testing. A successful local or tests-only run verifies code and workflow
policy, not Pionex credential validity or live bot creation.


## Read-only workflow-history safety check

The live reusable account runner grants the workflow token only
`contents: read` and `actions: read`. The restarter receives
`github.token` solely to inspect recent completed runs of the canonical
`main.yml` LIVE workflow. A failed LIVE run blocks new creation for 10
minutes so an ambiguous create outcome can be reconciled before another batch
is attempted. If GitHub history cannot be read, the restarter skips creation.

This cooldown is shared across the three account jobs: a failed run for one
account temporarily blocks new creation for the other accounts too. It is
read-only and does not grant permission to dispatch, cancel, or modify
workflows. The account job timeout is 180 minutes to allow a sequential
multi-clone batch to finish. The external cron schedule is unchanged.
