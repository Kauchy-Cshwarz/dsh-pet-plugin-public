/**
 * 心情的算术：自然恢复（指数回基线）+ 睡觉（线性回血，封顶）。
 *
 * 为什么单独一个文件：宿主（`index.js`）要算、smoke 要断言，而这两边都不能靠"开窗口看"。
 * 纯函数，不碰网络、DOM、时钟——睡眠秒数和窗口从参数进来。
 *
 * 规则（2026-11-19 用户定）：
 *   · 清醒：每分钟朝基线挪 `gap × 0.12`（指数收敛，所以是**非线性**的）；
 *   · 睡觉：额外一条**线性**恢复，速度 = 自然恢复"平均速度"的 2 倍，最多到 `SLEEP_CAP`；
 *   · 睡着时不再向基线回落（否则 mood 高于基线时会被拉回去，永远上不了 90）；
 *   · 全局上限 `MOOD_MAX = 100`（面板/标记能到 100）；睡觉这条支路只到 `SLEEP_CAP = 90`。
 *
 * "平均速度"的定义：从 mood 0 回到基线，总变化 ÷ 总时间（按 0.88^n 收敛到 0.5 以下计）。
 */

/** 心情上限；面板、标记、存档读档都走 clampMood。 */
export const MOOD_MAX = 100
/** 睡觉这条支路的天花板（用户 2026-11-19："通过睡觉最多到 90"；全局上限仍是 100）。 */
export const SLEEP_CAP = 90
/** 清醒时每分钟朝基线挪的比例。 */
const DECAY = 0.12
/** 收敛判定：差距小于它就算到基线了（和 timer 里的旧阈值一致）。 */
const STOP_GAP = 0.5

/** 0–MOOD_MAX，保留一位小数。 */
export function clampMood(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(MOOD_MAX, Math.round(n * 10) / 10))
}

/**
 * 自然恢复的"平均速度"（点/分钟）：从 mood 0 回到基线，总变化 ÷ 总时间。
 * 基线越高，路越长、平均越快；基线 90 时约 2.20 点/分钟。
 */
export function averageRecovery(baseline) {
  const b = Number(baseline)
  if (!Number.isFinite(b) || b <= STOP_GAP) return 0
  const minutes = Math.log(STOP_GAP / b) / Math.log(1 - DECAY)
  return (b - STOP_GAP) / minutes
}

/** 睡觉时的心情恢复速度（点/分钟）= 2 × 自然恢复平均速度。 */
export function sleepRate(baseline) {
  return 2 * averageRecovery(baseline)
}

/**
 * 走一步（默认 60 秒）。
 *
 * @param {number} mood      当前心情
 * @param {number} baseline  当前好感档对应的基线
 * @param {number} sleepMs   这一分钟里睡了多久（毫秒，0..windowMs）
 * @param {number} windowMs  这一拍的长度（毫秒，默认 60000）
 * @returns {number}         新的心情（已 clamp）
 */
export function moodStep(mood, baseline, sleepMs = 0, windowMs = 60000) {
  const m = Number(mood) || 0
  const b = Number(baseline) || 0
  const window = Number(windowMs) > 0 ? Number(windowMs) : 60000
  const sleep = Math.max(0, Math.min(Number(sleepMs) || 0, window))
  const awake = window - sleep

  let next = m
  // 醒着的那部分：指数回基线（睡着的部分不走，见文件头）
  if (awake > 0) next += (b - m) * DECAY * (awake / window)
  // 睡着的那部分：线性回血，封顶 SLEEP_CAP；已经在上限之上就不动它
  if (sleep > 0 && m < SLEEP_CAP) next += sleepRate(b) * (sleep / window)

  if (next > SLEEP_CAP && m <= SLEEP_CAP) next = SLEEP_CAP
  return clampMood(next)
}
