import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const workflowDir = ".github/workflows";
const workflowFiles = readdirSync(workflowDir).filter((name) => /\.ya?ml$/i.test(name));
const workflowText = new Map(
  workflowFiles.map((name) => [name, readFileSync(join(workflowDir, name), "utf8")]),
);
const live = workflowText.get("main.yml");

assert.ok(live, "the canonical live workflow must exist");
assert.match(live, /^permissions:\s*\n\s+contents:\s+read\b/m,
  "live workflow GITHUB_TOKEN permissions must be explicitly read-only");
assert.match(live, /concurrency:[\s\S]*?cancel-in-progress:\s*false/,
  "the live trading workflow must never cancel an active create/verify sequence");
assert.match(live, /persist-credentials:\s*false/,
  "live checkout must not persist a GITHUB_TOKEN credential");
assert.doesNotMatch(live, /actions\/upload-artifact|cat run-result\.txt|Upload run result/i,
  "full account-specific live output must not be uploaded or printed in public logs");
assert.doesNotMatch(live, /adaptive-row-fallback|--patch/,
  "the live workflow must execute the same committed source that CI tests");
assert.match(live, /CREATE OUTCOME UNKNOWN/,
  "ambiguous create outcomes must be explicitly classified for operators");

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
  assert.doesNotMatch(content, /\bgit\s+push\b/i,
    `workflow ${name} must not push code directly to a branch`);
}

for (const [name, content] of workflowText) {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("uses:")) continue;
    const actionReference = trimmed.slice("uses:".length).trim().split(/\s+#/, 1)[0];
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

console.log("workflow safety policy tests ok");
