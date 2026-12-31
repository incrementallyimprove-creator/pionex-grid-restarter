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
      try { return JSON.parse(source.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

function sanitizeMessage(value, limit = 500) {
  let message = String(value ?? "").replace(/[\r\n\t]+/g, " ").trim();
  const precision = [];
  message = message.replace(/\bmax\s+\d+\s+decimal\s+places?\b/gi, match => {
    const token = "__PRECISION_" + precision.length + "__";
    precision.push(match);
    return token;
  });
  message = message
    .replace(/(?:api[_ -]?(?:key|secret)|authorization|bearer|access[_ -]?token|signature)\s*[:=]\s*[^\s,;]+/gi, "[credential redacted]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[token-like value redacted]")
    .replace(/https?:\/\/\S+/gi, "[URL redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redacted]")
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "[ID redacted]")
    .replace(/\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/g, "[IP redacted]")
    .replace(/\b[A-Z0-9]{2,}(?:[_/-][A-Z0-9]{2,})+\b/g, "[trading pair redacted]")
    .replace(/\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, "[value redacted]")
    .replace(/[\x60<>]/g, "");
  message = message.replace(/__PRECISION_(\d+)__/g, (_, index) => precision[Number(index)] ?? "");
  return message.replace(/\s{2,}/g, " ").trim().slice(0, limit);
}

function responseCode(response) {
  const value = response?.code ?? response?.errorCode ?? response?.error_code;
  const code = String(value ?? "").trim();
  return /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : "";
}
function selectResponse(payload) {
  return [
    payload?.createResult,
    payload?.checkResult,
    payload?.error?.response?.data,
    payload?.error?.data,
    payload?.error && typeof payload.error === "object" ? payload.error : null,
  ].find(x => x && typeof x === "object" &&
    (x.message || x.msg || x.code != null || x.status != null || x.result !== undefined)) || null;
}
function formatResponse(response, prefix = "") {
  if (!response) return "";
  const statusValue = Number(response.status ?? response.statusCode ?? response.httpStatus);
  const status = Number.isInteger(statusValue) && statusValue >= 100 && statusValue <= 599
    ? "HTTP " + statusValue : "";
  const code = responseCode(response);
  const message = sanitizeMessage(response.message ?? response.msg ?? response.errorMsg);
  return [prefix, status, code, message].filter(Boolean).join(" — ");
}
export function publicExchangeFeedbackFromRunnerOutput(source) {
  const payload = extractJsonObject(String(source ?? ""));
  if (!payload) return "";
  const response = selectResponse(payload);
  const failed = response && (response.result === false || response === payload.error ||
    /CREATE OUTCOME UNKNOWN/i.test(String(payload.message || "")));
  const stage = payload.createResult ? "Create request" : payload.checkResult ? "checkParams" : "Pionex API";
  if (failed) return formatResponse(response, stage) || sanitizeMessage(payload.message);
  if (typeof payload.error === "string" && payload.error.trim()) {
    return "Runner/transport error — " + sanitizeMessage(payload.error);
  }
  return "";
}
export function publicHvGateFeedback(source) {
  const lines = String(source ?? "").split(/\r?\n/);
  const selected = lines.filter(line =>
    /^HV_GATE=BLOCK/.test(line.trim()) ||
    /^HV_GATE=PASS/.test(line.trim()) ||
    /^HV_GATE_MODE=/.test(line.trim()) ||
    /^BOT_ORDERS status=/.test(line.trim())
  ).slice(-6);
  return selected.map(line => sanitizeMessage(line, 300)).filter(Boolean).join(" | ");
}

if (process.argv.includes("--self-test")) {
  const sample = [
    "runAt=2026-12-31T00:00:00Z",
    JSON.stringify({ message: "CREATE FAILED", createResult: {
      result: false, status: 403, code: "BOT_INVALID_ARGUMENT",
      message: "Operation is forbidden, this coin is no longer available for U.S. IP; BTC_USDT amount 0.123456"
    }})
  ].join("\n");
  const feedback = publicExchangeFeedbackFromRunnerOutput(sample);
  if (!feedback.includes("HTTP 403") || !feedback.includes("BOT_INVALID_ARGUMENT") ||
      !feedback.includes("no longer available for U.S. IP") || feedback.includes("0.123456") ||
      feedback.includes("BTC_USDT")) throw new Error("public exchange feedback redaction self-test failed");
  const hv = publicHvGateFeedback("HV_GATE=BLOCK reason=error message=Operation is forbidden, this coin is no longer available for U.S. IP");
  if (!hv.includes("no longer available for U.S. IP")) throw new Error("HV gate feedback self-test failed");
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
  if (process.argv[3]) {
    try {
      const hv = publicHvGateFeedback(readFileSync(process.argv[3], "utf8"));
      if (hv) process.stdout.write("HV gate — " + hv + "\n");
    } catch { /* Missing HV output is normal when the gate step was skipped. */ }
  }
}
