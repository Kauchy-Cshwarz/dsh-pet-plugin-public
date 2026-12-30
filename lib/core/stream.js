/**
 * 文本流（2026-12-10 第 3 步，计划书 §4.4）：正文 / 思维缓冲、剥标记、say/think/state。
 *
 * 常开、薄：**不决定演什么**。它只负责
 *   · 把正文 delta 攒成气泡要念的全文（90ms 合流），`【】` / `<>` 标记原地剥掉；
 *   · 剥出来的 beats 交给宿主给的 `play(beats, batch)`（第 3b 步起是
 *     `lib/modules/body.js` 的 `play()`；body 关掉/不在就丢，标记照样不漏字）；
 *   · say / think / state 三类小纸条、`/pets/say`、`/pets/think`、只读的 `/pets/words`；
 *   · 正文被吞的判定（`session/event` + `bodyLostKind`）；要催话时走宿主给的
 *     `askToResend(text)`（outbox 留在 host，第二轮才搬）。
 *
 * 搬自 `lib/host.js` 与 `index.js`（2026-12-10 第 3 步）：`splitMarkers` /
 * `markerWords` / `MAX_MARKER` / `trimThought` / `THINK_MAX` 从 `index.js` 搬进来
 * （facts / docs-lint 不抠它们）。
 */

import { bodyLostKind } from '../cue-gates.js'

/** 括号里最多这么多字符，超了就不当标记（防止把一大段代码当标记）。 */
const MAX_MARKER = 40

/** 标记里的词；只要有一个词不认识就返回 null（= 这不是标记，是普通文字）。 */
function markerWords(content, WORD_SET) {
  const parts = String(content).split(/[,，、\s]+/).filter(Boolean)
  if (!parts.length || parts.length > 8) return null
  return parts.every((word) => WORD_SET.has(word)) ? parts : null
}

/**
 * 把一段原始正文切成「要显示的」「要扣住的尾巴」「顺带认出来的动作」。
 *   【happy,wave】早上好呀  → 动作 happy/wave，显示「早上好呀」
 *   你好<happy>呀           → 动作 happy，显示「你好呀」
 * 尾巴 = 一个还没闭合的括号（可能被流式分片切开），等下一片来了再判。
 */
function splitMarkers(src, WORD_SET) {
  const beats = []
  let shown = ''
  let i = 0
  while (i < src.length) {
    const lt = src.indexOf('<', i)
    const br = src.indexOf('【', i)
    const at = lt < 0 ? br : br < 0 ? lt : Math.min(lt, br)
    if (at < 0) break
    const close = src[at] === '<' ? '>' : '】'
    const end = src.indexOf(close, at + 1)
    if (end < 0) {
      const tail = src.slice(at)
      // 太长就不像标记了，当普通文字放过去（否则正文会一直卡着不出来）
      if (tail.length > MAX_MARKER + 1) { shown += src.slice(i); return { shown, held: '', beats } }
      return { shown: shown + src.slice(i, at), held: tail, beats }
    }
    const hit = markerWords(src.slice(at + 1, end), WORD_SET)
    if (!hit) { shown += src.slice(i, end + 1); i = end + 1; continue }
    shown += src.slice(i, at)
    i = end + 1
    // 记下每个词落在"要显示的文字"里的第几个字符：窗口等气泡念到那儿再演。
    // mk 是**一个标记一个号**（不是一词一个）：playBeats 按 mk 分组，
    // 【开心,招手】才能合成一条 cue（word=wave, face=happy），而不是表情、招手各一条。
    const mk = (beats.__mk = (beats.__mk ?? 0) + 1)
    for (const word of hit.slice(0, 4)) beats.push({ word, at: shown.length, mk })
  }
  if (i < src.length) shown += src.slice(i)
  return { shown, held: '', beats }
}

/** 思维链只留"第一层"：每段取第一句，总共最多这么多字。 */
const THINK_MAX = 40
/**
 * 把推理文本削成一句"她在琢磨什么"。
 * 规则：按空行/换行分段 → 每段去掉标记符号和列表序号 → 取第一句（到句末标点为止）→ 拼起来 → 截到 THINK_MAX。
 */
