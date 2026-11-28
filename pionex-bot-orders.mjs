// Shared, fail-closed Pionex bot-order listing for the HV gate and restarter.
// Upstream GET /api/v1/bot/orders uses status=running or status=canceled
// (canceled means closed/cancelled orders), and paginates with pageToken.

export const BOT_ORDER_STATUS = Object.freeze({
  RUNNING: "running",
  CLOSED: "canceled",
});

const ORDER_LIST_PATH = "/api/v1/bot/orders";
const FUTURES_GRID = "futures_grid";
const MAX_ORDER_PAGES = 100;

export function buildBotOrderQuery(status, pageToken = null) {
  if (!Object.values(BOT_ORDER_STATUS).includes(status)) {
    throw new Error("Unsupported Pionex bot-order status: " + status);
  }
  const params = new URLSearchParams();
  params.set("status", status);
  params.set("buOrderTypes", FUTURES_GRID);
  if (pageToken != null && pageToken !== "") params.set("pageToken", pageToken);
  return params.toString();
}

export function parseBotOrderPage(response) {
  if (response?.result === false) {
    const code = response?.code ? String(response.code) : "unknown_code";
    const message = response?.message ? String(response.message) : "no message";
    throw new Error("Pionex bot-order API rejected request: " + code + " — " + message);
  }

  const data = response?.data && typeof response.data === "object" && !Array.isArray(response.data)
    ? response.data
    : response;
  const results = Array.isArray(data?.results)
    ? data.results
    : Array.isArray(response?.results)
      ? response.results
      : null;

  if (!results) {
    const keys = data && typeof data === "object" ? Object.keys(data).sort().join(",") : "none";
    throw new Error("Unexpected Pionex bot-order response: results array missing (data keys: " + keys + ")");
  }

  const token = data?.nextPageToken ?? response?.nextPageToken ?? null;
  if (token != null && typeof token !== "string") {
    throw new Error("Unexpected Pionex bot-order response: nextPageToken is not a string");
  }
  return { results, nextPageToken: token || null };
}

export async function fetchBotOrders(status, requestFn) {
  if (!Object.values(BOT_ORDER_STATUS).includes(status)) {
    throw new Error("Unsupported Pionex bot-order status: " + status);
  }
  if (typeof requestFn !== "function") throw new Error("fetchBotOrders requires a request function");

  const orders = [];
  const seenTokens = new Set();
  let pageToken = null;

  for (let page = 1; page <= MAX_ORDER_PAGES; page++) {
    const query = buildBotOrderQuery(status, pageToken);
    const response = await requestFn("GET", ORDER_LIST_PATH, query, "", true);
    const parsed = parseBotOrderPage(response);

    for (const order of parsed.results) {
      if (!order || typeof order !== "object" || Array.isArray(order)) {
        throw new Error("Malformed Pionex bot-order entry on page " + page);
      }
      const type = order.buOrderType;
      if (type == null || String(type).toLowerCase() === FUTURES_GRID) orders.push(order);
    }

    if (!parsed.nextPageToken) return { orders, pages: page };
    if (parsed.nextPageToken === pageToken || seenTokens.has(parsed.nextPageToken)) {
      throw new Error("Pionex bot-order pagination repeated a pageToken; refusing an incomplete list");
    }
    seenTokens.add(parsed.nextPageToken);
    pageToken = parsed.nextPageToken;
  }

  throw new Error("Pionex bot-order list exceeded " + MAX_ORDER_PAGES + " pages; refusing an incomplete list");
}
