import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const workflowDir = ".github/workflows";
const workflowFiles = readdirSync(workflowDir).filter((name) => /\.ya?ml$/i.test(name));
const workflowText = new Map(
  workflowFiles.map((name) => [name, readFileSync(join(workflowDir, name), "utf8")]),
);
const live = workflowText.get("main.yml");
const accountWorkflow = workflowText.get("_pionex-account.yml");

assert.ok(live, "the canonical live workflow must exist");
assert.match(live, /^permissions:\s*\n\s+contents:\s+read\b/m,
  "live workflow GITHUB_TOKEN permissions must be explicitly read-only");
assert.match(live, /actions:\s*read/,
  "the live workflow must grant only read access to previous-run history");
assert.match(live, /concurrency:[\s\S]*?cancel-in-progress:\s*false/,
  "the live trading workflow must never cancel an active create/verify sequence");
assert.match(live, /persist-credentials:\s*false/,
  "live checkout must not persist a GITHUB_TOKEN credential");
assert.doesNotMatch(live, /actions\/upload-artifact|cat run-result\.txt|Upload run result/i,
  "full account-specific live output must not be uploaded or printed in public logs");
assert.doesNotMatch(live, /adaptive-row-fallback|--patch/,
  "the live workflow must execute the same committed source that CI tests");
assert.ok(accountWorkflow, "the live workflow must use the shared account runner");
assert.match(accountWorkflow, /CREATE OUTCOME UNKNOWN/,
  "ambiguous create outcomes must be explicitly classified for operators");
assert.equal(
  [...live.matchAll(/uses: \$\/\.github\/workflows\/_pionex-account\.yml/g)].length,
  3,
  "the live workflow must define separate calls for all three Pionex accounts",
);
assert.match(live, /PIONEX_API_KEY: \$\{\{ secrets\.PIONEX_API_KEY \}\}/,
  "account 1 must preserve its existing API key secret");
assert.match(live, /PIONEX_API_SECRET: \$\{\{ secrets\.PIONEX_API_SECRET \}\}/,
  "account 1 must preserve its existing API secret");
assert.match(live, /PIONEX_API_KEY: \$\{\{ secrets\.PIONEX_API_KEY_0 \}\}/,
  "account 2 must use a separate optional API key secret");
assert.match(live, /PIONEX_API_SECRET: \$\{\{ secrets\.PIONEX_API_SECRET_0 \}\}/,
  "account 2 must use a separate optional API secret");
const account3WorkflowBlock = live.slice(live.indexOf("  account_3:"));
assert.ok(account3WorkflowBlock.includes("PIONEX_ACCOUNT_ENABLED: ${{ secrets.PIONEX_ACCOUNT_ENABLED_1 }}"),
  "account 3 must have its own exact enable secret");
assert.match(live, /PIONEX_PEER_1_API_KEY: \$\{\{ secrets\.PIONEX_API_KEY \}\}/,
  "peer API keys must be passed only to the non-logging duplicate-key guard");
assert.match(live, /PIONEX_PEER_2_API_KEY: \$\{\{ secrets\.PIONEX_API_KEY_1 \}\}/,
  "the third account's key must be included in peer duplicate checks");
