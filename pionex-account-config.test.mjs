import assert from "node:assert/strict";
import {
  hasCompleteApiCredentialPair,
  hasDistinctApiKeyFromEnabledPeers,
} from "./pionex-account-config.mjs";

assert.equal(hasCompleteApiCredentialPair({}), false, "both values missing");
assert.equal(
  hasCompleteApiCredentialPair({ PIONEX_API_KEY: "key-only" }),
  false,
  "key without its secret",
);
assert.equal(
  hasCompleteApiCredentialPair({ PIONEX_API_SECRET: "secret-only" }),
  false,
  "secret without its key",
);
assert.equal(
  hasCompleteApiCredentialPair({ PIONEX_API_KEY: "  ", PIONEX_API_SECRET: "secret" }),
  false,
  "whitespace-only values",
);
assert.equal(
  hasCompleteApiCredentialPair({ PIONEX_API_KEY: "key", PIONEX_API_SECRET: "secret" }),
  true,
  "complete credential pair",
);

const ownKey = { PIONEX_API_KEY: "account-key", PIONEX_API_SECRET: "secret" };
assert.equal(
  hasDistinctApiKeyFromEnabledPeers({
    ...ownKey,
    PIONEX_PEER_1_ENABLED: "1",
    PIONEX_PEER_1_API_KEY: "different-key",
  }),
  true,
  "distinct key from enabled peer 1",
);
assert.equal(
  hasDistinctApiKeyFromEnabledPeers({
    ...ownKey,
    PIONEX_PEER_1_ENABLED: "1",
    PIONEX_PEER_1_API_KEY: "account-key ",
  }),
  false,
  "exact same API key as enabled peer 1 is rejected after trimming",
);
assert.equal(
  hasDistinctApiKeyFromEnabledPeers({
    ...ownKey,
    PIONEX_PEER_1_ENABLED: "0",
    PIONEX_PEER_1_API_KEY: "account-key",
  }),
  true,
  "a disabled peer's duplicate key does not block this account",
);
assert.equal(
  hasDistinctApiKeyFromEnabledPeers({
    ...ownKey,
    PIONEX_PEER_2_ENABLED: "1",
    PIONEX_PEER_2_API_KEY: "account-key",
  }),
  false,
  "the second peer is checked too",
);
assert.equal(
  hasDistinctApiKeyFromEnabledPeers({
    ...ownKey,
    PIONEX_PEER_1_ENABLED: "true",
    PIONEX_PEER_1_API_KEY: "account-key",
  }),
  true,
  "peer enable values are exact-match only",
);
assert.equal(
  hasDistinctApiKeyFromEnabledPeers({
    ...ownKey,
    PIONEX_PEER_1_ENABLED: "1",
    PIONEX_PEER_1_API_KEY: " ",
    PIONEX_PEER_2_ENABLED: "1",
    PIONEX_PEER_2_API_KEY: "different-key",
  }),
  true,
  "blank peer keys are ignored; incomplete peer jobs skip independently",
);

console.log("Pionex three-account credential configuration tests ok");
