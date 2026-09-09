import { readFileSync, writeFileSync } from "node:fs";

const FILE = "pionex-restarter.mjs";
const APPLY = process.argv.includes("--patch");
const ROW_FALLBACK_STEP = 25;

if (!APPLY) {
  console.log("adaptive-row-fallback: use --patch to apply the runtime patch");
  process.exit(0);
}

let s = readFileSync(FILE, "utf8");

const replacements = [
  [
    'const ROW_MIN = 2;\nconst ROW_MAX = 500;',
    `const ROW_MIN = 2;\nconst ROW_MAX = 500;\nconst ROW_FALLBACK_STEP = ${ROW_FALLBACK_STEP};`,
  ],
  [
    'function isQuotePrecisionError(msg) {\n  return /not match quote precision/i.test(String(msg || ""));\n}',
    'function isQuotePrecisionError(msg) {\n  return /not match quote precision/i.test(String(msg || ""));\n}\n\n/** True when Pionex rejects a dense grid because net grid profit per volume is negative. */\nfunction isGridProfitVolumeError(msg) {\n  return /grid profit per volume less than 0/i.test(String(msg || ""));\n}',
  ],
  [
    '  const templateRow = Number(d.row);\n  const rowCount = copyRow(d.row);',
    '  const templateRow = Number(d.row);\n  let rowCount = copyRow(d.row);',
  ],
];

for (const [from, to] of replacements) {
  if (!s.includes(from)) {
    throw new Error(`adaptive-row-fallback: expected source text not found:\n${from}`);
  }
  s = s.replace(from, to);
}

const oldCheckBlock = `  if (checkRaw && checkRaw.result === false) {\n    const msg = String(checkRaw.message || "");`;
const newCheckBlock = `  if (checkRaw && checkRaw.result === false) {\n    let msg = String(checkRaw.message || "");\n\n    // Keep 500 as the first choice. Only on Pionex's exact dense-grid\n    // validation error, reduce rows and re-check. All other behavior remains\n    // unchanged.\n    if (isGridProfitVolumeError(msg)) {\n      const attemptedRows = [rowCount];\n      while (rowCount > ROW_MIN && isGridProfitVolumeError(msg)) {\n        const nextRow = Math.max(ROW_MIN, rowCount - ROW_FALLBACK_STEP);\n        if (nextRow === rowCount) break;\n        rowCount = nextRow;\n        attemptedRows.push(rowCount);\n        try {\n          lastCheckBody = { base, quote, buOrderData: buildCheckBuOrderData() };\n          checkRaw = await signedPost("/api/v1/bot/orders/futuresGrid/checkParams", lastCheckBody);\n        } catch (e) {\n          checkRaw = e.response?.data || { message: e.message, result: false };\n        }\n        msg = String(checkRaw?.message || "");\n      }\n\n      console.log(JSON.stringify({\n        adaptiveRowFallback: true,\n        originalRow: attemptedRows[0],\n        selectedRow: rowCount,\n        attemptedRows,\n        reason: "grid profit per volume less than 0",\n        passed: !(checkRaw && checkRaw.result === false),\n        exhausted: !!(checkRaw && checkRaw.result === false),\n      }));\n    }`;

if (!s.includes(oldCheckBlock)) {
  throw new Error("adaptive-row-fallback: checkParams anchor not found");
}
s = s.replace(oldCheckBlock, newCheckBlock);

// Do not patch the restarter's self-test. The machine repository's validated
// self-test is intentionally preserved exactly; the new helper is exercised
// by the runtime checkParams fallback itself.

writeFileSync(FILE, s);
console.log(`adaptive-row-fallback: patched ${FILE}; 500 remains the first attempt, fallback step=${ROW_FALLBACK_STEP}`);
