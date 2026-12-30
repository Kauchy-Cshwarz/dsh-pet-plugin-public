/**
 * 动作排队的新骨架（2026-11-27，用户 定的方案；已接进 pet-core，cfg.actQueue 关掉时回退旧 idleGate）
 *
 * 规矩见 `_knowledge/交接/鱼的动作/交接正文.md` 已定 4：
 *   - 两个队列：姿态（pose）、手势（gesture）。脸不排队，是动作的属性（这里不管）。
 *   - 第 1 档（戳/摸/拎/摔）：永远立刻，一到就清空两个队列全部。
 *   - 第 2 档（模型标记 / 自选生成）：同一档、先来后到。
 *   - 当前元素可抢占（✅）→ 新来的顶掉它；不可抢占（❌）→ 排到队尾。
 *   - 同一批标记内部一律排队，不互相顶。
 *   - 物理态（腾空、被拎）里第 2 档的动作直接丢，不排队。
 *
 * 这个文件只放表和纯调度，不碰渲染、不碰 DOM，方便单测。
 */

import { POSES, GESTURES, WORDS, WORD_MS, DURATION_MS, capFor, MOVE_FACE_MS, faceMsFor, describe } from './act-words.js'

// 词表本体搬到 lib/ 之后（2026-12-07），原来的 import 路径保持可用：
// pet-core 的 `describe`、smoke 的 `ActQueue/describe`、index.js 的 `WORDS` 都还从这两个文件拿。
export { POSES, GESTURES, WORDS, WORD_MS, DURATION_MS, capFor, MOVE_FACE_MS, faceMsFor, describe }


/**
 * 一拍占多久：max(动作本身, 挂上来的手势总长) + 拍后空档。
 *
 * 为什么要管手势：正文标记这条路上没有回执，写错了也弹不回去（2026-12-07 用户：
 * 「长度不匹配直接弹回」只对工具成立）。所以这里让这一拍**跟着手势演完**——
 * 否则拍一结束宿主就会把还没放的手势撤掉，第二个手势凭空消失。
 * 编舞工具那边不靠这条兜底：长度不匹配在 `lib/dance.js` 就被拒了。
 */
const gestureSpan = (list = []) => list.reduce((s, w) => s + (Number(describe(w)?.durMs) || 1200), 0)
const spanOf = (entry) => Math.max(Number(entry?.durMs) || 0, gestureSpan(entry?.gestures ?? [])) + (Number(entry?.gapMs) || 0)

/**
 * 两个队列的调度器。只管"谁在演、下一个是谁"，不执行任何东西。
 *
 *   push(job)      → { action, starts, dropped }   action: start/preempt/queue/drop
 *   tick(now)      → 当前项到点就收，返回收掉的那个（没有就 null），顺手把下一个放上台
 *   clearAll()     → 第 1 档：清空两个队列全部，返回被清的项
 *
 * 2026-12-07 手势吸附（用户 定）：一个标记里的手势挂在**同一标记的姿态**条目上
 * （`gestures: [...]`），姿态开演那一刻才放；没有姿态可挂的手势仍单独进手势层。
 * 条目还多了三个可选字段：
 *   · `gapMs`  —— 这一拍演完后再空多久（编排用，默认 0）
 *   · `timed`  —— 按时间收，不看身体（编排的每一拍都是 timed：坐下/睡觉不会自己回 idle，
 *                 按身体收会卡在 cap 上等两小时）
 *   · `key`    —— 调用方给的标记，用来在一拍被顶掉时追回还没放的手势
 */
export class ActQueue {
  constructor(now = 0) {
    this.layers = {
      pose: { current: null, queue: [] },
      gesture: { current: null, queue: [] },
    }
    this.now = now
    this.batch = 0
  }

  /** 一批标记 = 一个来源事件；同一批内部不互相顶。 */
  newBatch() { return ++this.batch }

  push(job, now = this.now) {
    this.now = now
    const d = typeof job === 'string' ? describe(job) : { ...describe(job.word), ...job }
    if (!d) return { action: 'drop', reason: 'unknown-word', starts: null, dropped: [] }
    const L = this.layers[d.layer]
    if (!L) return { action: 'drop', reason: 'unknown-layer', starts: null, dropped: [] }

    // 手势只在姿态层当"附件"；手势层自己的条目、物理态，一律不带附件
    const gestures = d.layer === 'pose' && Array.isArray(d.gestures)
      ? d.gestures.map((x) => String(x ?? '').trim()).filter(Boolean)
      : []
    const gapMs = Math.max(0, Number(d.gapMs) || 0)
    const entry = { ...d, at: now, batch: d.batch ?? this.batch, gestures, gapMs }
    // 这一拍占多久：动作本身的时长 + 拍后空档。timed 的条目就按它收。
    const span = spanOf(entry)
    // capMs：这一拍允许的最长等待（默认按时长×2）。走「走到中间」这种走到为止的拍要放宽。
    const capMs = Number(d.capMs) || capFor(span)

    // 物理态（腾空/被拎）：第 2 档一律丢，不排队
    if (d.physical) return { action: 'drop', reason: 'physical', starts: null, dropped: [] }

    const cur = L.current
    if (!cur) {
      L.current = { ...entry, seen: false, minAt: now + span, capAt: now + capMs }
      return { action: 'start', starts: L.current, dropped: [] }
    }

    const sameBatch = cur.batch === entry.batch
    if (cur.preemptible && !sameBatch) {
      // 顶掉当前项时，同层排着的旧项一起作废：它们是上一批的尾巴，
      // 留着的话等这一条演完会把旧动作又演一遍（20 连 run 后面坐了一小时还会接着跑）。
      const stale = L.queue.splice(0)
      L.current = { ...entry, seen: false, minAt: now + span, capAt: now + capMs }
      return { action: 'preempt', starts: L.current, dropped: [cur, ...stale] }
    }

    L.queue.push(entry)
    return { action: 'queue', starts: null, dropped: [] }
  }

