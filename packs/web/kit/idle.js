/**
 * 自选行动（`decide()`）的纯逻辑：抽签、脸、坐/睡的状态转移。
 *
 * 为什么单独一个文件：这些规则原来长在 `body.js` 的 `createPet` 闭包里，要连着 DOM 一起才能跑，
 * 所以冒烟测试碰不到——今天修过的几个 bug（命令版 sleep 的 `dur: 1e9`、低心情坐姿不换脸、
 * 坐下起不来）全在这个范围里，只能靠人盯着窗口看。
 * 挪出来以后，`body.js` 只负责"执行"，规则本身可以在 Node 里直接测（`scripts/smoke.mjs` §15）。
 *
 * 约定：**不读全局状态**。所有信息从参数进来，随机源也从参数进来（测试可以注入一个假 random）。
 * `random` 默认 `Math.random`，返回值都在 [0, 1)。
 */

/** 没有心情方案（`idlePlan`）时的老权重；保留它是为了 A/B：没有方案 = 2026-11-18 之前的行为。 */
export const LEGACY_TABLE = {
  free: [['walk', 28], ['run', 12], ['look', 14], ['jump', 8], ['sit', 16], ['expr', 12], ['wait', 10]],
  calm: [['walk', 10], ['run', 0], ['look', 14], ['jump', 2], ['sit', 16], ['expr', 12], ['wait', 30]],
}

/** 没有方案时，表情从这 6 张里均匀抽（全是正面/中性——所以以前低心情也看不到哭脸）。 */
export const LEGACY_FACES = ['happy', 'wink', 'love', 'sleepy', 'surprised', 'shy']

/**
 * 坐下以后这次会不会睡着：**心情越低越困**，线性。
 *
 *   心情 0 → 0.6（六成会睡，和 2026-11-18 之前一样）
 *   心情 100 → 0（完全不困）
 *
 * 不传心情按 100 算（= 不睡），所以调用方必须显式给。
 */
export function sitSleepChance(mood = 100) {
  const m = Number(mood)
  const clamped = Number.isFinite(m) ? Math.max(0, Math.min(100, m)) : 100
  return .6 * (1 - clamped / 100)
}

/** 抽到 sit 时坐多久、这次会不会睡着（`rnd(6, 9)`，睡不睡见 `sitSleepChance`）。 */
export function sitChoices(random = Math.random, mood = 100) {
  return { dur: 6 + random() * 3, willSleep: random() < sitSleepChance(mood) }
}

/** 自己抽到 sleep 时睡多久（8–12 秒）。命令用的 `act('sleep')` 是"一直睡"，不走这里。 */
export function idleSleepDur(random = Math.random) {
  return 8 + random() * 4
}

/**
 * 选表：有心情方案就用方案的（`actionsFree` / `actionsCalm`），没有就用老权重。
 * @param {object|null} plan   `runtime/mood-idle.js` 的 `planFor()` 结果
 * @param {string} roam        free / calm（`off` 已从界面去掉；传别的按 free 算）
 */
export function tableFor(plan, roam) {
  const calm = roam === 'calm'
  if (plan) return calm ? plan.actionsCalm : plan.actionsFree
  return LEGACY_TABLE[calm ? 'calm' : 'free']
}

/** 选脸的分布：没有方案时返回 null（表示"用 LEGACY_FACES 均匀抽"）。 */
export function faceDistFor(plan, roam) {
  if (!plan) return null
  return roam === 'calm' ? plan.facesCalm : plan.facesFree
}

/**
 * 一次自选：按权重抽一个动作名。
 *
 * 两条规则（2026-11-18 之前就有，别弄丢）：
 *   · 权重 ≤ 0 的项不参与；
 *   · 同一个动作不连续抽两次（`wait` 例外——她可以一直发呆）。
 *
 * @param {object|Array} table   `{ expr: 40, walk: 12, … }` 或 `[['walk', 28], …]`
 * @param {string} lastAct       上一次自动做的动作（空串 = 没有）
 * @returns {string|null}        一个键；过滤后什么都不剩时返回 null
 */
