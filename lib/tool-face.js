/**
 * 她的工具面：摘掉用不着的工具、把工具 schema 收成「空壳」（2026-11-29）。
 *
 * 收成空壳 = 只发：工具名 + 一句中文说明 + **只有参数名**的空参数表
 * （type / description / required 全不发）。真参数表不进请求，改由第一次调用时
 * 用 `tools/pre-execute` 拦下，当「这次没执行」的理由回给她——一次一个工具。
 *
 * 为什么值得：她的 10 个 DSH 工具原本 7,226 字，空壳后约 1,100 字（省 85%）；
 * 代价是每个工具每会话多一次往返（第一次调用只拿到参数表，不执行）。
 *
 * ⚠️ 遮蔽后这个工具名在她作用域里解析到**我们的** definition，所以 execute 必须完整
 * 转发（连 `exec` 一起）。漏传 `exec.signal` 的表现是"读不了 / 超时"。
 *
 * ⚠️ 她的工具不在全局层：preset 里的 tool-schedule 挂在**会话作用域**上。拿原始定义
 * 必须指名作用域，而 `ScopeKey` 是个对象，只挂在 ctx 的一个 symbol 属性上
 * （dsh-scope 的 `Symbol('dsh.scope')`，不进全局注册表），插件没法 import 它 ——
 * 就把 ctx 上所有 symbol 值挨个试，哪个查得出这个工具就用哪个。试错代价只是一次空查询。
 */

/** 一句话说明：空壳里唯一发给模型的那段字。键是工具名。 */
export const TOOL_BRIEF = {
  read: '读文本文件，返回带行号的内容。',
  write: '写文件：新建，或整份覆盖（只想改几行用 edit）。',
  edit: '改文件：把 old_string 原样换成 new_string。',
  glob: '按文件名找文件（不找目录），最多 100 条。',
  grep: '搜文件内容（正则），返回命中的行和行号。',
  read_image: '看图片（png/jpg/webp/gif）。',
  schedule_create: '建一个定时任务：到点把一句话发到这个会话。',
  schedule_edit: '改、暂停、恢复或删一个定时任务（按 id）。',
  schedule_list: '列出定时任务。',
  schedule_view: '按 id 看一个定时任务。',
}

/**
 * 把原装的参数表收成空壳：只留参数名，别的全不带。
 * @param parameters - 原生 JSON schema
 * @returns `{ type: 'object', properties: { 每个参数: {} } }`
 */
export const shellParameters = (parameters) => {
  const out = { type: 'object', properties: {} }
  for (const name of Object.keys(parameters?.properties ?? {})) out.properties[name] = {}
  return out
}

/**
 * 由原始工具定义造一个"同名、空壳"的遮蔽定义。
 * @param base - 原生定义（要它的 output / execute）
 * @param brief - `TOOL_BRIEF` 里那一条一句话
 * @returns 可以直接 `tools.register()` 的定义；执行仍走原生实现
 */
export const shadowToolDefinition = (base, brief) => ({
  name: base.name,
  description: brief,
  parameters: shellParameters(base.parameters),
  output: base.output,
  execute: (args, exec) => base.execute(args, exec),
})

/**
 * 第一次调用时回给她的东西：原装参数表 + 一句"这次没执行"。
 * @param name - 工具名
 * @param parameters - 原生参数表
 */
export const teachText = (name, parameters) => `第一次用「${name}」，这次没有执行。它的参数表是：\n`
  + `${JSON.stringify(parameters)}\n`
  + '照着这份参数表重新调用一次，下一次就会真的执行。'

/**
 * 收窄她的工具面；返回的 disposer 挂在她 agent 作用域上（换绑/重载时自动回收）。
 * @param actx - 她那个 agent 的 ctx（作用域绑在她身上）
 * @param options - `{ cfg, diag, sessionId }`：插件配置、排障对象（`/pets/diag.tools`）、她的会话 id
 * @returns 已登记的清理函数数组
 */
