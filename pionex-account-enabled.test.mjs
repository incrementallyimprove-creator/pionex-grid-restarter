import assert from "node:assert/strict";
import {
  assertPionexAccountEnabled,
  isPionexAccountEnabled,
  pionexFetch,
} from "./pionex-account-enabled.mjs";

const disabledValues = [
  undefined,
  null,
  "",
  "0",
  "true",
  "TRUE",
  "yes",
  " 1",
  "1 ",
  "01",
  1,
  true,
  "enabled",
  "false",
];

for (const value of disabledValues) {
  const environment = {};
  if (value !== undefined) environment.PIONEX_ACCOUNT_ENABLED = value;
  assert.equal(isPionexAccountEnabled(environment), false,
    `only the exact string "1" may enable an account (received ${String(value)})`);
  assert.throws(() => assertPionexAccountEnabled(environment), /disabled/);
}

assert.equal(isPionexAccountEnabled({ PIONEX_ACCOUNT_ENABLED: "1" }), true);
assert.doesNotThrow(() => assertPionexAccountEnabled({ PIONEX_ACCOUNT_ENABLED: "1" }));

let outboundCalls = 0;
const fakeFetch = async () => {
  outboundCalls += 1;
  return { ok: true, marker: "network-called" };
};

for (const value of disabledValues) {
  const environment = {};
  if (value !== undefined) environment.PIONEX_ACCOUNT_ENABLED = value;
  await assert.rejects(
    pionexFetch("https://api.pionex.com/api/v1/test", { method: "GET" }, {
      environment,
      fetchImpl: fakeFetch,
    }),
    /disabled/,
  );
  assert.equal(outboundCalls, 0,
    `disabled setting ${String(value)} must make zero outbound API calls`);
}

const enabledResponse = await pionexFetch(
  "https://api.pionex.com/api/v1/test",
  { method: "GET" },
  {
    environment: { PIONEX_ACCOUNT_ENABLED: "1" },
    fetchImpl: fakeFetch,
  },
);
assert.equal(enabledResponse.marker, "network-called");
assert.equal(outboundCalls, 1, 'exact "1" must permit the API request');

await assert.rejects(
  pionexFetch("https://example.com/not-pionex", {}, {
    environment: { PIONEX_ACCOUNT_ENABLED: "1" },
    fetchImpl: fakeFetch,
  }),
  /only permits HTTPS requests to api\.pionex\.com/,
);
assert.equal(outboundCalls, 1, "non-Pionex URLs must not reach fetch");

console.log("Pionex account enable gate tests ok");
