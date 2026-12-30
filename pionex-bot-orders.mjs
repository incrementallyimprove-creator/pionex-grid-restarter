// Shared, fail-closed Pionex bot-order listing for the HV gate and restarter.
// Pionex documents status=running or status=finished for GET /api/v1/bot/orders.
// The response is paginated with pageToken / nextPageToken.

export const BOT_ORDER_STATUS = Object.freeze({
  RUNNING: "running",
  FINISHED: "finished",
});

const ORDER_LIST_PATH = "/api/v1/bot/orders";
const FUTURES_GRID = "futures_grid";
const MAX_ORDER_PAGES = 100;
const NESTED_RESULT_KEYS = ["items", "orders", "list", "data", "results"];

export function buildBotOrderQuery(status, pageToken = null) {
  if (!Object.values(BOT_ORDER_STATUS).includes(status)) {
    throw new Error("Unsupported Pionex bot-order status: " + status);
  }
  const params = new URLSearchParams();
  params.set("status", status);
  // Do not send buOrderTypes server-side: Pionex returned results:null for that
  // filtered request. Retrieve the status list, then enforce futures_grid locally.
  if (pageToken != null && pageToken !== "") params.set("pageToken", pageToken);
  return params.toString();
}

function normalizeResults(raw) {
  if (Array.isArray(raw)) return raw;

  // Accept JSON-encoded arrays if an intermediary serializes the payload twice.
  if (typeof raw === "string") {
    try {
      const decoded = JSON.parse(raw);
      if (Array.isArray(decoded)) return decoded;
    } catch {}
    return null;
  }

  if (!raw || typeof raw !== "object") return null;

  // Some API adapters wrap a list inside a named collection field.
  const nestedArrays = NESTED_RESULT_KEYS.map((key) => raw[key]).filter(Array.isArray);
  if (nestedArrays.length === 1) return nestedArrays[0];
  if (nestedArrays.length > 1) throw new Error("Ambiguous Pionex results object contains multiple nested arrays");

  const entries = Object.entries(raw);
  // Pionex's documented empty-list representation is result:true + results:null.
  // An empty object is not a documented empty list and must not hide an
  // unexpected/malformed response as "no running bots".
  if (entries.length === 0) return null;

  // Accept object-encoded arrays only when keys are numeric and contiguous.
  const numericArray = entries.every(([key], index) => {
    const digitsOnly = key.length > 0 && key.split("").every((ch) => ch >= "0" && ch <= "9");
    return digitsOnly && Number(key) === index;
  });
  if (numericArray) return entries.map((entry) => entry[1]);

  // Also accept a map keyed by order ID, but only when every value clearly looks like an order.
  if (entries.every((entry) => {
    const value = entry[1];
    return value && typeof value === "object" && !Array.isArray(value) && value.buOrderId != null;
  })) return entries.map((entry) => entry[1]);

  return null;
}

function shapeOf(raw) {
  if (Array.isArray(raw)) return { type: "array", length: raw.length };
  if (raw === null) return { type: "null" };
  if (typeof raw === "string") {
    return { type: "string", length: raw.length, startsWithJsonArray: raw.trimStart().startsWith("[") };
  }
  if (typeof raw !== "object") return { type: typeof raw };
  const entries = Object.entries(raw);
  const sample = entries.length ? entries[0][1] : null;
  return {
    type: "object",
    keyCount: entries.length,
    allNumericKeys: entries.length > 0 && entries.every((entry) => entry[0].split("").every((ch) => ch >= "0" && ch <= "9")),
    firstValueType: sample === null ? "null" : Array.isArray(sample) ? "array" : typeof sample,
    firstValueKeys: sample && typeof sample === "object" && !Array.isArray(sample) ? Object.keys(sample).sort().slice(0, 12) : [],
    nestedArrayFields: NESTED_RESULT_KEYS.filter((key) => Array.isArray(raw[key])),
  };
}

