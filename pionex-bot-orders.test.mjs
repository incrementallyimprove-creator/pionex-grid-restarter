import assert from "node:assert/strict";
import {
  BOT_ORDER_STATUS,
  buildBotOrderQuery,
  fetchBotOrders,
  parseBotOrderPage,
} from "./pionex-bot-orders.mjs";

assert.equal(BOT_ORDER_STATUS.RUNNING, "running");
assert.equal(BOT_ORDER_STATUS.FINISHED, "finished");

const encodedQuery = new URLSearchParams(buildBotOrderQuery("finished", "cursor/a+b c"));
assert.equal(encodedQuery.get("status"), "finished");
assert.equal(encodedQuery.has("buOrderTypes"), false);
assert.equal(encodedQuery.get("pageToken"), "cursor/a+b c");

const wrapped = parseBotOrderPage({
  result: true,
  data: { results: [{ buOrderId: "wrapped" }], nextPageToken: "next" },
});
assert.equal(wrapped.results[0].buOrderId, "wrapped");
assert.equal(wrapped.nextPageToken, "next");

const flat = parseBotOrderPage({ result: true, results: [{ buOrderId: "flat" }] });
assert.equal(flat.results[0].buOrderId, "flat");

const encodedArray = parseBotOrderPage({
  result: true,
  data: { results: '[{"buOrderId":"encoded"}]' },
});
assert.equal(encodedArray.results[0].buOrderId, "encoded");

const numericObject = parseBotOrderPage({
  result: true,
  data: { results: { "0": { buOrderId: "numeric-0" }, "1": { buOrderId: "numeric-1" } } },
});
assert.deepEqual(numericObject.results.map((x) => x.buOrderId), ["numeric-0", "numeric-1"]);

const wrappedObject = parseBotOrderPage({
  result: true,
  data: { results: { orders: [{ buOrderId: "nested" }] } },
});
assert.equal(wrappedObject.results[0].buOrderId, "nested");

const mapObject = parseBotOrderPage({
  result: true,
  data: { results: { one: { buOrderId: "map-1" }, two: { buOrderId: "map-2" } } },
});
assert.deepEqual(mapObject.results.map((x) => x.buOrderId), ["map-1", "map-2"]);

const calls = [];
const pages = [
  {
    result: true,
    data: {
      results: [
        { buOrderId: "fg-1", buOrderType: "futures_grid", closeTime: 300, createTime: 250 },
        { buOrderId: "spot-ignored", buOrderType: "spot_grid", closeTime: 290, createTime: 240 },
      ],
      nextPageToken: "cursor/2+abc",
    },
  },
  {
    result: true,
    data: {
      results: [
        { buOrderId: "fg-2", buOrderType: "FUTURES_GRID", closeTime: 200, createTime: 190 },
        { buOrderId: "fg-3", buOrderType: "futures_grid", closeTime: 100, createTime: 90 },
      ],
      nextPageToken: null,
    },
  },
];
const listed = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, async (method, path, query, body, signed) => {
  calls.push({ method, path, query, body, signed });
  return pages.shift();
}, { maxPages: 2 });
assert.equal(listed.pages, 2);
assert.deepEqual(listed.orders.map((x) => x.buOrderId), ["fg-1", "fg-2", "fg-3"]);
assert.equal(listed.hasMore, false);
assert.equal(listed.newestFirst, true);
assert.equal(calls.length, 2);
assert.equal(calls[0].method, "GET");
assert.equal(calls[0].path, "/api/v1/bot/orders");
assert.equal(calls[0].body, "");
assert.equal(calls[0].signed, true);
const firstQuery = new URLSearchParams(calls[0].query);
const secondQuery = new URLSearchParams(calls[1].query);
assert.equal(firstQuery.get("status"), "finished");
assert.equal(firstQuery.has("buOrderTypes"), false);
assert.equal(firstQuery.get("pageToken"), null);
assert.equal(secondQuery.get("pageToken"), "cursor/2+abc");

const empty = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, async () => ({
  result: true,
  data: { results: [], nextPageToken: null },
}));
assert.deepEqual(empty, { orders: [], pages: 1, hasMore: false, newestFirst: null });

const nullEmptyPage = parseBotOrderPage({
  result: true,
  data: { results: null, nextPageToken: null, previousPageToken: null },
});
assert.deepEqual(nullEmptyPage, { results: [], nextPageToken: null });

const nullEmptyList = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, async () => ({
  result: true,
  data: { results: null, nextPageToken: null, previousPageToken: null },
}));
assert.deepEqual(nullEmptyList, { orders: [], pages: 1, hasMore: false, newestFirst: null });

