# Pionex workflow account setup

The live workflow can run the restarter for two Pionex API accounts. It uses
separate credential pairs and runs the accounts sequentially so duplicated
credentials cannot start two account jobs at the same time.

## Secrets

Add GitHub Actions repository secrets under **Settings → Secrets and variables
→ Actions → Repository secrets**. Keep the existing account 1 names:

| Account | API key secret | API secret secret | Required |
| --- | --- | --- | --- |
| Account 1 (existing) | `PIONEX_API_KEY` | `PIONEX_API_SECRET` | Optional as a pair |
| Account 2 (new) | `PIONEX_API_KEY_2` | `PIONEX_API_SECRET_2` | Optional as a pair |

To activate account 2, add both `PIONEX_API_KEY_2` and
`PIONEX_API_SECRET_2` with credentials for the second Pionex account. Do not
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

