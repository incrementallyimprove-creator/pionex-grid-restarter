import { readFileSync, writeFileSync } from "node:fs";

const FILE = "pionex-restarter.mjs";
const APPLY = process.argv.includes("--patch");

if (!APPLY) {
  console.log("adaptive-row-fallback: use --patch to apply the runtime patch");
  process.exit(0);
}

let s = readFileSync(FILE, "utf8");

const replacements = [
  [
    'const ROW_MIN = 2;\nconst ROW_MAX = 500;',
    'const ROW_MIN = 2;\nconst ROW_MAX = 500;\nconst ROW_FALLBACK_STEP = 25;',
  ],
  [
    'function isQuotePrecisionError(msg) {\n  return /not match quote precision/i.test(String(msg || ""));\n}',
    'function isQuotePrecisionError(msg) {\n  return /not match quote precision/i.test(String(msg || ""));\n}\n\n/** True when Pionex rejects a dense grid because net grid profit per volume is negative. */\nfunction isGridProfitVolumeError(msg) {\n  return /grid profit per volume less than 0/i.test(String(msg || ""));\n}',
  ],
  [
    '  5) copy grids / TP / SL / leverage / trend EXACTLY\n//      never cut `row` for "grid profit per volume" — exchange gridProfit\n//      already includes fees; a profitable template is copied as-is',
    '  5) copy grids / TP / SL / leverage / trend EXACTLY\n//      keep the template row count when Pionex accepts it; if checkParams\n//      specifically rejects "grid profit per volume less than 0", adaptively\n//      step row downward until the exchange accepts the same range/settings',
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
const newCheckBlock = `  if (checkRaw && checkRaw.result === false) {\n    const msg = String(checkRaw.message || "");\n\n    // Pionex can reject a copied dense template when the range is too narrow\n    // for its fee/slippage model. Keep 500 as the first choice; only on this\n    // exact validation error, reduce rows and re-check. All other parameters\n    // remain unchanged.\n    if (isGridProfitVolumeError(msg)) {\n      const attemptedRows = [rowCount];\n      while (rowCount > ROW_MIN && isGridProfitVolumeError(String(checkRaw?.message || ""))) {\n        const nextRow = Math.max(ROW_MIN, rowCount - ROW_FALLBACK_STEP);\n        if (nextRow === rowCount) break;\n        rowCount = nextRow;\n        attemptedRows.push(rowCount);\n        try {\n          lastCheckBody = { base, quote, buOrderData: buildCheckBuOrderData() };\n          checkRaw = await signedPost("/api/v1/bot/orders/futuresGrid/checkParams", lastCheckBody);\n        } catch (e) {\n          checkRaw = e.response?.data || { message: e.message, result: false };\n        }\n      }\n      if (attemptedRows.length > 1) {\n        if (checkRaw && checkRaw.result !== false) {\n          console.log(JSON.stringify({\n            adaptiveRowFallback: true,\n            originalRow: attemptedRows[0],\n            selectedRow: rowCount,\n            attemptedRows,\n            reason: "grid profit per volume less than 0",\n          }));\n        } else {\n          console.log(JSON.stringify({\n            adaptiveRowFallback: true,\n            originalRow: attemptedRows[0],\n            selectedRow: rowCount,\n            attemptedRows,\n            reason: "grid profit per volume less than 0",\n            exhausted: true,\n          }));\n        }\n      }\n    }`;

if (!s.includes(oldCheckBlock)) {
  throw new Error("adaptive-row-fallback: checkParams anchor not found");
}
s = s.replace(oldCheckBlock, newCheckBlock);

const oldSelfTestAnchor = '  if (copyRow(999) !== 500) {\n    throw new Error(`self-test copyRow 999: got ${copyRow(999)}`);\n  }';
const newSelfTestAnchor = '  if (copyRow(999) !== 500) {\n    throw new Error(`self-test copyRow 999: got ${copyRow(999)}`);\n  }\n  if (!isGridProfitVolumeError("grid profit per volume less than 0")) {\n    throw new Error("self-test isGridProfitVolumeError failed");\n  }\n  if (isGridProfitVolumeError("quote_investment not match spending precision")) {\n    throw new Error("self-test isGridProfitVolumeError false positive");\n  }';
if (!s.includes(oldSelfTestAnchor)) {
  throw new Error("adaptive-row-fallback: self-test anchor not found");
}
s = s.replace(oldSelfTestAnchor, newSelfTestAnchor);

writeFileSync(FILE, s);
console.log(`adaptive-row-fallback: patched ${FILE}; 500 remains the first attempt, fallback step=${ROW_FALLBACK_STEP}`);
