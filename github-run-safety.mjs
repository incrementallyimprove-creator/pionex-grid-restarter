export const LIVE_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;

const FAILURE_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
]);

/**
 * Read-only cross-run guard for ambiguous/non-idempotent create outcomes.
 * The workflow token needs actions:read only. Any recent failed LIVE run
 * blocks another create for a short reconciliation window.
 */
export async function inspectRecentLiveRunFailures({
  repository,
  token,
  currentRunId,
  now = Date.now(),
  cooldownMs = LIVE_FAILURE_COOLDOWN_MS,
  request = globalThis.fetch,
} = {}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repository || ""))) {
    throw new Error("Missing or invalid GITHUB_REPOSITORY for live-run safety check");
  }
  if (!String(token || "").trim()) {
    throw new Error("Missing GITHUB_TOKEN for read-only live-run safety check");
  }
  if (typeof request !== "function") {
    throw new Error("No HTTP request function is available for live-run safety check");
  }
  if (!Number.isFinite(now) || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
    throw new Error("Invalid live-run safety-check clock or cooldown");
  }

  const url = new URL(
    `https://api.github.com/repos/${repository}/actions/workflows/main.yml/runs`,
  );
  url.searchParams.set("branch", "main");
  url.searchParams.set("status", "completed");
  url.searchParams.set("per_page", "100");

  const response = await request(url.toString(), {
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${String(token).trim()}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response?.ok) {
    throw new Error(`GitHub live-run history request failed with HTTP ${response?.status ?? "unknown"}`);
  }

  const payload = await response.json();
  if (!Array.isArray(payload?.workflow_runs)) {
    throw new Error("GitHub live-run history response did not contain workflow_runs");
  }
  if (payload.workflow_runs.some((run) =>
    !run || typeof run !== "object" || run.id == null ||
    typeof run.event !== "string" || typeof run.status !== "string" ||
    (run.status === "completed" &&
      (typeof run.conclusion !== "string" || !run.conclusion.trim() ||
       typeof run.updated_at !== "string" || !Number.isFinite(Date.parse(run.updated_at))))
  )) {
    throw new Error("GitHub live-run history response contained a malformed workflow run");
  }

  const recentFailures = payload.workflow_runs
    .filter((run) =>
      run && String(run.id) !== String(currentRunId || "") &&
      run.event === "workflow_dispatch" &&
      run.status === "completed" &&
      FAILURE_CONCLUSIONS.has(String(run.conclusion || "").toLowerCase())
    )
    .map((run) => ({
      id: String(run.id),
      conclusion: String(run.conclusion).toLowerCase(),
      updatedAt: run.updated_at,
      timestamp: Date.parse(run.updated_at),
    }))
    .sort((a, b) => b.timestamp - a.timestamp);

  if (!recentFailures.length) {
    return { blocked: false, reason: "no recent failed live workflow run" };
  }
  const recent = recentFailures[0];
  if (!Number.isFinite(recent.timestamp)) {
    return {
      blocked: true,
      reason: "latest failed live workflow run has no valid timestamp",
      previousRunId: recent.id,
      previousConclusion: recent.conclusion,
      previousUpdatedAt: recent.updatedAt,
    };
  }

  const ageMs = now - recent.timestamp;
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    return {
      blocked: true,
      reason: "latest failed live workflow run has an invalid or future timestamp",
      previousRunId: recent.id,
      previousConclusion: recent.conclusion,
      previousUpdatedAt: recent.updatedAt,
    };
  }
  if (ageMs < cooldownMs) {
    return {
      blocked: true,
      reason: "recent failed live workflow run is inside the reconciliation cooldown",
      previousRunId: recent.id,
      previousConclusion: recent.conclusion,
      previousUpdatedAt: recent.updatedAt,
      ageMs,
      cooldownMs,
    };
  }

  return {
    blocked: false,
    reason: "latest failed live workflow run is outside the reconciliation cooldown",
    previousRunId: recent.id,
    previousConclusion: recent.conclusion,
    previousUpdatedAt: recent.updatedAt,
    ageMs,
    cooldownMs,
  };
}
