/**
 * 传输层：页面/窗口怎么收到小纸条、静态资源怎么发、窗口壳怎么拉起。
 *
 * 常开，不归任何可关模块。对外只有五样：
 *   send(cue)   往所有 SSE 连接推一条小纸条
 *   route(def)  包一层 guard 的 /pets 路由注册
 *   clients     连接表（`/pets/diag` 要报数量）
 *   root        形象包目录绝对路径（启动日志用）
 *   install() / dispose()
 *
 * 2026-12-10 第 1 步从 index.js 的 apply 体里搬出来。
 */

import { spawn } from 'node:child_process'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, isAbsolute, join, normalize, sep } from 'node:path'

export function createTransport({ ctx, cfg, diag, PLUGIN_DIR, WINDOW_DIR, MIME, modules }) {
  const PREFIX = '/pets/web'
  const clients = new Map() // ServerResponse → 来源（page 页内 / window 桌面窗口）

  const send = (cue) => {
    const line = `data: ${JSON.stringify(cue)}\n\n`
    for (const res of clients.keys()) {
      try { res.write(line) } catch { clients.delete(res) }
    }
  }

  /* ---- 路由保险丝 ----
     插件代码跑在 DSH 进程里：任何漏出去的错误（尤其是 async 处理器里的 rejection）
     都会变成 unhandled rejection，把整个 DSH 带崩（2026-11-17 真崩过两次）。
     这里把所有路由处理器的同步/异步异常统一兜住，最坏只是这一条请求没响应。 */
  const guard = (handler) => (req, res) => {
    const note = (err) => {
      try {
        diag.lastRouteError = `${req?.method ?? ''} ${req?.url ?? ''}: ${String(err?.message ?? err)}`
        if (res && !res.writableEnded) res.end()
      } catch { /* 诊断本身也失败就算了 */ }
    }
    try {
      return Promise.resolve(handler(req, res)).catch(note)
    } catch (err) {
      note(err)
      return undefined
    }
  }
  const route = (def) => ctx.webServer.register({ ...def, handler: guard(def.handler) })

  /** 做一个"某个目录挂在某个前缀下"的静态文件处理器；窗口壳的 window/ 目录也用同一个。 */
  const staticHandler = (prefix, dir) => async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    let rel
    try { rel = decodeURIComponent(url.pathname.slice(prefix.length)) } catch { res.writeHead(400).end(); return }
    const full = normalize(join(dir, rel))
    // 防目录穿越：解析后必须仍在目标目录里
    if (!full.startsWith(dir)) { res.writeHead(403).end(); return }
    const type = MIME[extname(full).toLowerCase()]
    if (!type) { res.writeHead(404).end(); return }
    try {
      const info = await stat(full)
      if (!info.isFile()) { res.writeHead(404).end(); return }
      res.writeHead(200, {
        'content-type': type,
        'content-length': info.size,
        // 形象包升级后同一个 URL 会变，故一律不缓存；调试也省心
        'cache-control': 'no-store',
      })
      if (req.method === 'HEAD') return res.end()
      createReadStream(full).on('error', () => res.destroy()).pipe(res)
    } catch {
      res.writeHead(404).end()
    }
  }

  // 绝对路径原样用；相对路径按本插件目录解析
  const assets = isAbsolute(cfg.assetsDir) ? cfg.assetsDir : join(PLUGIN_DIR, cfg.assetsDir)
  const root = normalize(assets).replace(/[\\/]+$/, '') + sep
  const serveFile = staticHandler(PREFIX, root)
  const serveWindowFile = staticHandler('/pets/window', normalize(WINDOW_DIR).replace(/[\\/]+$/, '') + sep)
  // 共享运行时（pet-core.js）：页面和桌面窗口都从这里 import 同一份
  const serveRuntimeFile = staticHandler('/pets/runtime', normalize(join(PLUGIN_DIR, 'runtime')).replace(/[\\/]+$/, '') + sep)

  const cuesRoute = (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    res.write('retry: 2000\n\n')
    // 新页面一上来先对齐一次状态，免得它以为宠物一直在发呆
    res.write(`data: ${JSON.stringify({
      t: 'hello',
      scale: cfg.scale,
      corner: cfg.corner,
      base: `${PREFIX}/${cfg.pack}/`,
      scheme: cfg.scheme,
      // 2026-12-10 第 7 步：页面按同一份模块开关决定要不要执行 cue（页面侧不改，只多这一个字段）。
      modules: { enabled: modules?.enabled ?? {}, active: modules?.active ?? {} },
    })}\n\n`)
    const role = (() => {
      try { return new URL(req.url ?? '/', 'http://x').searchParams.get('role') ?? 'page' } catch { return 'page' }
    })()
    clients.set(res, role)
    res.on('close', () => clients.delete(res))
  }

  /* 面板页：`/pets/panel`。桌宠右键菜单里的「面板」就用浏览器打开这个地址
     （端口跟着 DSH 走，不在任何地方写死）。 */
  const panelRoute = (req, res) => {
    try {
      const html = readFileSync(join(WINDOW_DIR, 'panel.html'))
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(html)
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`面板页读不到：${err?.message ?? err}`)
    }
  }

  /** 宿主自己的地址，窗口壳要按它来加载页面。 */
  const originOf = () => {
    try { return ctx.webServer.getOrigin() } catch { return '' }
  }

  let shellProcess = null

  /** 起窗口；已经在跑就不重复起。 */
  const launchWindow = () => {
    if (!cfg.desktopWindow) return
    if (shellProcess) return
    const origin = originOf()
    // 冒烟测试 / 没有 HTTP 服务的场景不拉窗口
    if (!/^https?:/.test(origin)) return
    if (!cfg.electronPath || !existsSync(cfg.electronPath)) {
      ctx.logger?.warn?.(`[dsh-pet] 未配置可用的 Electron（electronPath=${cfg.electronPath ?? '空'}），桌面窗口没起来。` +
        `把 electronPath 指到一个 electron.exe 上即可。`)
      return
    }
    if (!existsSync(join(WINDOW_DIR, 'main.cjs'))) {
      ctx.logger?.warn?.(`[dsh-pet] 缺少 ${join(WINDOW_DIR, 'main.cjs')}，桌面窗口没起来。`)
      return
    }

    const env = { ...process.env }
    // 关键：不能带着这个变量，否则 Electron 会当成纯 Node 进程跑
    delete env.ELECTRON_RUN_AS_NODE
    Object.assign(env, {
      DSH_PET_URL: `${origin}/pets/window/pet.html`,
      DSH_PET_FULLSCREEN: cfg.fullscreenStage ? '1' : '0',
      DSH_PET_W: String(cfg.windowWidth),
      DSH_PET_H: String(cfg.windowHeight),
    })
    if (Number.isFinite(Number(cfg.windowX)) && cfg.windowX !== null) env.DSH_PET_X = String(Number(cfg.windowX))
    if (Number.isFinite(Number(cfg.windowY)) && cfg.windowY !== null) env.DSH_PET_Y = String(Number(cfg.windowY))

    try {
      shellProcess = spawn(cfg.electronPath, [WINDOW_DIR], { env, stdio: 'ignore', windowsHide: false })
      shellProcess.on('error', (err) => {
        ctx.logger?.warn?.(`[dsh-pet] 桌面窗口启动失败：${err?.message ?? err}`)
        shellProcess = null
      })
      shellProcess.on('exit', (code) => {
        ctx.logger?.info?.(`[dsh-pet] 桌面窗口退出（code ${code}）`)
        shellProcess = null
      })
      ctx.logger?.info?.(`[dsh-pet] 桌面窗口已拉起：${env.DSH_PET_URL}`)
    } catch (err) {
      ctx.logger?.warn?.(`[dsh-pet] 桌面窗口启动失败：${err?.message ?? err}`)
      shellProcess = null
    }
  }

  /** 挂路由 + 心跳 + 拉起窗口。只在 host.start() 里叫一次。 */
  const install = () => {
    ctx.effect(() => route({ kind: 'prefix', path: PREFIX, handler: serveFile }))
    ctx.effect(() => route({ kind: 'exact', path: '/pets/cues', handler: cuesRoute }))
    ctx.effect(() => route({ kind: 'prefix', path: '/pets/window', handler: serveWindowFile }))
    ctx.effect(() => route({ kind: 'prefix', path: '/pets/runtime', handler: serveRuntimeFile }))
    ctx.effect(() => route({ kind: 'exact', path: '/pets/panel', handler: panelRoute }))
    // 心跳：有些浏览器/代理会掐掉长时间没数据的 SSE
    ctx.effect(() => {
      const timer = setInterval(() => {
        for (const res of clients.keys()) { try { res.write(': ping\n\n') } catch { clients.delete(res) } }
      }, 20000)
      return () => clearInterval(timer)
    })
    launchWindow()
  }

  /** 插件卸载 / 关掉：收掉窗口和所有页面连接。 */
  const dispose = () => {
    for (const res of clients.keys()) { try { res.end() } catch {} }
    clients.clear()
    try { shellProcess?.kill() } catch {}
    shellProcess = null
  }

  return { send, route, clients, root, install, dispose }
}
