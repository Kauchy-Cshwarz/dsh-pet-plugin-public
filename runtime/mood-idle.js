/**
 * 心情 → 自选行动（身体里那个 `decide()`）的权重表。
 *
 * 纯函数：不碰 DOM、不碰时间、不读配置。给定一个心情分（0–100）就返回一张完整的表，
 * 所以能直接单测（`scripts/test-mood-idle.mjs`）。
 *
 * 规则（2026-11-18 与用户一起定的）：
 *   · 表情分三组：积极 / 中立（只有 neutral 一张）/ 消极。组与组之间的概率由三条线性函数决定，
 *     组内按下面的基准权重分（"定向抽"）。
 *   · 动作只有"积极 / 中立"两组（消极动作——晕、摇头、鞠躬、发抖——永不随机触发）。
 *   · 动作占抽签的 55%、表情 40%、发呆 5%。所以表和动作一样：先算动作的权重和，
 *     再让 expr / wait 按 40:55、5:55 跟着动作缩放，改动作时这两项不用动。
 *   · calm 模式不另做一张表：动作只留 sit，其余归零；表情里 neutral 权重 ×2 再归一化。
 *   · 心情 < 10 时 stand 权重归零（身体据此让她"坐下就起不来"，见 body.js 的 sit/sleep 收尾）。
 *   · 2026-11-19 用户改：中立组 sit .52→.40、stand .08→.20；坐下以后睡着的概率随心情线性下降
 *     （0.6→0，实现在 `packs/web/kit/idle.js` 的 `sitSleepChance`，这里只给权重）。
 */

/** 积极表情的组内基准权重（和为 1）。surprised / confused 也在积极组（2026-11-18 用户改的）。 */
export const FACE_POSITIVE = {
  happy: .30, wink: .15, love: .12, shy: .16, surprised: .08, excited: .10, confused: .05, determined: .04,
}

/** 消极表情的组内基准权重（和为 1）。sleepy 放在这里：困 = 没精神。 */
export const FACE_NEGATIVE = {
  sad: .20, cry: .06, angry: .12, sulk: .12, worried: .16, flustered: .12, scared: .08, sleepy: .14,
}

/** 积极动作的组内基准权重（和为 1）。 */
export const ACT_POSITIVE = {
  walk: .28, run: .12, look: .20, jump: .10, hop: .08, wave: .08, turn: .04, spin: .03, flap: .04, dance: .03,
}

/** 中立动作的组内基准权重（和为 1）：没有感情色彩，坐下/睡着/点头/站起。
 *  2026-11-19 用户改：sit .52→.40、stand .08→.20（她太容易坐着坐着睡着）。 */
export const ACT_NEUTRAL = { sit: .40, sleep: .26, nod: .14, stand: .20 }

/** 抽签里三块各占多少（加起来 1）。 */
export const SHARE = { expr: .40, wait: .05 }
const MOTION_TOTAL = 1 - SHARE.expr - SHARE.wait   // 0.55

/** 心情低到这个分以下，她坐下就不肯站起来。 */
export const STAND_MIN_MOOD = 10

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

/**
 * 积极组的总概率，分段线性（用户 2026-11-18 定的形状）：
 *   m ≤ 30  : 0
 *   30–50   : 0 → 0.4（斜率 0.02/点）
 *   50–100  : 0.4 → 1（斜率 0.012/点）
 */
export function positiveShare(mood) {
  const m = clamp(Number(mood) || 0, 0, 100)
  if (m <= 30) return 0
  if (m <= 50) return (m - 30) / 20 * 0.4
  return 0.4 + (m - 50) / 50 * 0.6
}

/**
 * 中立组的总概率：m=0 时 0.5，m=50 时 0.6，之后直接取 `1 − 积极`。
 * 后半段这样写是为了"三项加起来恒等于 1"是结构性的，不用再除一遍。
 */
export function neutralShare(mood) {
  const m = clamp(Number(mood) || 0, 0, 100)
  if (m <= 50) return 0.5 + m / 50 * 0.1
  return 1 - positiveShare(m)
}