function trimThought(raw) {
  const parts = String(raw ?? '').split(/\n+/).map((s) => s.trim()).filter(Boolean)
  const firsts = []
  for (const part of parts) {
    const clean = part
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*_`>#]/g, ' ')
      .replace(/^\s*(?:[-+•]|\d+[.)、])\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean) continue
    const m = clean.match(/^[^。！？!?；;]{1,60}/)
    if (m) firsts.push(m[0].trim())
    if (firsts.join(' ').length >= THINK_MAX) break
  }
  let out = firsts.join(' ')
  if (out.length > THINK_MAX) out = out.slice(0, THINK_MAX) + '…'
  return out
}

const BODY_FLAG = '【正文】'

/**
 * @param {object} options
 * @param {object} options.ctx         插件 ctx
 * @param {object} options.cfg         合并后的配置（只读 `react`）
 * @param {object} options.diag        诊断对象（bodyLost / thinkTail）
 * @param {Function} options.route     传输层的 route（已包 guard）
 * @param {Function} options.send      传输层的广播
 * @param {object} options.session     会话层（只调 `isHer` / 读 `boundId`）
 * @param {Function} options.onSay     `(text)`：有字进气泡了（宿主记"气泡在念"的状态）
 * @param {Function} options.isBusy    `() => boolean`：她这一轮还在跑（sayLocal 用）
 * @param {Function} options.askToResend `(text)`：正文被吞时催一句（走宿主的 outbox）
 * @param {Function} options.play      `(beats, batch)`：把剥出来的节拍交给执行器
 * @param {Function} options.onToolCall `(name)`：模型调工具时摆个姿势（动作侧在 body）
 * @param {object} options.WORD_SET    标记白名单（英文名 / 中文名 / 别名）
 * @param {object[]} options.EXPRESSIONS  表情表（`/pets/words` 用）
 * @param {object[]} options.MOVES        动作表（`/pets/words` 用）
 * @param {object[]} options.MODIFIERS    程度词表（`/pets/words` 用）
 * @param {Function} options.verbose      带一句说明的写法（`/pets/words` 用）
 */
export function createStream({
  ctx, cfg = {}, diag = {}, route, send, session,
  onSay, isBusy, askToResend, play, onToolCall,
  WORD_SET = new Set(), EXPRESSIONS = [], MOVES = [], MODIFIERS = [],
  verbose = (item) => item.label,
}) {
  const disposers = []

  // 一段话往往是几十上百个 delta 拼起来的，攒一下再发，避免页面被刷爆
  /**
   * 正文 = 她要说的话。
   *
   * 模型一次回复会被切成很多 delta 片，这里攒 90ms 再发（约 11 帧/秒，跟气泡打字机同频）。
   * 每次发的是**累积全文**：页面那边是替换显示，发增量只能看到最后一小段。
   *
   * 正文里的 【happy,wave】 / <happy> 是"让她演一下"的标记，会被原地吃掉并变成动作；
   * 没闭合的括号先扣在 held 里，等下一片来了再判（标记经常被分片切开）。
   */
  let textBuffer = ''   // 已经确定要显示的正文（累积全文）
  let held = ''         // 还没法判定的尾巴：可能是个没写完的标记
  let flushTimer = 0
  let thinkRaw = ''     // 思维链原文（只用来削出"第一层"显示）
  let msgBatch = ''     // 这一次发言的批次号：标记节拍都带着它，窗口据此"后来覆盖先来"

  /* 正文被吞的兜底（用户 2026-11-26 报：思维链很完整，气泡却空白）。
     他让鱼在开口前先在思维链里立一行【正文】——等于"我本来要说"的旗子。
     2026-11-29 起判定读 `session/event` 的 `assistant/message`，不再数气泡的字
     （见 `lib/cue-gates.js` 的 `bodyLostKind` 和下面的会话监听）。
     催话有闸：60 秒内不重复、连着两次没接住就停手，免得来回空转烧 token。 */
  let saidChars = 0     // 这一轮真正进了气泡的字数（0 = 整轮一个字没说出去）
  let headProbe = ''    // 一条消息的开头几个字：用来判/剥最前面的【正文】旗子（null = 已经判完了）
  let bodyRetryAt = 0   // 上次催话的时间
  let bodyRetryN = 0    // 连着催了几次（她说出字就清零）
  /** 思维链最后一行以【正文】开头 → 返回旗子后面那段（可能为空串）；不是旗子 → null。 */
  const bodyFlagTail = (raw) => {
    const lines = String(raw ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const last = lines[lines.length - 1]
    if (!last) return null
    const clean = last.replace(/^[*_`>#\s-]+/, '').replace(/[*_`\s]+$/, '')
    if (!clean.startsWith(BODY_FLAG)) return null
    return clean.slice(BODY_FLAG.length).replace(/^[:：,，\s]+/, '')
  }
  const newBatch = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`

  const flushText = () => {
    if (!textBuffer) return
    // 有字要念 = 气泡忙起来了；页面念完会回一条 `window-speech {idle:true}` 把它清掉
    onSay?.(textBuffer)
    send({ t: 'say', text: textBuffer })
  }
  /** 思维链：只发削过的"第一层"，窗口用小字单独显示，不混进台词。 */
  const flushThink = () => {
    const text = trimThought(thinkRaw)
    if (text) send({ t: 'think', text })
  }
  const flushAll = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = 0 }
    flushText()
    flushThink()
  }
  const scheduleFlush = () => {
    if (flushTimer) return
    flushTimer = setTimeout(flushAll, 90)
  }
  const pushText = (text) => {
    // 她的新规矩是"开口前写【正文】"。她有时把旗子写进**正文**最前面（气泡里会念出"【正文】"），
    // 那不是台词，是旗子：剥掉再显示。分词边界会把它切开（"【正" + "文】在的"），开头几个字先攒着判。
    // 只看 `headProbe`：判过一次就置 null，正中间出现的【正文】一律当普通文字。
    if (headProbe !== null) {
      const probe = headProbe + String(text)
      // 还是半个旗子：先扣着，等下一片
      if (BODY_FLAG.startsWith(probe)) { headProbe = probe; return }
      if (probe.startsWith(BODY_FLAG)) { text = probe.slice(BODY_FLAG.length); headProbe = null }
      else { text = probe; headProbe = null }
      if (!text) return
    }
    const base = textBuffer.length
    const { shown, held: tail, beats } = splitMarkers(held + String(text), WORD_SET)
    held = tail
    if (beats.length) {
      // 2026-11-28（用户 报：换行后的动作不执行）：标记写在正文最后一个空行之后时，
      // `at` 会把气泡**永远不会念**的尾部空行也算进去（speech 的段只到最后一个非空行，
      // 念到那儿就 finished，`progress()` 再也长不动），节拍永远等不到 → 动作表情全哑。
      // 所以位置按"可见文字"截一下：超过最后一个可见字的，落在它后面（念完最后一个字再演）。
      const reach = (textBuffer + shown).replace(/[ \t\r\n]+$/, '').length
      play?.(beats.map((b) => ({ word: b.word, at: Math.min(base + b.at, reach), mk: b.mk })), msgBatch)
    }
    if (!shown) return
    textBuffer += shown
    // 真有字进气泡了：这一轮不算"正文被吞"，催话的计数也清零（她接住了）
    if (shown.trim()) { saidChars += shown.trim().length; bodyRetryN = 0 }
    scheduleFlush()
  }

  /** 状态小纸条（同样是事件驱动的）。 */
  const sendState = (state) => send({ t: 'state', state, src: 'evt' })

  /** 直接把她的一句话塞进气泡（和 `/pets/say?reset=1` 同一条路）。 */
  const sayLocal = (text) => {
    if (!text || isBusy?.()) return false
    textBuffer = ''
    held = ''
    thinkRaw = ''
    headProbe = ''
    msgBatch = newBatch()
    send({ t: 'say', reset: true })
    send({ t: 'think', reset: true })
    pushText(text)
    flushAll()
    return true
  }

  /* ---------------- 3. 把 DSH 的事件翻译成小纸条（文本/思维这一半） ---------------- */

  const wordsRoute = (req, res) => {
    const md = `表情：${EXPRESSIONS.map(verbose).join('、')}\n\n动作：${MOVES.map(verbose).join('、')}`
      + `\n\n程度：${MODIFIERS.map(verbose).join('、')}`
    if (new URL(req.url ?? '/', 'http://x').searchParams.get('format') === 'md') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(md)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(JSON.stringify({ expressions: EXPRESSIONS, moves: MOVES, modifiers: MODIFIERS, markdown: md }))
  }

  /* ---------------- 排障：模拟一段流式正文 ----------------
     GET /pets/say?text=早上好            → 走和模型输出完全相同的解析/合流路径
     GET /pets/say?reset=1&text=【happy】… → 先清空再发（= 新的一段话开始）
     用来单独验证气泡和标记，不用真的开一轮对话。 */
  const sayRoute = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.searchParams.get('reset') === '1') {
      textBuffer = ''
      held = ''
      thinkRaw = ''
      headProbe = ''   // 新一段发言：重新判开头有没有【正文】旗子
      msgBatch = newBatch()
      send({ t: 'say', reset: true })
      send({ t: 'think', reset: true })
    }
    const text = url.searchParams.get('text') ?? ''
    if (text) pushText(text)
    flushAll()
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: true, says: textBuffer }))
  }

  /* ---------------- 排障：单独喂一句"思维"（不经过模型，用来看小字显示） ----------------
     GET /pets/think?text=在想要不要理他&reset=1 */
  const thinkRoute = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.searchParams.get('reset') === '1') send({ t: 'think', reset: true })
    const text = url.searchParams.get('text') ?? ''
    if (text) {
      thinkRaw = text
      flushThink()
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: true, think: trimThought(thinkRaw) }))
  }

  /** 挂路由 + 订阅文本事件。只在 `host.start()` 里叫一次。 */
  const install = () => {
    // 词表（只读）：给预览页、给她读的 `规则\动作与表情.md` 生成用。
    //   GET /pets/words           → { expressions:[{word,label,hint}], moves:[…], markdown }
    //   GET /pets/words?format=md → text/plain，就是 `动作与表情.md` 里那三段
    ctx.effect(() => route({ kind: 'exact', path: '/pets/words', handler: wordsRoute }))
    ctx.effect(() => route({ kind: 'exact', path: '/pets/say', handler: sayRoute }))
    ctx.effect(() => route({ kind: 'exact', path: '/pets/think', handler: thinkRoute }))

    if (!cfg.react) return

    // 模型开始/结束一轮：这里只管"这一轮说过几个字"，忙不忙/outbox 在 host。
    disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      if (!session.isHer(agent)) return
      // 新一轮：把"这一轮说过几个字"清零，收工时靠它判断正文是不是被吞了
      if (status === 'running') saidChars = 0
    }))

    // 逐 token 的流：新的一段话开始时清空气泡，边说边把字推过去
    disposers.push(ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (!session.isHer(agent)) return
      if (!frame) return
      if (frame.type === 'start') {
        textBuffer = ''
        held = ''
        thinkRaw = ''
        headProbe = ''   // 新一段发言：重新判开头有没有【正文】旗子
        msgBatch = newBatch()   // 新的一段发言 = 新批次：窗口会丢掉上一段没演完的节拍
        send({ t: 'say', reset: true })
        send({ t: 'think', reset: true })
        return
      }
      if (frame.type === 'end') {
        // 收尾：没闭合的括号当普通文字显示，别把正文留在缓冲里
        if (held) { textBuffer += held; held = '' }
        flushAll()
        return
      }
      if (frame.type !== 'chunk') return
      const c = frame.chunk
      if (!c) return
      if (c.type === 'text-delta') pushText(c.text)
      else if (c.type === 'reasoning-delta') { thinkRaw += String(c.text ?? ''); scheduleFlush() }
      else if (c.type === 'block-start' && c.blockType === 'reasoning') sendState('thinking')
      else if (c.type === 'tool-call-delta' && c.name) onToolCall?.(c.name)
      // 说明：这里只"看"，不改任何决策；waterfall 事件我们一律原样放行
    }))

    /* 正文被吞：读她这条会话里**已提交**的 `assistant/message`，不看气泡。
       判据在 `lib/cue-gates.js` 的 `bodyLostKind`（有 text 块=说过；只有 reasoning
       + 旗子 + 没调工具=被吞）；这里只负责收事件、按闸催。 */
    let bodyTurn = { text: false, reasonOnly: false, tool: false, flagged: null }
    const nudgeBodyLost = () => {
      const kind = bodyLostKind({
        hasText: bodyTurn.text, hasReasoning: bodyTurn.reasonOnly,
        sawTool: bodyTurn.tool, flagged: bodyTurn.flagged !== null,
      })
      if (kind !== 'lost') return
      const after = String(bodyTurn.flagged ?? '').slice(0, 60)
      const mark = (extra) => { diag.bodyLost = { at: Date.now(), after, via: 'session/event', ...extra } }
      const quiet = Date.now() - bodyRetryAt > 60000
      const tries = bodyRetryN + 1
      // 开关关着：只留痕迹（`/pets/diag.bodyLost` 能看到"本来会催"），不往她会话里发话
      if (!cfg.bodyNudge) mark({ try: bodyRetryN, skipped: 'off' })
      else if (quiet && tries <= 2) {
        bodyRetryAt = Date.now(); bodyRetryN = tries
        mark({ try: tries })
        // 走 outbox：她这会儿 herBusy 还是 true，等这一轮收干净、气泡忙完再送进去
        askToResend?.('[正文] 你上一句的正文没发出去，气泡是空的。想说就再说一遍；本来就不想理他就别回。')
      } else mark({ try: bodyRetryN, gaveUp: true })   // 60 秒内催过 / 连催两次都没接住：不空转
    }
    disposers.push(ctx.on('session/event', (record, ev) => {
      if (record?.id !== session.boundId) return
      const type = ev?.type
      if (type === 'turn/start') { bodyTurn = { text: false, reasonOnly: false, tool: false, flagged: null }; return }
      if (type === 'tool/call') { bodyTurn.tool = true; return }
      if (type === 'assistant/message') {
        const blocks = ev.data?.message?.content ?? []
        if (blocks.some((b) => b?.type === 'text' && String(b.text ?? '').trim())) { bodyTurn.text = true; return }
        const reason = blocks.filter((b) => b?.type === 'reasoning').map((b) => String(b.text ?? '')).join('\n')
        if (reason.trim()) { bodyTurn.reasonOnly = true; bodyTurn.flagged = bodyFlagTail(reason) }
        return
      }
      if (type === 'turn/end') nudgeBodyLost()
    }))

    disposers.push(ctx.on('agent/turn-stopping', ({ agent }) => {
      if (!session.isHer(agent)) return
      // 有些流没有 end 帧，收工时兜底把尾巴放出来
      if (held) { textBuffer += held; held = '' }
      flushAll()
      // 每次收工都留一笔"思维链最后一行"：验"她是不是真的把【正文】立在最后一行"就靠它
      // （补丁只认最后一行；她要习惯写在中间，这里会先露馅，不用等正文真的丢了才知道）
      const thinkLines = String(thinkRaw).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      diag.thinkTail = {
        at: Date.now(), chars: thinkRaw.length, lines: thinkLines.length,
        last: (thinkLines[thinkLines.length - 1] ?? '').slice(0, 80),
      }
      sendState('done')
    }))
  }

  /** 插件卸载 / 关掉：清掉合流定时器、退订事件。 */
  const dispose = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = 0 }
    for (const dispose of disposers) { try { dispose?.() } catch {} }
    disposers.length = 0
  }

  return { install, dispose, sayLocal, sendState, get saidChars() { return saidChars } }
}
