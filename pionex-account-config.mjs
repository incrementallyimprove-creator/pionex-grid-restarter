import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function hasCompleteApiCredentialPair(environment = process.env) {
  return typeof environment.PIONEX_API_KEY === "string" &&
    environment.PIONEX_API_KEY.trim().length > 0 &&
    typeof environment.PIONEX_API_SECRET === "string" &&
    environment.PIONEX_API_SECRET.trim().length > 0;
}

export function hasDistinctApiKeyFromPrimary(environment = process.env) {
  const apiKey = environment.PIONEX_API_KEY;
  const primaryApiKey = environment.PIONEX_PRIMARY_API_KEY;
  if (typeof apiKey !== "string" || typeof primaryApiKey !== "string") return true;
  if (!apiKey.trim() || !primaryApiKey.trim()) return true;
  return apiKey.trim() !== primaryApiKey.trim();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (!hasCompleteApiCredentialPair()) {
    process.exitCode = 1;
  } else if (!hasDistinctApiKeyFromPrimary()) {
    process.exitCode = 2;
  }
}

