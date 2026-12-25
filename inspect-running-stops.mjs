import { createHmac } from "node:crypto";
import { BOT_ORDER_STATUS, fetchBotOrders } from "./pionex-bot-orders.mjs";
import { pionexFetch } from "./pionex-account-enabled.mjs";

const API_KEY = process.env.PIONEX_API_KEY;
const API_SECRET = process.env.PIONEX_API_SECRET;
if (!API_KEY || !API_SECRET) {
  console.error("Set PIONEX_API_KEY and PIONEX_API_SECRET");
  process.exit(1);
}

const MIN_GAP_MS = 220;
const API_REQUEST_TIMEOUT_MS = 15_000;
let lastCallAt = 0;

async function waitForGap() {
  const wait = MIN_GAP_MS - (Date.now() - lastCallAt);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastCallAt = Date.now();
}

function signature(method, path, query = "", body = "") {
  const params = new URLSearchParams(query);
  params.set("timestamp", Date.now().toString());
  const sorted = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const queryString = "?" + new URLSearchParams(sorted).toString();
  const digest = createHmac("sha256", API_SECRET)
    .update(method + path + queryString + body)
    .digest("hex");
  return { queryString, digest };
}

async function pionex(method, path, query = "", body = "") {
  await waitForGap();
  const { queryString, digest } = signature(method, path, query, body);
  const response = await pionexFetch("https://api.pionex.com" + path + queryString, {
    method,
    headers: {
      "PIONEX-KEY": API_KEY,
      "PIONEX-SIGNATURE": digest,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body || undefined,
    signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
  });
  const rawText = await response.text();
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    payload = { raw: rawText };
  }
  if (!response.ok || payload?.result === false) {
    throw new Error(
      "Pionex read-only request failed: HTTP " + response.status +
      " " + String(payload?.code || "") + " " + String(payload?.message || rawText)
    );
  }
  return payload;
}

const signedGet = (path, query = "") => pionex("GET", path, query);

function extractBuOrderData(response) {
  const candidates = [
    response?.data?.buOrderData,
    response?.data?.data?.buOrderData,
    response?.buOrderData,
    response?.data?.data,
    response?.data,
  ];
  return candidates.find((candidate) =>
    candidate && typeof candidate === "object" &&
    ("lossStop" in candidate || "lossStopType" in candidate ||
     "profitStop" in candidate || "profitStopType" in candidate)
  ) || {};
}

const running = await fetchBotOrders(
  BOT_ORDER_STATUS.RUNNING,
  (method, path, query, body) => pionex(method, path, query, body),
  { maxPages: 100 },
);

console.log(JSON.stringify({
  audit: "read-only futures-grid stop configuration",
  runningOrders: running.orders.length,
  pages: running.pages,
  hasMore: running.hasMore,
}, null, 2));

if (running.hasMore) {
  throw new Error("Running-order pagination was incomplete; refusing to claim audit coverage");
}

const audit = {
  runningOrders: running.orders.length,
  detailRequests: 0,
  takeProfitConfigured: 0,
  stopLossConfigured: 0,
  bothStopsConfigured: 0,
  incompleteStopConfiguration: 0,
};

for (const listedOrder of running.orders) {
  if (!listedOrder?.buOrderId) {
    throw new Error("Running order had no buOrderId; refusing incomplete stop audit");
  }
  const response = await signedGet(
    "/api/v1/bot/orders/futuresGrid/order",
    "buOrderId=" + encodeURIComponent(listedOrder.buOrderId),
  );
  const data = extractBuOrderData(response);
  audit.detailRequests += 1;

  const takeProfitConfigured =
    data.profitStop != null && String(data.profitStop).trim() !== "" &&
    data.profitStopType != null && String(data.profitStopType).trim() !== "";
  const stopLossConfigured =
    data.lossStop != null && String(data.lossStop).trim() !== "" &&
    data.lossStopType != null && String(data.lossStopType).trim() !== "";

  if (takeProfitConfigured) audit.takeProfitConfigured += 1;
  if (stopLossConfigured) audit.stopLossConfigured += 1;
  if (takeProfitConfigured && stopLossConfigured) audit.bothStopsConfigured += 1;
  if (!takeProfitConfigured || !stopLossConfigured) audit.incompleteStopConfiguration += 1;
}

// Do not write order IDs, symbols, stop values or per-bot strategy details to
// this public repository's Actions logs. Operators can run the read-only script
// locally when they need private, per-order diagnostics.
console.log(JSON.stringify({
  audit: "read-only futures-grid stop configuration audit (aggregate only)",
  ...audit,
}, null, 2));
