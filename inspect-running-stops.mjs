import { createHmac } from "node:crypto";
import { BOT_ORDER_STATUS, fetchBotOrders } from "./pionex-bot-orders.mjs";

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
  const response = await fetch("https://api.pionex.com" + path + queryString, {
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

for (const listedOrder of running.orders) {
  if (!listedOrder?.buOrderId) {
    throw new Error("Running order had no buOrderId; refusing incomplete stop audit");
  }
  const response = await signedGet(
    "/api/v1/bot/orders/futuresGrid/order",
    "buOrderId=" + encodeURIComponent(listedOrder.buOrderId),
  );
  const data = extractBuOrderData(response);
  const summary = {
    buOrderId: listedOrder.buOrderId,
    pair: String(listedOrder.base || "") + "_" + String(listedOrder.quote || ""),
    listedStatus: listedOrder.status || null,
    detailStatus: data.status || response?.data?.status || response?.status || null,
    lossStopTypePresent: Object.prototype.hasOwnProperty.call(data, "lossStopType"),
    lossStopType: data.lossStopType ?? null,
    lossStop: data.lossStop ?? null,
    profitStopTypePresent: Object.prototype.hasOwnProperty.call(data, "profitStopType"),
    profitStopType: data.profitStopType ?? null,
    profitStop: data.profitStop ?? null,
    lossStopDelay: data.lossStopDelay ?? null,
    profitStopDelay: data.profitStopDelay ?? null,
    stopLossEnabled: data.stopLossEnabled ?? null,
    stopProfitEnabled: data.stopProfitEnabled ?? null,
  };
  console.log(JSON.stringify({ persistedStopConfiguration: summary }, null, 2));
}
