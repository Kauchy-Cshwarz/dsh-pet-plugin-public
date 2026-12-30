/**
 * 桌面执行器（2026-12-10 第 3 步，计划书 §4.4 / §5）：把节拍编译成 `do/face` 小纸条、
 * 工具事件 → 姿势、`/pets/gaze`、`/pets/mute`。
 *
 * 可关模块（`modules.body`）：`body:false` 时**不 activate** ——
 *   · `play()` 直接返回，节拍丢掉（标记仍由 stream 剥掉，气泡不会漏字）；
 *   · 路由照常挂着，但回 409 `{error:'module-disabled'}`（不是 404：一眼看出是关了）；
 *   · 事件监听（工具姿势 / 出错 / 收尾点头）一个都不装；
 *   · `pet_dance` 不注册、prompt 少 `pet_dance` 那句，由 host 把 `hasChoreo` 传给
 *     `surface` / `memory` 实现（第 6 步再让 choreo 自己开关）。
 *
 * 心情/好感记账 2026-12-10 从 `playBeats` **移出**：`play()` 发完 cue 后同步回调
 * `wordsPlayed(words)`，由 host 订阅（顺序保持：先发 cue，再记账）。
 *
 * 搬自 `lib/host.js`（2026-12-10 第 3 步）；表情 cue 的开关、`/pets/do|walk`、
 * 「工具名 → 动作」映射 2026-12-10 第 4–5 步分别归 `expression` / `action` 模块：
 * 这里只管执行器本身，`doOnce` 的限流留在本文件（通过 `translate` / `isToolWord` 问 action）。
 */

import { closingCueAllowed } from '../cue-gates.js'
import { WORDS as ACT_WORDS } from '../act-words.js'

/**
 * @param {object} options
 * @param {object} options.ctx         插件 ctx
 * @param {object} options.cfg         合并后的配置（只读 `react`）
 * @param {object} options.diag        诊断对象（留给将来；这批路由不写）
 * @param {Function} options.route     传输层的 route（已包 guard）
 * @param {Function} options.send      传输层的广播
 * @param {Map} options.clients        连接表（回执里报 `clients` 数）
 * @param {object} options.session     会话层（只调 `isHer`）
 * @param {boolean} options.enabled    `modules.body` 开没开（false = 执行门关）
 * @param {boolean} options.expressionEnabled `modules.expression` 开没开
 *                                    （false = 不发表情 cue；标记照吃、动作照演）
 * @param {boolean} options.actionEnabled `modules.action` 开没开
 *                                    （false = 不发 do/walk cue；纯表情改用 face cue 发）
 * @param {Function} options.translate `(toolName) => 姿势词`（action 的「工具名 → 动作」映射）
 * @param {Function} options.isToolWord `(toolName) => boolean`（只给认得的工具摆姿势）
 * @param {Function} options.getSaidChars `() => number`：这一轮进了气泡几个字（收尾点头用）
 * @param {Function} options.wordsPlayed  `(words)`：发完 cue 后的同步回调（心情/好感在 host 记）
 * @param {Set} options.MODIFIER_SET   程度词（不能单独播）
 * @param {Function} options.canon     别名/中文名 → 标准词
 * @param {Set} options.EXPRESSION_SET 表情英文词
 * @param {number} options.VERY_MS     程度词把表情保持多久
 */
