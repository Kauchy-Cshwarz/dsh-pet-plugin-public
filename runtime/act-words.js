/**
 * 动作词表（层 + 时长）：2026-12-07 从 runtime/act-queue.js 挪出来。
 *
 * 为什么要挪：宿主 index.js 也得知道"哪个词是姿态、哪个是手势、大概演多久"
 * （编舞工具要用），而结构检查不许 index.js 直接 import runtime/。
 *
 * 调度器（ActQueue）仍留在 runtime/act-queue.js：它从这里拿表，并且原样再导出一次，
 * 所以 pet-core / smoke 的 import 路径不用改。
 */

/** 姿态机：元素 → 属性。preemptible 就是交接正文里那张表的 ✅/❌。 */
export const POSES = {
  idle: { preemptible: true },
  walk: { preemptible: true },
  run: { preemptible: true },
  look: { preemptible: true },
  sit: { preemptible: true, hold: true },      // 命令式 sit 定 1 小时
  sleep: { preemptible: true, hold: true },    // 命令式 sleep 定 8 小时
  dance: { preemptible: false },
  dizzy: { preemptible: false },
  crouch: { preemptible: false, transition: true },
  land: { preemptible: false, transition: true },
  wake: { preemptible: false, transition: true },
  air: { preemptible: false, physical: true },
  drag: { preemptible: false, physical: true },
}

/** 手势槽：7 个词 —— 全部不可抢占，纯先来后到。 */
export const GESTURES = {
  wave: { preemptible: false },
  bow: { preemptible: false },
  flap: { preemptible: false },
  nod: { preemptible: false },
  shake: { preemptible: false },
  spin: { preemptible: false },
  shiver: { preemptible: false },
  turn: { preemptible: false },   // 转身在身体里也是转一下，没有独立手势
}

/** 词表 27 个动作 → 落在哪一层、占哪个元素。加词就在这里加一行。 */
export const WORDS = {
  // 内部占位：编排里"只动手势、不动姿态"的一拍用它撑时间（她用不到、也写不了这个词）。
  // 姿态层要有一条真条目才排得进队，`idle` 是最省事的那个：不占画面、演完立刻回 idle。
  idle: { layer: 'pose', element: 'idle' },
  stand: { layer: 'pose', element: 'wake' },
  jump: { layer: 'pose', element: 'crouch' },
  hop: { layer: 'pose', element: 'crouch' },
  look: { layer: 'pose', element: 'look' },
  turn: { layer: 'gesture', element: 'turn' },
  nod: { layer: 'gesture', element: 'nod' },
  shake: { layer: 'gesture', element: 'shake' },
  spin: { layer: 'gesture', element: 'spin' },
  sit: { layer: 'pose', element: 'sit' },
  sleep: { layer: 'pose', element: 'sleep' },
  dizzy: { layer: 'pose', element: 'dizzy' },
  walk: { layer: 'pose', element: 'walk' },
  run: { layer: 'pose', element: 'run' },
  'walk-left': { layer: 'pose', element: 'walk' },
  'walk-right': { layer: 'pose', element: 'walk' },
  'run-left': { layer: 'pose', element: 'run' },
  'run-right': { layer: 'pose', element: 'run' },
  'run-left-edge': { layer: 'pose', element: 'run' },
  'run-right-edge': { layer: 'pose', element: 'run' },
  'walk-left-edge': { layer: 'pose', element: 'walk' },
  'walk-right-edge': { layer: 'pose', element: 'walk' },
  'walk-center': { layer: 'pose', element: 'walk' },   // 2026-12-07：跳舞前先走到中间（body.js 的 doWord 直接算 W/2）
  wave: { layer: 'gesture', element: 'wave' },
  bow: { layer: 'gesture', element: 'bow' },
  shiver: { layer: 'gesture', element: 'shiver' },
  flap: { layer: 'gesture', element: 'flap' },
  dance: { layer: 'pose', element: 'dance' },
  alarm: { layer: 'gesture', element: 'flap', alarm: true },  // 闹钟：循环到戳停，第 1 档才停
}