for (const account of ["account_1", "account_2", "account_3"]) {
  const start = live.indexOf(`  ${account}:`);
  assert.ok(start >= 0, `${account} must exist`);
  const laterJob = ["account_1", "account_2", "account_3"]
    .filter((name) => name !== account)
    .map((name) => live.indexOf(`  ${name}:`, start + 1))
    .filter((index) => index >= 0);
  const end = laterJob.length ? Math.min(...laterJob) : live.length;
  const block = live.slice(start, end);
  assert.match(block, /^    needs:\s*tests\s*$/m,
    `${account} must depend only on the shared offline tests gate`);
  assert.doesNotMatch(block, /needs:\s*\[?tests,\s*account_/,
    `${account} must not wait for another account job`);
}
assert.match(live,
  /account_2:[\s\S]*?needs:\s*tests[\s\S]*?if:\s*\$\{\{\s*always\(\)\s*&&\s*needs\.tests\.result\s*==\s*'success'\s*\}\}/,
  "account 2 must run independently after offline tests pass");
assert.match(live,
  /account_3:[\s\S]*?needs:\s*tests[\s\S]*?if:\s*\$\{\{\s*always\(\)\s*&&\s*needs\.tests\.result\s*==\s*'success'\s*\}\}/,
  "account 3 must run independently after offline tests pass");
assert.doesNotMatch(live, /needs:\s*\[tests,\s*account_[12]\]/,
  "no account job may wait for another account job");
assert.match(live, /PIONEX_API_KEY: \$\{\{ secrets\.PIONEX_API_KEY_1 \}\}/,
  "account 3 must use its own optional API key secret");
assert.match(live, /PIONEX_API_SECRET: \$\{\{ secrets\.PIONEX_API_SECRET_1 \}\}/,
  "account 3 must use its own optional API secret");
assert.match(accountWorkflow, /workflow_call:/,
  "the account runner must be reusable and must not add another live dispatch entry point");
assert.doesNotMatch(accountWorkflow, /^\s+workflow_dispatch:/m,
  "the account runner must not be manually dispatchable");
assert.match(accountWorkflow, /PIONEX_API_KEY:\s*\n\s+required:\s+false/,
  "the account runner must permit an account without a configured key");
assert.match(accountWorkflow, /PIONEX_API_SECRET:\s*\n\s+required:\s+false/,
  "the account runner must permit an account without a configured secret");
assert.match(accountWorkflow, /node pionex-account-config\.mjs/,
  "the live account runner must validate credential-pair presence before API access");
for (const peer of [1, 2]) {
  assert.match(accountWorkflow, new RegExp(`PIONEX_PEER_${peer}_API_KEY: \\$\\{\\{ secrets\\.PIONEX_PEER_${peer}_API_KEY \\}\\}`),
    `the account runner must pass peer ${peer} API keys only to the non-logging duplicate-key guard`);
  assert.match(accountWorkflow, new RegExp(`PIONEX_PEER_${peer}_ENABLED: \\$\\{\\{ secrets\\.PIONEX_PEER_${peer}_ENABLED \\}\\}`),
    `the account runner must pass peer ${peer} enable flags to the duplicate-key guard`);
}
assert.doesNotMatch(accountWorkflow, /PIONEX_PRIMARY_API_KEY/,
  "the obsolete single-peer duplicate-key input must be removed");
assert.match(accountWorkflow, /steps\.credentials\.outputs\.configured == 'true'/,
  "an incomplete account credential pair must not reach the Pionex gate");
assert.match(accountWorkflow, /steps\.hv_gate\.outputs\.allowed == 'true'/,
  "the restarter must remain behind the account-specific HV gate");
assert.match(accountWorkflow, /HV_GATE=BLOCK reason=error/,
  "API or gate errors must be distinguished from an ordinary HV block");
assert.match(accountWorkflow, /status=error[\s\S]*?exit 1/,
  "an account API error must be visible as a failed account job");
assert.match(accountWorkflow, /node hv-gate\.mjs > hv-gate-result\.txt 2>&1/,
  "detailed account-specific HV diagnostics must stay on the ephemeral runner");
assert.doesNotMatch(accountWorkflow, /tee hv-gate-result\.txt|cat hv-gate-result\.txt/,
  "the reusable workflow must not print detailed HV diagnostics to public logs");
const diagnosticSource = readFileSync("pionex-diagnostics.mjs", "utf8");
const artifactStart = accountWorkflow.indexOf("- name: Retain sanitized diagnostic artifact");
assert.ok(artifactStart >= 0, "the account workflow must retain a short-lived diagnostic artifact");
const artifactEnd = accountWorkflow.indexOf("\n      - name:", artifactStart + 1);
const artifactStep = accountWorkflow.slice(artifactStart, artifactEnd < 0 ? undefined : artifactEnd);
assert.ok(artifactStep.includes("uses: actions/upload-artifact@"),
  "the diagnostic artifact must use the official artifact upload action");
assert.ok(artifactStep.includes("path: diagnostics/account-diagnostic.*"),
  "only the sanitized diagnostic JSON and text summary may be uploaded");
assert.doesNotMatch(artifactStep, /path:.*(?:run-result\.txt|hv-gate-result\.txt)/,
  "raw exchange and detailed HV runner output must never be uploaded");
assert.ok(artifactStep.includes("retention-days: 1"),
  "diagnostic artifacts must expire after one day");
assert.match(diagnosticSource, /function sanitize\(/,
  "diagnostic feedback must pass through the dedicated sanitizer");
assert.match(diagnosticSource, /feedback: feedback \|\| null/,
  "the durable diagnostic must store only the sanitized feedback projection");
assert.ok(diagnosticSource.includes('writeFileSync(outDir + "/account-diagnostic.json"'),
  "the JSON artifact must be generated from the sanitized diagnostic object");
assert.ok(diagnosticSource.includes('writeFileSync(outDir + "/account-diagnostic-summary.txt"'),
  "the text artifact must be generated from the sanitized summary");
assert.doesNotMatch(accountWorkflow, /cat run-result\.txt|Upload run result/i,
  "raw account-specific exchange output must not be printed or uploaded");
assert.match(accountWorkflow, /node pionex-public-feedback\.mjs run-result\.txt/,
  "the public summary may expose only the dedicated sanitized exchange-feedback projection");
assert.match(accountWorkflow, /Raw exchange responses, balances, investment amounts, order IDs and detailed account data are withheld/,
  "raw exchange payloads and sensitive account fields must remain private");
assert.doesNotMatch(accountWorkflow, /grep[^\\n]*run-result\.txt[^\\n]*(?:message|error)|cat run-result\.txt/i,
  "the public workflow must not print raw exchange messages or account output");

const credentialTests = readFileSync("pionex-account-config.test.mjs", "utf8");
for (const caseName of ["both values missing", "key without its secret", "secret without its key", "whitespace-only values", "same API key as enabled peer 1", "second peer is checked too", "disabled peer's duplicate key"]) {
  assert.ok(credentialTests.includes(caseName),
    `credential-pair regression coverage must include ${caseName}`);
}
const accountDocs = readFileSync("WORKFLOW_ACCOUNTS.md", "utf8");
for (const secretName of ["PIONEX_API_KEY_0", "PIONEX_API_SECRET_0", "PIONEX_ACCOUNT_ENABLED_1", "PIONEX_API_KEY_1", "PIONEX_API_SECRET_1"]) {
  assert.ok(accountDocs.includes(secretName),
    `account setup documentation must list ${secretName}`);
}
const testsWorkflow = workflowText.get("tests.yml");
assert.match(testsWorkflow, /node pionex-account-config\.test\.mjs/,
  "the tests-only workflow must run account credential configuration tests");
assert.match(testsWorkflow, /node --check investment-cap\.mjs/,
  "the tests-only workflow must syntax-check the investment cap helper");
assert.match(testsWorkflow, /node --check clone-batch-planner\.mjs/,
  "the tests-only workflow must syntax-check the clone-batch planner");
assert.match(testsWorkflow, /node --check github-run-safety\.mjs/,
  "the tests-only workflow must syntax-check the cross-run safety helper");
assert.match(testsWorkflow, /node investment-cap\.test\.mjs/,
  "the tests-only workflow must run investment cap regression tests");
assert.match(live, /node investment-cap\.test\.mjs/,
  "the live workflow's offline tests gate must run investment cap regression tests before account jobs");
const botOrderSource = readFileSync("pionex-bot-orders.mjs", "utf8");
const restarterSource = readFileSync("pionex-restarter.mjs", "utf8");
assert.match(restarterSource, /resolveInvestmentLimit/,
  "the production restarter must use the tested exchange maximum decision helper");
assert.match(restarterSource, /investmentBudget/,
  "precision retries must preserve the capped investment budget instead of restoring all free funds");
assert.match(restarterSource, /INVESTMENT_SAFETY_BUFFER_BPS = 1000/,
  "the one-times exchange maximum must use an exact 10% safety buffer");
assert.match(restarterSource, /MAX_ONE_X_CAP_ADJUSTMENTS/,
  "one-times cap revalidation must be bounded and fail closed");
assert.match(restarterSource, /leverageReductionSafetyBuffer/,
  "the 10% available-capital reserve must be auditable after clone capacity is exhausted");
assert.match(restarterSource, /UNKNOWN_PAIR_CLONE_LIMIT = 20/,
  "unknown pair-count ceilings must use the conservative 20-clone fallback");
assert.match(restarterSource, /leverageReductionActivated/,
  "the 10% reserve state must persist through every leverage re-plan");
assert.match(restarterSource, /pairLimit: effectivePairLimit/,
  "all production planner passes must use the resolved known-or-fallback clone limit");
assert.match(testsWorkflow, /node --check pionex-account-config\.mjs/,
  "the tests-only workflow must syntax-check the account credential helper");

for (const removed of [
  "pionex-restarter.yml",
  "hotfix-mid-err.yml",
  "parameter-precision-hotfix.yml",
]) {
  assert.ok(!workflowFiles.includes(removed),
    `obsolete or direct-push workflow must remain decommissioned: ${removed}`);
}

for (const [name, content] of workflowText) {
  assert.doesNotMatch(content, /contents:\s*write/i,
    `workflow ${name} must not grant repository write permission`);
  assert.doesNotMatch(content, /actions:\s*write/i,
    `workflow ${name} must not grant Actions write permission`);
  assert.doesNotMatch(content, /\bgit\s+push\b/i,
    `workflow ${name} must not push code directly to a branch`);
}

for (const [name, content] of workflowText) {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("uses:")) continue;
    const actionReference = trimmed.slice("uses:".length).trim().split(/\s+#/, 1)[0];
    if (actionReference.startsWith("$/")) {
      assert.match(actionReference, /^\$\/\.github\/workflows\/[\w.-]+\.ya?ml$/,
        `workflow ${name} has a self-repository workflow reference outside the approved workflow directory: ${actionReference}`);
      continue;
    }
    const separator = actionReference.lastIndexOf("@");
    assert.ok(separator > 0, `workflow ${name} has an action without a version: ${actionReference}`);
    const reference = actionReference.slice(separator + 1);
    assert.match(reference, /^[a-f0-9]{40}$/i,
      `workflow ${name} must pin every external action to a full commit SHA (found ${actionReference})`);
  }
}

const securityWorkflow = workflowText.get("zizmor.yml");
assert.ok(securityWorkflow, "an offline zizmor workflow must audit GitHub Actions changes");
assert.ok(securityWorkflow.includes("advanced-security: false"),
  "the public repo's zizmor workflow must not request SARIF upload permissions");
assert.ok(securityWorkflow.includes("online-audits: false"),
  "the zizmor workflow must remain offline and credential-minimal");
assert.ok(securityWorkflow.includes("version: v1.31.1"),
  "the zizmor binary version must be explicit, not latest");

for (const [name, content] of workflowText) {
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trim().startsWith("uses: actions/checkout@")) continue;
    const stepBlock = lines.slice(index + 1, index + 6).join("\n");
    assert.ok(stepBlock.includes("persist-credentials: false"),
      `every checkout step in ${name} must disable credential persistence`);
  }
}

