/**
 * 会话层：「她是谁」这一层 —— 绑定哪个会话、哪些事件算她的、fork/preset 怎么换。
 *
 * 常开，不归任何可关模块。对外（`host` 用）只有这几样：
 *   boundId       她绑定的会话 id（**只有这里持有**；别的模块只问 `isHer`）
 *   isHer(agent)  这个 agent 是不是她的
 *   pick()        发消息前拿一次绑定 id（不自动挑、不自动建）
 *   deliver(text) 往她会话里送一句话（等于你在 DSH 里亲手打的）
 *   install() / dispose()
 *
 * 2026-12-10 第 1 步（1c）从 `lib/host.js` 搬出来，行为不变。
 * 人格的安装/卸载第 1 步还留在 host（第 2 步归 `surface`），这里只通过回调调用。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { registerForkRoute } from '../fork.js'
import { PREFIX } from './contracts.js'

export function createSession({ ctx, cfg, diag, route, PET_PRESET, installPersona, uninstallPersona }) {
  const disposers = []
  /** 绑定存档；`cfg.sessionFile` 可覆盖（冒烟/验证脚本必须指到临时文件，别写用户真实绑定）。 */
  const sessionFile = cfg.sessionFile
    ? String(cfg.sessionFile)
    : join(homedir() || '.', '.dsh-pet', 'session.json')

  /** 上次绑定的会话（重启后接着用）；没有文件 / 文件坏了就当没绑。 */
  const readSavedSession = () => {
    try {
      const raw = JSON.parse(readFileSync(sessionFile, 'utf8'))
      return typeof raw?.sessionId === 'string' && raw.sessionId ? raw.sessionId : null
    } catch { return null }
  }
  const saveSession = () => {
    try {
      mkdirSync(dirname(sessionFile), { recursive: true })
      // null 也要写：解绑必须落盘，否则重启又从存档里捡回旧会话
      writeFileSync(sessionFile, JSON.stringify({ sessionId: boundSessionId ?? null, at: Date.now() }, null, 2))
    } catch (err) { diag.sessionError = String(err?.message ?? err) }
  }

  /** 她那个会话的 id —— 人格只挂它。 */
  let boundSessionId = cfg.chatSessionId || readSavedSession()

  /**
   * 只有"她"那个会话的事件能驱动身体。
   * 这些事件（agent/status、assistant-stream、tools/pre-execute…）是**全局广播**的：
   * 不加过滤的话，别的会话（开发 DSH 的、子 agent 的）一思考、一调工具，桌面上的她就会跟着动
   * —— 这正是用户 2026-11-17 指出的"别的会话的思考影响到鱼的身体"。
   * 触觉/聊天不走这里（那是窗口直接打到本插件路由的）。
   */
  const isHer = (agent) => !!boundSessionId && agent?.id === boundSessionId

  const listSessions = async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const { items } = await ctx.sessionController.list({}, controller.signal)
      return items
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 启动时只认手动绑定的那个（不挑、不建）。
   * 2026-11-18：**不再做"列表里没有就清掉"的校验**——刚建出来、还没落盘的空白会话
   * 在启动瞬间可能不在列表里，那样会把一个好绑定清空（实测踩过：新建会话重启后绑定没了）。
   * 会话真被删了的话，prompt 会报错进 diag.chat；用户重新绑一次即可，绑定不偷偷换。
   */
  const pick = async () => boundSessionId

  /**
   * 启动时把人格贴到已经活着的那个人格作用域上（没绑就什么都不做）。
   * 人格要挂在她这个会话上，而 agent 可能已经活着、也可能下次说话才建。
   */
  const bootstrapPersona = async () => {
    try {
      if (!boundSessionId) return
      installPersona(ctx.get?.('agents')?.get?.(boundSessionId))
    } catch (err) {
      // 这行是"没人等"的异步调用，抛出去就是 unhandled rejection → 整个 DSH 退出。
      diag.personaError = String(err?.message ?? err)
    }
  }

  /** 往她那个会话里送一句话（等于你在 DSH 里亲手打的）；成功返回 sessionId，没会话返回 null。 */
  const deliver = async (text) => {
    const sessionId = await pick()
    if (!sessionId) return null
    await ctx.sessionController.prompt({
      requestId: `pet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
      clientTimeZone: 'Asia/Shanghai',
    }, new AbortController().signal)
    diag.chat.push({ at: Date.now(), sessionId, text: text.slice(0, 80) })
    if (diag.chat.length > 5) diag.chat.shift()
    return sessionId
  }

  /* ---------------- 绑定会话（2026-11-18 改：**不自动绑定**） ----------------
     以前会按工作区自动挑一个、甚至自动新建；现在必须你先在 DSH 里建好会话，
     再手动绑上（面板的「会话」卡片，或这里的接口）。
       GET /pets/sessions            → 列出可绑的会话（id / 标题 / cwd / 更新时间）
       GET /pets/bind?sessionId=…    → 绑到它，写进 ~/.dsh-pet/session.json
       GET /pets/bind?clear=1        → 解绑
     绑定只决定"她的事件消息进哪个会话 / 人格挂哪个 agent"，不创建会话。 */
  const sessionsRoute = async (req, res) => {
    const json = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify(value))
    }
    try {
      const items = await listSessions()
      const rows = items.map((s) => ({
        sessionId: s.sessionId,
        // 列表条目本身没有 title 字段；标题在投影提示里（title 是 summary key）
        title: s.title ?? s.projections?.values?.title ?? null,
        cwd: s.cwd ?? null,
        updatedAt: s.updatedAt ?? null,
        blank: !!s.blank,
        origin: s.origin ?? null,
        // 她跑的是哪个 preset（投影键 agentPreset）；绑定要拿它和 cfg.petPreset 比对
        preset: s.projections?.values?.agentPreset ?? null,
      }))
      return json(200, { bound: boundSessionId ?? null, items: rows })
    } catch (err) {
      return json(500, { error: String(err?.message ?? err) })
    }
  }

  const bindRoute = async (req, res) => {
    const json = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify(value))
    }
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.searchParams.get('clear') === '1') {
      if (boundSessionId) uninstallPersona(boundSessionId)
      boundSessionId = null
      saveSession()
      diag.bound = { sessionId: null, how: 'cleared', at: Date.now() }
      return json(200, { ok: true, bound: null })
    }
    const id = (url.searchParams.get('sessionId') ?? '').trim()
    if (!id) return json(400, { error: 'sessionId-required' })
    let row = null
    let preset = null
    try {
      const items = await listSessions()
      row = items.find((s) => s.sessionId === id) ?? null
      if (items.length > 0 && !row) return json(404, { error: 'no-such-session', sessionId: id })
      preset = row?.projections?.values?.agentPreset ?? null
    } catch { /* 列表超时就先绑上，下一轮 pick 再校验 */ }
    /* preset 是绑定的一部分（2026-11-18）：她该跑 pet，不该跑 cordis。
       DSH 只允许"还没跑过第一轮"的会话换 preset（`agent-presets: locked`），
       所以：空白 + agent 活着 → 现在就切；否则只能警告，让用户决定换不换会话。 */
    let warning = null
    if (row && cfg.petPreset && preset && preset !== cfg.petPreset) {
      const agent = ctx.get?.('agents')?.get?.(id)
      if (row.blank && agent) {
        try {
          const svc = ctx.get?.('agentPresets')
          if (svc?.select) { preset = await svc.select(agent, cfg.petPreset); warning = null }
        } catch (err) { warning = 'preset-locked'; diag.presetError = String(err?.message ?? err) }
      } else {
        warning = 'preset-locked'
      }
    }
    // 换绑：先把旧会话作用域里的人格/工具揭掉（不然两个 agent 同时挂着桌宠人格）
    if (boundSessionId && boundSessionId !== id) uninstallPersona(boundSessionId)
    boundSessionId = id
    saveSession()
    installPersona(ctx.get?.('agents')?.get?.(id))
    const live = !!ctx.get?.('agents')?.get?.(id)
    diag.bound = { sessionId: id, how: 'manual', live, preset, warning: warning ?? undefined, at: Date.now() }
    return json(200, { ok: true, bound: id, live, preset, warning })
  }

  /* ---------------- 排障 / 实验：看看有哪些 agent preset，给她换一个 ----------------
     GET  /pets/presets                    → 列出所有 preset（含组合行）
     GET  /pets/presets?read=standard      → 读某个 preset 的 YAML 原文
     GET  /pets/presets?select=pet         → 把她那个会话切到某个 preset（下一轮生效）
     目的：她现在跑的是"coding agent"那套 preset，工具 41 个、身份不是鱼。
     我们要的是：人格改成主agent、不给模型注册工具，别和插件里的规则段重复。 */
  const presetsRoute = async (req, res) => {
    const json = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify(value))
    }
    const svc = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
    if (!svc) return json(503, { error: 'no-agent-presets' })
    const url = new URL(req.url ?? '/', 'http://x')
    const read = url.searchParams.get('read')
    const select = url.searchParams.get('select')
    const createNew = url.searchParams.get('new')
    const bind = url.searchParams.get('bind')
    const inspect = url.searchParams.get('inspect')
    try {
      if (inspect) {
        const agent = ctx.get?.('agents')?.get?.(inspect)
        if (!agent?.ctx) return json(409, { error: 'no-live-agent' })
        return json(200, { sessionId: inspect, compositions: svc.inspectCompositions(agent.ctx) })
      }
      if (bind) {
        // 绑回某个已有会话（换 preset 回滚就靠它）
        if (boundSessionId && boundSessionId !== bind) uninstallPersona(boundSessionId)
        boundSessionId = bind
        saveSession()
        installPersona(ctx.get?.('agents')?.get?.(bind))
        diag.preset = { bound: bind, at: Date.now() }
        return json(200, { ok: true, bound: bind })
      }
      const rename = url.searchParams.get('rename')
      if (rename) {
        const title = String(url.searchParams.get('title') ?? '').trim()
        return title ? json(200, await ctx.sessionController.rename({ sessionId: rename, title })) : json(400, { error: 'no-title' })
      }
      if (createNew) {
        // 新建会话：preset 写进会话头（agents.create 不记，踩过）。session.create 不收 cwd 和 workspaceId 同时给。
        const cwdParam = url.searchParams.get('cwd'), wsParam = url.searchParams.get('workspaceId')
        const request = { agentPreset: createNew }
        if (wsParam) request.workspaceId = wsParam
        else { const cwd = cwdParam || cfg.chatWorkspace; if (cwd) request.cwd = cwd }
        const created = await ctx.sessionController.create(request)
        const sid = created.sessionId
        // 换绑到新会话：先把旧会话的人格/工具揭掉（2026-11-18）
        if (boundSessionId && boundSessionId !== sid) uninstallPersona(boundSessionId)
        boundSessionId = sid
        saveSession()
        // sessionController.create 可能已经把这个会话的 agent 建好了，
        // 那 agent/created 早在"绑上之前"就错过我们 → 这里补一次贴人格。
        installPersona(ctx.get?.('agents')?.get?.(sid))
        const live = !!ctx.get?.('agents')?.get?.(sid)
        const presetId = created.agentPreset ?? createNew
        diag.preset = { created: sid, preset: presetId, at: Date.now() }
        diag.bound = { sessionId: sid, how: 'created', live, preset: presetId, at: Date.now() }
        return json(200, { ok: true, sessionId: sid, preset: presetId, live })
      }
      if (read) {
        const doc = await svc.readDocument(read)
        return json(200, { preset: read, content: doc?.content ?? '' })
      }
      if (select) {
        const agent = ctx.get?.('agents')?.get?.(boundSessionId)
        if (!agent) return json(409, { error: 'no-live-agent' })
        const committed = await svc.select(agent, select)
        diag.preset = { selected: committed, at: Date.now() }
        return json(200, { ok: true, selected: committed })
      }
      const [presets, inventory] = await Promise.all([svc.list(), svc.compositionInventory()])
      return json(200, {
        presets: presets.map((p) => ({ id: p.id, name: p.name, description: p.description, isDefault: p.isDefault, broken: p.broken })),
        inventory,
      })
    } catch (err) {
      return json(500, { error: String(err?.message ?? err) })
    }
  }

  /** 挂路由 + 注册 preset + 启动时贴一次人格。只在 `host.start()` 里叫一次。 */
  const install = () => {
    ctx.effect(() => route({ kind: 'exact', path: `${PREFIX}/sessions`, handler: sessionsRoute }))
    ctx.effect(() => route({ kind: 'exact', path: `${PREFIX}/bind`, handler: bindRoute }))
    ctx.effect(() => registerForkRoute({
      route, ctx, diag,
      get: () => boundSessionId,
      set: (id) => { boundSessionId = id },
      uninstallPersona, installPersona, saveSession, cfg,
    }))
    ctx.effect(() => route({ kind: 'exact', path: `${PREFIX}/presets`, handler: presetsRoute }))

    /* ---- 注册桌宠专用 preset（见 `index.js` 里 PET_PRESET 的注释）----
       register() 是异步的，失败只写 diag，绝不让插件抛错。
       注意：必须放在 diag 声明之后 —— 放前面会在没有 agentPresets 服务时
       同步访问 diag，直接 ReferenceError（smoke 抓到过）。 */
    {
      const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
      if (presets && typeof presets.register === 'function') {
        let disposed = null
        presets.register(PET_PRESET)
          .then((d) => { disposed = d; diag.petPreset = { id: PET_PRESET.id, ok: true } })
          .catch((err) => { diag.petPreset = { id: PET_PRESET.id, error: String(err?.message ?? err) } })
        disposers.push(() => {
          try { disposed?.() } catch {}
          disposed = null
        })
      } else {
        diag.petPreset = { error: 'no-agent-presets' }
      }
    }

    // 启动时**不自动绑定**（2026-11-18）：只确认已经绑定的那个还在，没绑就等手动绑。
    // 绑定关系存在 ~/.dsh-pet/session.json；手动入口是面板的「会话」卡片或 GET /pets/bind。
    void bootstrapPersona().catch((err) => { diag.personaError = String(err?.message ?? err) })
    void pick()
      .then((id) => { diag.bound = { sessionId: id, ready: !!id, at: Date.now() } })
      .catch((err) => ctx.logger?.warn?.(`[dsh-pet] 检查绑定会话失败：${String(err?.message ?? err)}`))
  }

  /** 插件卸载 / 关掉：把 preset 登记收回去。 */
  const dispose = () => {
    for (const dispose of disposers) { try { dispose?.() } catch {} }
  }

  return { get boundId() { return boundSessionId }, isHer, pick, deliver, install, dispose }
}
