/**
 * 提示词 + agent 安装层（2026-12-10 第 2 步）。
 *
 * 常开，**唯一持有 agent 安装权**（计划书 §3 硬规则 2）：
 *   · 人格 section：`text: () => memory.promptText()`（拼文本只在 memory 里）；
 *   · 两条空 context：`harness:source` / `app:web-surface`（覆盖全局的 checkout / GUI URL）；
 *   · `pet_folder` 永远注册；模块工具（`pet_dance`）由 host 只在模块启用时通过 `addTools` 交过来
 *     （2026-12-10 第 6 步起工具随模块，这里不自己判断编舞开关）；
 *   · `memory.merge` 的 `agent/pre-step`；
 *   · `promptMode` 的两种语义（默认 `compose`，见下）；
 *   · 模块/别的插件的接口形状：`addAgentHook` / `addTools`（模块来这里挂号，不自己碰 agent.ctx）。
 *
 * `promptMode`（2026-12-10 定，已定 12）：
 *   compose（默认）  不设 `complete`；agent 作用域再挂一条 `system-prompt/assemble` 过滤器，
 *                    只按**已知英文 section 名**清掉第一方段落（identity / tool:* / tools:* /
 *                    harness:source / app:web-surface / deliverable / @ 引用 / 策略 / MCP 列表），
 *                    别的插件加的 section 原样留下。来源：`dsh-system-prompt` 的
 *                    `src/index.ts`（同名 scoped section 只压全局；同一作用域重名会抛；
 *                    `complete` 在 waterfall 之后恢复成唯一 section）。已知名字是 2026-12-10
 *                    对装着的 0.2.2-rc.3 包里 `.section({ name: … })` 扫出来的。
 *   complete（回滚）  旧语义：`complete: true` 一段吃掉其余所有 section。
 */

import { installFolderTool } from '../folder-tool.js'
import { PERSONA_SECTION } from './contracts.js'

/** 前缀命名的第一方段落（工具说明、工具 SDK）。 */
const FIRST_PARTY_SECTION_PREFIXES = ['tool:', 'tools:']
/**
 * 点名的第一方段落。2026-12-10 在 0.2.2-rc.3 包源码里逐个核过：
 * harness:identity / harness:source / app:web-surface / deployment:persona-suffix /
 * context:file-reference（@ 引用）/ ui:deliverable-file-references / plan:policy /
 * team:policy / mcp-resource-servers。
 * 不含 `deployment:persona-prefix`（那是我们自己那段）和 `dsh-context:*`
 * （那是另一个插件 dsh-context 的锚点，按 B 要留下）。
 */
const FIRST_PARTY_SECTION_NAMES = new Set([
  'harness:identity',
  'harness:source',
  'app:web-surface',
  'deployment:persona-suffix',
  'context:file-reference',
  'ui:deliverable-file-references',
  'plan:policy',
  'team:policy',
  'mcp-resource-servers',
])

const isFirstPartySection = (name) => {
  const n = String(name ?? '')
  return FIRST_PARTY_SECTION_PREFIXES.some((prefix) => n.startsWith(prefix)) || FIRST_PARTY_SECTION_NAMES.has(n)
}

/**
 * @param {object} options
 * @param {object} options.ctx         插件 ctx
 * @param {object} options.cfg         合并后的配置
 * @param {object} options.diag        诊断对象
 * @param {object} options.memory      `createMemory()` 的返回值（只调 promptText/merge）
 * @param {Function} options.route     传输层的 route（已包 guard）
 * @param {Function} options.getSession 会话层 getter（会话对象在本层之后创建，避免循环）
 */