const stopAuditSource = readFileSync("inspect-running-stops.mjs", "utf8");
assert.match(stopAuditSource, /aggregate only/,
  "the scheduled read-only stop audit must identify itself as aggregate-only");
assert.ok(!stopAuditSource.includes("buOrderId: listedOrder.buOrderId") &&
  !stopAuditSource.includes("pair: String(listedOrder.base"),
  "public stop-audit output must not publish per-bot identifiers or pairs");
assert.ok(!stopAuditSource.includes("lossStop: data.lossStop") &&
  !stopAuditSource.includes("profitStop: data.profitStop"),
  "public stop-audit output must not publish per-bot stop values or strategy settings");

const accountEnableHelper = readFileSync("pionex-account-enabled.mjs", "utf8");
assert.match(accountEnableHelper, /environment\.PIONEX_ACCOUNT_ENABLED === "1"/,
  "the outbound API gate must enable an account only for the exact string 1");
assert.match(accountEnableHelper, /assertPionexAccountEnabled\(environment\)/,
  "every Pionex HTTP request must pass through the fail-closed account guard");
assert.match(live, /PIONEX_ACCOUNT_ENABLED:\s*\$\{\{\s*secrets\.PIONEX_ACCOUNT_ENABLED\s*\}\}/,
  "account 1 must be controlled by its own GitHub Actions repository secret");