/** 消极组 = 剩下的。m ≥ 50 时恒为 0。 */
export function negativeShare(mood) {
  return Math.max(0, 1 - positiveShare(mood) - neutralShare(mood))
}

/** 按权重抽一个键；空表返回 null。 */
function pick(weights, rnd = Math.random) {
  let total = 0
  for (const k in weights) total += Math.max(0, weights[k] || 0)
  if (!(total > 0)) return null
  let r = rnd() * total
  let last = null
  for (const k in weights) {
    const w = Math.max(0, weights[k] || 0)
    if (!w) continue
    last = k
    if ((r -= w) < 0) return k
  }
  return last
}

/** 归一化成"和为 1"的表；全零时返回 null。 */
function normalize(weights) {
  let total = 0
  for (const k in weights) total += Math.max(0, weights[k] || 0)
  if (!(total > 0)) return null
  const out = {}
  for (const k in weights) {
    const w = Math.max(0, weights[k] || 0)
    if (w) out[k] = w / total
  }
  return out
}

/**
 * 一张完整的自选行动方案。身体（`body.set({ idlePlan })`）只认这个形状：
 *
 *   {
 *     mood, canStand,
 *     actionsFree: { walk, run, look, jump, hop, wave, turn, spin, flap, dance, sit, sleep, nod, stand, expr, wait },
 *     actionsCalm: { sit, expr, wait },
 *     facesFree:   { neutral, happy, …, sleepy },   // 概率，和为 1
 *     facesCalm:   { … },                            // neutral ×2 后的概率
 *   }
 */
export function planFor(mood) {
  const m = clamp(Number(mood) || 0, 0, 100)
  const pos = positiveShare(m)
  const neu = neutralShare(m)
  const neg = negativeShare(m)

  /* ---- 表情：组间概率 × 组内基准权重 ---- */
  const faces = {}
  for (const k in FACE_POSITIVE) faces[k] = FACE_POSITIVE[k] * pos
  faces.neutral = neu
  for (const k in FACE_NEGATIVE) faces[k] = FACE_NEGATIVE[k] * neg

  /* ---- 动作：积极组占动作的 0.8·p，中立组占剩下；expr / wait 跟着动作缩放 ---- */
  const actPos = 0.8 * pos
  const actNeu = 1 - actPos
  const actions = {}
  for (const k in ACT_POSITIVE) actions[k] = ACT_POSITIVE[k] * actPos
  for (const k in ACT_NEUTRAL) actions[k] = ACT_NEUTRAL[k] * actNeu
  // 心情太低：站不起来。权重归零后中立组要在剩下的三张里重新分配
  if (m < STAND_MIN_MOOD) delete actions.stand
  const motion = Object.keys(actions).reduce((a, k) => a + actions[k], 0)
  if (motion > 0) {
    actions.expr = motion * SHARE.expr / MOTION_TOTAL
    actions.wait = motion * SHARE.wait / MOTION_TOTAL
  }

  const canStand = m >= STAND_MIN_MOOD

  /* ---- calm：动作只留 sit；表情 neutral ×2 ---- */
  const actionsCalm = {}
  if (actions.sit > 0) {
    actionsCalm.sit = actions.sit
    actionsCalm.expr = actions.sit * SHARE.expr / MOTION_TOTAL
    actionsCalm.wait = actions.sit * SHARE.wait / MOTION_TOTAL
  }
  const facesCalm = { ...faces }
  if (facesCalm.neutral) facesCalm.neutral *= 2

  return {
    mood: Math.round(m * 10) / 10,
    canStand,
    shares: { positive: pos, neutral: neu, negative: neg },
    actionsFree: actions,
    actionsCalm,
    facesFree: normalize(faces) ?? { neutral: 1 },
    facesCalm: normalize(facesCalm) ?? { neutral: 1 },
  }
}

/** 按权重抽一个键（测试和排障用；身体里 decide() 用的是自己那份同样逻辑）。 */
export { pick as pickWeighted }
