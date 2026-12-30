/**
 * 页面这一侧的三个门，抽成纯函数（2026-11-27）——为的是能进 smoke：
 *
 *   1. 闹钟优先级：响铃期间模型给的 cue 一条都不触发（`offer()` / `offerFace()` 的第一道门）；
 *   2. 收尾点头：节拍/动作/延迟项/actq 全空才点（"这一轮说过字"那道门在宿主，见 `lib/cue-gates.js`）；
 *   3. 状态词：`shut`（自闭）/ `calm`（发呆）/ `free`（随便活动）是三选一的状态开关、立刻执行，
 *      不进动作队列（元素表里没有它们，进队会被当未知词丢掉——2026-11-27 20:3x 修的就是这个；
 *      2026-12-13 把原来的 shut/open 两个开关收成这三个）；
 *   4. 睡着时的表情：直接丢，不排队等醒来（2026-11-29 用户）。
 *
 * 这里不碰 DOM、不碰时钟、不碰队列状态，只吃布尔和数字。
 * 断言在 `scripts/smoke.mjs` §20 / `scripts/smoke-states.mjs`。
 */

/** 状态词（三选一）：写进正文就切状态，不进动作队列。 */
export const STATE_WORDS = new Set(['shut', 'calm', 'free'])

/** 收尾点头第二道门：节拍、动作、延迟项、actq 全空。任何一样还在演，这个头就不点。 */
export function closingReady({ beats = 0, queue = 0, deferred = 0, actq = false } = {}) {
  return !(Number(beats) > 0 || Number(queue) > 0 || Number(deferred) > 0 || !!actq)
}

/**
 * 一条 cue 该走哪条路。**顺序就是全部行为**，别乱调：
 *   闹钟（最高优先，只有 `alarm` 自己放行）→ 脸 → 状态词 → 非动作 → 动作队列
 *
 * 闹钟必须排在"脸"前面：响铃时连一条裸表情都不能闪一下（2026-11-27 用户 定）。
 */
export function routeOffer(item, { alarm = false, actQueueOn = true } = {}) {
  const word = String(item?.word ?? '')
  if (alarm && word !== 'alarm') return 'alarm-drop'
  if (item?.kind === 'face') return 'face'
  if (STATE_WORDS.has(word)) return 'state'
  if (item?.kind !== 'motion') return 'perform'
  return actQueueOn ? 'actq' : 'defer'
}

/**
 * 裸表情能不能立刻换。顺序：闹钟最先（响铃期间连一条裸表情都不能闪），然后**睡着**。
 *
 * 2026-11-29 用户：她睡着时模型发的表情**直接丢**，不许进 `faceQueue` 等醒来。
 * 原来是进了队列（`faceBlocked()` 把 sleep 当成"当前动作没演完"），于是睡着期间攒一堆脸、
 * 醒来一次全放出来——他 11-28 报的就是这个。**只管模型发的表情**：动作照旧进队列，
 * 会把她叫醒也可以；动作随附的那张脸（`item.face`）也不算这条门，脸是动作的属性。
 */
export function routeFace({ alarm = false, sleeping = false } = {}) {
  if (alarm) return 'alarm-face-drop'
  if (sleeping) return 'sleep-face-drop'
  return 'face'
}

/**
 * 甩出去的那一抛值不值得告诉她（2026-11-27 用户）：**高度从松手点往上算**，
 * 最高点不到 1/3 舞台高就当没甩，她那边一个字都不收到。
 * `rise` 是 body 在最高点报上来的上升高度（舞台像素），`stageH` 是舞台高度。
 */
export function throwWorthTelling({ rise = 0, stageH = 0, ratio = 1 / 3 } = {}) {
  return Number(rise) >= Number(stageH) * Number(ratio)
}

/**
 * 那一抛该报成什么（2026-12-10 用户 改）：够高 → `throw`（「把你甩了出去」）；
 * **在空中但不够高 → `toss`（「把你抛了一下」）**；贴地松手才是 `drop`（「把你放下来」，由 body 直接发；
 * 2026-12-20 起「贴地」= 离地 96*S 以内，门槛从 24*S 放宽）。
 *
 * 2026-12-28 用户 把报出去的档位收成 5 档：**不报**（没抛，`-v.y <= 700`，由 body 判）／
 * **抛**（`toss`，不到 1/3 舞台高）／**甩三档**（`throw`，见 `throwBand`）；甩那句不再报数字。
 *
 * 为什么不再降级成 `drop`：他连着"拎起来→抛出去→接住"六次，六次抛都被判成「放下」，
 * 说了的也不对。轻抛是抛，"放下"不是抛——两件事分开报。1/3 舞台高那条判据没动。
 */
export function throwKind(opts = {}) {
  return throwWorthTelling(opts) ? 'throw' : 'toss'
}

/**
 * 甩出去的三档模糊区间（2026-12-28 用户：报高度数字改成模糊的区间描述）：
 * 1/3–1/2 舞台高 → `low`（小半个屏幕）、1/2–2/3 → `mid`（半个屏幕）、≥2/3 → `high`（大半个屏幕）。
 * 不到 1/3 不算甩，返回 null；`stageH` 拿不到或高度不是数也返回 null（文案退回原句）。
 */
export function throwBand({ rise = 0, stageH = 0 } = {}) {
  const h = Number(stageH), r = Number(rise)
  if (!(h > 0) || !Number.isFinite(r)) return null
  const ratio = r / h
  if (ratio >= 2 / 3) return 'high'
  if (ratio >= 1 / 2) return 'mid'
  if (ratio >= 1 / 3) return 'low'
  return null
}

/** 三档甩的模糊说法（`lib/touch-local.js` 拼 `[touch]` 文案用）。 */
export const THROW_BAND_LABEL = { low: '小半个屏幕', mid: '半个屏幕', high: '大半个屏幕' }

/**
 * 页面往宿主转触觉时带的字段白名单（2026-12-14 修）：这里原来是一串手写的
 * `{kind, woke, asleep, x, w}`，`rise` 没列进去——body 明明在最高点量了高度，
 * 过这一层就没了，甩出去那句永远拼不出「最高飞到 N 点」。**加字段时同步这里。**
 * 2026-12-28：甩不再报数字，改由宿主按 `band` 拼三档区间；`rise` 仍原样带着（原始读数/排障）。
 * 值为 `undefined` 的键会被 `JSON.stringify` 丢掉，所以缺字段不会污染回包。
 */
export function touchBody(payload = {}, stageW) {
  return {
    kind: payload.kind,
    woke: payload.woke === true,
    asleep: payload.asleep === true,
    x: payload.x,
    w: stageW,
    rise: payload.rise,
    band: payload.band,
  }
}