assert.match(live, /PIONEX_ACCOUNT_ENABLED:\s*\$\{\{\s*secrets\.PIONEX_ACCOUNT_ENABLED_0\s*\}\}/,
  "account 2 must be controlled by its own GitHub Actions repository secret");
assert.match(accountWorkflow, /PIONEX_ACCOUNT_ENABLED:\s*\n\s+required:\s+false/,
  "the reusable workflow must accept the account enable secret as optional and fail closed when absent");
assert.match(accountWorkflow, /PIONEX_PEER_1_ENABLED:\s*\n\s+required:\s+false/);
assert.match(accountWorkflow, /PIONEX_PEER_2_ENABLED:\s*\n\s+required:\s+false/);
assert.match(accountWorkflow, /ACCOUNT_ENABLED:\s*\$\{\{\s*secrets\.PIONEX_ACCOUNT_ENABLED\s*\}\}/,
  "the reusable workflow must compare its received account enable secret");
assert.doesNotMatch(accountWorkflow, /inputs\.account_enabled|repository variable/,
  "the reusable workflow must not retain the old variable-based account switch");
assert.match(accountWorkflow, /if \[ "\$ACCOUNT_ENABLED" = "1" \]/,
  "the Actions gate must use exact string equality, not truthiness");
assert.match(accountWorkflow,
  /if: steps\.account_enabled\.outputs\.enabled == 'true'\s+id: credentials/,
  "credential validation must be skipped when an account is disabled");
