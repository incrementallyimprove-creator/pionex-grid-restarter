import { createHmac } from "node:crypto";
import { BOT_ORDER_STATUS, fetchBotOrders } from "./pionex-bot-orders.mjs";
import { pionexFetch } from "./pionex-account-enabled.mjs";

const label = process.env.ACCOUNT_LABEL || "Account";
const enabled = process.env.PIONEX_ACCOUNT_ENABLED === "1";
const key = process.env.PIONEX_API_KEY;
const secret = process.env.PIONEX_API_SECRET;

if (!enabled) {
  console.log(JSON.stringify({ account: label, status: "skipped", reason: "account_enable_secret_not_exactly_1" }));
  process.exit(0);
}
if (!key || !secret) {
  console.log(JSON.stringify({ account: label, status: "skipped", reason: "incomplete_api_credential_pair" }));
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
  await waitGap();
  const { queryString, signature } = sign(method, path, query, body);
  const response = await pionexFetch("https://api.pionex.com" + path + queryString, {
    method,
    headers: {
      "PIONEX-KEY": key,
      "PIONEX-SIGNATURE": signature,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body || undefined,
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
const signedGet = (path, query = "") => request("GET", path, query);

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
function configured(value, type) {
  return value != null && String(value).trim() !== "" &&
    type != null && String(type).trim() !== "";
}

async function main() {
  const running = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, (method, path, query, body) => request(method, path, query, body), { maxPages: 100 });
  const finished = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, (method, path, query, body) => request(method, path, query, body), { maxPages: 3 });
  if (running.hasMore) throw new Error("Running-order pagination incomplete; refusing a complete-inventory claim");
  if (finished.hasMore && finished.newestFirst !== true) {
    throw new Error("Finished-order ordering not verified; refusing a recent-history claim");
  }

  const targets = [
    ...running.orders.map(order => ({ order, status: "running" })),
    ...finished.orders.slice(0, 10).map(order => ({ order, status: "finished_recent" }))
  ];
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
      requested: 0,
      successful: 0,
      takeProfitConfigured: 0,
      stopLossConfigured: 0,
      bothStopsConfigured: 0,
      missingOrderDetails: 0
    }
  };

  for (const target of targets) {
    const id = target.order?.buOrderId;
    if (!id) throw new Error("An order entry had no ID; refusing to count it as inspected");
    const detail = await signedGet(
      "/api/v1/bot/orders/futuresGrid/order",
      "buOrderId=" + encodeURIComponent(id)
    );
    const data = detailData(detail);
    aggregate.detailChecks.requested += 1;
    if (!Object.keys(data).length) {
      aggregate.detailChecks.missingOrderDetails += 1;
      continue;
    }
    aggregate.detailChecks.successful += 1;
    const tp = configured(data.profitStop, data.profitStopType);
    const sl = configured(data.lossStop, data.lossStopType);
    if (tp) aggregate.detailChecks.takeProfitConfigured += 1;
    if (sl) aggregate.detailChecks.stopLossConfigured += 1;
    if (tp && sl) aggregate.detailChecks.bothStopsConfigured += 1;
  }
  console.log(JSON.stringify(aggregate, null, 2));
}
main().catch(error => {
  // Deliberately omit response bodies, signatures, request URLs and account data.
  console.error(JSON.stringify({
    account: label,
    status: "error",
    httpStatus: error.httpStatus || null,
    apiCode: error.apiCode || null,
    apiMessage: error.apiMessage || null,
    reason: error.httpStatus ? "pionex_read_only_request_rejected" : "diagnostic_failed"
  }));
  process.exit(1);
});