export function createSurface({ ctx, cfg = {}, diag = {}, memory, route, getSession }) {
  const promptMode = () => (cfg.promptMode === 'complete' ? 'complete' : 'compose')
  /** 系统提示那段到底登记上没有（排障用：`/pets/diag` 的 prompt 字段）。 */
  let promptState = 'unknown'

  /** sessionId -> 已登记的清理函数数组（agent 销毁时自动回收，这里只防重复）。 */
  const personaScopes = new Map()
  const disposers = []

  /** B 的接口形状（已定 11）：模块/别的插件挂号，由 surface 统一装、统一揭。 */
  const agentHooks = []
  const extraTools = []
  const addAgentHook = (fn) => {
    agentHooks.push(fn)
    return () => {
      const i = agentHooks.indexOf(fn)
      if (i >= 0) agentHooks.splice(i, 1)
    }
  }
  const addTools = (...tools) => {
    for (const tool of tools) extraTools.push(tool)
    return () => {
      for (const tool of tools) {
        const i = extraTools.indexOf(tool)
        if (i >= 0) extraTools.splice(i, 1)
      }
    }
  }

  /** 要登记到作用域上的 section：compose 不设 complete；complete 才是旧的“唯一一段”。 */
  const personaSections = () => [{
    name: PERSONA_SECTION,
    order: 0,
    ...(promptMode() === 'complete' ? { complete: true } : {}),
    // 2026-11-28：心情**不进**这一段（心情变十来个字，DSH 就把整段重发一份）。
    // 段保持逐字静态，心情改走 `[pet.mood]` 消息。拼文本只在 memory 里做。
    text: () => memory.promptText(),
  }]

  /** 把人格登记到这一个 agent 的作用域上；同一个 agent 只登记一次。
   *
   *  ⚠️ 两个必须记住的坑（2026-11-17 崩过两次，整个 DSH 直接退出）：
   *   1. `prompt.section()` 的清理函数归**那个 agent 的作用域**，插件卸载不会回收它 ——
   *      不自己揭掉，热重载后再贴一次同名，DSH 会同步抛 "already registered in this scope"；
   *   2. 这里的任何异常如果没人接（比如 session 启动时贴人格那一步的 unhandled rejection），
   *      Electron 主进程会直接退出。所以整个函数体吞错，最坏只是"这次没贴上"。 */
  const installAgent = (agent) => {
    const id = agent?.id
    const session = getSession?.()
    if (!id || !session?.isHer(agent) || personaScopes.has(id)) return
    try {
      const actx = agent.ctx
      if (!actx) return
      const prompt = typeof actx.get === 'function' ? actx.get('systemPrompt') : actx.systemPrompt
      if (!prompt || typeof prompt.section !== 'function') {
        promptState = 'unsupported'
        return
      }
      const installed = []
      let conflict = ''
      for (const def of personaSections()) {
        try { installed.push(prompt.section(def)) } catch (err) { conflict = String(err?.message ?? err) }
      }
      // 2026-11-28：section 清空后，`<system-reminder>` 里还剩两条英文 context（checkout / GUI URL）。
      // `systemPrompt.context` 的 scoped 同名条目会盖掉全局，所以各登记一条空文本。
      if (typeof prompt.context === 'function') {
        for (const [name, fallbackOrder] of [['harness:source', 10000], ['app:web-surface', 10100]]) {
          try {
            const order = typeof prompt.getContextOrder === 'function' ? prompt.getContextOrder(name) : NaN
            installed.push(prompt.context({ name, order: Number.isFinite(order) ? order : fallbackOrder, text: '' }))
          } catch (err) { conflict = conflict || String(err?.message ?? err) }
        }
      }
      // compose：只清已知英文 section，别的插件加的留下（waterfall 在 complete 恢复之前跑）。
      if (promptMode() === 'compose') {
        try {
          if (typeof actx.on === 'function') {
            installed.push(actx.on('system-prompt/assemble', async (assembly, context, next) => {
              const result = await next()
              const sections = (result?.sections ?? []).filter((section) => !isFirstPartySection(section?.name))
              return { ...result, sections }
            }))
          }
        } catch (err) { diag.composeError = String(err?.message ?? err) }
      }
      // 工具面 2026-12-08 起交给 dsh-toolbox（空壳 / 三档 / 首次教学），这里不再 applyToolTrim。
      for (const dispose of installFolderTool(actx, { cfg, diag })) installed.push(dispose)
      // 模块工具（2026-12-10 第 6 步起随模块）：host 只在模块启用时 `addTools` 交过来，
      // 这里原样注册（`pet_dance` 仍是"只挂在她这个作用域，别的会话连词表都不背"）。
      for (const def of extraTools) {
        try {
          const tools = typeof actx.get === 'function' ? actx.get('tools') : actx.tools
          if (tools && typeof tools.register === 'function') installed.push(tools.register(def))
        } catch (err) { diag.compat = { ...(diag.compat ?? {}), tool: String(def?.name ?? '?'), error: String(err?.message ?? err) } }
      }
      // 状态消息并到他下一句上（2026-12-01 临时）：攒着的 [pet.mood] / [pet.state]
      // 变成同一条 user 消息里的第二个 text 块；没有新消息就继续攒着。
      try {
        if (typeof actx.on === 'function') {
          installed.push(actx.on('agent/pre-step', (payload, next) => memory.merge(payload, next)))
        }
      } catch (err) { diag.stateError = String(err?.message ?? err) }
      // B 的接口：模块挂的 agent 级钩子（工具走上面的 extraTools）
      for (const hook of agentHooks) {
        try {
          const dispose = hook({ actx, agent, cfg, diag })
          if (typeof dispose === 'function') installed.push(dispose)
        } catch (err) { diag.agentHookError = String(err?.message ?? err) }
      }
      if (!installed.length) throw new Error(conflict || 'no-section')
      personaScopes.set(id, installed)
      // 交给插件自己的卸载流程：关插件 / 热重载时把这些便签揭掉，重载后才不会再撞名。
      disposers.push(() => {
        personaScopes.delete(id)
        for (const dispose of installed) { try { dispose?.() } catch { /* 作用域可能已经没了，忽略 */ } }
      })
      promptState = conflict ? 'partial' : 'registered'
      diag.persona = {
        sessionId: id, installedAt: Date.now(), sections: installed.length,
        mode: promptMode(), conflict: conflict || undefined,
      }
    } catch (err) {
      // 上一次热重载遗留的同名登记 / 作用域已关闭：跳过，不往上抛。
      promptState = 'conflict'
      diag.personaError = String(err?.message ?? err)
    }
  }

  /** 把某个会话作用域里的人格段和工具揭掉（换绑/解绑时用，免得两个 agent 同时挂着桌宠人格）。 */
  const uninstallAgent = (id) => {
    const installed = personaScopes.get(id)
    if (!installed) return
    personaScopes.delete(id)
    for (const dispose of installed) { try { dispose?.() } catch { /* 作用域可能已经没了，忽略 */ } }
  }

  /* ---------------- 排障：她那个会话的系统提示长什么样 ----------------
     GET /pets/prompt → 用她 agent 的作用域真跑一遍 assemble，看看人格那段在不在。
     这是唯一能证明"作用域登记到底有没有生效"的办法：
       hasMarkerRules: false  → 登记了但没进组装（作用域不对），人格等于没注入。
     compose 下 `sections` 可能不止一段（别的插件的、或 dsh-context 的空锚点），
     所以 `merged` 的判据改成「组装后的正文（丢掉空段）逐字等于 memory.promptText()」：
     既保住了旧语义的"人格段就是全部正文"，又不会把空 section 误报成失败。 */
  const promptRoute = async (req, res) => {
    const json = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify(value))
    }
    const session = getSession?.()
    const sp = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
    if (!sp || typeof sp.assemble !== 'function') return json(503, { error: 'no-system-prompt' })
    if (!session?.boundId) return json(409, { error: 'no-session' })
    // 可以拿任意会话 id 来验：?sessionId=xxx（不填就是她那个），用来证明"人格只在她会话里"
    const asked = new URL(req.url ?? '/', 'http://x').searchParams.get('sessionId') || session.boundId
    const agent = ctx.get?.('agents')?.get?.(asked)
    const out = {
      sessionId: asked,
      isHer: asked === session.boundId,
      live: !!agent,
      installed: personaScopes.has(asked),
      state: promptState,
      promptMode: promptMode(),
    }
    try {
      const asm = await sp.assemble(agent ? { scope: agent } : {})
      const secs = Array.isArray(asm?.sections) ? asm.sections : []
      out.sections = secs.map((s) => s.name)
      // DSH 的 renderPrompt 会丢掉空段再拼；这里照做，免得空的锚点带出多余的 '\n\n'。
      const promptBody = secs.map((s) => s.text ?? '').filter((text) => text.length > 0).join('\n\n')
      const mergedOk = promptBody === memory.promptText()
      out.merged = mergedOk
      out.promptChars = promptBody.length
      if (asked === session.boundId) diag.promptMerged = { ok: mergedOk, sections: secs.length, mode: promptMode(), at: Date.now() }
      // 2026-11-28 起人格/规则/心情合成一段（complete），这三个字段都从那一段里认。
      const merged = secs.find((s) => s.name === PERSONA_SECTION)
      const mergedText = merged?.text ?? ''
      out.hasMarkerRules = !!merged && mergedText.includes('【说话与动作】')
      out.markerText = mergedText ? mergedText.slice(0, 120) : null
      out.hasMoodSection = mergedText.includes('你现在')
      out.moodText = mergedText || null
      out.contexts = Array.isArray(asm?.contexts) ? asm.contexts.map((c) => c.name) : []
      // ?full=1 → 把她实际收到的系统提示整段吐出来（含每个 section 的全文 + 运行上下文）
      const full = new URL(req.url ?? '/', 'http://x').searchParams.get('full') === '1'
      if (full) {
        out.prompt = promptBody
        out.sectionsFull = secs.map((s) => ({ name: s.name, chars: (s.text ?? '').length, text: s.text ?? '' }))
        out.contextsFull = Array.isArray(asm?.contexts) ? asm.contexts.map((c) => ({ name: c.name, text: c.text ?? '' })) : []
        out.tools = Array.isArray(asm?.tools) ? asm.tools.map((t) => t.name) : []
      }
    } catch (err) {
      out.error = String(err?.message ?? err)
    }
    return json(200, out)
  }

  /** 挂 agent 监听 + `/pets/prompt`。只在 `host.start()` 里叫一次。 */
  const install = () => {
    const session = getSession?.()
    promptState = session?.boundId ? 'waiting' : 'no-session'
    disposers.push(ctx.on('agent/created', ({ agent }) => {
      // 这个事件是"建 agent"的必经之路，监听里抛错会让创建失败 —— 一律吞掉。
      try { installAgent(agent) } catch { /* installAgent 自己已经吞错，这里再兜一层 */ }
    }))
    disposers.push(ctx.on('agent/disposed', ({ agent }) => {
      if (agent?.id) personaScopes.delete(agent.id)
    }))
    ctx.effect(() => route({ kind: 'exact', path: '/pets/prompt', handler: promptRoute }))
  }

  /** 插件卸载 / 关掉：把所有 agent 作用域上的便签揭掉。 */
  const dispose = () => {
    for (const dispose of disposers) { try { dispose?.() } catch {} }
    disposers.length = 0
  }

  return {
    install, dispose,
    installAgent, uninstallAgent,
    addAgentHook, addTools,
    promptRoute,
    get promptState() { return promptState },
  }
}
