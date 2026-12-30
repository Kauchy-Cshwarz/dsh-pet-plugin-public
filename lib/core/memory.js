/**
 * 记忆层：人格源 + 提示词渲染 + pending 状态 + 召回端口（2026-12-10 第 2 步）。
 *
 * 常开，不归任何可关模块。硬规则（计划书 §3）：
 *   · **只有这里能拼出进提示词的文本**；`surface` 只把 `promptText()` 塞进 section；
 *   · `persona.md` 每次组装现读，缺失才回 `persona-fallback.js` 的兜底；
 *   · `pendingState`（note/take/restore/merge）整段从 `lib/host.js` 搬来，逐条行为不变；
 *   · `recall` 是端口：host 用 `useRecall(fn)` 把 `lib/recall-cards.js` 接进来；
 *     没接就什么都不做（2026-12-10 晚接的，口径见已定 6/7/8/16）。
 *
 * 唯一会跟模块变的提示词是 `pet_dance` 那句：`markerRules(hasChoreo)` 按开关拼进/去掉，
 * 其余行原位原文不动（已定 3）。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PET_PERSONA } from '../persona-fallback.js'

/**
 * @param {object} options
 * @param {object} options.cfg           合并后的配置（只读 `danceTool`）
 * @param {object} options.diag          诊断对象（pending 状态写这里）
 * @param {string} options.PLUGIN_DIR    插件目录（`persona.md` 在这里）
 * @param {string} options.THINKING_ZH   “用中文思考”那句（文本归 index.js，别搬）
 * @param {string[]} options.MARKER_RULES_BASE  标记规则里 `pet_dance` 之前的行
 * @param {string} options.MARKER_RULE_DANCE    `pet_dance` 那一整句（跟编舞开关走）
 * @param {string[]} options.MARKER_RULES_REST   `pet_dance` 之后的行
 * @param {Function} [options.hasChoreo] 编舞开没开（host 按 `modules.body` + `danceTool` 算）
 */
