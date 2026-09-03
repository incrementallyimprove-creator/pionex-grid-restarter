# Schedule reliability notes

**Goal:** Keep the Pionex grid restarter active with a single ~5 min cron, while accepting GitHub’s documented limits. Hourly external `workflow_dispatch` (this Grok prompt) maintains repo activity without adding extra cron jobs.

**Do not** add overlapping schedule triggers. One cron + manual/hourly dispatch only.

## Observed behavior (2026-08-26 → 2026-08-28)

- Workflow created ~03:48 UTC; only **2** `schedule` runs in the first ~4+ hours despite `*/5 * * * *`.
- Most early runs were `workflow_dispatch` (manual).
- Later on Aug 26, additional `schedule` runs appeared (e.g. ~08:02, ~10:08, ~11:50, ~14:25 UTC) — still far below the theoretical 12/hour.
- Node 20 deprecation warning on early runs was fixed by bumping to `actions/checkout@v5` and `actions/setup-node@v5`.
- Concurrency group `pionex-grid-restarter` with `cancel-in-progress: true` added to avoid pile-up when delayed schedules overlap.
- **2026-08-27 ~05:56 UTC:** Cron staggered off :00/:05 pile-up to `3,8,13,18,23,28,33,38,43,48,53,58 * * * *` (`d8398a4`).
- **2026-08-27 ~07:14 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33048903089](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33048903089), success). Job result then: already running — skip.
- **2026-08-27 ~10:14 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33062139364](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33062139364), success) on `d930cfc`. Job result: `RUNNING BOT RANGE RECENTERED` on `PUMPFUN.PERP_USDT`. **Price source was `bot.openPrice`** — see issue #3.
- **2026-08-27 ~11:18 UTC:** `9356df6` switched the script to **restart-only** (skip when any bot is running; no live `adjustParams`).
- **2026-08-27 ~12:23 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33071657096](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33071657096), success) on HEAD `9356df6`. Result: `Already running — skip (restart-only mode)` for `PUMPFUN.PERP_USDT`.
- **2026-08-27 ~13:15 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33075906378](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33075906378), success) on HEAD `938a92c`. Job completed in ~4s — consistent with restart-only skip (no ticker/detail/create).
- **2026-08-27 ~10:38 UTC:** Run [33063943210](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33063943210) **created** `41314329-f1ef-4cf2-8661-8a9ed3176b3b` with `lastProfit: 0.4318644156` / `profitSource: composed:grid+trend`. The previous bot (`70460df4`) had **negative** total P&L (`returnOpenPriceTotalProfit` ≈ -2.26 before recenter, ≈ -0.58 after). Grid profit was positive; missing trend was treated as 0, so the filter passed. Fixed in `0a2c72b` (total P&L filter + `--self-test`).
- **2026-08-27 ~15:04 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33085834815](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33085834815), success) on HEAD `0a2c72b`. Self-test step passed; live job finished in ~4s (restart-only skip path). Last `schedule` event still **2026-08-26 14:25 UTC** (~24.6h gap) — still suspicious; this docs push re-registers the schedule. Dense extra `workflow_dispatch` runs are from other keepalives, not extra crons.
- **2026-08-27 ~16:05 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33091403448](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33091403448), success) on HEAD `03e58a6`. Self-test ok. Live path: **no running bot**; last finished template was `SPCX.PERP_USDT` (`8060fae2`) with `gridProfit` +0.0088 and `totalRealizedProfit` **-1.3587**. Filter vetoed (`Last bot was not profitable — skip restart`). Last `schedule` event still **2026-08-26 14:25 UTC**.
- **2026-08-27 ~16:55 UTC:** `1aa4e90` prefers explicit `totalProfit` over composed and makes `assertEq` float-tolerant. Subsequent HEAD dispatch [33097002561](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33097002561) (~17:10 UTC) **self-test passed** but live create **failed** (`BOT_INTERNAL_ERROR`) — issue #4.
- **2026-08-27 ~17:21–17:25 UTC:** `bb0cd97` + `30214ce` — PERP ticker form, strip excess price precision, `checkParams` before create, retry `BOT_INTERNAL_ERROR` up to 3x, surface `CODE — message` on create/check failures. Profit filter unchanged.
- **2026-08-27 ~18:08 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33102012567](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33102012567), success) on HEAD `30214ce`. Self-test ok. Live path: **Already running — skip (restart-only mode)** for `SPCX.PERP_USDT` (`f3c55e9c-c80b-452f-89f2-559473e0f508`). Last `schedule` event still **2026-08-26 14:25 UTC** (~27.7h gap) — this docs push re-registers the schedule.
- **2026-08-27 ~19:06 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33106828957](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33106828957), success) on HEAD `625967da`. Self-test ok. Live step completed in ~1s — same restart-only skip as 18:08 (no ticker/detail/create). Last `schedule` event still **2026-08-26 14:25 UTC** (~28.7h gap). This docs push re-registers the schedule.
- **2026-08-27 ~20:01 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33111273071](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33111273071), success) on HEAD `c6bac64`. Self-test ok. Live path: **Already running — skip (restart-only mode)** for `USDT.PERP_BTC` (`508e857a-c0a2-419b-b48f-e1bc57c5bdf6`). Live step ~0.4s. Pair string is inverted vs prior `*.PERP_USDT` templates — see issue #5. Last `schedule` event still **2026-08-26 14:25 UTC** (~29.6h gap). This docs push re-registers the schedule.
- **2026-08-27 ~21:13 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33117110185](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33117110185), success) on HEAD `f11f333`. Self-test ok. Live path: **Already running — skip (restart-only mode)** for `USDT.PERP_BTC` (`508e857a-c0a2-419b-b48f-e1bc57c5bdf6`). Live step ~0.6s. Same inverted pair fields as 20:01 (issue #5). Last `schedule` event still **2026-08-26 14:25 UTC** (~30.8h gap). This docs push re-registers the schedule.
- **2026-08-27 ~22:08 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33121246170](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33121246170), success) on HEAD `ca3360ff`. Self-test ok. Live job ~1s — restart-only skip (no ticker/detail/create). Same running bot as 20:01/21:13 (`USDT.PERP_BTC` `508e857a`, issue #5). Last `schedule` event still **2026-08-26 14:25 UTC** (~31.7h gap). This docs push re-registers the schedule.
- **2026-08-27 ~23:27–23:50 UTC:** `5c5f35fc` + `7f744311` — coin-margined `checkParams` schema (`quote_investment` + boolean `extra_margin`) and spending precision floor to 2 dp (HYPE `0.14926` → `0.14`). Accidental placeholder in `pionex-restarter.mjs` reverted in `25c9ac41`. No profit-filter change.
- **2026-08-28 ~01:01 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33131545621](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33131545621), success) on HEAD `7f744311`. Self-test ok. Live step **~1s** — restart-only skip (no ticker/detail/create). Last `schedule` event still **2026-08-26 14:25 UTC** (~34.6h gap). This docs push re-registers the schedule.
- **2026-08-28 ~03:06 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33137935873](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33137935873), success) on HEAD `d489f9f9`. Self-test ok. Live step **~2s** (03:06:52–03:06:54) — restart-only skip (no ticker/detail/create). Last `schedule` event still **2026-08-26 14:25 UTC** (~36.7h gap). This docs push re-registers the schedule. No new trading-logic bug; issues #1–#5 remain the backlog.
- **2026-08-28 ~06:04 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33146736400](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33146736400), success) on HEAD `22b0c736`. Self-test ok. Live path: **BOT CREATED** `ENA.PERP_USDT` `fc0066b1-fca3-4d9b-a798-4f87344778f9` (`status: prepare`). Template `5fa12e0e` (`tpClose` / `reasonBy: profit_stop`, `totalRealizedProfit` +0.0094). `priceSource: ticker:ENA_USDT_PERP` at `0.164`; old mid `0.161` → new mid `0.164` (`midErrorPct: 0`). Template `gridType` is **geometric** but `recenterMode` was **arithmetic-ui** (known #2/#4 residual). `createResult.data.note` came back empty despite request `note`. Last `schedule` event still **2026-08-26 14:25 UTC** (~39.7h gap). This docs push re-registers the schedule. No trading-logic change.
- **2026-08-28 ~08:13 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33154466626](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33154466626), success) on HEAD `3b6dafd6`. Self-test ok. Live path: **BOT CREATED** `ENA.PERP_USDT` `432cd66f-f7ba-4c73-8b6f-cacd410def9b` (`status: prepare`). Template `4ccc951a` (`tpClose` / `reasonBy: profit_stop`, `totalRealizedProfit` +0.050025, `gridProfit` +0.1225). `priceSource: ticker:ENA_USDT_PERP` at `0.1696`; old mid `0.1657` → new mid `0.1696` (`midErrorPct: 0`). Geometric template + arithmetic-ui width again. Requested note sent; exchange `createResult.data.note` empty. `checkResult` liquidation-up estimate `0.1791` sits **inside** the new range top `0.1816` (observation only). Last `schedule` event still **2026-08-26 14:25 UTC** (~41.8h gap). This docs push re-registers the schedule. No trading-logic change.
- **2026-08-28 ~10:11 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33162399137](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33162399137), success) on HEAD `1660e7aa`. Self-test ok. Live path: **BOT CREATED** `ENA.PERP_USDT` `5040f804-9f6a-4d93-9464-2cfd374b96ac` (`status: prepare`). Template `ed509f9a` closed with `reasonBy: loss_stop` but `totalRealizedProfit` **+7.938** (`gridProfit` +0.8867), so the existing total>0 rule passed (not a TP close). `priceSource: ticker:ENA_USDT_PERP` at `0.1629`; old mid `0.1694` → new mid `0.1629` (`midErrorPct: 0`). Geometric template + arithmetic-ui width again. Investment `5.96` from free `5.9688`. `checkResult.estimateLiquidationPriceUp` `0.1723` sits **inside** new top `0.175` (same class of observation as 08:13). Requested note sent; exchange `createResult.data.note` empty. Last `schedule` event still **2026-08-26 14:25 UTC** (~43.8h gap). This docs push re-registers the schedule. No trading-logic change.
- **2026-08-28 ~10:34 UTC:** User-approved filter fix: `extractProfit` now **hard-vetoes stop-loss closes** (`reasonBy: loss_stop` / `stop_loss`) even when `totalRealizedProfit` is a stale positive. Incident: `5040f804` copied loser `ed509f9a` (SL close; capital ~12.8 → 5.96 matching SL −51%; stale total +7.938). Self-test covers the live payload. TP-close / composed / grid-only rules unchanged.
- **2026-08-28 ~11:03 UTC:** Hourly Grok **manual `workflow_dispatch`** (run [33165686971](https://github.com/takenthatusernameis-collab/pionex-grid-restarter/actions/runs/33165686971), success) on HEAD `b7527b3`. Self-test ok (includes SL veto cases). Live path: **BOT CREATED** `ENA.PERP_USDT` `96bd5e53-8515-4063-9376-1f071f62c045` (`status: prepare`). Template `fa248aa5` was a real TP win (`reasonBy: profit_stop`, `tpClose: true`, `totalRealizedProfit` +0.0258, `gridProfit` +0.0287, `profitSource: data.totalRealizedProfit`). `priceSource: ticker:ENA_USDT_PERP` at `0.1679`; old mid `0.1665` → new mid `0.1679` (`midErrorPct: 0`). Geometric template + arithmetic-ui width again. Investment `6.16` from free `6.1693`. `checkResult.estimateLiquidationPriceUp` `0.1775` sits **inside** new top `0.18`. Requested note sent; exchange `createResult.data.note` empty. SL hard-veto on HEAD was **not exercised** (template was TP). Last `schedule` event still **2026-08-26 14:25 UTC** (~44.6h gap). This docs push re-registers the schedule. No trading-logic change.

## When to get suspicious of cron delay

- **Normal:** Gaps of 15–60+ minutes between scheduled runs are common under load; 2–6 runs/hour instead of 12 is frequently reported.
- **Suspicious:** Zero `schedule` events for >2–3 hours after a recent push to `main`, or after many consecutive successful `workflow_dispatch` runs while the workflow remains active.
- **Action if suspicious:** Push a trivial docs/keepalive commit to the default branch to force re-registration of the schedule; confirm workflow state is still “active”; avoid adding a second cron.

## GitHub platform facts (community + docs)

1. **Minimum interval is 5 minutes** — `*/5` / 12 slots per hour is the shortest supported.
2. **Schedules are best-effort** — high load (especially top of the hour) can delay or drop scheduled events. Staggered minutes (`3,8,…58`) reduce collision with the :00/:05 pile-up.
3. **Public repo inactivity** — scheduled workflows can be disabled after ~60 days with no repository activity. Manual/dispatch runs and occasional commits keep the repo “alive”.
4. **Default branch only** — schedule uses the workflow file on the default branch (`main`).
5. **UTC** — cron is evaluated in UTC.
6. **Resync tip** — a push to the default branch can re-register stale scheduled workflows.

References:
- https://github.blog/changelog/2019-11-01-github-actions-scheduled-jobs-maximum-frequency-is-changing/
- https://github.blog/changelog/2025-09-19-deprecation-of-node-20-on-github-actions-runners/
- https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule
- https://github.github.com/orgs/community/discussions/170165
- https://github.com/orgs/community/discussions/156282
- https://github.com/orgs/community/discussions/200282

## Attempted / adopted mitigations

| Attempt | Status | Notes |
|--------|--------|--------|
| Cron every ~5 min | Active | Now staggered `3,8,…58` (not `*/5` on :00/:05). Do not add a second cron. |
| `workflow_dispatch` always present | Active | Required for manual/hourly keep-alive. |
| Hourly external manual run (Grok prompt) | Active this hour | Dispatched 2026-08-28 ~11:03 UTC (run 33165686971). |
| Bump checkout/setup-node to v5 (Node 24 runner / Node 22 app) | Done | Removes Node 20 deprecation noise. |
| Concurrency group cancel-in-progress | Done | Prevents pile-up if a run is delayed. |
| Dummy commit / keepalive action | Used as needed | Push to main re-registers schedule when gaps look suspicious. |
| External cron calling API `workflow_dispatch` | Out of scope | Would improve reliability but is outside this repo’s single-cron design. |
| Profit-filter self-test before live API | Active | `node pionex-restarter.mjs --self-test` runs first; live create is blocked if it fails. |

## Rules for future changes

- **Do not change trading logic** in `pionex-restarter.mjs` when only fixing CI/schedule.
- **Do not add a second schedule/cron** to “fix” frequency; use manual/hourly dispatch instead.
- Prefer documenting attempts here over silent YAML experiments.

## Recenter / trading-logic notes

- **2026-09-04 (PEPE.PERP_USDT, account `incrementallyimprove-creator`):** `checkParams` `BOT_INVALID_ARGUMENT — grid profit per volume less than 0`. Template was a **profitable 350-grid geometric** Neutral 50x bot (UI grid profit already net of fees, TP close). Restarter arithmetic-recentered the range then **halved `row` 350 → 175** on that error and still failed. Fix: copy `row` exactly; geometric templates recenter by **preserving top/bottom ratio** around live price (same % per grid); never cut grids for fee estimates. Logs now include `githubAccount` / `githubRepo`.
- **Current code:** Restart-only. If `GET /api/v1/bot/orders?status=running` is non-empty, exit immediately (no detail, ticker, or `adjustParams`).
- Create path (only when nothing is running): last finished bot must pass `extractProfit`; invest full free quote; **geometric** recenter preserves ratio (geo mid === live price); **arithmetic** recenter preserves absolute width (`(top+bottom)/2 === live price`); copy `row` / TP / SL / leverage / trend exactly; `note: "API: pionex-grid-restarter (GitHub Actions)"`.
- **Profit filter:** Stop-loss close (`reasonBy` `loss_stop` / `stop_loss`) is a **hard veto** (profit 0, source `loss_stop`) — never copy a loser, even if `totalRealizedProfit` is a stale/account-level positive (incident `5040f804` ← `ed509f9a`). Otherwise: prefer explicit `totalProfit` when present and > 0; composed grid+trend next; TP close (`reasonBy` profit_stop / take_profit) is treated as a win even if `totalRealizedProfit` is a large negative (evening incident). Positive `gridProfit` alone also passes when no plausible loss veto. `assertEq` tolerates 1e-9 float noise.
- Hard guard: refuse create if recentered mid is >0.5% off the price used (`MAX_MID_ERR`) or if price cannot be resolved.
- `resolveCurrentPrice()` now tries `BASE_QUOTE_PERP` first (`bb0cd97`). Still swallows ticker failures and can fall back to `bot.closedPrice` / `bot.openPrice`. Issue #3 remains valid until fallback is treated as insufficient. **2026-08-28 06:04, 08:13, 10:11, and 11:03 UTC creates used live ticker `ENA_USDT_PERP` (not a fallback).**
- Issue #4 create `BOT_INTERNAL_ERROR` had retries + checkParams added; later creates succeeded. **11:03 UTC create succeeded** (`checkResult.result: true`, `createResult.result: true`) on `ENA.PERP_USDT` `96bd5e53`.
- Issue #2 create-after-close checklist: arithmetic mid matched live ticker (`midErrorPct: 0`, top `0.18` / bottom `0.1558` around `0.1679`). Geometric template still used arithmetic-ui width. Requested UI note string was sent; exchange `createResult.data.note` was empty.
- Geometric templates are still recentered with the arithmetic half-width formula.
- Residual review item (no code this hour): `extractProfit` does not yet name `returnOpenPriceTotalProfit`. Map it as a total-like veto/pass only with explicit approval.
- Dead code: after `if (runningAll.length) return`, the later `twin` check on `runningAll` is unreachable. Hygiene only.
- List is not filtered with `buOrderTypes=futures_grid`.
- **2026-08-27 20:01 / 21:13 / 22:08 UTC observation:** running list reported `base=USDT.PERP` / `quote=BTC` (`USDT.PERP_BTC`). If that is coin-margined BTC or a swapped list field, a future create would pass those fields through unchanged. Flagged as issue #5; no trading-logic change this hour. **11:03 UTC create used the conventional `ENA.PERP` + `USDT` orientation.**
- Comment vs code: `extractProfit` comment says TP close always wins, but composed `grid+trend` / `grid+float` ≤ 0 still vetoes first (self-test `tp-close-with-composed-prefers-composed`). Hygiene / comment-only unless approved.
- **08:13 / 10:11 / 11:03 UTC observation:** `checkParams` liquidation-up estimate sits inside the created top (`0.1791` vs `0.1816`; `0.1723` vs `0.175`; `0.1775` vs `0.18`). Not acted on; no trading-logic change.
- **10:11 UTC observation / 10:34 UTC fix:** template `ed509f9a` was a `loss_stop` close with stale **positive** `totalRealizedProfit` (+7.938). Filter now hard-vetoes `loss_stop` / `stop_loss` so that path cannot create (self-test `loss-stop-vetoes-stale-positive-total`). 11:03 UTC template was `profit_stop`, so the veto was not live-exercised.
- Hygiene (no code this hour): profitable-pass returns from `extractProfit` omit `slClose` (`undefined` in the 11:03 payload) even though the SL-veto path sets it. Debug still has `reasonBy`.

## Last manual / keepalive context

- **2026-08-28 ~11:03 UTC (EEST 14:03):** Hourly Grok manual `workflow_dispatch` run 33165686971 succeeded on `b7527b3`. Created `96bd5e53` from TP template `fa248aa5`. No trading-logic change. No second cron.
