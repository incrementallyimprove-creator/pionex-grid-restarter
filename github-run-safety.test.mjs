import assert from "node:assert/strict";
import {
  inspectRecentLiveRunFailures,
  LIVE_FAILURE_COOLDOWN_MS,
} from "./github-run-safety.mjs";

const now = Date.parse("2026-12-30T12:00:00Z");
const base = {
  repository: "incrementallyimprove-creator/pionex-grid-restarter",
  token: "test-token",
  currentRunId: "999",
  now,
};

function mockResponse(workflow_runs, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() { return { workflow_runs }; },
  };
}

let seenRequest = null;
const noFailures = await inspectRecentLiveRunFailures({
  ...base,
  request: async (url, init) => {
    seenRequest = { url, init };
    return mockResponse([
      { id: 999, event: "workflow_dispatch", status: "in_progress", conclusion: null },
      { id: 998, event: "workflow_dispatch", status: "completed", conclusion: "success", updated_at: "2026-12-30T11:55:00Z" },
      { id: 997, event: "push", status: "completed", conclusion: "failure", updated_at: "2026-12-30T11:59:00Z" },
    ]);
  },
});
assert.equal(noFailures.blocked, false);
assert.match(seenRequest.url, /actions\/workflows\/main\.yml\/runs/);
assert.match(seenRequest.url, /status=completed/);
assert.match(seenRequest.url, /per_page=100/);
assert.equal(seenRequest.init.method, "GET");
assert.equal(seenRequest.init.headers.Authorization, "Bearer test-token");

const recentFailure = await inspectRecentLiveRunFailures({
  ...base,
  request: async () => mockResponse([
    { id: 998, event: "workflow_dispatch", status: "completed", conclusion: "failure", updated_at: "2026-12-30T11:59:00Z" },
  ]),
});
assert.equal(recentFailure.blocked, true);
assert.equal(recentFailure.previousRunId, "998");
assert.equal(recentFailure.previousConclusion, "failure");
assert.ok(recentFailure.ageMs < LIVE_FAILURE_COOLDOWN_MS);

const oldFailure = await inspectRecentLiveRunFailures({
  ...base,
  request: async () => mockResponse([
    { id: 998, event: "workflow_dispatch", status: "completed", conclusion: "timed_out", updated_at: "2026-12-30T11:40:00Z" },
  ]),
});
assert.equal(oldFailure.blocked, false);

const cancelledRun = await inspectRecentLiveRunFailures({
  ...base,
  request: async () => mockResponse([
    { id: 998, event: "workflow_dispatch", status: "completed", conclusion: "cancelled", updated_at: "2026-12-30T11:59:00Z" },
  ]),
});
assert.equal(cancelledRun.blocked, true);

await assert.rejects(
  () => inspectRecentLiveRunFailures({
    ...base,
    request: async () => mockResponse([
      { id: 998, event: "workflow_dispatch", status: "completed", conclusion: "failure", updated_at: "not-a-date" },
    ]),
  }),
  /malformed workflow run/,
);
await assert.rejects(
  () => inspectRecentLiveRunFailures({
    ...base,
    request: async () => mockResponse([
      { id: 998, event: "workflow_dispatch", status: "completed", updated_at: "2026-12-30T11:59:00Z" },
    ]),
  }),
  /malformed workflow run/,
);
await assert.rejects(
  () => inspectRecentLiveRunFailures({
    ...base,
    request: async () => mockResponse([
      { id: 998, event: "workflow_dispatch", status: "completed", conclusion: "failure" },
    ]),
  }),
  /malformed workflow run/,
);

await assert.rejects(
  () => inspectRecentLiveRunFailures({ ...base, token: "", request: async () => mockResponse([]) }),
  /Missing GITHUB_TOKEN/,
);
await assert.rejects(
  () => inspectRecentLiveRunFailures({
    ...base,
    request: async () => mockResponse([], { ok: false, status: 403 }),
  }),
  /HTTP 403/,
);
await assert.rejects(
  () => inspectRecentLiveRunFailures({
    ...base,
    request: async () => ({ ok: true, status: 200, async json() { return {}; } }),
  }),
  /workflow_runs/,
);
await assert.rejects(
  () => inspectRecentLiveRunFailures({
    ...base,
    request: async () => mockResponse([{ id: 1, event: "workflow_dispatch" }]),
  }),
  /malformed workflow run/,
);

const denseHistory = Array.from({ length: 99 }, (_, index) => ({
  id: 2000 + index,
  event: "workflow_dispatch",
  status: "completed",
  conclusion: "success",
  updated_at: "2026-12-30T11:59:30Z",
}));
denseHistory.push({
  id: 1900,
  event: "workflow_dispatch",
  status: "completed",
  conclusion: "failure",
  updated_at: "2026-12-30T11:59:00Z",
});
const denseHistoryFailure = await inspectRecentLiveRunFailures({
  ...base,
  request: async () => mockResponse(denseHistory),
});
assert.equal(denseHistoryFailure.blocked, true);
assert.equal(denseHistoryFailure.previousRunId, "1900");

console.log("GitHub live-run safety guard tests ok");
