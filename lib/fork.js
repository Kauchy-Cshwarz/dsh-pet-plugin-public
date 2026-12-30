/**
 * 换会话迁移：fork 当前绑定的会话，再绑到新的那个。
 *
 * 为什么不用 `/pets/seed`：seed 把旧上下文拍平成**一条 user 消息**（摘要 + 正文），
 * 思考块、工具调用、消息归属全丢了，她看到的是"用户 转述的我"。
 * DSH 自带 `sessionController.fork({ sessionId })`（`dsh-session/src/fork.ts` 的
 * `buildForkSeed`）：原样复制源会话的事件前缀，包括 `assistant/message` 里的 reasoning
 * 块、text 块和它们内嵌的流；preset、cwd、workspace、provider/model 都跟着源会话走。
 * 新会话里就是一份"跟她自己历史长得一样"的上下文，尾巴没闭合的由 closer 补齐。
 *
 *   POST /pets/fork                                   → fork 当前绑定的会话并绑过去
 *   POST /pets/fork {"sessionId":"…"}                 → 指定源会话
 *   POST /pets/fork {"sessionId":"…","atSeq":55662}   → 从指定事件 seq（含）fork；不带 atSeq 照旧走最新边界
 *   POST /pets/fork?dry=1                             → 只报告会做什么，不创建会话
 *   POST /pets/fork?bind=0                            → 只 fork 不绑（排障/验证用）
 *
 * `atSeq` 是**源会话的会话事件 seq**（含），要回到某次压缩之前，取那条 `compaction/start`
 * 前一个事件（比如主agent6 取 55,662 的 `turn/end`）。回执里的 `forkedAtSeq` 是实际 fork 到的
 * 最后一个继承事件 seq：带了 atSeq 就原样回显，没带就从未进子会话的 `inheritedEventCount`
 * 反算（`ctx.get('sessions')` 拿得到的时候）；拿不到就是 `null`，但不影响 fork 本身。
 *
 * 绑过去之后要重装人格：fork 出的是新 agent，插件那五段是按 boundSessionId 挂作用域的。
 */
export function registerForkRoute({ route, ctx, diag, get, set, uninstallPersona, installPersona, saveSession, cfg }) {
  const readBody = async (req) => {
    let text = ''
    try {
      for await (const chunk of req) text += chunk
    } catch { return {} }
    if (!text.trim()) return {}
    try { return JSON.parse(text) } catch { return {} }
  }

  return route({
    kind: 'exact',
    path: '/pets/fork',
    handler: async (req, res) => {
      const json = (code, value) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
        res.end(JSON.stringify(value))
      }
      if (req.method !== 'POST') return json(405, { error: 'method' })
      const url = new URL(req.url ?? '/', 'http://x')
      const body = await readBody(req)
      const live = get()
      const source = String(body?.sessionId ?? live ?? '').trim()
      if (!source) return json(409, { error: 'no-bound-session' })
      // 可选 atSeq：源会话事件 seq（含）。只认非负整数；不带就照旧（最新边界）。
      const rawAtSeq = body?.atSeq ?? url.searchParams.get('atSeq') ?? null
      const hasAtSeq = rawAtSeq !== null && rawAtSeq !== undefined && rawAtSeq !== ''
      const atSeq = hasAtSeq ? Number(rawAtSeq) : null
      if (hasAtSeq && (!Number.isInteger(atSeq) || atSeq < 0)) {
        return json(400, { error: 'bad-atSeq', atSeq: rawAtSeq })
      }
      const svc = ctx.sessionController
      if (typeof svc?.fork !== 'function') return json(503, { error: 'no-fork' })
      if (url.searchParams.get('dry') === '1') {
        return json(200, {
          ok: true, dry: true, source, bound: live ?? null,
          atSeq, forkedAtSeq: atSeq, petPreset: cfg?.petPreset ?? null,
        })
      }
      try {
        // fork 返回只有 { sessionId }，实际边界从子会话的 inheritedEventCount 反算。
        const { sessionId } = await svc.fork(atSeq === null ? { sessionId: source } : { sessionId: source, atSeq })
        let forkedAtSeq = atSeq
        try {
          const inherited = Number(ctx.get?.('sessions')?.get?.(sessionId)?.inheritedEventCount)
          if (Number.isFinite(inherited) && inherited > 0) forkedAtSeq = inherited - 1
        } catch { /* 读不到就回显请求里的 atSeq（或 null），不改 fork 结果 */ }
        // ?bind=0：只 fork 不绑（排障/验证用，测完把新会话当废弃会话放着就行）
        if (url.searchParams.get('bind') === '0') {
          diag.fork = { at: Date.now(), source, sessionId, atSeq, forkedAtSeq, bound: false }
          return json(200, { ok: true, source, sessionId, atSeq, forkedAtSeq, bound: false })
        }
        // 换绑：旧会话作用域里的人格/工具先揭掉，再把新的装上
        if (live && live !== sessionId) {
          try { uninstallPersona(live) } catch {}
        }
        set(sessionId)
        try { saveSession() } catch {}
        const agent = ctx.get?.('agents')?.get?.(sessionId)
        try { installPersona(agent) } catch (err) { diag.forkInstallError = String(err?.message ?? err) }
        diag.fork = { at: Date.now(), source, sessionId, atSeq, forkedAtSeq, live: !!agent }
        diag.bound = { sessionId, how: 'fork', source, live: !!agent, at: Date.now() }
        return json(200, { ok: true, source, sessionId, atSeq, forkedAtSeq, bound: sessionId, live: !!agent, old: source })
      } catch (err) {
        const message = String(err?.message ?? err)
        diag.fork = { at: Date.now(), source, atSeq, error: message }
        const code = /not found|no completed turn|fork-unavailable|migration-required/.test(message) ? 409 : 500
        return json(code, { error: message, source, atSeq })
      }
    },
  })
}
