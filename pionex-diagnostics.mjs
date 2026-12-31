import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const input = process.argv[2] || "run-result.txt";
const outDir = process.argv[3] || "diagnostics";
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

function sanitize(value) {
  let s = String(value ?? "").replace(/[\r\n\t]+/g, " ").trim();
  const precision = [];
  s = s.replace(/\bmax\s+\d+\s+decimal\s+places?\b/gi, m => {
    const k = "__P" + precision.length + "__"; precision.push(m); return k;
  });
  s = s.replace(/(?:api[_ -]?(?:key|secret)|authorization|bearer|access[_ -]?token)\s*[:=]\s*[^\s,;]+/gi, "[credential redacted]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[token-like value redacted]")
  s = s.replace(/https?:\/\/\S+/gi, "[URL redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redacted]")
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "[ID redacted]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[IP redacted]")
    .replace(/\b[A-Z0-9]{2,}(?:[_/-][A-Z0-9]{2,})+\b/g, "[trading pair redacted]")
    .replace(/\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, "[number redacted]")
    .replace(/[\x60<>]/g, "");
  s = s.replace(/__P(\d+)__/g, (_, i) => precision[Number(i)] || "");
  return s.replace(/\s{2,}/g, " ").slice(0, 300);
}

let source = "", sourcePresent = false, payload = null, readError = "";
try { source = readFileSync(input, "utf8"); sourcePresent = true; }
catch (e) { readError = e?.code || "READ_FAILED"; }

payload = sourcePresent ? extractPayload(source) : null;
const message = String(payload?.message || "");
const create = payload?.createResult;
const check = payload?.checkResult;
const response = create && typeof create === "object" ? create :
  check && typeof check === "object" ? check :
  payload?.error && typeof payload.error === "object" ? payload.error : null;

let outcome = "DIAGNOSTICS_UNAVAILABLE";
const gateBlocked = process.env.ACCOUNT_ENABLED !== "true" ||
  process.env.ACCOUNT_CONFIGURED !== "true" || process.env.HV_ALLOWED !== "true";
if (!sourcePresent && gateBlocked) outcome = "BLOCKED_BEFORE_REQUEST";
else if (!sourcePresent) outcome = "DIAGNOSTICS_UNAVAILABLE";
else if (/CREATE OUTCOME UNKNOWN/i.test(message)) outcome = "OUTCOME_UNKNOWN";
else if (/BOT CREATED\s*\(/i.test(message)) outcome = "CONFIRMED_CREATED";
else if (/CREATE FAILED|Pionex rejected|checkParams failed|BOT_INVALID_ARGUMENT/i.test(message) ||
         response?.result === false) outcome = "CONFIRMED_REJECTED";
else if (/Could not verify|skip|blocked|nothing to restart|already running|not profitable|safety gate/i.test(message)) outcome = "BLOCKED_BEFORE_REQUEST";
else if (!payload) outcome = "DIAGNOSTICS_UNAVAILABLE";

const responseCaptured = !!(response && (response.message || response.code || response.result !== undefined));
const fallbackLine = !payload && sourcePresent
  ? source.split(/\r?\n/).reverse().find(line => /error|timeout|ECONN|HTTP|Pionex|failed|exception/i.test(line)) || ""
  : "";
const feedback = responseCaptured
  ? [sanitize(response.code), sanitize(response.message)].filter(Boolean).join(" — ")
  : sanitize(fallbackLine);
const errorObject = payload?.error && typeof payload.error === "object" ? payload.error : {};
const diagnostic = {
  schemaVersion: 1,
  capturedAt: now,
  sourceFilePresent: sourcePresent,
  sourceReadError: readError || null,
  preRequestGate: {
    accountEnabled: process.env.ACCOUNT_ENABLED === "true",
    credentialsConfigured: process.env.ACCOUNT_CONFIGURED === "true",
    hvGateAllowed: process.env.HV_ALLOWED === "true"
  },
  structuredPayloadParsed: !!payload,
  exchangeResponseCaptured: responseCaptured,
  httpStatus: Number.isInteger(response?.status) ? response.status : null,
  errorType: sanitize(response?.name || errorObject?.name || payload?.errorType) || null,
  requestStage: /CREATE OUTCOME UNKNOWN/i.test(message) ? "create_response_uncertain" :
    /create/i.test(message) ? "create_or_validation" : "pre_create_or_unknown",
  outcome,
  feedback: feedback || null,
  note: outcome === "DIAGNOSTICS_UNAVAILABLE"
    ? "No reliable structured outcome could be recovered; do not infer an exchange rejection."
    : outcome === "OUTCOME_UNKNOWN"
      ? "The create request may have reached the exchange; reconcile orders before any retry."
      : null
};

mkdirSync(outDir, { recursive: true });
writeFileSync(outDir + "/account-diagnostic.json", JSON.stringify(diagnostic, null, 2) + "\n");
writeFileSync(outDir + "/account-diagnostic-summary.txt",
  "Outcome: " + outcome + "\n" +
  "Structured payload parsed: " + (payload ? "yes" : "no") + "\n" +
  "Exchange response captured: " + (responseCaptured ? "yes" : "no") + "\n" +
  "Sanitized feedback: " + (feedback || "unavailable") + "\n" +
  (diagnostic.note ? "Note: " + diagnostic.note + "\n" : ""));
console.log("Diagnostic outcome: " + outcome);
console.log("Structured payload parsed: " + (payload ? "yes" : "no"));
console.log("Exchange response captured: " + (responseCaptured ? "yes" : "no"));

if (process.argv.includes("--self-test")) {
  const cases = [
    ['runAt=x\n' + JSON.stringify({message:"BOT CREATED (1 same-parameter Futures Grid clones; all persisted settings verified)"}), "CONFIRMED_CREATED"],
    ['runAt=x\n' + JSON.stringify({message:"CREATE OUTCOME UNKNOWN",createResult:{message:"timeout"}}), "OUTCOME_UNKNOWN"],
    ['runAt=x\n' + JSON.stringify({message:"CREATE FAILED: BOT_INVALID_ARGUMENT",createResult:{result:false,message:"invalid amount"}}), "CONFIRMED_REJECTED"],
    ['runAt=x\n' + JSON.stringify({message:"Already running"}), "BLOCKED_BEFORE_REQUEST"],
    ['runAt=x\n{malformed', "DIAGNOSTICS_UNAVAILABLE"]
  ];
  for (const [sample, expected] of cases) {
    const p = extractPayload(sample);
    const m = String(p?.message || "");
    let actual = !p ? "DIAGNOSTICS_UNAVAILABLE" :
      /CREATE OUTCOME UNKNOWN/i.test(m) ? "OUTCOME_UNKNOWN" :
      /BOT CREATED\s*\(/i.test(m) ? "CONFIRMED_CREATED" :
      /CREATE FAILED|Pionex rejected|checkParams failed|BOT_INVALID_ARGUMENT/i.test(m) ? "CONFIRMED_REJECTED" :
      /skip|blocked|nothing to restart|already running|not profitable|safety gate/i.test(m) ? "BLOCKED_BEFORE_REQUEST" : "DIAGNOSTICS_UNAVAILABLE";
    if (actual !== expected) throw new Error("diagnostic self-test failed: " + expected + " != " + actual);
  }
  if (sanitize("BTC_USDT amount 0.12345 at 10.0.0.1") .includes("BTC_USDT") ||
      sanitize("BTC_USDT amount 0.12345 at 10.0.0.1").includes("0.12345")) throw new Error("redaction self-test failed");
  console.log("durable diagnostic self-test ok");
}
