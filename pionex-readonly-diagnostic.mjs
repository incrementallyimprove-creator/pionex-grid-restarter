import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { BOT_ORDER_STATUS, fetchBotOrders } from "./pionex-bot-orders.mjs";
import { pionexFetch } from "./pionex-account-enabled.mjs";

const label = process.env.ACCOUNT_LABEL || "Account";
const outputFile = process.env.ACCOUNT_FILE || "pionex-diagnostic.json";
const enabled = process.env.PIONEX_ACCOUNT_ENABLED === "1";
const key = process.env.PIONEX_API_KEY;
const secret = process.env.PIONEX_API_SECRET;

if (!enabled || !key || !secret) {
  const result = {
    account: label,
    status: "skipped",
    reason: !enabled ? "account_enable_secret_not_exactly_1" : "incomplete_api_credential_pair"
  };
  writeFileSync(outputFile, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ account: label, status: "skipped", reason: result.reason }));
  process.exit(0);
}

const GAP_MS = 250;
const TIMEOUT_MS = 15000;
let lastCallAt = 0;
async function waitGap() {
  const wait = GAP_MS - (Date.now() - lastCallAt);
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  lastCallAt = Date.now();
}
function sign(method, path, query = "", body = "") {
  const params = new URLSearchParams(query);
  params.set("timestamp", Date.now().toString());
  const sorted = [...params.entries()].sort((a,b) => a[0].localeCompare(b[0]));
  const queryString = "?" + new URLSearchParams(sorted).toString();
  const signature = createHmac("sha256", secret)
    .update(method + path + queryString + body).digest("hex");
  return { queryString, signature };
}
async function request(method, path, query = "", body = "") {
  if (method !== "GET") throw new Error("Read-only diagnostic blocks non-GET requests");
  await waitGap();
  const { queryString, signature } = sign(method, path, query, body);
  const response = await pionexFetch("https://api.pionex.com" + path + queryString, {
    method,
    headers: {
      "PIONEX-KEY": key,
      "PIONEX-SIGNATURE": signature,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const raw = await response.text();
  let payload;
  try { payload = JSON.parse(raw); } catch { payload = { message: "non_json_response" }; }
  if (!response.ok || payload?.result === false) {
    const err = new Error("Pionex read-only API request failed");
    err.httpStatus = response.status;
    err.apiCode = String(payload?.code || "unknown");
    err.apiMessage = String(payload?.message || "no_message").slice(0, 240);
    throw err;
  }
  return payload;
}
function detailData(response) {
  const candidates = [
    response?.data?.buOrderData,
    response?.data?.data?.buOrderData,
    response?.buOrderData,
    response?.data?.data,
    response?.data
  ];
  return candidates.find(x => x && typeof x === "object" &&
    ("buOrderId" in x || "top" in x || "bottom" in x || "profitStop" in x || "lossStop" in x)) || {};
}
const ORDER_FIELDS = [
  "buOrderId", "buOrderType", "status", "base", "quote", "createTime",
  "closeTime", "profit", "roi", "investCoin", "cateType", "note"
];
const CONFIG_FIELDS = [
  "top", "bottom", "row", "gridType", "trend", "leverage",
  "quoteInvestment", "investment", "extraMargin", "investmentFrom",
  "investCoin", "cateType", "profitStop", "profitStopType",
  "profitStopLimitPrice", "lossStop", "lossStopType",
  "lossStopLimitPrice", "base", "quote", "symbol", "currentPrice",
  "createTime", "closeTime", "status", "buOrderId"
];
function pick(source, fields) {
  const out = {};
  if (!source || typeof source !== "object") return out;
  for (const field of fields) {
    if (source[field] !== undefined) out[field] = source[field];
  }
  return out;
}
function configured(value, type) {
  return value != null && String(value).trim() !== "" &&
    type != null && String(type).trim() !== "";
}

async function main() {
  const requestFn = (method, path, query, body) => request(method, path, query, body);
  const running = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, requestFn, { maxPages: 100 });
  const finished = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, requestFn, { maxPages: 3 });
  if (running.hasMore) throw new Error("Running-order pagination incomplete");
  if (finished.hasMore && finished.newestFirst !== true) {
    throw new Error("Finished-order ordering not verified");
  }

  const targets = [
    ...running.orders.map(order => ({ order, status: "running" })),
    ...finished.orders.slice(0, 10).map(order => ({ order, status: "finished_recent" }))
  ];
  const records = [];
  const aggregate = {
    account: label,
    status: "completed",
    inventory: {
      runningFuturesGridBots: running.orders.length,
      runningPages: running.pages,
      finishedFuturesGridBotsScanned: finished.orders.length,
      finishedPages: finished.pages,
      finishedHistoryMayBeIncomplete: finished.hasMore
    },
    detailChecks: {
      requested: 0, successful: 0, takeProfitConfigured: 0,
      stopLossConfigured: 0, bothStopsConfigured: 0, missingOrderDetails: 0
    }
  };

  for (const target of targets) {
    const id = target.order?.buOrderId;
    if (!id) throw new Error("An order entry had no ID");
    const detail = await request(
      "GET",
      "/api/v1/bot/orders/futuresGrid/order",
      "buOrderId=" + encodeURIComponent(id)
    );
    const data = detailData(detail);
    aggregate.detailChecks.requested += 1;
    const tp = data.profitStop != null && String(data.profitStop).trim() !== "" &&
      data.profitStopType != null && String(data.profitStopType).trim() !== "";
    const sl = data.lossStop != null && String(data.lossStop).trim() !== "" &&
      data.lossStopType != null && String(data.lossStopType).trim() !== "";
    if (!Object.keys(data).length) aggregate.detailChecks.missingOrderDetails += 1;
    else {
      aggregate.detailChecks.successful += 1;
      if (tp) aggregate.detailChecks.takeProfitConfigured += 1;
      if (sl) aggregate.detailChecks.stopLossConfigured += 1;
      if (tp && sl) aggregate.detailChecks.bothStopsConfigured += 1;
    }
    records.push({
      observedStatus: target.status,
      order: pick(target.order, ORDER_FIELDS),
      configuration: pick(data, CONFIG_FIELDS),
      detailFound: Object.keys(data).length > 0
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    scope: "Pionex Futures Grid running orders plus up to 10 most recent finished orders",
    readOnly: true,
    summary: aggregate,
    bots: records
  };
  writeFileSync(outputFile, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(aggregate, null, 2));
}
main().catch(error => {
  const result = {
    account: label,
    status: "error",
    httpStatus: error.httpStatus || null,
    apiCode: error.apiCode || null,
    apiMessage: error.apiMessage || null,
    reason: error.httpStatus ? "pionex_read_only_request_rejected" : "diagnostic_failed"
  };
  writeFileSync(outputFile, JSON.stringify(result, null, 2), { mode: 0o600 });
  console.error(JSON.stringify(result));
  process.exit(1);
});