export function createMemory({
  cfg = {}, diag = {}, PLUGIN_DIR, THINKING_ZH,
  MARKER_RULES_BASE = [], MARKER_RULE_DANCE = '', MARKER_RULES_REST = [],
  hasChoreo: hasChoreoFn,
}) {
  /** 人格文件绝对路径（`persona.md` 直接改，下一轮就生效，不用重载）。 */
  const PERSONA_FILE = join(PLUGIN_DIR, 'persona.md')

  /** 人格文本：优先读 `persona.md`；读不到 / 空文件才用兜底。 */
  const petPersonaText = () => {
    try {
      const raw = readFileSync(PERSONA_FILE, 'utf8').trim()
      if (raw) return raw
    } catch { /* 没有文件就用兜底 */ }
    return PET_PERSONA
  }

  /** 编舞开没开：host 传判定（`modules.body` 关 → choreo 自动关）；没传就只看旧的 `danceTool`。
   *  第 6 步换成 `modules.choreo`。 */
  const hasChoreo = () => (typeof hasChoreoFn === 'function' ? hasChoreoFn() : cfg.danceTool !== false)

  /**
   * 标记规则（“管规则的规则”，不是词表）。
   * `hasChoreo` 只决定 `pet_dance` 那一句在不在；其余行按原顺序、原文拼回。
   */
  const markerRules = (hasChoreoOn) => [
    ...MARKER_RULES_BASE,
    ...(hasChoreoOn ? [MARKER_RULE_DANCE] : []),
    ...MARKER_RULES_REST,
  ].join('\n')

  /** 她这一轮收到的系统提示正文：人格 + 标记规则 + 中文思考。全开时与基线逐字相同。 */
  const promptText = () => [petPersonaText(), markerRules(hasChoreo()), THINKING_ZH].join('\n\n')

  /* ---- 状态消息先攒着，并到「他发的下一句」上一起发（2026-12-01 临时） ----
     心情/态度跨档本来各发一条 user 消息；分界点附近会连发好几条。这里改成只排队，
     等下一次 pre-step 有新的用户消息进来时，作为**同一个消息的第二个 text 块**贴上去。
     记忆管理agent把状态机制改好之后，这一段连同 pendingState 一起删。 */
  const pendingState = []

  /* ---- 「现算」的 note：送达那一刻才算文本（2026-12-13 修 `[pet.body]` 只送旧快照） ----
     `note()` 攒的是**字符串**，也就是"变化那一刻的快照"；她的坐标/姿态每秒都在变
     （页面心跳 1 Hz），等他下一句话时才并进消息，快照往往早就过期了——实测「跳了一下」
     这种短动作只活 1 秒（`_scratch/live-poll.json`），等到能送达时早被下一次发呆覆盖。
     所以位置/姿态这类"现在是什么"的注记走 `live(tag, fn)`：`take()` 时才调 `fn()` 现取。
     和 `note()` 可以并存：同一 tag 已有攒着的文本时不再重复现算。 */
  const liveNotes = new Map()
  const syncDiag = () => {
    diag.state = { pending: pendingState.map((x) => x.tag), live: [...liveNotes.keys()], at: Date.now() }
  }

  const note = (tag, text) => {
    const i = pendingState.findIndex((x) => x.tag === tag)
    if (i >= 0) {
      if (pendingState[i].text === text) return
      pendingState[i] = { tag, text }
    } else {
      pendingState.push({ tag, text })
    }
    syncDiag()
  }

  const live = (tag, fn) => {
    if (typeof fn === 'function') liveNotes.set(tag, fn)
    else liveNotes.delete(tag)
    syncDiag()
  }

  const take = () => {
    const notes = pendingState.splice(0).map((x) => x.text)
    for (const [tag, fn] of liveNotes) {
      if (notes.some((t) => t.startsWith(`[pet.${tag}]`))) continue
      let text = null
      try { text = fn() } catch { text = null }   // 现算失败就当这一轮没有，别把异常塞进消息
      if (typeof text === 'string' && text) notes.push(text)
    }
    syncDiag()
    return notes
  }

  const restore = (notes) => {
    for (const text of notes) {
      const matched = /^\[pet\.([a-z0-9_-]+)\]/.exec(text)
      const tag = matched ? matched[1] : 'state'
      // 现算的（`live`）**不还原成快照**：pre-step 这次没挂上（比如她一轮里的工具步），
      // 下一轮 `take()` 会按那一刻重新算；还原成字符串就又变成"送旧快照"了。
      if (liveNotes.has(tag)) continue
      pendingState.push({ tag, text })
    }
  }

  const messageText = (message) => (Array.isArray(message?.content) ? message.content : [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')

  /**
   * `agent/pre-step` 的合并（这一层里唯一 async 的地方，异常由 surface 统一接）。
   * 条件逐条保留：跳过 runtime-context、`[touch]`、`[pet.*]`、`[记忆]`，只认最后一条普通 user 作锚点；
   * 等不到他的消息就继续攒着。2026-12-20 例外：纯 `[touch]` 轮没有普通锚点时单独补一条
   * `[pet.body]`；2026-12-30 起把 `[pet.hint]`（触觉「说回刚才」提示）也一起补进去，
   * 其它 notes 仍留到下一次真实消息。`[wake]` 不在这里跳过：它是一轮的触发消息，
   * 状态/召回块要并到它上面；查询窗口里它会被当注入块过滤掉（见 `lib/recall-cards.js`）。
   *
   * 2026-12-10 起这里也管召回：**同一个用户消息只查一次**（`lastRecallFor` 去重；
   * 代价是他隔一阵把同一句原话再说一遍时不会重新召，可接受）。
   * 2026-12-16 起把 `payload.agent.session` 也传给召回：`decision.messages` 只有本步 claimed 的
   * 用户消息，先前的用户消息由召回层从会话 surface（`deriveMessages()`）取来补窗口。
   */
  const merge = async (payload, next) => {
    const decision = await next()
    const notes = take()
    if (decision?.kind === 'reject') { restore(notes); return decision }
    if (!notes.length && !recallProvider) return decision
    const msgs = Array.isArray(decision?.messages) ? decision.messages : []
    if (!msgs.length) { restore(notes); return decision }
    const petInjected = (m) => {
      const first = (m?.content ?? []).find((b) => b?.type === 'text')
      const text = String(first?.text ?? '')
      return text.startsWith('[touch]') || text.startsWith('[pet.') || text.startsWith('[记忆]')
    }
    let at = -1
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i]
      if (m?.role !== 'user') continue
      if (m?.source?.kind === 'runtime-context') continue
      if (petInjected(m)) continue
      at = i
      break
    }
    if (at < 0) {
      // 2026-12-20 用户：纯 [touch] 轮也带 [pet.body]，但只带它（不带 mood、motivation、召回）。
      // 2026-12-30：触觉的 [pet.hint]（说回刚才）也走这条注入通道，跟 body 一起进这一轮；
      // 其它 notes 原样留下，等下一次有真实用户消息再合并；召回不在这里触发。
      let touchAt = -1
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const m = msgs[i]
        if (m?.role !== 'user' || m?.source?.kind === 'runtime-context') continue
        if (messageText(m).startsWith('[touch]')) { touchAt = i; break }
      }
      const bodyNote = touchAt >= 0 ? notes.find((text) => text.startsWith('[pet.body]')) : null
      const hintNote = touchAt >= 0 ? notes.find((text) => text.startsWith('[pet.hint]')) : null
      if (bodyNote || hintNote) {
        const keep = new Set([bodyNote, hintNote].filter(Boolean))
        const others = notes.filter((text) => !keep.has(text))
        if (others.length) restore(others)
        const messages = msgs.slice()
        let insertAt = touchAt + 1
        for (const text of [bodyNote, hintNote]) {
          if (!text) continue
          messages.splice(insertAt++, 0, {
            id: randomUUID(),
            role: 'user',
            source: { kind: 'pet' },
            content: [{ type: 'text', text }],
          })
        }
        diag.state = { merged: [bodyNote, hintNote].filter(Boolean).map((t) => t.slice(0, 100)).join(' | '), at: Date.now() }
        return { ...decision, messages }
      }
      restore(notes)
      return decision
    }

    // 2026-12-17（用户）：状态、召回、召回末行的邻居提示各开一条 user 消息，
    // 效果等于他连发 3 条；不再并进他这一条消息里。
    const extra = []
    if (notes.length) extra.push(notes.join('\n'))

    const currentText = messageText(msgs[at]).trim()
    if (recallProvider && currentText && currentText !== lastRecallFor) {
      lastRecallFor = currentText
      const found = await recall({ messages: msgs, session: payload?.agent?.session, at: Date.now() })
      if (found) {
        const query = String(found.query ?? '')
        diag.recall = {
          n: found.cards?.length ?? 0,
          at: Date.now(),
          text: found.text ? found.text.slice(0, 120) : '',
          query: query.slice(0, 60),
          queryLen: Number.isFinite(Number(found.queryLen)) ? Number(found.queryLen) : query.length,
        }
        if (found.text) extra.push(found.text)
        // 提示单开一条；带 `[记忆]` 前缀，窗口/注入跳过逻辑照旧认得它
        if (found.hint) extra.push(`[记忆] ${found.hint}`)
      }
    }
    if (!extra.length) return decision

    // source.kind 用 'pet' 不用 'user'：注入块不是他说的。`lastUserMessageAt` 只认 `kind === 'user'`，
    // 不会把注入算成他发过话（20 分钟空档不被重置）。role 仍是 user，模型看到的是连着的 user 消息。
    const injected = extra.map((text) => ({
      id: randomUUID(),
      role: 'user',
      source: { kind: 'pet' },
      content: [{ type: 'text', text }],
    }))
    const messages = msgs.slice()
    messages.splice(at + 1, 0, ...injected)
    if (notes.length) diag.state = { merged: notes.join('\n').slice(0, 100), at: Date.now() }
    return { ...decision, messages }
  }

  /** 召回端口：现在没有 provider 就不做事；未来锚记忆管理agent接进来只换这里，`surface` 不改。 */
  let recallProvider = null
  let lastRecallFor = null
  const useRecall = (fn) => { recallProvider = typeof fn === 'function' ? fn : null }
  const recall = async (input) => {
    if (!recallProvider) return null
    try { return await recallProvider(input) } catch (err) {
      diag.recallError = String(err?.message ?? err)
      return null
    }
  }

  return { PERSONA_FILE, petPersonaText, hasChoreo, markerRules, promptText, note, live, take, restore, merge, recall, useRecall }
}
