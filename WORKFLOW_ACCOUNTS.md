# Pionex workflow account setup

The live workflow runs the restarter for two independent Pionex API accounts.
Each account has its own explicit enable variable and its own API credential
pair. Account 1 and account 2 are evaluated independently.

## Exact account enable variables

Add GitHub Actions **repository variables** under **Settings → Secrets and
variables → Actions → Repository variables**:

| Account | Variable | Exact value required to enable |
| --- | --- | --- |
| Account 1 | `PIONEX_ACCOUNT_1_ENABLED` | `1` |
| Account 2 | `PIONEX_ACCOUNT_2_ENABLED` | `1` |

An account is enabled if and only if its corresponding variable is the exact
string `1`. Every other value disables that account: `0`, `true`, `yes`,
an empty value, a missing variable, whitespace, or any other text. There is no
truthy parsing or fallback. The two variables do not affect each other.

The workflow checks the variable before credential validation or either
Pionex process. The Node.js request gateway independently checks the same
per-run value immediately before every outbound Pionex HTTP request. This
covers the HV gate, restarter, and read-only stop-audit request paths. The
read-only stop-audit and HV-regression jobs also require account 1 to be
explicitly enabled before starting. A disabled account makes zero Pionex API
requests.

## API credential secrets

Configure API credentials separately under **Settings → Secrets and variables
→ Actions → Repository secrets**:

| Account | API key secret | API secret secret | Required |
| --- | --- | --- | --- |
| Account 1 (existing) | `PIONEX_API_KEY` | `PIONEX_API_SECRET` | Optional as a pair |
| Account 2 (existing) | `PIONEX_API_KEY_0` | `PIONEX_API_SECRET_0` | Optional as a pair |

Both credential values must be present for an enabled account to run. Do not
put credential values in this repository, workflow files, or issue comments.
The account 2 API key must differ from the account 1 key; an identical key is
skipped before making API requests.

## Account behavior

- If both values for an account are absent, its workflow job reports a skip and
  makes no Pionex API requests.
- If only one value is present, that account is skipped and makes no Pionex API
  requests.
- If account 2's API key matches account 1's key, account 2 is skipped without
  an API request so one Pionex key cannot run twice in the same dispatch.
- A complete pair is checked by that account's own HV gate. Invalid or
  unauthorized credentials fail that account's job and its restarter does not
  run. The next account still gets its turn; the overall run reports the failed
  account so the configuration problem is visible.
- A valid pair runs the existing HV gate and restarter behavior for that
  account. The two accounts have separate job summaries.
- Account 2 runs after account 1 even if account 1's API job fails. Offline
  safety checks must pass before either account starts.

The credential check only confirms that both values are present; the Pionex
gate is what checks whether the credentials can access the API. Account
specific gate diagnostics and full trading output are withheld from public
Actions logs and summaries. The duplicate-key guard detects an identical API
key only; it cannot tell whether two different keys belong to the same Pionex
account, so use credentials created for a distinct account.

## Safe verification

Pull requests run the tests-only workflow and offline zizmor analysis. Those
checks do not use Pionex credentials. The live workflow is `workflow_dispatch`
only and is normally invoked by the existing external dispatcher; never
manually dispatch it for testing. A successful local or tests-only run verifies
code and workflow policy, not Pionex credential validity or live bot creation.