assert.match(accountWorkflow,
  /steps\.account_enabled\.outputs\.enabled == 'true' && steps\.credentials\.outputs\.configured == 'true'/,
  "the HV gate must be skipped when an account is disabled");
assert.match(accountWorkflow,
  /steps\.account_enabled\.outputs\.enabled == 'true' && steps\.hv_gate\.outputs\.allowed == 'true'/,
  "the restarter must be skipped when an account is disabled");
for (const gateway of ["hv-gate.mjs", "pionex-restarter.mjs", "inspect-running-stops.mjs"]) {
  const source = readFileSync(gateway, "utf8");
  assert.match(source, /pionexFetch\s*\(/,
    `${gateway} must use the centralized guarded Pionex HTTP function`);
  assert.doesNotMatch(source, /\bfetch\s*\(/,
    `${gateway} must not bypass the account guard with direct fetch`);
}
const stopAuditWorkflow = workflowText.get("stop-config-audit.yml");
assert.match(stopAuditWorkflow, /id: account_enabled[\s\S]*?ACCOUNT_ENABLED:\s*\$\{\{\s*secrets\.PIONEX_ACCOUNT_ENABLED\s*\}\}[\s\S]*?if \[ "\$ACCOUNT_ENABLED" = "1" \]/,
  "the read-only stop audit must compare the exact account 1 repository secret before any Pionex request");
assert.match(stopAuditWorkflow, /if: steps\.account_enabled\.outputs\.enabled == 'true'[\s\S]*?PIONEX_ACCOUNT_ENABLED:\s*\$\{\{\s*secrets\.PIONEX_ACCOUNT_ENABLED\s*\}\}/,
  "the stop audit request process must receive the same account 1 secret and only run after its gate");
const hvRegressionWorkflow = workflowText.get("hv-regression.yml");
assert.match(hvRegressionWorkflow, /id: account_enabled[\s\S]*?ACCOUNT_ENABLED:\s*\$\{\{\s*secrets\.PIONEX_ACCOUNT_ENABLED\s*\}\}[\s\S]*?if \[ "\$ACCOUNT_ENABLED" = "1" \]/,
  "the read-only HV regression must compare the exact account 1 repository secret before any Pionex request");
assert.match(hvRegressionWorkflow, /if: steps\.account_enabled\.outputs\.enabled == 'true'[\s\S]*?PIONEX_ACCOUNT_ENABLED:\s*\$\{\{\s*secrets\.PIONEX_ACCOUNT_ENABLED\s*\}\}/,
  "the HV regression request process must receive the same account 1 secret and only run after its gate");
const accountTest = readFileSync("pionex-account-enabled.test.mjs", "utf8");
for (const value of ["undefined,", '"0"', '"true"', '"yes"', '" 1"', '"1 "']) {
  assert.ok(accountTest.includes(value),
    `account enable tests must include disabled value ${value}`);
}
for (const variableName of ["PIONEX_ACCOUNT_ENABLED", "PIONEX_ACCOUNT_ENABLED_0", "PIONEX_ACCOUNT_ENABLED_1"]) {
  assert.ok(accountDocs.includes(variableName),
    `account setup documentation must list ${variableName}`);
}

const accountConfigSource = readFileSync("pionex-account-config.mjs", "utf8");
assert.match(accountConfigSource, /hasDistinctApiKeyFromEnabledPeers/,
  "credential preflight must compare enabled peer account keys");
assert.match(accountConfigSource, /PIONEX_PEER_/,
  "credential preflight must inspect peer enable flags and keys");
assert.match(live, /PIONEX_ACCOUNT_ENABLED_1/,
  "the third account enable secret must be passed into the live workflow");
const clonePlannerSource = readFileSync("clone-batch-planner.mjs", "utf8");
const githubRunSafetySource = readFileSync("github-run-safety.mjs", "utf8");
assert.match(restarterSource, /futuresGridPairBotLimit/,
  "the restarter must derive the Pionex pair-specific clone ceiling");
assert.match(restarterSource, /planFuturesGridCloneBatch/,
  "the restarter must plan the complete clone batch before create");
assert.match(restarterSource, /for \(let cloneIndex = 0; cloneIndex < cloneBatch\.cloneCount/,
  "all planned clones must be submitted in the same workflow run");
assert.match(restarterSource, /unexpectedRunning/,
  "the batch must stop if an unexpected running bot appears mid-run");
assert.match(restarterSource, /inspectRecentLiveRunFailures/,
  "a recent failed live run must trigger a cross-run reconciliation cooldown");
assert.match(restarterSource, /PARTIAL BOT BATCH CREATED/,
  "partial batch creation must be reported distinctly");
assert.match(restarterSource, /createdBotIds/,
  "the batch must track accepted create IDs to avoid treating its own clones as external bots");
assert.match(restarterSource, /finishedVerifiedIds/,
  "a clone that finishes during the batch must be reconciled using its verified order-detail status");
assert.match(restarterSource, /\["base", expected\.base, actual\?\.base\]/,
  "persisted clone verification must confirm the returned base pair");
assert.match(restarterSource, /\["quote", expected\.quote, actual\?\.quote\]/,
  "persisted clone verification must confirm the returned quote pair");
assert.match(restarterSource, /field: "extraMargin"/,
  "persisted clone verification must confirm the requested no-extra-margin setting");
assert.match(restarterSource, /const buildCreateBuOrderData = \(\) => \{[\s\S]*extraMargin: "0"/,
  "every Futures Grid create request must send the API-defined zero extra-margin amount");
assert.match(restarterSource, /expectedCloneConfiguration = \{[\s\S]*extraMargin: "0"/,
  "every clone must verify the persisted zero extra-margin amount");
assert.match(restarterSource, /bal\?\.result !== true/,
  "capital must only be read from an explicitly successful Pionex balance response");
assert.match(restarterSource, /bal\?\.data\?\.botAccount\?\.detail/,
  "capital must come from the documented Bot/Spot account only");
assert.doesNotMatch(restarterSource, /bal\?\.data\?\.traderAccount|bal\?\.data\?\.mainAccount|bal\?\.data\?\.accounts/,
  "manual Futures and undocumented account aliases must never be treated as bot spendable capital");
assert.match(restarterSource, /tick\?\.result !== true/,
  "grid recentering must require an explicitly successful live ticker response");
assert.match(restarterSource, /info\?\.result !== true/,
  "market metadata must require an explicitly successful public API response");
assert.match(restarterSource, /response\?\.result !== true/,
  "order detail verification must require an explicitly successful Pionex response");
assert.match(restarterSource, /function isConfirmedCreateAck\(raw\)[\s\S]*raw\?\.result === true && Boolean\(order\?\.buOrderId\)/,
  "a create acknowledgement must contain result:true and a bot order ID");
assert.match(restarterSource, /const ok = isConfirmedCreateAck\(raw\)/,
  "the live create loop must use the tested acknowledgement predicate");
assert.match(restarterSource, /function isAmbiguousCreateAck\(raw\)/,
  "contradictory ID-bearing create rejections must be treated as ambiguous");
assert.match(restarterSource, /expected\.buOrderId != null/,
  "persisted detail must reject a mismatched returned order ID when provided");
assert.match(restarterSource, /investmentFrom: "USER"/,
  "every clone must verify user-funded investment provenance");
assert.match(restarterSource, /finalOrderVisibility/,
  "success must require final reconciliation of every created clone");
assert.equal((restarterSource.match(/maxPages: 100/g) || []).length, 1,
  "only the final full-account reconciliation should paginate beyond the first page");
assert.match(restarterSource, /runningPageOrderVerified/,
  "intra-batch checks must validate the newest running-order page without scanning all history");
assert.equal((botOrderSource.match(/ordersNewestFirst\(orders, status\)/g) || []).length, 4,
  "all order-page return paths must validate timestamps using their status");
assert.match(botOrderSource, /status === BOT_ORDER_STATUS\.FINISHED \? "closeTime" : "createTime"/,
  "finished and running order pages must use their respective timestamps");
assert.match(botOrderSource, /response\?\.result !== true/,
  "bot-order lists must require an explicit successful API response");
assert.match(botOrderSource, /entries\.length === 0\) return null/,
  "an empty object must not be interpreted as an empty bot-order list");
assert.doesNotMatch(restarterSource, /(?:signedPost|signedGet)\s*\([^)]*adjustParams/i,
  "the restarter must not attempt to modify leverage on running bots");
assert.match(clonePlannerSource, /BTC\/USDT[\s\S]*ETH\/USDT[\s\S]*BNB\/USDT[\s\S]*ETH\/BTC/,
  "the planner must encode the dedicated Futures Grid FAQ no-cap markets");
assert.match(clonePlannerSource, /NO_PAIR_COUNT_LIMIT/,
  "markets with no published pair cap must still resolve to the conservative 20-clone fallback");
assert.match(clonePlannerSource, /return NO_PAIR_COUNT_LIMIT\.has\(pair\) \? null : 5;/,
  "other pair markets must retain the conservative five-bot pair cap");
assert.match(clonePlannerSource, /bufferBps/,
  "the 10% buffer must be a parameterized exact-decimal planner rule");
assert.match(githubRunSafetySource, /https:\/\/api\.github\.com/,
  "the cross-run guard must use GitHub's API, not an arbitrary host");
assert.match(githubRunSafetySource, /per_page",\s*"100"/,
  "the cross-run guard must inspect up to 100 recent runs");
assert.match(githubRunSafetySource, /malformed workflow run/,
  "the cross-run guard must fail closed on malformed history entries");
assert.match(githubRunSafetySource, /method:\s*"GET"/,
  "the cross-run guard must be read-only");
assert.doesNotMatch(githubRunSafetySource, /method:\s*"(?:POST|PATCH|PUT|DELETE)"/,
  "the cross-run guard must never mutate GitHub state");
assert.match(accountWorkflow, /actions:\s*read/,
  "the reusable live runner must receive only read access to workflow history");
assert.match(accountWorkflow, /GITHUB_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/,
  "the live restarter must receive the scoped workflow-history token");
assert.match(accountWorkflow, /timeout-minutes:\s*180/,
  "the account runner must allow a full multi-clone batch to finish");
assert.match(accountWorkflow, /PARTIAL BOT BATCH CREATED/,
  "the public job summary must distinguish a partial batch from full success");
assert.match(testsWorkflow, /clone-batch-planner\.test\.mjs/,
  "the tests-only workflow must run clone-batch planner regression tests");
assert.match(testsWorkflow, /github-run-safety\.test\.mjs/,
  "the tests-only workflow must run cross-run guard regression tests");
assert.ok(accountWorkflow.includes("RESTARTER_OUTCOME: ${{ steps.restarter.outcome }}"),
  "the public summary must use the actual restarter step outcome before classifying a batch");
assert.ok(accountWorkflow.includes('elif [ "$RESTARTER_OUTCOME" != "success" ]'),
  "a failed restarter must be reported as potentially partial or ambiguous");
assert.ok(accountWorkflow.includes("batch state may be partial or ambiguous"),
  "non-zero restarter exits must never be reported as a successful complete batch");
assert.ok(accountWorkflow.includes('BOT CREATED BUT.*NOT VERIFIED'),
  "unverified accepted creates must retain their urgent failure classification");
assert.ok(accountWorkflow.includes('PARTIAL BOT BATCH CREATED'),
  "partial batches must retain their distinct failure classification");
assert.ok(accountWorkflow.includes('CREATE OUTCOME UNKNOWN'),
  "ambiguous create acknowledgements must retain their distinct failure classification");
assert.ok(accountWorkflow.includes('no longer available for U.S. IP'),
  "Pionex U.S.-IP restrictions must be surfaced as a runner-location blocker without raw API output");
assert.ok(!accountWorkflow.includes("created.*bot") && !accountWorkflow.includes("createResult.*true"),
  "createdBotCount and nested create acknowledgements must not be used as proof of full-batch success");
assert.ok(!accountWorkflow.includes("grep -E '\"message\":' run-result.txt"),
  "raw exchange message lines must not be emitted to public Actions logs");
assert.ok(accountWorkflow.includes('BOT CREATED \\('),
  "the summary must match the top-level BOT CREATED terminal message literally");
assert.ok(
  accountWorkflow.indexOf('elif [ "$RESTARTER_OUTCOME" != "success" ]') <
    accountWorkflow.indexOf('BOT CREATED \\('),
  "failure classification must take precedence over every success classification");
console.log("workflow safety policy tests ok");

