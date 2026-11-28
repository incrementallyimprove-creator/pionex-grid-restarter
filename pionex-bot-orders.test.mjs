import assert from "node:assert/strict";
import {
  BOT_ORDER_STATUS,
  buildBotOrderQuery,
  fetchBotOrders,
  parseBotOrderPage,
} from "./pionex-bot-orders.mjs";

assert.equal(BOT_ORDER_STATUS.RUNNING, "running");
assert.equal(BOT_ORDER_STATUS.CLOSED, "canceled");

const encodedQuery = new URLSearchParams(buildBotOrderQuery("canceled", "cursor/a+b c"));
assert.equal(encodedQuery.get("status"), "canceled");
assert.equal(encodedQuery.get("buOrderTypes"), "futures_grid");
assert.equal(encodedQuery.get("pageToken"), "cursor/a+b c");

const wrapped = parseBotOrderPage({
  result: true,
  data: { results: [{ buOrderId: "wrapped" }], nextPageToken: "next" },
});
assert.equal(wrapped.results[0].buOrderId, "wrapped");
assert.equal(wrapped.nextPageToken, "next");

const flat = parseBotOrderPage({
  result: true,
  results: [{ buOrderId: "flat" }],
  nextPageToken: null,
});
assert.equal(flat.results[0].buOrderId, "flat");
assert.equal(flat.nextPageToken, null);

const calls = [];
const pages = [
  {
    result: true,
    data: {
      results: [
        { buOrderId: "fg-1", buOrderType: "futures_grid" },
        { buOrderId: "spot-ignored", buOrderType: "spot_grid" },
      ],
      nextPageToken: "cursor/2+abc",
    },
  },
  {
    result: true,
    data: {
      results: [
        { buOrderId: "fg-2", buOrderType: "FUTURES_GRID" },
        { buOrderId: "fg-3" },
      ],
      nextPageToken: null,
    },
  },
];
const listed = await fetchBotOrders(BOT_ORDER_STATUS.CLOSED, async (method, path, query, body, signed) => {
  calls.push({ method, path, query, body, signed });
  return pages.shift();
});
assert.equal(listed.pages, 2);
assert.deepEqual(listed.orders.map((x) => x.buOrderId), ["fg-1", "fg-2", "fg-3"]);
assert.equal(calls.length, 2);
assert.equal(calls[0].method, "GET");
assert.equal(calls[0].path, "/api/v1/bot/orders");
assert.equal(calls[0].body, "");
assert.equal(calls[0].signed, true);
const firstQuery = new URLSearchParams(calls[0].query);
const secondQuery = new URLSearchParams(calls[1].query);
assert.equal(firstQuery.get("status"), "canceled");
assert.equal(firstQuery.get("buOrderTypes"), "futures_grid");
assert.equal(firstQuery.get("pageToken"), null);
assert.equal(secondQuery.get("pageToken"), "cursor/2+abc");

const empty = await fetchBotOrders(BOT_ORDER_STATUS.CLOSED, async () => ({
  result: true,
  data: { results: [], nextPageToken: null },
}));
assert.deepEqual(empty, { orders: [], pages: 1 });

assert.throws(
  () => parseBotOrderPage({ result: false, code: "AUTH_ERROR", message: "permission denied" }),
  /AUTH_ERROR.*permission denied/,
);
assert.throws(
  () => parseBotOrderPage({ result: true, data: { items: [] } }),
  /results array missing/,
);
assert.throws(
  () => buildBotOrderQuery("finished"),
  /Unsupported Pionex bot-order status/,
);

let repeatCall = 0;
await assert.rejects(
  () => fetchBotOrders(BOT_ORDER_STATUS.CLOSED, async () => {
    repeatCall++;
    return { result: true, data: { results: [], nextPageToken: "same-token" } };
  }),
  /pagination repeated a pageToken/,
);
assert.equal(repeatCall, 2);

console.log("pionex bot-order regression tests ok");
