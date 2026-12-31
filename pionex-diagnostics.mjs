import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const args = process.argv.slice(2).filter(arg => arg !== "--self-test");
const input = args[0] || "run-result.txt";
const outDir = args[1] || "diagnostics";
const hvInput = args[2] || "hv-gate-result.txt";
const now = new Date().toISOString();

function extractPayload(source) {
  const marker = source.indexOf("runAt=");
  const start = source.indexOf("{", marker >= 0 ? marker : 0);
  if (start < 0) return null;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try { return JSON.parse(source.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

function sanitize(value, limit = 500) {
  let s = String(value ?? "").replace(/[\r\n\t]+/g, " ").trim();
  const precision = [];
  s = s.replace(/\bmax\s+\d+\s+decimal\s+places?\b/gi, m => {
    const k = "__P" + precision.length + "__"; precision.push(m); return k;
  });
  s = s.replace(/(?:api[_ -]?(?:key|secret)|authorization|bearer|access[_ -]?token|signature)\s*[:=]\s*[^\s,;]+/gi, "[credential redacted]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[token-like value redacted]")
    .replace(/https?:\/\/\S+/gi, "[URL redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redacted]")
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "[ID redacted]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[IP redacted]")
    .replace(/\b[A-Z0-9]{2,}(?:[_/-][A-Z0-9]{2,})+\b/g, "[trading pair redacted]")
    .replace(/\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, "[value redacted]")
    .replace(/[\x60<>]/g, "");
  s = s.replace(/__P(\d+)__/g, (_, i) => precision[Number(i)] || "");
  return s.replace(/\s{2,}/g, " ").slice(0, limit);
}

function safeCode(value) {
  const code = String(value ?? "").trim();
  return /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : null;
}
function readOptional(path) {
  try { return { present: true, text: readFileSync(path, "utf8"), error: null }; }
  catch (e) { return { present: false, text: "", error: e?.code || "READ_FAILED" }; }
}
function findResponse(payload) {
  const candidates = [
    payload?.createResult,
    payload?.checkResult,
    payload?.error?.response?.data,
    payload?.error?.data,
    typeof payload?.error === "object" ? payload.error : null,
  ];
  return candidates.find(x => x && typeof x === "object" &&
    (x.message || x.msg || x.code != null || x.status != null || x.result !== undefined)) || null;
}

const runFile = readOptional(input);
const hvFile = readOptional(hvInput);
const payload = runFile.present ? extractPayload(runFile.text) : null;
const hvLines = hvFile.text.split(/\r?\n/);
const hvErrorLine = hvLines.find(line => /^HV_GATE=BLOCK reason=error/.test(line.trim())) || "";
const hvSignals = hvLines.filter(line =>
  /^(HV_GATE=|HV_GATE_MODE=|BOT_ORDERS status=)/.test(line.trim())
).slice(-8).map(line => sanitize(line, 240));
const hvHttpMatch = hvErrorLine.match(/\bhttpStatus=(\d{3})\b/i);
const hvCodeMatch = hvErrorLine.match(/\bapiCode=([A-Za-z0-9_.-]{1,64})/i);
const hvMessageMatch = hvErrorLine.match(/\bapiMessage=(.*)$/i);

const response = findResponse(payload);
const message = String(payload?.message || "");
const apiMessage = response ? sanitize(response.message ?? response.msg ?? response.errorMsg ?? "") : "";
const apiCode = safeCode(response?.code ?? response?.errorCode ?? response?.error_code);
const httpStatusRaw = response?.status ?? response?.statusCode ?? response?.httpStatus ?? payload?.status;
const httpStatus = Number.isInteger(Number(httpStatusRaw)) && Number(httpStatusRaw) >= 100 &&
  Number(httpStatusRaw) <= 599 ? Number(httpStatusRaw) : null;
const responseCaptured = !!(response && (apiMessage || apiCode || httpStatus != null || response.result !== undefined));
const errorValue = payload?.error;
const transportError = sanitize(
  typeof errorValue === "string" ? errorValue : errorValue?.message ?? "",
  500
);
const gateBlocked = process.env.ACCOUNT_ENABLED !== "true" ||
  process.env.ACCOUNT_CONFIGURED !== "true" || process.env.HV_ALLOWED !== "true";

let outcome = "DIAGNOSTICS_UNAVAILABLE";
if (!runFile.present && gateBlocked) outcome = "BLOCKED_BEFORE_REQUEST";
else if (/CREATE OUTCOME UNKNOWN/i.test(message)) outcome = "OUTCOME_UNKNOWN";
else if (/BOT CREATED\s*\(/i.test(message)) outcome = "CONFIRMED_CREATED";
else if (/CREATE FAILED|Pionex rejected|checkParams failed|BOT_INVALID_ARGUMENT/i.test(message) ||
         response?.result === false) outcome = "CONFIRMED_REJECTED";
else if (/Could not verify|skip|blocked|nothing to restart|already running|not profitable|safety gate/i.test(message)) outcome = "BLOCKED_BEFORE_REQUEST";
else if (/HV_GATE=BLOCK/.test(hvFile.text)) outcome = "BLOCKED_BEFORE_REQUEST";
else if (payload) outcome = "RUN_COMPLETED_OR_BLOCKED";
else if (!runFile.present && hvFile.present && hvFile.text.trim()) outcome = "BLOCKED_BEFORE_REQUEST";

const requestStage = payload?.createResult ? "create_submission_or_acknowledgement" :
  payload?.checkResult ? "futures_grid_check_params" :
  /Already running|running bot/i.test(message) ? "running_bot_guard" :
  hvFile.text.trim() ? "HV_gate_or_pre_create" : "pre_create_or_unknown";

const diagnostic = {
  schemaVersion: 2,
  capturedAt: now,
  accountLabel: sanitize(process.env.ACCOUNT_LABEL || "unknown", 40),
  outcome,
  requestStage,
  topLevelMessage: sanitize(message, 500) || null,
  preRequestGate: {
    accountEnabled: process.env.ACCOUNT_ENABLED === "true",
    credentialsConfigured: process.env.ACCOUNT_CONFIGURED === "true",
    hvGateAllowed: process.env.HV_ALLOWED === "true"
  },
  exchange: {
    responseCaptured,
    result: typeof response?.result === "boolean" ? response.result : null,
    apiErrorCode: apiCode,
    httpStatus,
    apiMessage: apiMessage || null,
    transportError: transportError || null,
    responseKind: response ? (response.result === false ? "api_rejection" :
      response.result === true ? "api_success" : "response_or_transport_error") : null
  },
  hvGate: {
    outputPresent: hvFile.present,
    readError: hvFile.error,
    httpStatus: hvHttpMatch ? Number(hvHttpMatch[1]) : null,
    apiErrorCode: hvCodeMatch ? hvCodeMatch[1] : null,
    apiMessage: hvMessageMatch ? sanitize(hvMessageMatch[1], 500) : null,
    signals: hvSignals
  },
  source: {
    runnerOutputPresent: runFile.present,
    runnerReadError: runFile.error,
    structuredPayloadParsed: !!payload
  },
  note: outcome === "OUTCOME_UNKNOWN"
    ? "The create request may have reached Pionex. No automatic retry was made; inspect running and recent finished orders before retrying."
    : outcome === "DIAGNOSTICS_UNAVAILABLE"
      ? "No reliable structured result was recovered; this is not evidence of an exchange rejection."
      : null
};

mkdirSync(outDir, { recursive: true });
writeFileSync(outDir + "/account-diagnostic.json", JSON.stringify(diagnostic, null, 2) + "\n");
writeFileSync(outDir + "/account-diagnostic-summary.txt",
  "Outcome: " + outcome + "\n" +
  "Request stage: " + requestStage + "\n" +
  "Runner payload parsed: " + (payload ? "yes" : "no") + "\n" +
  "Exchange response captured: " + (responseCaptured ? "yes" : "no") + "\n" +
  "HTTP status: " + (httpStatus ?? "unavailable") + "\n" +
  "API error code: " + (apiCode || "unavailable") + "\n" +
  "API message: " + (apiMessage || "unavailable") + "\n" +
  "Transport error: " + (transportError || "unavailable") + "\n" +
  "HV HTTP status: " + (hvHttpMatch ? hvHttpMatch[1] : "unavailable") + "\n" +
  "HV API error code: " + (hvCodeMatch ? hvCodeMatch[1] : "unavailable") + "\n" +
  "HV API message: " + (hvMessageMatch ? sanitize(hvMessageMatch[1], 500) : "unavailable") + "\n" +
  (hvSignals.length ? "HV gate signals:\n" + hvSignals.join("\n") + "\n" : "") +
  (diagnostic.note ? "Note: " + diagnostic.note + "\n" : ""));
console.log("Diagnostic outcome: " + outcome);
console.log("Request stage: " + requestStage);
console.log("Exchange response captured: " + responseCaptured);

if (process.argv.includes("--self-test")) {
  const sample = 'runAt=x\n' + JSON.stringify({
    message: "CREATE FAILED: BOT_INVALID_ARGUMENT",
    createResult: { result: false, code: "BOT_INVALID_ARGUMENT", status: 400,
      message: "quote_investment not match spending precision: max 5 decimal places; BTC_USDT amount 0.123456" }
  });
  const parsed = extractPayload(sample);
  const selected = findResponse(parsed);
  const status = Number(selected?.status);
  if (!parsed || selected?.code !== "BOT_INVALID_ARGUMENT" ||
      sanitize(selected.message).includes("0.123456") ||
      !sanitize(selected.message).includes("max 5 decimal places") ||
      status !== 400) throw new Error("structured exchange diagnostic self-test failed");
  const hv = "HV_GATE=BLOCK reason=error message=Operation is forbidden, this coin is no longer available for U.S. IP";
  if (!sanitize(hv).includes("no longer available for U.S. IP")) throw new Error("HV feedback sanitization self-test failed");
  console.log("detailed sanitized diagnostic self-test ok");
}