assert.throws(
  () => parseBotOrderPage({ result: false, code: "AUTH_ERROR", message: "permission denied" }),
  /AUTH_ERROR.*permission denied/,
);
assert.throws(
  () => parseBotOrderPage({ result: true, data: { results: {} } }),
  /Unexpected Pionex bot-order results shape/,
  "an empty object must not be mistaken for an empty order list",
);
assert.throws(
  () => parseBotOrderPage({ data: { results: [] } }),
  /missing explicit result:true/,
  "a missing success flag must not be interpreted as a valid empty order list",
);
assert.throws(
  () => parseBotOrderPage({ result: true, data: { results: { unexpected: "shape" } } }),
  /Unexpected Pionex bot-order results shape/,
);
assert.throws(
  () => buildBotOrderQuery("canceled"),
  /Unsupported Pionex bot-order status/,
);

let repeatCall = 0;
await assert.rejects(
  () => fetchBotOrders(BOT_ORDER_STATUS.FINISHED, async () => {
    repeatCall++;
    return { result: true, data: { results: [], nextPageToken: "same-token" } };
  }, { maxPages: 2 }),
  /pagination repeated a pageToken/,
);
assert.equal(repeatCall, 2);

let firstPageCalls = 0;
const firstPageOnly = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, async () => {
  firstPageCalls++;
  return {
    result: true,
    data: {
      results: [
        { buOrderId: "newest", buOrderType: "futures_grid", closeTime: 200, createTime: 190 },
        { buOrderId: "older", buOrderType: "futures_grid", closeTime: 100, createTime: 90 },
      ],
      nextPageToken: "more-pages",
    },
  };
});
assert.equal(firstPageCalls, 1);
assert.deepEqual(firstPageOnly, {
  orders: [
    { buOrderId: "newest", buOrderType: "futures_grid", closeTime: 200, createTime: 190 },
    { buOrderId: "older", buOrderType: "futures_grid", closeTime: 100, createTime: 90 },
  ],
  pages: 1,
  hasMore: true,
  newestFirst: true,
});

let unorderedCalls = 0;
const unordered = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, async () => {
  unorderedCalls++;
  return {
    result: true,
    data: {
      results: [
        { buOrderId: "older", buOrderType: "futures_grid", closeTime: 100, createTime: 90 },
        { buOrderId: "newer", buOrderType: "futures_grid", closeTime: 200, createTime: 190 },
      ],
      nextPageToken: "more-pages",
    },
  };
});
assert.equal(unorderedCalls, 1);
assert.equal(unordered.hasMore, true);
assert.equal(unordered.newestFirst, false);


const runningNewestFirst = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, async () => ({
  result: true,
  data: {
    results: [
      { buOrderId: "running-newest", buOrderType: "futures_grid", createTime: 300 },
      { buOrderId: "running-older", buOrderType: "futures_grid", createTime: 200 },
    ],
    nextPageToken: "running-more",
  },
}));
assert.equal(runningNewestFirst.newestFirst, true);
assert.equal(runningNewestFirst.hasMore, true);

const runningUnordered = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, async () => ({
  result: true,
  data: {
    results: [
      { buOrderId: "running-older", buOrderType: "futures_grid", createTime: 100 },
      { buOrderId: "running-newer", buOrderType: "futures_grid", createTime: 200 },
    ],
    nextPageToken: "running-more",
  },
}));
assert.equal(runningUnordered.newestFirst, false);

const runningMissingCreateTime = await fetchBotOrders(BOT_ORDER_STATUS.RUNNING, async () => ({
  result: true,
  data: {
    results: [
      { buOrderId: "running-no-create-time", buOrderType: "futures_grid" },
    ],
    nextPageToken: "running-more",
  },
}));
assert.equal(runningMissingCreateTime.newestFirst, null);

console.log("pionex bot-order regression tests ok");


await assert.rejects(
  () => fetchBotOrders(BOT_ORDER_STATUS.FINISHED, async () => ({
    result: true,
    data: { results: [{ buOrderId: "unknown-type", closeTime: 100 }], nextPageToken: null },
  })),
  /no buOrderType; refusing to guess/,
);

let missingCloseTimeCalls = 0;
const missingCloseTime = await fetchBotOrders(BOT_ORDER_STATUS.FINISHED, async () => {
  missingCloseTimeCalls++;
  return {
    result: true,
    data: {
      results: [
        { buOrderId: "newest-unknown-close", buOrderType: "futures_grid", createTime: 300 },
        { buOrderId: "older", buOrderType: "futures_grid", closeTime: 200, createTime: 100 },
      ],
      nextPageToken: "more-pages",
    },
  };
});
assert.equal(missingCloseTimeCalls, 1);
assert.equal(missingCloseTime.hasMore, true);
assert.equal(missingCloseTime.newestFirst, null, "missing close timestamps must not be masked by createTime");