export const applyToolTrim = (actx, { cfg = {}, diag = {}, sessionId } = {}) => {
  const tools = typeof actx?.get === 'function' ? actx.get('tools') : actx?.tools
  if (!tools) return []
  const out = []

  const scopeCandidates = () => {
    const list = []
    let syms = []
    try { syms = Object.getOwnPropertySymbols(actx ?? {}) } catch { return list }
    for (const sym of syms) {
      try {
        const v = actx[sym]
        if (v && typeof v === 'object') list.push(v)
      } catch { /* 读不到的 symbol 跳过 */ }
    }
    return list
  }
  /**
   * 查会话层的原生定义；全试完还查不到就记进 `diag.tools.skipped`。
   * 不静默降级：DSH 哪天换掉 `Symbol('dsh.scope')` 的实现，这里会立刻现形。
   */
  const skipped = []
  const lookup = (name) => {
    if (typeof tools.get !== 'function') {
      skipped.push({ name, reason: 'no-tools-service' })
      return undefined
    }
    const candidates = scopeCandidates()
    for (const candidate of candidates) {
      try {
        const def = tools.get(name, candidate)
        if (def && typeof def.execute === 'function') return def
      } catch { /* 不是 scope key */ }
    }
    try {
      const def = tools.get(name)
      if (def && typeof def.execute === 'function') return def
    } catch { /* 全局视图也查不到就按查不到处理 */ }
    skipped.push({ name, reason: candidates.length ? 'not-found' : 'no-scope-key', tried: candidates.length })
    return undefined
  }

  const denyAll = Array.isArray(cfg.dropTools) ? cfg.dropTools.filter((n) => typeof n === 'string' && n) : []
  const denied = []
  for (const name of denyAll) {
    // 一次只摘一个：名字写错（工具没装）时只让它自己失败，不连累别人。
    try {
      out.push(tools.restrict({ deny: [name] }))
      denied.push(name)
    } catch (err) {
      diag.tools = { ...(diag.tools ?? {}), error: `${name}: ${String(err?.message ?? err)}` }
    }
  }

  const shadowed = []
  const originals = new Map()   // 工具名 -> 原装参数表，第一次调用时回给她
  for (const [name, brief] of Object.entries(TOOL_BRIEF)) {
    const base = lookup(name)
    if (!base || typeof base.execute !== 'function' || !base.output) {
      if (base) skipped.push({ name, reason: 'incomplete-definition' })
      continue
    }
    try {
      out.push(tools.register(shadowToolDefinition(base, brief)))
      shadowed.push(name)
      originals.set(name, base.parameters)
    } catch (err) {
      diag.tools = { ...(diag.tools ?? {}), shadowError: `${name}: ${String(err?.message ?? err)}` }
    }
  }

  /* 空壳的代价在这里还：每个工具每会话第一次被调用时，不执行，只把原装参数表回给她。 */
  const taught = []
  if (shadowed.length && typeof actx?.on === 'function') {
    const handler = async (exec, next) => {
      try {
        const name = exec?.name
        // 双保险：作用域过滤之外再认一次会话，绝不能把管家的工具也拦下
        const mine = sessionId === undefined || exec?.agent?.id === sessionId
        if (mine && typeof name === 'string' && originals.has(name) && !taught.includes(name)) {
          taught.push(name)
          diag.tools = { ...(diag.tools ?? {}), taught: [...taught] }
          return { kind: 'deny', reason: teachText(name, originals.get(name)) }
        }
      } catch { /* 判断失败就放行，绝不挡她 */ }
      return next()
    }
    try {
      out.push(actx.on('tools/pre-execute', handler))
    } catch (err) {
      diag.tools = { ...(diag.tools ?? {}), teachError: String(err?.message ?? err) }
    }
  }

  if (denied.length || shadowed.length || skipped.length) {
    diag.tools = { ...(diag.tools ?? {}), denied, shadowed, skipped, at: Date.now() }
  }
  return out
}
