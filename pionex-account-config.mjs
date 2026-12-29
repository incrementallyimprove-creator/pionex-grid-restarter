import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function hasCompleteApiCredentialPair(environment = process.env) {
  return typeof environment.PIONEX_API_KEY === "string" &&
    environment.PIONEX_API_KEY.trim().length > 0 &&
    typeof environment.PIONEX_API_SECRET === "string" &&
    environment.PIONEX_API_SECRET.trim().length > 0;
}

/**
 * Prevent two simultaneously enabled jobs from using the same Pionex API key.
 * Peer enable values must be exactly "1"; disabled or partially configured
 * accounts do not block an otherwise valid account.
 */
export function hasDistinctApiKeyFromEnabledPeers(environment = process.env) {
  const apiKey = environment.PIONEX_API_KEY;
  if (typeof apiKey !== "string" || !apiKey.trim()) return true;

  for (const peerIndex of [1, 2]) {
    if (environment[`PIONEX_PEER_${peerIndex}_ENABLED`] !== "1") continue;
    const peerApiKey = environment[`PIONEX_PEER_${peerIndex}_API_KEY`];
    if (typeof peerApiKey !== "string" || !peerApiKey.trim()) continue;
    if (apiKey.trim() === peerApiKey.trim()) return false;
  }
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (!hasCompleteApiCredentialPair()) {
    process.exitCode = 1;
  } else if (!hasDistinctApiKeyFromEnabledPeers()) {
    process.exitCode = 2;
  }
}
