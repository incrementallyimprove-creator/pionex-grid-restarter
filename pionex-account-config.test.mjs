import assert from "node:assert/strict";
import {
  hasCompleteApiCredentialPair,
  hasDistinctApiKeyFromPrimary,
} from "./pionex-account-config.mjs";

assert.equal(hasCompleteApiCredentialPair({}), false, "both values missing skips the account");
assert.equal(
  hasCompleteApiCredentialPair({ PIONEX_API_KEY: "key-only" }),
  false,
  "a key without its secret skips the account",
);
assert.equal(
  hasCompleteApiCredentialPair({ PIONEX_API_SECRET: "secret-only" }),
  false,
  "a secret without its key skips the account",
);
assert.equal(
  hasCompleteApiCredentialPair({ PIONEX_API_KEY: "  ", PIONEX_API_SECRET: "secret" }),
  false,
  "whitespace-only values are treated as missing",
);
assert.equal(
  hasCompleteApiCredentialPair({ PIONEX_API_KEY: "key", PIONEX_API_SECRET: "secret" }),
  true,
  "a complete pair is passed to the account-specific API gate",
);
assert.equal(
  hasDistinctApiKeyFromPrimary({
    PIONEX_API_KEY: "second-key",
    PIONEX_PRIMARY_API_KEY: "primary-key",
  }),
  true,
  "a different API key can identify a second account",
);
assert.equal(
  hasDistinctApiKeyFromPrimary({
    PIONEX_API_KEY: "same-key ",
    PIONEX_PRIMARY_API_KEY: " same-key",
  }),
  false,
  "the exact same API key cannot activate both account jobs",
);

console.log("Pionex account credential configuration tests ok");

