import { readFileSync } from "node:fs";

function extractJsonObject(source) {
  const marker = source.indexOf("runAt=");
  const start = source.indexOf("{", marker >= 0 ? marker : 0);
  if (start < 0) return null;
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) {
      try { return JSON.parse(source.slice(start, i + 1)); }
      catch { return null; }
    }
  }
  return null;
}

export function sanitizeExchangeFeedback(response) {
  if (!response || typeof response !== "object") return "";
  const code = /^[A-Z0-9_.-]{1,64}$/i.test(String(response.code ?? ""))
    ? String(response.code) : "";
  let message = String(response.message ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (!message) return code;

  const protectedPrecision = [];
  message = message.replace(/\bmax\s+\d+\s+decimal\s+places?\b/gi, (match) => {
    const token = "__PRECISION_" + protectedPrecision.length + "__";
    protectedPrecision.push(match);
    return token;
  });

  message = message
    .replace(/https?:\/\/\S+/gi, "[URL redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redacted]")
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "[ID redacted]")
    .replace(/\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/g, "[IP redacted]")
    .replace(/\b[A-Z0-9]{2,}(?:[_/-][A-Z0-9]{2,})+\b/g, "[trading pair redacted]")
    .replace(/\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, "[number redacted]")
    .replace(/[\x60<>]/g, "");

  message = message.replace(/__PRECISION_(\d+)__/g, (_, index) => protectedPrecision[Number(index)] ?? "");
  message = message.replace(/\s{2,}/g, " ").trim().slice(0, 300);
  return [code, message].filter(Boolean).join(" — ");
}

export function publicExchangeFeedbackFromRunnerOutput(source) {
  const payload = extractJsonObject(String(source ?? ""));
  if (!payload) return "";
  const unknownCreateOutcome = /CREATE OUTCOME UNKNOWN/i.test(String(payload.message || ""));
  const candidates = [
    payload.createResult,
    payload.checkResult,
    payload.error && typeof payload.error === "object" ? payload.error : null,
  ];
  const failedResponse = candidates.find((candidate) =>
    candidate && typeof candidate === "object" &&
    (candidate.result === false || candidate === payload.error ||
      (unknownCreateOutcome && candidate === payload.createResult)) &&
    (candidate.message || candidate.code)
  );
  const feedback = sanitizeExchangeFeedback(failedResponse);
  if (!feedback) return "";
  if (unknownCreateOutcome && failedResponse === payload.createResult) {
    const transportFailure = payload.createResult?.outcome === "unknown_after_create_request";
    return (transportFailure ? "Create transport failure" : "Create acknowledgement issue") + " — " + feedback;
  }
  return feedback;
}

if (process.argv.includes("--self-test")) {
  const sample = [
    "accountLabel=Account 1",
    "githubRepo=public/repository",
    "runAt=2026-12-31T00:00:00Z",
    JSON.stringify({
      accountLabel: "Account 1",
      availableCapital: "1234.56789",
      checkResult: {
        result: false,
        code: "BOT_INVALID_ARGUMENT",
        message: "quote_investment not match spending precision: max 5 decimal places; BTC_USDT amount 0.123456; order 123e4567-e89b-12d3-a456-426614174000",
      },
    }, null, 2),
    "exitCode=1",
  ].join("\n");
  const feedback = publicExchangeFeedbackFromRunnerOutput(sample);
  if (!feedback.includes("BOT_INVALID_ARGUMENT") ||
      !feedback.includes("max 5 decimal places") ||
      feedback.includes("1234.56789") ||
      feedback.includes("0.123456") ||
      feedback.includes("BTC_USDT") ||
      feedback.includes("123e4567")) {
    throw new Error("public exchange feedback redaction self-test failed");
  }
  if (publicExchangeFeedbackFromRunnerOutput("runAt=now\n{}") !== "") {
    throw new Error("public exchange feedback must be empty without a failed exchange response");
  }
  const transportSample = [
    "runAt=2026-12-31T00:00:00Z",
    JSON.stringify({
      message: "CREATE OUTCOME UNKNOWN — request may have reached Pionex",
      createResult: {
        message: "connect timeout after 20000ms for BTC_USDT amount 0.123456",
        status: 504,
        outcome: "unknown_after_create_request",
      },
    }, null, 2),
  ].join("\n");
  const transportFeedback = publicExchangeFeedbackFromRunnerOutput(transportSample);
  if (!transportFeedback.includes("Create transport failure") ||
      !transportFeedback.includes("timeout") ||
      transportFeedback.includes("BTC_USDT") ||
      transportFeedback.includes("0.123456") ||
      transportFeedback.includes("20000")) {
    throw new Error("ambiguous create transport feedback self-test failed: " + JSON.stringify(transportFeedback));
  }
  console.log("public exchange feedback redaction self-test ok");
} else if (process.argv[2]) {
  try {
    const source = readFileSync(process.argv[2], "utf8");
    const feedback = publicExchangeFeedbackFromRunnerOutput(source);
    if (feedback) process.stdout.write(feedback + "\n");
  } catch {
    // Missing or malformed private runner output must never leak raw diagnostics.
    process.exitCode = 0;
  }
}