export function pickIdle(table, lastAct, random = Math.random) {
  const rows = Array.isArray(table) ? table : Object.entries(table ?? {})
  const usable = rows.filter(([k, w]) => Number(w) > 0 && (k !== lastAct || k === 'wait'))
  if (!usable.length) return null
  let total = 0
  for (const [, w] of usable) total += Number(w)
  let r = random() * total
  for (const [k, w] of usable) if ((r -= Number(w)) < 0) return k
  return usable[usable.length - 1][0]
}

/** 按概率抽一张脸；`dist` 为 null 时退回老的 6 张均匀抽。 */
export function drawIdleFace(dist, random = Math.random) {
  if (!dist) return LEGACY_FACES[Math.floor(random() * LEGACY_FACES.length)]
  const entries = Object.entries(dist).filter(([, p]) => Number(p) > 0)
  if (!entries.length) return 'neutral'
  let total = 0
  for (const [, p] of entries) total += Number(p)
  let r = random() * total
  for (const [n, p] of entries) if ((r -= Number(p)) < 0) return n
  return entries[entries.length - 1][0]
}

/**
 * 坐着的时候还能做的动作：**不改姿态的那几个手势**。
 *
 * 判据对着 `body.js` 的 `act()` 核过——这些词进去以后不会 `setMode()` 到别的姿态，
 * 身体会带着坐姿演（`turn`/`spin`/`bow` 自己有 `seated` 分支，`wave`/`nod`/`shake`/`shiver` 只加脉冲）。
 * 故意不含 `flap`（扑腾 = `setMode('crouch')`，会从坐姿弹起来），也不含 `look`（它是一层姿态）。
 */
export const SIT_ACTS = new Set(['wave', 'nod', 'shake', 'shiver', 'bow', 'turn', 'spin'])

/**
 * 坐着的一拍：从同一张表里抽一次，**表情和上面那几个手势都接受**，其余（走/跑/跳/站起/睡…）
 * 抽到了就当发呆——坐着不起身。
 *
 * 返回 `{ kind: 'expr' | 'act', word }`，或者 null（这一拍什么都不做，歇 2–4 秒）。
 *
 * 2026-12-01 用户：中间试过一版"被拒就重抽"（`SIT_TRIES = 3`），当天回滚——他要的是
 * **留一点空挡**（单次抽，抽到不能做的就发呆，约一半的拍子），不是让她每拍都有事做；
 * 手势保留，坐着也能招手/点头/转圈，但不动身体。
 */
export function sitPick(plan, roam, random = Math.random) {
  const pick = pickIdle(tableFor(plan, roam), '', random)
  if (pick === 'expr') return { kind: 'expr', word: drawIdleFace(faceDistFor(plan, roam), random) }
  if (pick && SIT_ACTS.has(pick)) return { kind: 'act', word: pick }
  return null
}

/**
 * 一次自动坐下的收尾。`mt > dur` 时调用。
 *
 *   会睡（willSleep）      → 去 sleep，8–12 秒
 *   不会睡、又站不起来      → 原地续坐（to: 'stay'），续 6–9 秒
 *   否则                   → 回 idle（自己站起来，带个小弹跳）
 */
export function sitEnd({ willSleep, canStand, random = Math.random }) {
  if (willSleep) return { to: 'sleep', dur: 8 + random() * 4 }
  if (!canStand) return { to: 'stay', dur: 6 + random() * 3 }
  return { to: 'idle' }
}

/**
 * 一次自动睡觉的收尾。
 *
 *   站得起来 → wake（打哈欠，然后站着）
 *   站不起来 → 坐回去接着犯困（to: 'sit'，willSleep 恒为 true）
 *
 * 注意：命令式的 `【sleep】`（`dur: 1e9`）永远走不到这里，那是"一直睡"。
 */
export function sleepEnd({ canStand, random = Math.random }) {
  if (canStand) return { to: 'wake' }
  return { to: 'sit', dur: 6 + random() * 3, willSleep: true }
}
