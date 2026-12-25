export function isPionexAccountEnabled(environment = process.env) {
  return environment.PIONEX_ACCOUNT_ENABLED === "1";
}

export function assertPionexAccountEnabled(environment = process.env) {
  if (!isPionexAccountEnabled(environment)) {
    throw new Error(
      'Pionex API access is disabled: the account enable variable must be exactly "1".',
    );
  }
}

/**
 * The single outbound HTTP boundary for authenticated and public Pionex API
 * requests. The enable flag is checked before invoking fetch, on every call.
 */
export async function pionexFetch(url, options = {}, {
  environment = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  assertPionexAccountEnabled(environment);

  const target = new URL(url);
  if (target.protocol !== "https:" || target.hostname !== "api.pionex.com") {
    throw new Error("pionexFetch only permits HTTPS requests to api.pionex.com");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("No fetch implementation is available");
  }

  return fetchImpl(url, options);
}
