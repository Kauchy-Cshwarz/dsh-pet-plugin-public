/**
 * 气泡的发言：切段 + 打字机 + 停顿。
 *
 * 一条发言（一个 assistant 消息）的累积全文按**空行**切成几段，一次只显示一段：
 * 念完一段停 `segment` 毫秒，再换下一段；整条念完停 `rest` 毫秒才淡出。
 * 单个换行留在同一段里，只是换行（停 `sentence`）。
 *
 * 这里不碰 DOM，时间由调用方喂进来（`step(now)`），所以 `scripts/smoke.mjs` 能直接
 * 用假时钟测切段、段间停顿、3 秒停留、以及"新消息来了不把上一句掐在半路"。
 *
 * 为什么这样：她一条消息写几百字时，旧实现是一个气泡从头到尾念（还带 12 秒淡出），
 * 于是长段落念到一半就消失、细长的气泡又挡屏幕。切段之后每个气泡都短。
 */

/** 说话的节奏：字/秒、句末停顿、逗号停顿、段间停顿、整条念完停留。 */
export const SPEECH_DEFAULTS = Object.freeze({
  cps: 18,        // 每秒几个字（她这现在都是短句，18 比真人略快）
  sentence: 350,  // 。！？ 之后停多久
  clause: 150,    // ，、；： 之后停多久
  segment: 900,   // 一段念完 → 下一段之间停多久（"喘口气"）
  rest: 3000,     // 整条念完 → 淡出之前停留多久
})

/**
 * 念到这些字不出声：空白、半角/全角的逗号句号问号感叹号分号冒号省略号，以及顿号、引号、括号。
 * 照抄 Coopanion `web/pet-app.js` 的 `SILENT`（2026-12-10：说话声用它过滤，标点不发音）。
 */
export const SILENT = /[\s,.!?;:…，。！？；：、「」『』()（）]/

/**
 * 把发言切成段：空行（只含空白的行）分段，段首尾空白去掉。
 *
 * 返回 `{ start, end }` 下标区间，指回原文，这样打字进度可以一直用**整条发言**的
 * 全局下标，节拍（"念到第几个字才演这个表情"）不用跟着改。
 *
 * @param {string} text
 * @returns {Array<{start:number,end:number}>}
 */
export function segmentSpans(text) {
  const src = String(text ?? '')
  const spans = []
  let start = -1
  let end = -1
  let pos = 0
  for (const line of src.split('\n')) {
    const lineStart = pos
    const lineEnd = pos + line.length
    if (line.trim()) {
      if (start < 0) start = lineStart
      end = lineEnd
    } else if (start >= 0) {
      spans.push({ start, end })
      start = -1
    }
    pos = lineEnd + 1
  }
  if (start >= 0) spans.push({ start, end })
  return spans
}

/** 打字机：标点停多久。 */
function pauseAfter(ch, cfg) {
  if ('。！？!?'.includes(ch)) return cfg.sentence
  if ('，、；：,;:'.includes(ch)) return cfg.clause
  if (ch === '…') return cfg.sentence + 150
  if (ch === '\n') return cfg.sentence
  return 0
}

/**
 * 一个气泡的说话机。用法：
 *   const sp = createSpeech()
 *   sp.begin()          // 宿主说"新的一条发言开始了"（{t:'say',reset:true}）
 *   sp.push(text)       // 同一条发言的累积全文，可以推很多次
 *   sp.step(now)        // 每帧喂一次时间
 *   sp.view()           // 现在气泡里该显示的文字（只有当前这一段）
 *   sp.idle()           // 整条念完了吗（宿主靠它放开攒着的消息）
 *   sp.faded(now)       // 念完后又停够 rest，该淡出了吗
 *
 * @param {Partial<typeof SPEECH_DEFAULTS>} [options]
 */
