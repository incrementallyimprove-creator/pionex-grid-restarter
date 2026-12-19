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
  for (const match of content.matchAll(/^\\s*uses:\\s+([^\\s#]+).*$/gm)) {
    const reference = match[1].slice(match[1].lastIndexOf("@") + 1);
    assert.match(reference, /^[a-f0-9]{40}$/i,
      `workflow ${name} must pin every external action to a full commit SHA (found ${match[1]})`);
  }
}

const securityWorkflow = workflowText.get("zizmor.yml");
assert.ok(securityWorkflow, "an offline zizmor workflow must audit GitHub Actions changes");
assert.match(securityWorkflow, /advanced-security:\\s*false/,
  "the public repo's zizmor workflow must not request SARIF upload permissions");
assert.match(securityWorkflow, /online-audits:\\s*false/,
  "the zizmor workflow must remain offline and credential-minimal");
assert.match(securityWorkflow, /version:\\s*v1\\.31\\.1/,
  "the zizmor binary version must be explicit, not latest");

console.log("workflow safety policy tests ok");