export function parseBotOrderPage(response) {
  if (response?.result === false) {
    const code = response?.code ? String(response.code) : "unknown_code";
    const message = response?.message ? String(response.message) : "no message";
    throw new Error("Pionex bot-order API rejected request: " + code + " — " + message);
  }
  if (response?.result !== true) {
    throw new Error("Pionex bot-order API response is missing explicit result:true");
  }

  const data = response?.data && typeof response.data === "object" && !Array.isArray(response.data)
    ? response.data
    : response;
  const rawResults = data?.results !== undefined ? data.results : response?.results;
  // Pionex returns result:true + results:null for a successful empty status list.
  // This is distinct from a missing results field or an API-level failure.
  const results = rawResults === null && response?.result === true
    ? []
    : normalizeResults(rawResults);

  if (!results) {
    throw new Error("Unexpected Pionex bot-order results shape: " + JSON.stringify(shapeOf(rawResults)));
  }

  const token = data?.nextPageToken ?? response?.nextPageToken ?? null;
  if (token != null && typeof token !== "string") {
    throw new Error("Unexpected Pionex bot-order response: nextPageToken is not a string");
  }
  return { results, nextPageToken: token || null };
}

function ordersNewestFirst(orders, status) {
  if (!orders.length) return null;
  // Finished orders are ordered by closeTime; running orders by createTime.
  // Never substitute one timestamp for the other.
  const timeField = status === BOT_ORDER_STATUS.FINISHED ? "closeTime" : "createTime";
  const times = orders.map((order) => Number(order?.[timeField]));
  if (times.some((time) => !Number.isFinite(time) || time <= 0)) return null;
  if (times.length < 2) return true;
  return times.every((time, index) => index === 0 || times[index - 1] >= time);
}

export async function fetchBotOrders(status, requestFn, options = {}) {
  if (!Object.values(BOT_ORDER_STATUS).includes(status)) {
    throw new Error("Unsupported Pionex bot-order status: " + status);
  }
  if (typeof requestFn !== "function") throw new Error("fetchBotOrders requires a request function");

  // Default to the newest page for lightweight guards. Callers that need a
  // complete running-order inventory explicitly request more pages.
  const requestedPages = Number.isInteger(options.maxPages) ? options.maxPages : 1;
  const maxPages = Math.max(1, Math.min(MAX_ORDER_PAGES, requestedPages));
  const orders = [];
  const seenTokens = new Set();
  let pageToken = null;

  for (let page = 1; page <= maxPages; page++) {
    const query = buildBotOrderQuery(status, pageToken);
    const response = await requestFn("GET", ORDER_LIST_PATH, query, "", true);
    let parsed;
    try {
      parsed = parseBotOrderPage(response);
    } catch (error) {
      throw new Error("Pionex bot-order lookup failed for status=" + status + " page=" + page + ": " + (error?.message || error));
    }

    for (const order of parsed.results) {
      if (!order || typeof order !== "object" || Array.isArray(order)) {
        throw new Error("Malformed Pionex bot-order entry on page " + page);
      }
      const type = order.buOrderType;
      if (type == null || String(type).trim() === "") {
        throw new Error("Pionex bot-order entry has no buOrderType; refusing to guess that it is a futures-grid bot");
      }
      if (String(type).trim().toLowerCase() === FUTURES_GRID) orders.push(order);
    }

    if (!parsed.nextPageToken) {
      return { orders, pages: page, hasMore: false, newestFirst: ordersNewestFirst(orders, status) };
    }
    if (parsed.nextPageToken === pageToken || seenTokens.has(parsed.nextPageToken)) {
      throw new Error("Pionex bot-order pagination repeated a pageToken; refusing an incomplete list");
    }
    seenTokens.add(parsed.nextPageToken);
    pageToken = parsed.nextPageToken;
    if (page === maxPages) {
      return { orders, pages: page, hasMore: true, newestFirst: ordersNewestFirst(orders, status) };
    }
  }

  return { orders, pages: maxPages, hasMore: false, newestFirst: ordersNewestFirst(orders, status) };
}