export function createSpeech(options = {}) {
  const cfg = { ...SPEECH_DEFAULTS }
  configure(cfg, options)
  /** 每念出一个字回调一次（2026-12-10：说话声用它，一个字一声 Coopanion 的 babble）。 */
  const onChar = typeof options.onChar === 'function' ? options.onChar : null

  let text = ''            // 当前这条发言的累积全文
  let spans = []           // 它切出来的段
  let shown = 0            // 念到全文第几个字（全局下标，节拍用）
  let budget = 0           // 打字机的"字额度"，不足一个字就攒着
  let holdUntil = 0        // 标点停顿的截止时刻
  let seg = 0              // 当前是第几段
  let segHold = 0          // 段间停顿的截止时刻
  let finishedAt = 0       // 整条念完的时刻（0 = 还没念完）
  let pending = ''         // 新一条发言的文字：等这一段念完再换
  let fresh = false        // 下一次 push 是不是"新的一条发言"
  let last = 0             // 上一帧的时刻（算 dt）

  function configure(target, opts) {
    if (!opts) return
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined)
    const cps = num(opts.cps)
    if (cps > 0) target.cps = Math.min(60, Math.max(2, cps))
    const sentence = num(opts.sentencePauseMs ?? opts.sentence)
    if (sentence >= 0) target.sentence = Math.min(3000, sentence)
    const clause = num(opts.clausePauseMs ?? opts.clause)
    if (clause >= 0) target.clause = Math.min(2000, clause)
    const segment = num(opts.segmentPauseMs ?? opts.segment)
    if (segment >= 0) target.segment = Math.min(5000, segment)
    const rest = num(opts.endHoldMs ?? opts.rest)
    if (rest >= 0) target.rest = Math.min(10000, rest)
  }

  /** 换一条全新的发言：文字、进度、节拍全部从头开始。 */
  function start(next) {
    text = String(next ?? '')
    spans = segmentSpans(text)
    shown = 0
    budget = 0
    holdUntil = 0
    seg = 0
    segHold = 0
    finishedAt = 0
    pending = ''
    last = 0
  }

  /** 宿主：下一条发言开始了（旧的那条不立刻清掉，让它把当前这段念完）。 */
  function begin() { fresh = true }

  /** 宿主：这条发言的文字（累积全文）。 */
  function push(next) {
    const src = String(next ?? '')
    if (!src) return
    if (fresh) {
      fresh = false
      // 上一句还在打：等它把当前这段念完再换（不掐在半句上）
      if (text && !finishedAt && shown < text.length) { pending = src; return }
      start(src)
      return
    }
    // 还等着换新发言：新发言自己也在一点点长出来，先记着最新全文
    if (pending && src.startsWith(pending)) { pending = src; return }
    // 同一条发言的累积全文：接着往下写
    if (src.startsWith(text)) {
      text = src
      spans = segmentSpans(text)
      // 2026-11-21（"卡第一个字符"）：DSH 是一小片一小片推正文的，第一片常常只有一两个字。
      // 那一片若已经"念完"，finishedAt 就立在那儿，后面长出来的字全被 step() 开头的
      // `if (finishedAt) return` 挡住 —— 气泡永远停在第一个字，直到下一条发言。
      // 同一条发言又长出来了 = 它没结束：把"念完"撤掉，从停下的地方接着念。
      if (finishedAt) {
        finishedAt = 0
        last = 0
        if (seg >= spans.length) seg = Math.max(0, spans.length - 1)
      }
      return
    }
    start(src)
  }

  /** 每帧推进：打字、段间停顿、换段、收尾。 */
  function step(now) {
    if (!text || finishedAt) return
    if (!last) last = now
    const dt = Math.max(0, now - last)
    last = now
    if (seg >= spans.length) { finishedAt = now; return }
    const cur = spans[seg]
    if (shown < cur.start) shown = cur.start

    if (shown < cur.end) {
      if (holdUntil > now) return
      budget += (dt / 1000) * cfg.cps
      let typed = 0
      while (budget >= 1 && shown < cur.end) {
        const ch = text[shown]
        shown += 1
        budget -= 1
        typed += 1
        if (onChar) { try { onChar(ch, shown - 1) } catch { /* 声音坏了不该拖住气泡 */ } }
        const pause = pauseAfter(ch, cfg)
        if (pause) { holdUntil = now + pause; budget = 0; break }
      }
      if (typed && shown >= cur.end) {
        budget = 0
        // 最后一段打完就是整条念完；还有下一段/等着换新发言就先停一下
        if (!pending && seg + 1 >= spans.length) finishedAt = now
        else segHold = now + cfg.segment
      }
      return
    }

    // 这一段念完了（shown === cur.end），但还欠一次段间停顿
    if (pending || seg + 1 < spans.length) {
      if (!segHold) segHold = now + cfg.segment
      if (now < segHold) return
      segHold = 0
      if (pending) { start(pending); return }
      seg += 1
      shown = spans[seg].start
      budget = 0
      return
    }
    finishedAt = now
  }

  /** 气泡里现在该显示的文字：只有当前这一段，念到哪儿显示到哪儿。 */
  function view() {
    if (!text || seg >= spans.length) return ''
    const cur = spans[seg]
    const end = Math.min(shown, cur.end)
    if (end <= cur.start) return ''
    return text.slice(cur.start, end)
  }

  return {
    begin,
    push,
    step,
    view,
    configure: (opts) => configure(cfg, opts),
    /** 念到全文第几个字（宿主用它算"上一句被打断在哪儿"）。 */
    progress: () => shown,
    /** 这条发言一共几个字（进度回调的 total）。 */
    textLength: () => text.length,
    /** 整条发言念完了吗（还在打字或还攒着下一条都不算；没说过话算念完）。 */
    idle: () => (!text || !!finishedAt) && !pending,
    /** 念完又停够 rest 了吗（该淡出了）。 */
    faded: (now) => !!finishedAt && now - finishedAt >= cfg.rest,
    /** 现在这条发言念完的时刻（0 = 还没念完），排障用。 */
    finishedAt: () => finishedAt,
    /** 正在念第几段（0 起），排障用。 */
    segment: () => ({ index: seg, total: spans.length }),
    /** 当前这一段在全文里的区间，排障用。 */
    span: () => spans[seg] ?? null,
    config: () => ({ ...cfg }),
  }
}