/** 各元素大概演多久（毫秒）。hold 的两个是"按住不放"的替代：定一个很长的数。 */
/** 按词给的时长（同一个元素里 jump 和 hop 差别很大，光按元素分不准）。 */
export const WORD_MS = {
  // 2026-11-27 19:5x：用户 让跳 / 小跳 / 转身各延长一倍；19:5x 又让跳 / 小跳再延长一倍
  // 他要的是"两个动作开始播放的间隔"，不是动画快慢（动画已改回原速）
  // 19:5x 他拍板：跳 1.1 秒、小跳 1 秒
  // 20:1x 归位成 max(真实长度, 这个数)：小跳真实约 1.0 秒，填 1.2 秒就"隔得久一点点"
  // 20:2x 跳在实测 1.24 秒上 +0.2 → 1450，又 -0.1 → 1350（max 取 1.35）
  jump: 1350, hop: 1200, stand: 600, look: 1600, turn: 1200,
  walk: 2500, run: 1600, dance: 3200, dizzy: 1600, walk_left: 2500,
  // 走/跑要按真实路程给时长：走一段约 6 秒、走到边上约 20 秒、跑一段约 2.5 秒、跑到边约 6 秒。
  // 不给的话队列 5 秒就当它"卡住"放行，脸上的表情会在半路被撤掉。
  'walk-left': 6000, 'walk-right': 6000, 'walk-left-edge': 20000, 'walk-right-edge': 20000,
  'walk-center': 6000,   // 最多半屏，按走一段的量给；她可以自己用 dur 覆盖
  'run-left': 2500, 'run-right': 2500, 'run-left-edge': 6000, 'run-right-edge': 6000,
}

export const DURATION_MS = {
  nod: 700, shake: 700, spin: 600, turn: 600,
  wave: 1600, bow: 1600, flap: 1400, shiver: 1800,
  look: 1600,
  sit: 3600e3,     // 1 小时
  sleep: 28800e3,  // 8 小时
  idle: 0,         // 0 = 演完立刻回 idle
}

/**
 * 保险上限：`WORD_MS` 只是"猜"动作有多长，真正的出队靠身体报"演完了"（见 tick）。
 * 身体卡住、或者词对不上时，到点按这个放行，免得一个动作把队列堵死。
 */
export const capFor = (durMs) => Math.max(1500, (Number(durMs) || 0) * 2)

/** 走/跑带着的那张脸撑多久：长动作（走到边上二十秒），脸要跟到站。 */
export const MOVE_FACE_MS = 30000

/**
 * 跟着动作一起来的那张脸该撑多久（毫秒）；返回 **0 = 用身体自己的默认**（3.2 秒，犯困 4.4）。
 *
 *   · 走 / 跑：给足 `MOVE_FACE_MS`，到站时由 `clearFace()` 撤（见 pet-core 的 finished 分支）；
 *   · 命令式 `sit`：它是"按住不放"，`durMs` 是 1 小时——脸不能跟着喜欢一小时
 *     （2026-12-01 用户 报：【喜欢,坐下】之后喜欢一直不退，换一张单表情才恢复）。
 *     这里退回普通表情时长；带「特别」时按显式给的 10 秒（`explicitMs`）；
 *   · 其它：脸是动作的属性，撑满这个动作的时长。
 *
 * 注意 `sleep` 还是老行为（8 小时）——他没说要改，别顺手改。
 */
export function faceMsFor(word, durMs, explicitMs = 0) {
  const w = String(word ?? '').toLowerCase()
  if (/^(walk|run)/.test(w)) return MOVE_FACE_MS
  if (w === 'sit') {
    const ms = Number(explicitMs)
    return ms > 0 ? ms : 0
  }
  return Number(durMs) || 0
}

/** 词 → 表里的那一行（认不出来返回 null，调用方自己决定丢还是本地兜底）。 */
export function describe(word) {
  // 2026-11-27 19:5x：这里原来写 `WORD_MS[w.word]`，但 `WORDS` 的行里没有 `word` 字段，
  // 取到的一直是 undefined → 所有按词给的时长（跳/小跳/转身…）从来没生效过，姿态一律 durMs=0，
  // 队列直接把下一个动作放出来，靠的是旧路径那 900ms 一拍。用户 说"根本不是 3.6 秒，是 1 秒左右"就是这里。
  const key = String(word ?? '')
  const w = WORDS[key]
  if (!w) return null
  const table = w.layer === 'pose' ? POSES : GESTURES
  const el = table[w.element]
  if (!el) return null
  // 方向词（walk-left / run-right-edge …）没有自己的时长，按 walk / run 算
  const base = key.startsWith('walk') ? 'walk' : key.startsWith('run') ? 'run' : key
  return {
    word: key,
    layer: w.layer,
    element: w.element,
    preemptible: !!el.preemptible,
    physical: !!el.physical,
    transition: !!el.transition,
    hold: !!el.hold,
    alarm: !!w.alarm,
    durMs: WORD_MS[key] ?? WORD_MS[base] ?? DURATION_MS[w.element] ?? (w.layer === 'gesture' ? 1200 : 0),
  }
}