  /**
   * 出队判据（2026-11-27 用户 定）：**动作演完了才出队**，那个常数只当保险上限。
   *
   *   obs = { mode, pulse }：身体这一帧报上来的状态（`layout()`）。
   *   姿态：先看到它离开过 idle（进 crouch/air/walk/dance…），再回到 idle = 演完了。
   *         命令式 sit / sleep 是"按住不放"，不算演完，只能被顶掉。
   *   手势：先看到过 pulse，pulse 没了 = 演完了。
   *   **编排（`timed`）**：不看身体，到点就收 —— 坐下/睡觉不会自己回 idle，
   *         按身体收会一直等到 cap（两小时）。时间就是编排里写的那一拍。
   *   **间隔 = max(动作真实长度, 词表里填的数)**：演完了还要等 `minAt` 到（用户 要的"隔久一点"就是调那个数）；
   *   到 capAt 还没演完（身体卡住/词认错），照样放它走，记 core-actq-cap。
   */
  tick(now = this.now, obs = {}) {
    this.now = now
    const finished = []
    const started = []
    for (const name of ['pose', 'gesture']) {
      const L = this.layers[name]
      const cur = L.current
      if (!cur) continue
      let done = false, why = ''
      const mode = obs.mode ?? null
      const pulse = obs.pulse ?? null
      if (cur.timed) {
        // 编排的一拍：到点就是演完了，身体怎么变都不改判据
        if (now >= (cur.minAt || 0)) { done = true; why = 'timed' }
      } else if (name === 'pose') {
        if (cur.hold) {
          // 坐下/睡着：先确认她真的进了这个姿态，之后"醒了/站起来了"（mode 变了）才算完
          if (mode && mode === cur.element) cur.seen = true
          if (cur.seen && mode && mode !== cur.element) { done = true; why = 'left-hold' }
        } else {
          if (mode && mode !== 'idle') cur.seen = true
          if (cur.seen && mode === 'idle') { done = true; why = 'idle' }
        }
      } else {
        if (pulse) cur.seen = true
        if (cur.seen && (!pulse || pulse !== cur.element)) { done = true; why = 'pulse-end' }
      }
      // 走到为止的拍：1.5 秒内身体都没动（被拎着/忙），别把整段堵 20 秒
      if (!done && cur.waitArrive && !cur.seen && now - (cur.at || 0) >= 1500) { done = true; why = 'no-move' }
      if (!done && cur.capAt && now >= cur.capAt) { done = true; why = 'cap' }
      // max()：演完了也不算完，还没到词表里那个数就再等等（他要的"隔久一点"）。
      // 例外：被顶掉/站起来了（left-hold）、到了上限的、以及编排的 timed 拍（它本来就是这个数），不再等。
      if (done && why !== 'cap' && why !== 'left-hold' && why !== 'timed' && cur.minAt && now < cur.minAt) { done = false; why = '' }
      if (!done) continue
      finished.push({ ...cur, why })
      L.current = L.queue.shift() ?? null
      if (L.current) {
        const span = spanOf(L.current)
        L.current = { ...L.current, seen: false, minAt: now + span, capAt: now + (Number(L.current.capMs) || capFor(span)) }
        started.push(L.current)
      }
    }
    return { finished, started }
  }

  /** 第 1 档：清空全部（含不可抢占的），返回被清掉的项。 */
  clearAll() {
    const dropped = []
    for (const name of ['pose', 'gesture']) {
      const L = this.layers[name]
      if (L.current) dropped.push(L.current)
      dropped.push(...L.queue)
      L.current = null
      L.queue.length = 0
    }
    return dropped
  }

  /** 两层里还有没有东西：当前项或排队项都算。收尾点头要等它空（见 pet-gates.js 的 closingReady）。 */
  busy() {
    return ['pose', 'gesture'].some((n) => {
      const L = this.layers[n]
      return !!L.current || L.queue.length > 0
    })
  }

  /** 诊断用：现在台上是谁、各层排了几个。 */
  snapshot() {
    const out = {}
    for (const [name, L] of Object.entries(this.layers)) {
      out[name] = { current: L.current ? L.current.word : null, queued: L.queue.map((x) => x.word) }
    }
    return out
  }
}