export function createBody({
  ctx, cfg = {}, route, send, clients, session,
  enabled = true, expressionEnabled = true, actionEnabled = true,
  translate = () => 'determined', isToolWord = () => false,
  getSaidChars, wordsPlayed,
  MODIFIER_SET = new Set(), canon = (w) => w,
  EXPRESSION_SET = new Set(), VERY_MS = 10000,
}) {
  const disposers = []

  /**
   * 把一串词播出去。程度词（`特别`）自己不下场，只把**同一条里的表情**的保持时长拉长到 10 秒。
   * 顺序按标记里写的来：表情 → 动作；动作自带的脸仍然会盖住前面的表情（这是既有规则）。
   */
  const isModifierWord = (word) => MODIFIER_SET.has(word) || MODIFIER_SET.has(canon(word))
  /**
   * 把一批节拍发出去。`at` = 这个词落在"要显示的文字"里的字符位置：
   * 窗口会等气泡念到那个字才演，所以标记在长句里的位置是准的。
   * `batch` = 一次发言，身体据此判断"新的一轮说话来了"（丢掉上一轮没演完的节拍）。
   */
  const play = (beats, batch) => {
    if (!enabled) return { very: false, played: 0 }
    const list = (Array.isArray(beats) ? beats : []).map((b) => ({
      word: String(b?.word ?? b), at: Math.max(0, Number(b?.at) || 0), mk: Number(b?.mk) || 0,
    })).filter((b) => b.word)
    const very = list.some((b) => isModifierWord(b.word))
    // 2026-11-27 用户：一个【开心,跳】只该发**一条** cue —— 脸跟着动作走。
    // 以前发两条（表情一条、动作一条），队列一拍 900ms，就变成"开心、跳、开心、跳"的 10 拍。
    // 现在按标记分组：标记里有动作，就把这张脸塞进动作那条 cue；没有动作的标记才单独发表情。
    // 2026-12-07 用户：手势也按同样办法吸附 —— 一个标记里的手势挂在**同一标记的第一个姿态**上，
    // 姿态开演那一刻才放（`gestures`）。这治的是"手势和姿态各跑各的、前后不一"：
    // 同一标记 = 同时演，不同标记 = 先后演。
    const groups = new Map()
    for (const b of list) { const g = groups.get(b.mk) ?? []; g.push(b); groups.set(b.mk, g) }
    let played = 0
    for (const group of groups.values()) {
      const at = group[0].at
      const words = group.map((b) => canon(b.word)).filter((w) => !isModifierWord(w))
      if (!words.length) continue
      // 表情模块关掉：这张脸不下发（标记已经由 stream 吃掉，不漏字），动作照旧。
      const face = expressionEnabled ? (words.find((w) => EXPRESSION_SET.has(w)) ?? null) : null
      const moves = words.filter((w) => !EXPRESSION_SET.has(w))
      if (moves.length) {
        if (!actionEnabled) {
          // 动作模块关掉：do/walk cue 一律不发；同一标记里的脸改用 face cue（表情开着才发）。
          if (face) { played++; send({ t: 'face', word: face, ms: very ? VERY_MS : 0, at, batch }) }
          continue
        }
        const poses = moves.filter((w) => ACT_WORDS[w]?.layer !== 'gesture')
        const gestures = moves.filter((w) => ACT_WORDS[w]?.layer === 'gesture')
        if (!poses.length) {
          // 没有姿态可挂：手势照旧各自一条，单独排队（不会为了等下一个动作而迟到）
          for (const w of moves) {
            played++
            send({ t: 'do', word: w, at, batch, kind: 'motion', ...(face ? { face, faceMs: very ? VERY_MS : 0 } : {}) })
          }
        } else {
          poses.forEach((w, i) => {
            played++
            // 手势只挂在第一个姿态上；同一个标记里的第二个姿态是"接着演"，不重复挂
            const attach = i === 0 && gestures.length ? { gestures } : {}
            send({ t: 'do', word: w, at, batch, kind: 'motion', ...attach, ...(face ? { face, faceMs: very ? VERY_MS : 0 } : {}) })
          })
        }
      } else if (!expressionEnabled) {
        // 只有表情的标记 + 表情模块关着：什么都不发（动作侧没词可演）。
        continue
      } else if (very) {
        for (const w of words) { played++; send({ t: 'face', word: w, ms: VERY_MS, at, batch }) }
      } else if (actionEnabled) {
        for (const w of words) { played++; send({ t: 'do', word: w, at, batch, kind: 'face' }) }
      } else {
        // 动作模块关掉、表情开着：纯表情不再借 do 的类型，改发真正的 face cue。
        for (const w of words) { played++; send({ t: 'face', word: w, ms: 0, at, batch }) }
      }
    }
    // 先发 cue，再记账（心情/好感 2026-12-10 从 playBeats 移出，宿主订阅这个回调）。
    wordsPlayed?.(list.map((b) => canon(b.word)))
    return { very, played }
  }

  // 动作限流：同一秒内被多个工具触发时只播第一个，否则宠物会抽风
  // src:'evt' = 由 DSH 事件自动驱动的（演示时会被 /pets/mute 静音）
  let lastDo = 0
  const doOnce = (word, gap = 1200) => {
    if (!enabled) return
    const now = Date.now()
    if (now - lastDo < gap) return
    lastDo = now
    send({ t: 'do', word, src: 'evt' })
  }
  /** 模型调工具（`tool-call-delta`）：认得的摆姿势，不认得的默认为认真脸。
   *  映射在 `lib/modules/action.js`；动作模块关掉时不再摆姿势。 */
  const toolCall = (name) => { if (actionEnabled) doOnce(translate(name)) }

  /* ---------------- 排障路由：视线 / 静音 ----------------
     `body:false` 时仍挂着（不 404），但一律 409 module-disabled，排障时一眼看出是"关了"。
     `/pets/do|walk` 第 5 步起归 `lib/modules/action.js`。 */
  const gate = (handler) => (req, res) => {
    if (enabled) return handler(req, res)
    res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(JSON.stringify({ error: 'module-disabled' }))
    return undefined
  }

  /* ---------------- 排障：强制她的视线 ----------------
     GET /pets/gaze?dir=up&hold=1200   → 往上看 1.2 秒（up/down/left/right/center）
     百分比/像素都不管，直接给身体一个方向向量；hold 到期交还鼠标追踪。 */
  const gazeRoute = (req, res) => {
    const json = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify(value))
    }
    const url = new URL(req.url ?? '/', 'http://x')
    const dir = (url.searchParams.get('dir') ?? '').trim()
    const VECTORS = { up: [0, -6], down: [0, 6], left: [-7, 0], right: [7, 0], center: [0, 0] }
    if (!VECTORS[dir]) return json(400, { error: 'unknown-dir', dir, dirs: Object.keys(VECTORS) })
    const hold = Math.min(20000, Math.max(0, Number(url.searchParams.get('hold')) || 1200))
    const [x, y] = VECTORS[dir]
    send({ t: 'gaze', x, y, hold })
    return json(200, { ok: true, dir, x, y, hold, clients: clients.size })
  }

  /* ---------------- 排障：暂时屏蔽"自动反应" ----------------
     GET /pets/mute?ms=60000
     接下来一段时间忽略由 DSH 事件驱动的动作/状态（思考、工具姿势、收工点头），
     只执行 /pets/do、/pets/gaze 这类显式指令。演示表情时用，免得被编码事件带偏。 */
  const muteRoute = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const ms = Math.min(3600000, Math.max(0, Number(url.searchParams.get('ms')) || 0))
    send({ t: 'mute', ms })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(JSON.stringify({ ok: true, ms, until: new Date(Date.now() + ms).toISOString(), clients: clients.size }))
  }

  /** 挂路由 + 订阅动作事件（未启用只挂 409 门，不装监听）。只在 `host.start()` 里叫一次。 */
  const install = () => {
    ctx.effect(() => route({ kind: 'exact', path: '/pets/gaze', handler: gate(gazeRoute) }))
    ctx.effect(() => route({ kind: 'exact', path: '/pets/mute', handler: gate(muteRoute) }))

    if (!cfg.react || !enabled) return

    // 工具调用前：摆出对应姿势。这是 waterfall，必须把 next() 原样返回，否则会把工具调用卡住。
    // 「工具名 → 动作」映射在 action 模块；动作关掉时连监听都不装（不摆工具姿势）。
    if (actionEnabled) {
      disposers.push(ctx.on('tools/pre-execute', (exec, next) => {
        if (isToolWord(exec?.name) && session.isHer(exec?.agent)) doOnce(translate(exec.name))
        return next()
      }))
    }

    // 出错
    disposers.push(ctx.on('agent/error', ({ agent }) => {
      if (session.isHer(agent)) doOnce('worried', 0)
    }))

    // 收尾的点头带 closing：窗口要等气泡把话念完才点（否则话说到一半就点头）。
    // flush / 思维尾巴 / done 状态由 stream 的 agent/turn-stopping 先做（它先装）。
    disposers.push(ctx.on('agent/turn-stopping', ({ agent }) => {
      if (!session.isHer(agent)) return
      // 2026-11-27 用户：没话说的时候不点这个头（saidChars=0 就是气泡里一个字都没有）
      if (closingCueAllowed({ saidChars: getSaidChars?.() ?? 0 })) send({ t: 'do', word: 'nod', src: 'evt', closing: true })
    }))
  }

  /** 插件卸载 / 关掉：退订事件。 */
  const dispose = () => {
    for (const dispose of disposers) { try { dispose?.() } catch {} }
    disposers.length = 0
  }

  return { install, dispose, play, doOnce, toolCall, get enabled() { return enabled } }
}

/**
 * 模块描述符（计划书 §3）：`lib/modules/index.js` 的 `MODULES` 里用这一份。
 * `activate` 由 host 对每个模块调一次；`host.enabled=false` 时它只把路由挂成 409 门。
 */
export const bodyModule = {
  id: 'body',
  defaultEnabled: true,
  requires: [],
  words: [],
  routes: ['/pets/gaze', '/pets/mute'],
  /** 这个模块没有工具（表情/动作/编舞各自管自己的）。 */
  tools: () => [],
  activate: createBody,
}
