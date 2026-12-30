/**
 * 桌宠的装配层：把 index.js 里的 apply 体整个接过来（2026-12-10 第 1 步）。
 *
 * 这里只做"把 DSH 正在发生的事翻译成小纸条"：静态资源、SSE、事件翻译、调试口、窗口壳。
 * 形象包的渲染在 packs/web/，不在这里。
 *
 * 会话层（绑定 / 存档 / fork / presets）在 lib/core/session.js，传输层在 lib/core/transport.js，
 * 记忆/提示词在 lib/core/memory.js，agent 安装权在 lib/core/surface.js，
 * 正文/思维缓冲与剥标记在 lib/core/stream.js，桌面执行器在 lib/modules/body.js（可关），
 * 表情词表与 `/pets/face` 在 lib/modules/expression.js（可关），动作词表与 `/pets/do|walk`
 * 在 lib/modules/action.js（可关）。index.js 只留编舞和标记规则；第 6 步再搬编舞。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { clampMood, moodStep } from './mood.js'
import { cleanContextText } from './touch-gen.js'
import { createTouchLocal } from './touch-local.js'
import { createTransport } from './core/transport.js'
import { createSession } from './core/session.js'
import { createMemory } from './core/memory.js'
import { createSurface } from './core/surface.js'
import { createStream } from './core/stream.js'
import { createMemoryAdmin, DEFAULT_CARDS_DIR } from './memory-admin.js'
import { rebuildIndex, readAllCards, effectiveCards, reconcilePersistedRelations } from './memory-cards.js'
import { createSignalGraph } from './memory-signal.js'
import { createWorklist } from './memory-worklist.js'
import { createMemoryManager } from './memory-manager.js'
import { createWakeDemo } from './wake-demo.js'
import { createRecall } from './recall-cards.js'
import { createMemoryNeighborTool } from './memory-neighbor-tool.js'
import { createMemoryCardSearchTool } from './memory-card-search-tool.js'
import { createGithubChatTool } from './github-chat-tool.js'
import { createGithubChatWake } from './github-chat-wake.js'
import { createWebSearchTool, createWebFetchTool, normalizeWebTools } from './web-tools.js'
import { createBiliTextTool, normalizeBiliText } from './bili-text-tool.js'
import { isPetState, readPetState, writePetState } from './pet-state.js'
import { createBody } from './modules/body.js'
import { createExpression, EXPRESSIONS, MODIFIERS, VERY_MS, verbose } from './modules/expression.js'
import { createAction, translate, isToolWord, MOVES } from './modules/action.js'
import { createChoreo } from './modules/choreo.js'
import { resolveModules, WORD_SET, MODIFIER_SET, canon, EXPRESSION_SET, EXPRESSION_WORDS, DANCE_VOCAB } from './modules/index.js'

export function createHost(ctx, config = {}, deps = {}) {
  const { DEFAULTS, MIME, PET_PRESET, PLUGIN_DIR, WINDOW_DIR } = deps

  // `modules` 是分组配置：按子键合并，只写 `{ body:false }` 时不会把以后的默认值冲掉
  const cfg = { ...DEFAULTS, ...config, modules: { ...DEFAULTS.modules, ...(config.modules ?? {}) } }
  /** 联网工具的完整配置（默认值 + 用户覆盖；布尔/数字都校验过）。 */
  const webCfg = normalizeWebTools({ ...(DEFAULTS.webTools ?? {}), ...(config.webTools ?? {}) })
  /** B站读字工具的配置（默认值 + 用户覆盖）。 */
  const biliTextCfg = normalizeBiliText({ ...(DEFAULTS.biliText ?? {}), ...(config.biliText ?? {}) })

  /* 模块开关（2026-12-10 第 6 步起由 `lib/modules/index.js` 的 `resolveModules` 算）：
     `modules.body:false` 自动关 expression/action/choreo（requires），`danceTool:false` 是
     `choreo:false` 的兼容别名。开关只读一次；改开关要重载插件。 */
  const moduleState = resolveModules(config)
  const bodyEnabled = moduleState.active.body
  const expressionEnabled = moduleState.active.expression
  const actionEnabled = moduleState.active.action
  const hasChoreo = () => moduleState.active.choreo

  /* 面板状态（用户 2026-11-17 定的最终形态：网页上点按钮，不碰文件）。
       chatSend        = 要不要把戳/摸/拎这些事告诉她（关 = 只让身体动，一条都不发）
       frozenMood      = 冻结心情：不随时间回落、不被她的表情加减
       frozenAffinity  = 冻结好感：戳/拎/一天没人理都不加减
     冻结只挡"自己变"，挡不住你从面板上直接写一个数。 */
  let chatSend = true
  let frozenMood = false
  let frozenAffinity = false

  /* 剥标记后的节拍 → 桌面 cue（`playBeats`）、动作限流（`doOnce`）、工具事件的动作翻译
     2026-12-10 第 3 步搬进 `lib/modules/body.js`（可关）。这里只剩装配。 */

  /* 正文 / 思维 / 剥标记 / 正文被吞的兜底 2026-12-10 第 3 步搬进 `lib/core/stream.js`。
     这里只留"气泡忙不忙"这类宿主状态（outbox 要它），stream 有字进气泡时回调 `onSay`。 */

  /* 她"正忙着 / 还在说话"——
     用户 2026-11-17 定的规矩：**她说话时不许往她那个会话里塞新消息**。
     塞了不会掐断这一轮（prompt 是 mode:'queue'），但模型答完立刻开下一轮，新一段发言会清空气泡，
     结果就是她上一句被拦腰截断（看起来像"说话被打断了"）。
     所以事件消息（触觉/状态/拎着）先进 outbox，等她这一轮跑完、气泡也念完再发。 */
  let herBusy = false       // 这一轮还在跑（agent/status = running）
  let speechBusy = false    // 气泡还没把上一段念完
  let lastSpeechAt = 0
  let speechShown = 0       // 气泡念到第几个字（页面每 250ms 报一次，用来算"被打断在哪儿"）
  let speechTotal = 0
  let lastSayText = ''      // 最近一次发给窗口的台词（标记已经剥掉）

  /** 有字要进气泡了（`lib/core/stream.js` 的 flushText 回调）：气泡忙起来，
      页面念完会回一条 `window-speech {idle:true}` 把它清掉。 */
  const onSay = (text) => {
    speechBusy = true
    lastSpeechAt = Date.now()
    lastSayText = text
    speechTotal = text.length
  }

  // 动作限流（`doOnce`）和工具姿势翻译 2026-12-10 第 3 步搬进 `lib/modules/body.js`。

  const disposers = []

  /** 小模型的「刚才」：不再自己攒一份副本，每次现从绑定会话读最近一页（2026-12-06 丢开 recentTurns）。
      规则：`[touch]` / `[pet.*]` 是插件塞的，不算；紧跟在 `[touch]` 后面那句她的回复是触觉反应、也不是聊天。
      DSH 每轮塞的运行上下文和 system-reminder 由 `cleanContextText` 剥掉——训练集走同一个函数。 */
  const liveTurns = async () => {
    const id = session.boundId
    if (!id || typeof ctx.sessionController?.events !== 'function') return []
    try {
      const page = await ctx.sessionController.events({ address: { kind: 'session', sessionId: id }, maxMessages: 40 })
      const out = []
      let afterTouch = false
      for (const rec of page?.records ?? []) {
        const ev = rec?.event ?? rec
        const type = ev?.type
        if (type !== 'user/message' && type !== 'assistant/message') continue
        const blocks = ev?.data?.message?.content ?? ev?.data?.content ?? []
        const text = (Array.isArray(blocks) ? blocks : [])
          .filter((b) => b?.type === 'text')
          .map((b) => String(b.text ?? ''))
          .join('\n').trim()
        if (!text) continue
        const touchLine = text.startsWith('[touch]')
        if (type === 'user/message') {
          afterTouch = touchLine
          if (touchLine) continue
        } else if (afterTouch) {
          afterTouch = false
          continue
        }
        const cleaned = cleanContextText(text)
          .split('\n')
          .filter((l) => l.trim() && !l.trim().startsWith('[pet.'))
          .join('\n').trim()
        if (!cleaned) continue
        out.push({ role: type === 'user/message' ? 'user' : 'assistant', text: cleaned.slice(0, 200) })
      }
      return out.slice(-10)
    } catch { return [] }
  }

  /* ---- 人格段 / pending 状态 / agent 安装 ----
     2026-12-10 第 2 步起：提示词拼装与 pending 在 lib/core/memory.js；
     agent 安装（section / 空 context / pet_folder / pet_dance / pre-step 合并 / compose 过滤）
     在 lib/core/surface.js。host 只保留装配顺序，不再自己碰 agent.ctx。 */
  /* 【状态】三选一：shut（自闭）/ calm（发呆）/ free（随便活动），写哪个切哪个，存盘跨重启。
     文件沿用 `cfg.shutFile`（内容 `{ state }`；旧文件 `{ on: true }` 读作自闭，见 lib/pet-state.js）。
     `cfg.shutFile` 给冒烟隔离用；`cfg.roam` 是没写过状态时的默认档。 */
  const shutFile = cfg.shutFile
    ? String(cfg.shutFile)
    : join(homedir() || '.', '.dsh-pet', 'shut.json')
  const defaultState = () => (cfg.roam === 'calm' ? 'calm' : 'free')
  /** 当前状态对应的漫步档：自闭不改漫步，沿用配置里的默认档。 */
  const roamOf = (state) => (state === 'calm' || state === 'free' ? state : defaultState())
  let petState = readPetState(shutFile, defaultState())
  const saveState = (state) => { petState = writePetState(shutFile, isPetState(state) ? state : defaultState()) }

  /* 自检用：页面把自己的启动进度 / 报错发回来，排障时不用开 devtools。
     GET /pets/diag 看结果。生产上可以留着，开销只有几次 POST。 */
  const diag = { href: '', stage: '', error: '', at: 0, stages: {}, chat: [] }
  /* 模块开关的判断结果（`/pets/diag` 直接看得到）：enabled / active / disabled / requiresMissing。 */
  diag.modules = { ...moduleState }
  const readJson = (req) => new Promise((resolve) => {
    let buf = ''
    req.on('data', (chunk) => { buf += chunk; if (buf.length > 100_000) req.destroy() })
    req.on('end', () => { try { resolve(JSON.parse(buf)) } catch { resolve(null) } })
    req.on('error', () => resolve(null))
  })

  /** 广播站 / 静态资源 / SSE / 窗口壳（lib/core/transport.js）。 */
  const transport = createTransport({ ctx, cfg, diag, PLUGIN_DIR, WINDOW_DIR, MIME, modules: moduleState })
  const { clients, send, route, root } = transport

  /* 表情模块（`lib/modules/expression.js`，可关）：`/pets/face`、词表/程度词/脸时长。
     `modules.expression:false` 时路由回 409，`body.play()` 不发表情 cue（标记照吃）。 */
  const expression = createExpression({
    ctx, route, send, clients,
    enabled: expressionEnabled,
    canon, EXPRESSION_SET, EXPRESSION_WORDS,
  })

  /* 动作模块（`lib/modules/action.js`，可关）：`/pets/do|walk`、「工具名 → 动作」映射。
     `modules.action:false` 时路由回 409，`body.play()` 不发 do/walk cue（纯表情改发 face cue）。 */
  const action = createAction({
    ctx, route, send, clients,
    enabled: actionEnabled,
    canon, WORD_SET, MODIFIER_SET,
    faceEnabled: expressionEnabled,
  })

  /* 记忆管理agent工作区（记忆库）目录：召回、压缩落卡、记忆管理agent工具与状态文件都指同一个目录。
     `cfg.memoryManagerDir` 只给冒烟/测试隔离用；线上不配就是默认 `DEFAULT_CARDS_DIR`。 */
  const memoryManagerDir = cfg.memoryManagerDir ? String(cfg.memoryManagerDir) : DEFAULT_CARDS_DIR

  /* 记忆信号图（lib/memory-signal.js，2026-12-16 计划 §2）：全链唯一写者，文件在记忆管理agent工作区。
     host 持有唯一实例；召回沿边、记忆管理agent核验、压缩落盘对账、install 时首次 seed 都走它。
     失败只记 diag.memorySignal，不把异常抛到 DSH 事件上。 */
  const signalGraph = createSignalGraph({ dir: memoryManagerDir, diag })
  const reconcileSignal = async (now = new Date()) => {
    try {
      const cards = effectiveCards(await readAllCards({ dir: memoryManagerDir }))
      await signalGraph.reconcile(cards, { at: now instanceof Date ? now.getTime() : now })
      diag.memorySignalReconcile = { at: Date.now(), cards: cards.length }
      return { ok: true, cards: cards.length }
    } catch (err) {
      diag.memorySignalReconcile = { at: Date.now(), error: String(err?.message ?? err) }
      return { ok: false, error: String(err?.message ?? err) }
    }
  }

  /** 记忆层：人格源 / 提示词拼装 / pending 状态 / 召回端口（lib/core/memory.js）。 */
  const memory = createMemory({
    cfg, diag, PLUGIN_DIR,
    THINKING_ZH: deps.THINKING_ZH,
    MARKER_RULES_BASE: deps.MARKER_RULES_BASE,
    MARKER_RULE_DANCE: deps.MARKER_RULE_DANCE,
    MARKER_RULES_REST: deps.MARKER_RULES_REST,
    hasChoreo,
  })

  /* 召回（`lib/recall-cards.js`，2026-12-10 接）：读记忆管理agent工作区的卡卷，按已定 6/7/8/16 的口径
     在 `agent/pre-step` 里并进他的那一句。没卡 / 没匹配上就什么都不加。
     2026-12-16 起沿正边按信号补邻居；`pushCandidates` 也给记忆管理agent的任务单用。 */
  const recall = createRecall({ dir: memoryManagerDir, diag, signal: signalGraph })
  memory.useRecall(recall)

  /**
   * 提示词 + agent 安装层（lib/core/surface.js）。
   * 会话层要回调它，它又要问会话层"这是不是她" —— 用 getter 断开创建顺序。
   */
  let session = null
  const surface = createSurface({
    ctx, cfg, diag, memory, route,
    getSession: () => session,
  })

  /* 主agent的只读邻居工具（计划 §4）：沿她卡上的关系取邻居全文；每轮最多 5 次由工具内部
     按最后一条用户消息计轮。挂在她作用域（surface.addTools），别的会话看不到。 */
  surface.addTools(createMemoryNeighborTool({
    dir: memoryManagerDir, graph: signalGraph, maxPerTurn: 5, diag,
  }))

  /* 主agent的直接搜卡工具（已定 29）：query 按标题/关键词/概括/正文搜，id 打开全文；
     只读，挂在她作用域，目录固定记忆管理agent工作区。 */
  surface.addTools(createMemoryCardSearchTool({ dir: memoryManagerDir, diag }))

  /* GitHub 聊天群（公开副本默认不配置）：只读写配置里指定的「聊天群」issue；repo/issue/标题
     写死在 cfg.githubChat，她不能传，也拿不到 shell。消息格式、成员表、@ 叫醒见
     lib/github-chat-tool.js 与 lib/github-chat-wake.js。没有配置 repo/issue 时不注册这个工具。 */
  if (String(cfg.githubChat?.repo ?? '').trim() && Number(cfg.githubChat?.issue) > 0) {
    surface.addTools(createGithubChatTool({ chat: cfg.githubChat, diag }))
  }

  /* 联网工具（2026-12-27 用户）：`web_search` + `web_fetch`。和 github_chat 一样挂她的
     agent 作用域（重载即生效，不用新开会话）；搜索用宿主的 `ctx.get('web')`，网页抓取
     用 Edge 无头跑完脚本后只取人能看到的东西，最大的图会附给她看。 */
  let web = null
  try { web = typeof ctx.get === 'function' ? ctx.get('web') : ctx.web } catch { web = null }
  if (webCfg.search) surface.addTools(createWebSearchTool({ web, config: webCfg, diag }))
  if (webCfg.fetch) surface.addTools(createWebFetchTool({ ctx, config: webCfg, diag }))

  /* B站读字（2026-12-27 用户）：借 dsh-bili-eyes 的登录和客户端，只读 AI 字幕全文 + 全部弹幕，不出图；
     走 eyes 的 runVideo，和 bili_look 共用每小时观看额度。 */
  if (biliTextCfg.enabled) surface.addTools(createBiliTextTool({ config: biliTextCfg, diag }))

  /** 会话层：她绑哪个会话 / 哪些事件算她的 / fork·preset（lib/core/session.js）。 */
  session = createSession({
    ctx, cfg, diag, route, PET_PRESET,
    installPersona: surface.installAgent,
    uninstallPersona: surface.uninstallAgent,
  })

  /* GitHub 聊天群的 @ 叫醒（2026-12-26 用户）：每 60 秒读一次评论，成员 @主agent 的新评论才
     叫醒她；一条评论在这个会话只叫一次（见 lib/github-chat-wake.js）。 */
  const githubChatWake = createGithubChatWake({
    chat: cfg.githubChat,
    diag,
    deliver: (text) => session.deliver(text),
  })

  /* 记忆管理员（`lib/memory-admin.js`，2026-12-10 已定 24：常开核心功能，不做开关）。
     这一版接三个钩子：`llm/stream`——压缩那次把最后一条英文指令换中文，并把响应流里的
     `<memory-cards>` 块剪掉（卡从流里收下来写文件，检查点里不再有卡）；
     `agent/pre-step`——压缩触发器（已定 37）：历史 >7000 token 且距上一条消息 ≥20 分钟时，
     自己按「尾巴至少留 5000 token」切范围、调 `compaction.compactRegion`；
     `session/event`——流没走我们这条路时（回放/别的后端）从 `compaction/summary` 兜底落盘。
     只碰她绑定的会话；诊断看 `/pets/diag` 的 `memoryAdmin`。 */
  let memoryManager = null
  /* 核验任务单状态机（lib/memory-worklist.js）：常规一张新卡一个任务、夜间一对一次；
     队列走 memoryManager 的 pendingCardIds 适配器（闭包里引用，memoryManager 后面才赋值）。 */
  const worklist = createWorklist({
    dir: memoryManagerDir,
    graph: signalGraph,
    recall,
    now: () => Date.now(),
    random: Math.random,
    diag,
    pending: {
      list: () => memoryManager?.getPendingCardIds?.() ?? [],
      done: (id) => memoryManager?.dequeuePendingCard?.(id),
    },
  })
  const memoryAdmin = createMemoryAdmin({
    ctx, diag,
    getBoundSessionId: () => session?.boundId ?? null,
    cardsDir: memoryManagerDir,
    note: (tag, text) => memory.note(tag, text),
    /* 压缩器落卡成功 → host 侧（2026-12-15；2026-12-16 接对账）：
       1) 卡层关系对账（校验目标、补反向、删悬空/非法）；
       2) 信号图 reconcile（关系对 ensurePositive +0.3；首次 seed）；
       3) 重建索引；
       4) 张数 + 新卡 ID 交给记忆管理agent的 pendingCardIds 队列。
       回调在 memory-admin 那边不 await，不卡压缩流；每一步失败只记 diag，后面的照跑。 */
    onCardsPersisted: async (written, meta = {}) => {
      const cardIds = Array.isArray(meta?.cardIds) ? meta.cardIds : []
      let cardReconcile = null
      let cardReconcileError = ''
      try {
        cardReconcile = await reconcilePersistedRelations({ dir: memoryManagerDir, cardIds, diag })
      } catch (err) {
        cardReconcileError = String(err?.message ?? err)
        diag.memoryCardReconcile = { at: Date.now(), error: cardReconcileError }
      }
      await reconcileSignal()
      let indexOk = true
      let indexError = ''
      try {
        await rebuildIndex({ dir: memoryManagerDir })
      } catch (err) {
        indexOk = false
        indexError = String(err?.message ?? err)
      }
      return memoryManager?.onCardsPersisted(written, {
        indexOk,
        indexError,
        cardIds,
        file: meta?.file,
        dropped: meta?.dropped,
        renamed: meta?.renamed,
        cardReconcile,
        cardReconcileError,
      })
    },
  })

  /* 记忆管理agent（`lib/memory-manager.js`，2026-12-15 接线）：独立 preset + 只给记忆管理agent孩子的 11 个记忆卡工具 +
     自动唤醒检查程序。不新增硬 inject：agents / subagents / agentPresets 都在模块里 `ctx.get` 现查；
     diag 挂 `diag.memoryAdmin.memoryManager` 与 `diag.memoryAdmin.probe.memoryManager`。 */
  memoryManager = createMemoryManager({
    ctx, diag,
    getBoundSessionId: () => session?.boundId ?? null,
    dir: memoryManagerDir,
    threshold: cfg.memoryManagerWakeThreshold,
    adminStats: memoryAdmin.stats,
    graph: signalGraph,
    worklist,
    onNightWake: ({ at } = {}) => worklist.beginNight({ at }),
    getTokenMeter: () => ctx?.get?.('tokenMeter') ?? null,
    toolDeps: { diag },
  })

  /* 「自己醒一次」demo（`lib/wake-demo.js`，2026-12-13 用户 要的第一版；同日 22:3x 改成
     按 DeepSeek 峰谷时段随机抽间隔 + 「N 分钟过去了」）。demo 期间常开、间隔只在内存里；
     调试口 `/pets/wake`（`?once=1` / `?minutes=1` / `?random=1`）在下面和 `/pets/diag` 放一起。
     她不忙、也没睡着才醒，醒的方式是往她会话里送一条「N 分钟过去了。」。
     配置 `wakeEveryMinutes`：null（默认）= 按峰谷随机；给数字 = fixed、不再随机（22:46 定）。 */
  const wakeDemo = createWakeDemo({
    diag,
    enabled: cfg.wakeDemo !== false,
    minutes: cfg.wakeEveryMinutes,
    deliver: (text) => session.deliver(text),
    hasBoundSession: () => (session?.boundId ?? null) !== null,
    getAgent: () => {
      const id = session?.boundId
      return id ? ctx.get?.('agents')?.get?.(id) : undefined
    },
    // 送之前强制补一条心情状态：`lib/core/memory.js` 的 merge 会把它并成这条 user
    // 消息的第二个 text 块（2026-12-13 22:3x 用户 要的）。身体状态不用在这里补：
    // 它是"送达那一刻现算"的（见 `memory.live('body')`），并进去的时候自然是醒前那一秒。
    prepare: () => {
      syncMoodNote(true)
    },
    // 醒时再抽一条动机（`[pet.motivation]`）攒进去，和心情/身体并进同一条 user 消息
    // （2026-12-13 22:46 用户 定的 10 条候选，见 lib/wake-demo.js 的 MOTIVATIONS）。
    note: (tag, text) => memory.note(tag, text),
    getAgentStatus: () => {
      const id = session?.boundId
      return id ? ctx.get?.('agents')?.get?.(id)?.status : undefined
    },
    isBusy: () => herBusy,
    // 她自己把身体切到睡（【睡觉】/编排的 sleep/打盹）时不自动醒（2026-12-14 用户 要的）。
    // 判断在 `bodyAsleep`（下面身体状态一节，读页面心跳的最新 mode）。
    isAsleep: () => bodyAsleep(),
  })

  /* ---------------- outbox：不打断她说话（摸）/ 或者故意打断（戳、拎、摔） ----------------
     用户 2026-11-17 定的规矩，两类事件分开走：
       · 摸（pet）**不打断任何东西**：她说话/这一轮还在跑时先攒着，等她停下来再报一句；
       · 戳 / 拎起来 / 放下 / 甩出去 / 摔晕 = **就是要打断**：立刻发，并且告诉她
         "你上一句说到「…」的时候被打断了"（句子从气泡报的"念到第几个字"里切出来）。
     两类都走 emitToHer，区别只在 `queue`：攒着的等她 `agent/status` 回到 idle、气泡念完才一起发。 */
  const outbox = []          // [{ text, at }]
  const OUTBOX_MAX = 20
  const outboxBusy = () => herBusy || speechBusy

  /** 一条消息真正送进会话（带日志）；返回 promise，绝不 reject。 */
  const deliverEvent = (text) => {
    diag.chatQueued = null
    return session.deliver(text).catch((err) => {
      diag.chat.push({ at: Date.now(), error: String(err?.message ?? err), text: String(text).slice(0, 80) })
      if (diag.chat.length > 5) diag.chat.shift()
    })
  }

  /** 同标签的攒成一条（`[touch] a；b`），标签不同就分成几条，按到达顺序。 */
  const TAG_RE = /^\[([a-z]+)\]\s?/
  const pumpOutbox = (force = false) => {
    if (!outbox.length) return
    if (!chatSend) { outbox.length = 0; return }   // 开关关着：攒的直接丢掉
    if (!force && outboxBusy()) return
    const items = outbox.splice(0)
    diag.chatQueued = { flushed: items.length, at: Date.now() }
    const groups = []
    for (const it of items) {
      const tag = (String(it.text).match(TAG_RE)?.[1] ?? '')
      const body = String(it.text).replace(TAG_RE, '')
      const last = groups[groups.length - 1]
      if (last && last.tag === tag) {
        last.parts.push(body)
        if (it.hint) last.hints.push(it.hint)
      } else {
        groups.push({ tag, parts: [body], hints: it.hint ? [it.hint] : [] })
      }
    }
    for (const g of groups) {
      // 忙时几条摸会并成一条 [touch]；各段各自掷过骰、概率与按合并总 N 掷一次等价，
      // 合并后只落一条 [pet.hint]（取最早那次命中）。
      if (g.hints.length) memory.note('hint', g.hints[0])
      deliverEvent(`${g.tag ? `[${g.tag}] ` : ''}${g.parts.join('；')}`)
    }
  }

  /**
   * 事件的统一出口：空闲就立刻发，忙就排队。
   * `force` 是排障/调试口用的；`queue:false` = 这一类事件**就是要打断**（戳/拎/摔，用户 2026-11-17 定）。
   */
  const emitToHer = (text, { force = false, queue = true, hint = '' } = {}) => {
    if (!text) return
    // 开关关着：身体照动，消息一律不发（也不排队，免得一开开关就炸一堆）
    if (!chatSend) { diag.dropped = (diag.dropped ?? 0) + 1; return }
    // 触觉的「说回刚才」提示（2026-12-30 用户）：不拼进 [touch]，像 [pet.body] 那样
    // 作为单独的 `[pet.hint]` 注入消息进**这一轮**；排队时跟着这条一起等，投递那一刻才落 note。
    const hintText = hint ? `[pet.hint] ${hint}` : ''
    if (force || !queue || !outboxBusy()) {
      if (hintText) memory.note('hint', hintText)
      deliverEvent(text)
      return
    }
    outbox.push({ text: String(text), at: Date.now(), hint: hintText })
    if (outbox.length > OUTBOX_MAX) outbox.shift()
    diag.chatQueued = { waiting: outbox.length, why: herBusy ? 'turn' : 'speech', at: Date.now(), text: String(text).slice(0, 80) }
  }

  /**
   * 她上一句被打断在哪儿（用户 2026-11-17 要的）：
   * 气泡每 250ms 报一次"念到第几个字"，这里取她已经念出来的尾巴，拼成一句人话。
   * 没在说话就返回空。
   */
  const cutNote = () => {
    // 判断标准是"气泡里这句话还有没有念完"，不是 speechBusy：
    // 第一次戳会把 speechBusy 清掉（好让后面的消息别再等），如果还拿它当闸门，
    // 继续戳就永远不带"断在哪儿"了（用户 2026-11-17 指出）。念完了（shown 到底）才没有。
    if (!lastSayText) return ''
    const shown = Math.max(0, Math.min(speechShown, lastSayText.length))
    if (shown >= lastSayText.length) return ''
    if (shown < 2) return ''
    const tail = lastSayText.slice(Math.max(0, shown - 14), shown).trim()
    if (!tail) return ''
    return `你上一句说到「${tail}」的时候被打断了`
  }

  /**
   * 身体互动的消息（戳 / 拎起来 / 放下来 / 甩出去 / 摔晕）：**立刻发**，顺便告诉她上一句断在哪儿。
   * 这类事件就是要打断（她的身体被碰了，先反应再说），和"摸"那种不打断的分开处理。
   */
  const sendInterrupt = (text, { hint = '' } = {}) => {
    const note = cutNote()
    // 排障：这一句到底带没带"断在哪儿"、念到第几个字（`/pets/diag` 的 `cut`）
    diag.cut = { at: Date.now(), note: note || '', shown: speechShown, len: lastSayText.length, speechBusy }
    emitToHer(note ? `${text}；${note}` : text, { queue: false, hint })
    if (note) speechBusy = false   // 这一句马上会被新一轮清掉，别再让后面的消息一直等
  }

  /** 气泡念完了（页面报 window-speech idle）→ 清掉"在说话"，顺手把攒的发出去。 */
  const noteSpeechIdle = () => {
    speechBusy = false
    pumpOutbox()
  }

  /* ---------------- 触觉反馈：被戳 / 被摸 / 被拎起来 / 被放下 ----------------
     模型侧（用户 2026-11-17 改的节奏，见下面 bumpTouch 的注释）：
       · 第一下**立刻**报，不等窗口（原来攒 2.5 秒 + 3 秒冷却，模型后知后觉，身体已经演完一轮）；
       · 接着一直戳只计数，停手 0.5 秒报一条累计、一直戳每 2.5 秒报一次累计（省对话轮次）；
       · 换成另一类就先把上一串结算；被拎着又摔下来 → 记成"摔晕"；
       · 文字前缀 `[touch] `，告诉她"这是发生在你身上的事"，不是谁在跟她说话。
     身体那边（kit）会在戳/摸/扔/放下的瞬间发 touch 事件，pet-core 原样转发到这里。 */
  /* ---------------- 好感（内部状态；只有跨档才告诉她） ----------------
     分档：bands = [20, 60, 80] → [0,20) [20,60) [60,80) [80,100]
     只有跨档才发一条 `[pet.state] …`；平时加减分不打扰模型。 */
  const AFF_BANDS = (Array.isArray(cfg.affinityBands) && cfg.affinityBands.length === 3)
    ? cfg.affinityBands.map((n) => Number(n) || 0).sort((a, b) => a - b)
    : [20, 60, 80]
  const AFF_LINES = [
    '你讨厌 用户，不想理他',
    '你对 用户 有点不耐烦',
    '你觉得 用户 还不错',
    '你喜欢 用户，愿意被他碰',
  ]
  const clampAff = (v) => Math.max(0, Math.min(100, Math.round((Number(v) || 0) * 10) / 10))
  const levelOf = (v) => AFF_BANDS.reduce((acc, edge) => acc + (v >= edge ? 1 : 0), 0)
  let affinity = clampAff(cfg.affinityStart ?? 60)
  let affinityLevel = levelOf(affinity)
  /** 表情情绪预算：攒够 5 个 ±1（模型自己写的标记才算）。 */
  const AFF_POSITIVE = new Set(['happy', 'love', 'shy', 'excited', 'wink'])
  const AFF_NEGATIVE = new Set(['angry', 'sad', 'cry', 'sulk', 'worried', 'scared', 'confused'])
  /** 算负面表情、但**不扣心情**的：sulk 是傲娇（嘴一撅就过去了），不是真难过。
      用户 2026-11-19："sulk 别扣心情了，这鱼好傲娇老是嘟嘴"。
      它照旧进负面账本（攒 5 个 −1 好感），只是不动当下心情。 */
  const MOOD_FREE_NEGATIVE = new Set(['sulk'])
  let exprPos = 0
  let exprNeg = 0
  let lastInteractionAt = Date.now()
  /** 心情：当下情绪 0–100，**和好感是两回事**（好感是长期账本，心情是这一刻）。
      它自己会往基线回，基线由好感档决定；它进系统提示，所以她说话有依据。 */
  let mood = 50

  const affinityFile = cfg.affinityFile
    ? String(cfg.affinityFile)
    : join(homedir() || '.', '.dsh-pet', 'affinity.json')
  try {
    const raw = JSON.parse(readFileSync(affinityFile, 'utf8'))
    if (Number.isFinite(Number(raw?.score))) affinity = clampAff(raw.score)
    affinityLevel = levelOf(affinity)
    if (Number.isFinite(Number(raw?.mood))) mood = clampMood(raw.mood)
    if (Number.isFinite(Number(raw?.lastInteractionAt))) lastInteractionAt = Number(raw.lastInteractionAt)
    if (typeof raw?.control?.send === 'boolean') chatSend = raw.control.send
    if (typeof raw?.control?.frozenMood === 'boolean') frozenMood = raw.control.frozenMood
    if (typeof raw?.control?.frozenAffinity === 'boolean') frozenAffinity = raw.control.frozenAffinity
    diag.affinityFile = affinityFile
  } catch { /* 第一次跑没有文件，正常 */ }
  let affSaveTimer = 0
  const saveAffinity = () => {
    if (affSaveTimer) return
    affSaveTimer = setTimeout(() => {
      affSaveTimer = 0
      try {
        mkdirSync(dirname(affinityFile), { recursive: true })
        writeFileSync(affinityFile, JSON.stringify({
          score: affinity,
          mood,
          lastInteractionAt,
          control: { send: chatSend, frozenMood, frozenAffinity },   // 面板开关也存下来：重启不变
          at: Date.now(),
        }, null, 2))
      } catch (err) { diag.affinityError = String(err?.message ?? err) }
    }, 1500)
  }

  /**
   * 改好感。`why` 只进诊断，不告诉她；**跨档**才发一条 `[pet.state]`。
   */
  const addAffinity = (delta, why = '') => {
    if (!cfg.affinity || !delta) return
    if (frozenAffinity) return   // 面板上冻结了：戳/拎/一天没人理都不加减
    affinity = clampAff(affinity + Number(delta))
    diag.affinity = { score: affinity, level: levelOf(affinity), why }
    saveAffinity()
    const next = levelOf(affinity)
    if (next !== affinityLevel) {
      affinityLevel = next
      memory.note('state', `[pet.state] ${AFF_LINES[next]}`)   // 攒着，并到他下一句
    }
  }

  /**
   * 心情（mood）：0–100 的**当下情绪**，跟好感（长期账本）不是一回事。
   *  · 基线由好感档决定：好感差，心情的天花板就低；最高档基线 90（2026-11-19 从 80 提到 90）；
   *  · 清醒时每分钟往基线挪 12%（指数收敛），所以戳一下的烦气会慢慢散；
   *  · **睡觉**时额外线性回血，速度 = 自然恢复的 2 倍，最多到 90（`lib/mood.js`）；
   *  · 她每轮从 `[pet.mood]` 消息里看到它（2026-11-28 起不再进系统提示，见 `syncMoodNote`）。
   */
  const MOOD_BASELINE = [25, 50, 65, 90]   // 对应好感 4 档
  const moodBaseline = () => MOOD_BASELINE[Math.min(MOOD_BASELINE.length - 1, levelOf(affinity))]
  const nudgeMood = (delta, why = '') => {
    if (!delta) return
    if (frozenMood) return   // 面板上冻结了：她的表情加减不动心情
    mood = clampMood(mood + Number(delta))
    diag.mood = { score: mood, why }
    saveAffinity()
  }

  /**
   * 她写进正文的标记词（`body.play()` 发完 cue 后同步回调；顺序：先发 cue，再记账）。
   * 好感：模型自己写的表情累计 5 个 +1 / −1（只认标记，不认自动反应）
   * 心情：每个表情直接动一下 —— 积极 +5、负面 −10（用户 2026-11-17 定，只有这一种来源）
   *   例外：sulk 不扣心情（2026-11-19，`MOOD_FREE_NEGATIVE`），但照旧进负面账本。
   * 2026-12-10 第 3 步从 `playBeats` 移出，记账留在 host（心情本轮不动）。
   */
  const wordsPlayed = (words) => {
    for (const w of words) {
      if (AFF_POSITIVE.has(w)) {
        nudgeMood(5, 'expr-positive')
        if (++exprPos >= 5) { exprPos -= 5; addAffinity(1, 'expr-positive') }
      } else if (AFF_NEGATIVE.has(w)) {
        if (!MOOD_FREE_NEGATIVE.has(w)) nudgeMood(-10, 'expr-negative')
        if (++exprNeg >= 5) { exprNeg -= 5; addAffinity(-1, 'expr-negative') }
      }
    }
  }

  /* 睡觉计时：页面只在 mode 变化时报 core-mode，心跳 core-alive 每 1 秒也带 mode。
     两个都记，谁先到算谁；醒来时把这一觉的毫秒数攒进 sleepMsAccum，等定时器结算。 */
  let sleepSince = 0
  let sleepMsAccum = 0
  const markSleep = (mode) => {
    const now = Date.now()
    if (mode === 'sleep') {
      if (!sleepSince) sleepSince = now
      return
    }
    if (sleepSince) {
      sleepMsAccum += now - sleepSince
      sleepSince = 0
    }
  }

  const moodTimer = setInterval(() => {
    if (frozenMood) return   // 冻结了：不往基线回
    const now = Date.now()
    // 窗口关了/页面卡住，最后一条心跳之后的状态未知：把这一觉截到最后一秒，别一直算下去
    if (sleepSince && now - (diag.at || 0) > 10000) {
      sleepMsAccum += Math.max(0, (diag.at || now) - sleepSince)
      sleepSince = 0
    }
    const slept = sleepMsAccum + (sleepSince ? now - sleepSince : 0)
    sleepMsAccum = 0
    if (sleepSince) sleepSince = now   // 这一分钟已结算，下一拍从此刻算
    const next = moodStep(mood, moodBaseline(), slept, 60000)
    if (next === mood) return
    mood = next
    diag.mood = { score: mood, why: slept > 0 ? 'sleep' : 'decay' }
  }, 60000)
  disposers.push(() => clearInterval(moodTimer))

  /** 心情的档位词（写给她看，第二人称，不能出现"她"）。 */
  const MOOD_LABELS = [
    [15, '很委屈，只想睡觉'],
    [30, '有点烦，不太想理人'],
    [45, '闷闷的，提不起劲'],
    [60, '还算平静'],
    [75, '心情不错'],
    [90, '心情非常好'],
    [Infinity, '元气满满'],
  ]
  const moodLabel = () => (MOOD_LABELS.find(([max]) => mood < max) ?? MOOD_LABELS[MOOD_LABELS.length - 1])[1]
  /**
   * 好感的态度词：四档各一句（2026-11-18 删掉 0–20 的三小段）。
   * 删的理由：那三句只活在系统提示里，跨档消息 `[pet.state]` 用的是 `AFF_LINES`，
   * 两处口径对不上；现在两处同源，改一句两处一起变。
   */
  const attitudeLine = () => AFF_LINES[levelOf(affinity)]
  /**
   * 心情改走消息：变了才发一条 30 来字的，而不是让整段人格重发。
   * ⚠️ 只发**心情**，不发「对你的态度」——那一句 `addAffinity()` 在跨档时已经
   * 用 `[pet.state]` 发过一次了（2026-11-28 查：重复发了两遍心情和态度）。
   * 原来的 `moodPromptText()` 2026-11-29 删掉：它已经没人调了（人格段只要静态文本）。
   */
  let lastMoodNote = ''
  /** `force = true` 时不管文本变没变都再攒一条（自动醒之前用，保证每条醒都带着心情）。 */
  const syncMoodNote = (force = false) => {
    const text = `[pet.mood] 你现在${moodLabel()}。`
      + (petState === 'shut' ? '\n你处于【自闭】状态：不想说话，也不想被碰。被戳被摸都当没听见（心里知道就行），被拎会生气跑开。想结束就写【发呆】或【随便活动】。' : '')
    if (!force && text === lastMoodNote) return
    lastMoodNote = text
    memory.note('mood', text)   // 攒着，并到他下一句
  }

  /* ---------------- 身体状态：她看不见自己在哪、在做什么 ----------------
     2026-12-13 用户 定：注入 `[pet.body]` 一句话「你刚才在（桌面左边/中间/右边）（做某事）」，
     原话「读一下身体的状态、位置，然后告诉鱼鱼。如果读到air了就说是跳了一下」。
     数据来自页面每秒一次的心跳（`core-alive` 的 `at`：`x` 是舞台坐标、`stageW` 是舞台宽、
     `mode` 是姿态、`pulse` 是正在做的手势）。
     **送达那一刻现算**（`memory.live`，2026-12-13 23:2x 修）：原来跟 `[pet.mood]` 一样"变了才攒一条"，
     攒的是快照字符串；可他下一句话可能在几十秒后，那时她早换姿态了——真机上她读到「在桌面左边，发呆」
     而自己正在自由档走动，还回了句"那东西慢半拍"。现在只在 `merge` 取 note 时按最新心跳算，
     所以每一句都带**当时**的位置/姿态（心跳 1 Hz，最多差一秒）。
     页面没报 `stageW`（窗口没重载成新代码）、或者心跳停了超过 5 秒（窗口关了），就什么都不发。 */
  const BODY_PLACES = [['left', '桌面左边'], ['mid', '桌面中间'], ['right', '桌面右边']]
  const BODY_MODES = {
    idle: '发呆', walk: '在走来走去', run: '在跑来跑去', sit: '坐着', sleep: '在睡觉',
    dance: '在跳舞', dizzy: '晕着', crouch: '蹦了一下', air: '跳了一下',
    drag: '被拎着', wake: '刚醒', look: '在张望',
  }
  const BODY_GESTURES = { wave: '在招手', bow: '在鞠躬', nod: '在点头', shake: '在摇头', spin: '在转圈', shiver: '在发抖', flap: '在扑腾', turn: '在转身' }
  /** 心跳最多停这么久就当"窗口没了"：宁可不说话，也不拿旧坐标糊她。 */
  const BODY_ALIVE_MS = 5000
  let bodyAt = null
  let bodyAtMs = 0
  /** 把心跳里的坐标/姿态翻成一句话；取不到（没 `stageW`、心跳过期、姿态不认识）就返回 null。 */
  const bodyText = () => {
    if (!bodyAt || Date.now() - bodyAtMs > BODY_ALIVE_MS) return null
    const x = Number(bodyAt.x)
    const w = Number(bodyAt.stageW)
    if (!Number.isFinite(x) || !Number.isFinite(w) || w <= 0) return null
    const place = BODY_PLACES[x < w / 3 ? 0 : x > (w * 2) / 3 ? 2 : 1][1]
    // 手势比姿态细：正在招手/鞠躬时就说这个，不然说 mode（air 一定要说成「跳了一下」）
    const doing = BODY_GESTURES[String(bodyAt.pulse ?? '')] ?? BODY_MODES[String(bodyAt.mode ?? '')]
    if (!doing) return null
    return `[pet.body] 你刚才在${place}，${doing}。`
  }
  // 每次 `agent/pre-step` 的 `memory.take()` 都会调它，等于"并进这一轮用户消息的那一刻现算"
  memory.live('body', bodyText)

  /**
   * 她现在是不是睡着：最新心跳的 `mode = sleep`（她自己下的【睡觉】、编排的 sleep、打盹都算）。
   * 心跳过期（窗口关了）当没睡——那时叫不叫醒无所谓，但不该因为最后一次已知姿态卡住。
   * 自动醒每一拍都问它（`lib/wake-demo.js` 的 `isAsleep`）。
   */
  const bodyAsleep = () => !!bodyAt && Date.now() - bodyAtMs <= BODY_ALIVE_MS && bodyAt.mode === 'sleep'

  /* ---------------- 面板：网页 `/pets/panel` → 这几个接口（用户 2026-11-17 定案） ----------------
     不要 txt 了：两个写者抢一个文件容易打架，面板上看到什么就是什么。所以这里只有"命令 + 读数"：

       GET /pets/control                      → 读数（面板每秒取一次）
       GET /pets/control?mood=100             → 心情**真的**改成 100（不是覆盖层）
       GET /pets/control?affinity=83          → 好感真的改成 83，并立刻推给身体
       GET /pets/control?frozenMood=1|0       → 冻结 / 解冻心情
       GET /pets/control?frozenAffinity=1|0   → 冻结 / 解冻好感
       GET /pets/control?send=1|0             → 要不要发消息给她
       GET /pets/control?backup=1             → 存一份快照（好感、心情、两个冻结、发不发）
       GET /pets/control?restore=1            → 回到最近一次快照

     冻结语义：冻结期间，会自己改值的三个入口（每分钟回落 / 她表情的加减 / 戳拎的加减）全部 return；
     但你从面板写一个数，照样写得进去 —— 冻结挡的是"自己变"，不是"你下令"。 */
  const controlDir = dirname(affinityFile)
  const snapshotFile = join(controlDir, '面板快照.json')

  /** 把心情真的改成 v（走原来规则：不冻结就继续往基线回落）。 */
  const setMoodValue = (v) => {
    mood = clampMood(v)
    diag.mood = { score: mood, why: 'panel' }
    saveAffinity()
    // 面板/接口改心情：立刻推给身体，让它重算自选行动方案（不然要等 5 秒轮询）
    send({ t: 'mood', score: mood })
  }
  /** 把好感真的改成 v，并立刻推给身体（不然要等它 5 秒轮询）。 */
  const setAffinityValue = (v) => {
    affinity = clampAff(v)
    affinityLevel = levelOf(affinity)
    diag.affinity = { score: affinity, level: affinityLevel, why: 'panel' }
    saveAffinity()
    send({ t: 'affinity', score: affinity, bands: AFF_BANDS })
  }
  const writeControls = () => {
    diag.control = { send: chatSend, frozenMood, frozenAffinity, at: Date.now() }
    saveAffinity()
  }
  const doBackup = () => {
    try {
      mkdirSync(controlDir, { recursive: true })
      writeFileSync(snapshotFile, JSON.stringify({
        affinity, mood, frozenAffinity, frozenMood, send: chatSend, at: Date.now(),
      }, null, 2))
      return true
    } catch (err) { diag.controlError = String(err?.message ?? err); return false }
  }
  const doRestore = () => {
    let bak = null
    try { bak = JSON.parse(readFileSync(snapshotFile, 'utf8')) } catch { return false }
    if (Number.isFinite(Number(bak.affinity))) { affinity = clampAff(bak.affinity); affinityLevel = levelOf(affinity) }
    if (Number.isFinite(Number(bak.mood))) mood = clampMood(bak.mood)
    if (typeof bak.frozenMood === 'boolean') frozenMood = bak.frozenMood
    if (typeof bak.frozenAffinity === 'boolean') frozenAffinity = bak.frozenAffinity
    if (typeof bak.send === 'boolean') chatSend = bak.send
    if (!chatSend) outbox.length = 0
    saveAffinity()
    send({ t: 'affinity', score: affinity, bands: AFF_BANDS })
    diag.control = { send: chatSend, frozenMood, frozenAffinity, restoredAt: Date.now() }
    return true
  }

  diag.control = { send: chatSend, frozenMood, frozenAffinity }

  /** 一天没人理：−5（每小时看一次，扣完重新计时）。 */
  const idleTimer = setInterval(() => {
    if (Date.now() - lastInteractionAt >= 24 * 3600 * 1000) {
      lastInteractionAt = Date.now()
      addAffinity(-5, 'idle-day')
    }
  }, 3600 * 1000)
  disposers.push(() => clearInterval(idleTimer))

  /* 触觉反馈的节奏（用户 2026-11-17 定，替换掉原来的"2.5 秒合并 + 3 秒冷却"）：
       1. 第一下**立刻**报：戳的那一下模型就知道，不用等合并窗口。
          原来是攒 2.5 秒（再加冷却）才发，身体早就生气完一轮，模型再想一会又生一次气，看着像"反应了两遍"；
       2. 接着一直戳 = 只计数，**停手 `touchGapMs`（0.5 秒）没新的才报一条累计**（"又戳了你 3 下"）；
       3. 一直戳个不停 = 每 `touchMergeMs`（2.5 秒）报一次累计，省对话轮次。
     换种类（戳→摸）把上一串立刻结算，新的那种从"第一下"重新开始。 */
  /* 触觉那整块（攒串 / 拎着 / 摔晕 / 小模型）2026-12-09 挪进 `lib/touch-local.js`
     （只挪位置、行为不变；小模型线 12-06 已停，代码留着当存档）。
     这里只留宿主依赖（气泡、会话、好感心情）和那条路由。 */

  /* 桌面执行器（`lib/modules/body.js`，可关）：节拍 → do/face cue、工具事件 → 姿势、
     `/pets/gaze|mute`。`modules.body:false` 时不装事件、路由回 409；
     `play()` 直接丢节拍（stream 照旧剥标记、照旧说话）。心情/好感记账留在 host，
     由 `wordsPlayed` 同步回调（顺序：先发 cue，再记账）。 */
  let stream = null
  const body = createBody({
    ctx, cfg, diag, route, send, clients, session,
    enabled: bodyEnabled,
    expressionEnabled, actionEnabled,
    translate, isToolWord,
    getSaidChars: () => stream?.saidChars ?? 0,
    wordsPlayed,
    MODIFIER_SET, canon, EXPRESSION_SET, VERY_MS,
  })

  /* 编舞模块（`lib/modules/choreo.js`，可关）：`pet_dance` 只在启用时交给 surface。
     工具注册点仍是 surface 的「模块工具」位置（`addTools`），这里不自己碰 agent.ctx。 */
  const choreo = createChoreo({
    enabled: moduleState.active.choreo,
    cfg, diag, send, vocab: DANCE_VOCAB,
  })
  if (choreo.tools.length) surface.addTools(...choreo.tools)

  /* 文本流（`lib/core/stream.js`）：正文/思维缓冲、剥标记、say/think/state、
     `/pets/words|say|think`、正文被吞的判定。beats 交给 `body.play(beats, batch)`；
     body 关掉时它自己丢掉，标记照样不漏字。 */
  stream = createStream({
    ctx, cfg, diag, route, send, session,
    onSay,
    isBusy: () => herBusy,
    askToResend: (text) => emitToHer(text),
    play: (beats, batch) => body.play(beats, batch),
    onToolCall: (name) => body.toolCall(name),
    WORD_SET, EXPRESSIONS, MOVES, MODIFIERS, verbose,
  })

  const touchLocal = createTouchLocal({
    cfg, diag, send, sayLine: (text) => stream.sayLocal(text), emitToHer, sendInterrupt, addAffinity, nudgeMood,
    touch: () => { lastInteractionAt = Date.now() },
    getAffinityScore: () => affinity, getAffinityLevel: () => affinityLevel, getMood: () => mood,
    isShut: () => petState === 'shut', saveShut: () => saveState('shut'), liveTurns,
  })

  const start = () => {

  /* ---------------- 资源注册与卸载（传输层，lib/core/transport.js） ---------------- */

  transport.install()
  /* ---------------- agent 安装（提示词段 / 工具 / 状态合并，lib/core/surface.js） ---------------- */

  surface.install()
  /* ---------------- 记忆管理员（压缩指令换中文，lib/memory-admin.js） ---------------- */

  memoryAdmin.install()
  /* 记忆管理agent：注册 preset、挂 agent/created 装工具、压缩/pre-step/巡检触发检查程序。 */
  memoryManager.install()

  /* 记忆信号图：install 时用现有卡的关系对做首次 seed（seededAt 防重）；不阻塞启动。 */
  void reconcileSignal()

  /* 自动醒 demo：每 5 秒巡检一次，到点（峰谷随机 20/40 分钟起，见 lib/wake-demo.js）且
     她不忙就往会话里送一条「N 分钟过去了。」。 */
  wakeDemo.install()
  /* GitHub 聊天群叫醒：装上后立刻记基线，之后每 60 秒看一次（wakePollMs）。 */
  githubChatWake.install()
  ctx.effect(() => ctx.on('agent/status', ({ agent, status }) => {
    // 醒之后 3 分钟内她真跑起来了 = 这一觉醒成功了；只记数，不改行为。
    if (status === 'running' && session.isHer(agent)) wakeDemo.noteTurn()
  }))

  /* ---------------- 3. 把 DSH 的事件翻译成小纸条 ----------------
     文本/思维这一半在 lib/core/stream.js（词表只读口 `/pets/words` 也在那儿）；
     动作这一半在 lib/modules/body.js（可关）。这里只留宿主状态（她忙不忙、outbox）。 */

  stream.install()
  body.install()
  action.install()

  if (cfg.react) {
    // 模型开始/结束一轮：agent/status 是 idle ⇄ running
    disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      if (!session.isHer(agent)) return
      // 她这一轮跑着的时候，事件消息一律先攒着（别在她说话时塞消息，见 outbox）
      herBusy = status === 'running'
      if (!herBusy) pumpOutbox()
      stream.sendState(status === 'running' ? 'working' : 'idle')
      // 原来这里是 `doOnce('thinking', 2500)`：等于**换一张思考脸** 2.5 秒，
      // 会把她正在演的表情（比如生气）顶掉。用户 2026-11-17 要求"思考只加气泡、不改脸"，
      // 所以改成只上状态：头顶冒气泡，脸照旧。
      if (status === 'running') stream.sendState('thinking')
      // "这一轮说过几个字"由 stream 按同一个事件清零（它要用那个数判正文被吞）
    }))
  }

  /* ---------------- 4. 给模型的工具 ----------------
     `pet_say` / `pet_act` 都撤了（2026-11-21 用户：她的"话"就是正文本身，动作只走正文标记），
     定义留在 git 历史里（`git show cf0955d:index.js`）。 */

  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/config',
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify({
        pack: cfg.pack,
        scheme: cfg.scheme,
        fps: cfg.fps,
        idleFps: cfg.idleFps,
        petHeight: cfg.petHeight,
        roam: roamOf(petState),
        state: petState,
        shut: petState === 'shut',
        autoIdleDelayMs: cfg.autoIdleDelayMs,
        soundVolume: cfg.soundVolume,
        speechCps: cfg.speechCps,
        sentencePauseMs: cfg.sentencePauseMs,
        clausePauseMs: cfg.clausePauseMs,
      }))
    },
  }))

  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/report',
    handler: async (req, res) => {
      const body = await readJson(req)
      if (body && typeof body === 'object') {
        if (typeof body.href === 'string') diag.href = body.href.slice(0, 300)
        if (typeof body.stage === 'string') diag.stage = body.stage.slice(0, 60)
        // 心情的睡觉支路要知道她睡没睡：core-mode 是变化时一条，core-alive 每秒带一次 mode
        if (body.stage === 'pet-state') saveState(body.state)
        if (body.stage === 'core-mode' && typeof body.mode === 'string') markSleep(body.mode)
        if (body.stage === 'core-alive' && typeof body.at?.mode === 'string') markSleep(body.at.mode)
        // 她在哪、在做什么：心跳里的坐标和姿态存下来，送达那一刻才翻成一句话（见 bodyText）
        if (body.stage === 'core-alive' && body.at) { bodyAt = body.at; bodyAtMs = Date.now() }
        if (body.error) diag.error = String(body.error).slice(0, 500)
        try {
          diag.extra = JSON.parse(JSON.stringify(body))
          // 按 stage 各存一份最新的：心跳和光标报告会互相覆盖，分开存才看得清
          if (body.stage) diag.stages[body.stage] = diag.extra
          // 指针事件会互相覆盖，单独记次数，排障时看计数就行
          if (body.stage === 'core-pointer' && typeof body.type === 'string') {
            if (!diag.pointer) diag.pointer = { down: 0, move: 0, up: 0, cancel: 0, leave: 0, lastAt: 0 }
            diag.pointer[body.type] = (diag.pointer[body.type] ?? 0) + 1
            diag.pointer.lastAt = Date.now()
          }
          const keys = Object.keys(diag.stages)
          if (keys.length > 40) for (const k of keys.slice(0, keys.length - 40)) delete diag.stages[k]
          // 气泡的说话状态：idle = 念完了（放开 outbox）；否则记下"念到第几个字"
          if (body.stage === 'window-speech') {
            if (Number.isFinite(Number(body.shown))) speechShown = Number(body.shown)
            if (Number.isFinite(Number(body.total))) speechTotal = Number(body.total)
            if (body.idle === true) {
              noteSpeechIdle()
              // idle 就是"这句念完了"。页面最后几个字往往没再报一次进度（停在 len-1），
              // 不把水位推到句尾，之后每一下戳都会误报"你上一句被 … 打断了"。
              speechShown = lastSayText.length
            }
          }
          // 窗口收起时气泡不再往前念（rAF 停），这会儿就别再等着了
          if (body.stage === 'window-shown' && body.shown === false) {
            speechBusy = false
            pumpOutbox()
          }
        } catch { diag.extra = null }
        diag.at = Date.now()
      }
      res.writeHead(204).end()
    },
  }))

  /* 20w 口径探针（计划 §7/§8）：只读，查 DSH 是否暴露真实 token 用量。
     口径 = tokenMeter.contextPressure(session).pressureTokens（provider 上报的 prompt 侧用量，
     不是 tokenMeter 的 4 字/token 估算）。这里把绑定会话和 live 的 memoryManager 子代理都打出来；
     取不到就写 null，不拿估算冒充。启动/重载后一次 + 看 /pets/diag 随取随验。 */
  const probeUsage = () => {
    const out = { at: Date.now(), tokenMeter: false, contextPressure: false, bound: null, memoryManager: [] }
    try {
      const meter = ctx.get?.('tokenMeter')
      out.tokenMeter = !!meter
      out.contextPressure = typeof meter?.contextPressure === 'function'
      if (!out.contextPressure) return out
      const read = (agent) => {
        const id = String(agent?.id ?? '')
        try {
          const p = meter.contextPressure(agent?.session)
          const num = (v) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? null : Number(v))
          return { id, pressureTokens: num(p?.pressureTokens), contextWindow: num(p?.contextWindow) }
        } catch (err) {
          return { id, error: String(err?.message ?? err) }
        }
      }
      const agents = ctx.get?.('agents')
      const boundId = session?.boundId ?? null
      const boundAgent = boundId ? agents?.get?.(boundId) : undefined
      out.bound = boundId ? { ...read(boundAgent), id: String(boundId) } : null
      const live = typeof agents?.list === 'function' ? agents.list() : []
      for (const agent of Array.isArray(live) ? live : []) {
        const preset = agent?.session?.header?.agentPreset ?? agent?.session?.projections?.values?.agentPreset
        if (preset !== 'memory-manager') continue
        out.memoryManager.push(read(agent))
      }
    } catch (err) {
      out.error = String(err?.message ?? err)
    }
    return out
  }

  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/diag',
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify({
        clients: clients.size, roles: [...clients.values()], prompt: surface.promptState,
        // 她这会儿忙不忙：her = 这一轮还在跑；speech = 气泡还在念；outbox = 攒着几条没发
        busy: { her: herBusy, speech: speechBusy, outbox: outbox.length },
        usageProbe: probeUsage(),
        ...diag,
      }))
    },
  }))

  /* `/pets/wake`：自动醒 demo 的调试口。
     GET /pets/wake                → 当前状态（间隔模式/这一拍的间隔、醒过几次、醒后她跑了几轮）
     GET /pets/wake?once=1         → 立刻醒一次，不等间隔
     GET /pets/wake?minutes=1      → 进 fixed 模式，把间隔调成 1 分钟（试跑用；夹在 1–1440）
     GET /pets/wake?random=1       → 回到 random 模式（按峰谷时段重新抽）
     GET /pets/wake?off=1 / ?on=1  → 关 / 开 */
  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/wake',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const q = url.searchParams
      if (q.has('minutes')) wakeDemo.setMinutes(q.get('minutes'))
      if (q.has('random')) wakeDemo.setRandom()
      if (q.has('off')) wakeDemo.setEnabled(false)
      if (q.has('on')) wakeDemo.setEnabled(true)
      let fired = null
      if (q.has('once')) fired = await wakeDemo.fire('manual')
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify({ ...wakeDemo.stats, intervalMs: wakeDemo.intervalMs(), fired }))
    },
  }))

  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/touchlog',
    handler: (req, res) => {
      const lines = (diag.touchLog ?? []).map((e) => {
        const t = new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false })
        const what = [e.by, e.event, e.n ? `第 ${e.n} 下` : ''].filter(Boolean).join(' ')
        return `${t}  ${what} ｜ 气泡：${e.bubble ?? '—'} ｜ 她收到：${e.toHer ?? '—'}`
      })
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(lines.join('\n') || '（还没有触觉）')
    },
  }))

  /* `/pets/prompt`（她那个会话的系统提示自检口）第 2 步起在 lib/core/surface.js。 */

  session.install()

  /* `/pets/do`、`/pets/walk` 第 5 步起在 `lib/modules/action.js`；
     `/pets/gaze`、`/pets/mute` 仍在 `lib/modules/body.js`（关掉回 409 module-disabled）。 */

  /* `/pets/face`（表情保持时长）第 4 步起在 `lib/modules/expression.js`；
     `expression:false` / `body:false` 时回 409 module-disabled。 */
  expression.install()

  /* `/pets/say`、`/pets/think`、`/pets/words` 第 3 步起在 lib/core/stream.js。 */

  /* ---------------- 好感：排障 / 实验用 ----------------
     GET /pets/affinity                → {score, level, bands, lines}
     GET /pets/affinity?set=20         → 直接设成 20（实验档位用）
     GET /pets/affinity?delta=-5       → 加减
     记住：加减小分不会告诉模型，**只有跨档**才发一条 [pet.state]。 */
  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/affinity',
    handler: (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const set = url.searchParams.get('set')
      const delta = url.searchParams.get('delta')
      const moodSet = url.searchParams.get('mood')
      if (set !== null) {
        affinity = clampAff(Number(set))
        diag.affinity = { score: affinity, level: levelOf(affinity), why: 'set' }
        const next = levelOf(affinity)
        if (next !== affinityLevel) {
          affinityLevel = next
          memory.note('state', `[pet.state] ${AFF_LINES[next]}`)   // 实验口：攒着，并到他下一句
        }
        saveAffinity()
      } else if (delta !== null) {
        addAffinity(Number(delta), 'debug')
      }
      if (moodSet !== null) {
        mood = clampMood(Number(moodSet))
        diag.mood = { score: mood, why: 'set' }
        saveAffinity()
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify({
        score: affinity, level: affinityLevel, bands: AFF_BANDS, line: AFF_LINES[affinityLevel],
        attitude: attitudeLine(), mood, moodLabel: moodLabel(), moodBaseline: moodBaseline(),
        expr: { positive: exprPos, negative: exprNeg }, file: affinityFile,
      }))
    },
  }))

  /** 兜底：状态事件可能丢，2 秒看一眼。
   *  窗口还在（SSE 连着）就信它那条 idle 报告，只在极端情况下（25 秒）当它不忙；
   *  窗口没了就别等了，3 秒后放开。 */
  const outboxTimer = setInterval(() => {
    const idleGrace = clients.size === 0 ? 3000 : 25000
    if (speechBusy && Date.now() - lastSpeechAt > idleGrace) speechBusy = false
    syncMoodNote()   // 心情/态度变了才发，自己比对文本，不会重复
    pumpOutbox()
  }, 2000)
  disposers.push(() => clearInterval(outboxTimer))

  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/chat',
    handler: async (req, res) => {
      const json = (code, value) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(value))
      }
      if (req.method !== 'POST') return json(405, { error: 'method' })
      const body = await readJson(req)
      const text = typeof body?.text === 'string' ? body.text.trim().slice(0, 500) : ''
      if (!text) return json(400, { error: 'empty' })
      try {
        const dry = new URL(req.url ?? '/', 'http://x').searchParams.get('dry') === '1'
        if (dry) return json(200, { ok: true, dry: true, sessionId: await session.pick() })
        const sessionId = await session.deliver(text)
        if (!sessionId) return json(409, { error: 'no-session' })
        lastInteractionAt = Date.now()
        send({ t: 'do', word: 'nod' })
        return json(200, { ok: true, sessionId })
      } catch (err) {
        diag.chat.push({ at: Date.now(), error: String(err?.message ?? err), text: text.slice(0, 80) })
        if (diag.chat.length > 5) diag.chat.shift()
        return json(500, { error: String(err?.message ?? err) })
      }
    },
  }))

  /* 一次性搬家口（应急用；正规迁移走 /pets/fork）：POST /pets/seed {"text":…} → 一条 user 消息，不截断。 */
  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/seed',
    handler: async (req, res) => {
      const json = (code, value) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }
      if (req.method !== 'POST') return json(405, { error: 'method' })
      const body = await readJson(req)
      const text = typeof body?.text === 'string' ? body.text : ''
      if (!text.trim()) return json(400, { error: 'empty' })
      const sessionId = typeof body?.sessionId === 'string' && body.sessionId ? body.sessionId : await session.pick()
      if (!sessionId) return json(409, { error: 'no-session' })
      try {
        await ctx.sessionController.prompt({
          requestId: `seed-${Date.now().toString(36)}`, sessionId, mode: 'queue',
          content: [{ type: 'text', text }], clientTimeZone: 'Asia/Shanghai',
        }, new AbortController().signal)
        diag.chat.push({ at: Date.now(), sessionId, text: `[seed] ${text.slice(0, 60)}` })
        if (diag.chat.length > 5) diag.chat.shift()
        return json(200, { ok: true, sessionId, chars: text.length })
      } catch (err) { return json(500, { error: String(err?.message ?? err) }) }
    },
  }))

  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/control',
    handler: (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const q = (k) => url.searchParams.get(k)
      const truthy = (v) => v === '1' || v === 'true' || v === 'on' || v === 'yes'
      const act = {}
      if (q('mood') !== null && Number.isFinite(Number(q('mood')))) { setMoodValue(q('mood')); act.mood = mood }
      if (q('affinity') !== null && Number.isFinite(Number(q('affinity')))) { setAffinityValue(q('affinity')); act.affinity = affinity }
      if (q('frozenMood') !== null) { frozenMood = truthy(q('frozenMood')); act.frozenMood = frozenMood }
      if (q('frozenAffinity') !== null) { frozenAffinity = truthy(q('frozenAffinity')); act.frozenAffinity = frozenAffinity }
      if (q('send') !== null) { chatSend = truthy(q('send')); if (!chatSend) outbox.length = 0; act.send = chatSend }
      if (Object.keys(act).length) writeControls()
      if (q('backup') !== null && truthy(q('backup'))) act.backup = doBackup()
      if (q('restore') !== null && truthy(q('restore'))) act.restore = doRestore()
      let backupAt = null
      try { backupAt = Number(JSON.parse(readFileSync(snapshotFile, 'utf8'))?.at) || null } catch { /* 还没备份过 */ }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify({
        ok: true, act,
        send: chatSend, frozenMood, frozenAffinity,
        affinity, level: affinityLevel, mood, moodLabel: moodLabel(), moodBaseline: moodBaseline(),
        bands: AFF_BANDS, backupAt,
      }))
    },
  }))

  ctx.effect(() => route({
    kind: 'exact',
    path: '/pets/touch',
    handler: async (req, res) => {
      const json = (code, value) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'no-store': 'yes' })
        res.end(JSON.stringify(value))
      }
      if (req.method !== 'POST') return json(405, { error: 'method' })
      const body = await readJson(req)
      const r = await touchLocal.handleTouch(body)
      return json(r.status, r.body)
    },
  }))

  /* ---------------- 5. 桌面窗口壳：拉起一个透明置顶的小 Electron ---------------- */

  ctx.effect(() => () => {
    // 插件卸载 / 关掉：顺手收掉窗口和所有页面连接
    touchLocal.dispose()
    transport.dispose()
    stream.dispose()
    body.dispose()
    expression.dispose()
    action.dispose()
    choreo.dispose()
    session.dispose()
    surface.dispose()
    memoryAdmin.dispose()
    memoryManager?.dispose()
    wakeDemo.dispose()
    githubChatWake.dispose()
    for (const dispose of disposers) { try { dispose?.() } catch {} }
  })

  ctx.logger?.info?.(`[dsh-pet] 形象包目录：${root}`)
  if (!existsSync(join(root, cfg.pack, 'figure.json'))) {
    ctx.logger?.warn?.(`[dsh-pet] 没找到形象包 ${cfg.pack}（${join(root, cfg.pack, 'figure.json')}）。` +
      `检查 cordis.patch.yml 里的 assetsDir / pack，或把 packs/web 补回来。`)
  }
  }

  return { start }
}
