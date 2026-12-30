/**
 * Minimal local demo host for the real pet window page (public copy).
 *
 * Serves the repository's real window/pet.html + pet.js, runtime/pet-core.js, kit and whale pack,
 * and mocks the host endpoints they call (/pets/config, /pets/affinity, /pets/cues SSE,
 * /pets/report, /pets/touch, /pets/chat). No character art is served: the pack ships only
 * placeholder-textures.json, and textures are generated in the browser.
 *
 *   /                 -> demo/render-control.html (buttons + embedded pet page)
 *   /pets/window/*    -> window/*
 *   /pets/runtime/*   -> runtime/*
 *   /pets/web/*       -> packs/web/*
 *   /pets/pet.html    -> window/pet.html
 *   /pets/pet.js      -> window/pet.js
 *   POST /__cue       -> broadcast one SSE cue to connected pages
 *   GET  /__state     -> requests / reports / cues / errors collected so far
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const exportRoot = path.resolve(here, '..')
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const CONFIG = {
  pack: 'whale',
  scheme: 'deepseek',
  petHeight: 360,
  fps: 30,
  idleFps: 15,
  roam: 'calm',
  state: 'calm',
  soundVolume: 0,
  affinityStart: 62,
  actQueue: true,
  autoIdleDelayMs: 60000,
}

const readBody = (req, limit = 1_000_000) => new Promise((resolve) => {
  let n = 0
  const chunks = []
  req.on('data', (c) => { n += c.length; if (n <= limit) chunks.push(c) })
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  req.on('error', () => resolve(''))
})

export async function startServer({ port = 0 } = {}) {
  const state = {
    startedAt: new Date().toISOString(),
    clients: 0,
    requests: [],
    pngRequests: [],
    staticErrors: [],
    reports: [],
    cuesSent: [],
    touch: [],
  }
  const sse = new Set()
  const started = Date.now()

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now()
    const url = new URL(req.url, 'http://127.0.0.1')
    const p = url.pathname
    let status = 200
    const record = () => {
      state.requests.push({ at: new Date().toISOString(), method: req.method, path: p + url.search, status, ms: Date.now() - t0 })
      if (/\.png(\?|$)/i.test(p)) state.pngRequests.push({ path: p + url.search, status })
    }
    const json = (code, body) => { status = code; res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); record() }

    try {
      if (p === '/favicon.ico') { status = 204; res.writeHead(204); res.end(); return record() }
      if (p === '/' || p === '/demo' || p === '/demo/') {
        const page = path.join(exportRoot, 'demo', 'render-control.html')
        if (!fs.existsSync(page)) { status = 404; res.writeHead(404); res.end('missing demo/render-control.html'); return record() }
        status = 200
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(fs.readFileSync(page))
        return record()
      }
      if (p === '/__state') return json(200, { ...state, clients: sse.size, origin: `http://127.0.0.1:${address().port}` })
      if (p === '/__cue' && req.method === 'POST') {
        const raw = await readBody(req)
        let cue
        try { cue = JSON.parse(raw) } catch { return json(400, { error: 'bad json' }) }
        const line = `data: ${JSON.stringify(cue)}\n\n`
        for (const c of sse) c.write(line)
        state.cuesSent.push({ at: new Date().toISOString(), cue, delivered: sse.size })
        return json(200, { ok: true, delivered: sse.size, cue })
      }
      if (p === '/pets/config') return json(200, CONFIG)
      if (p === '/pets/affinity') return json(200, { score: 62, bands: [20, 60, 80], mood: 55 })
      if (p === '/pets/touch' && req.method === 'POST') {
        let body = {}
        try { body = JSON.parse(await readBody(req)) } catch {}
        state.touch.push({ at: new Date().toISOString(), body })
        return json(200, { score: 62, bands: [20, 60, 80] })
      }
      if (p === '/pets/report' && req.method === 'POST') {
        let body = {}
        try { body = JSON.parse(await readBody(req)) } catch {}
        state.reports.push({ at: new Date().toISOString(), ...body })
        return json(200, { ok: true })
      }
      if (p === '/pets/chat' && req.method === 'POST') return json(200, { ok: true, text: '' })
      if (p === '/pets/cues') {
        status = 200
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write(': connected\n\n')
        sse.add(res)
        state.clients = sse.size
        state.requests.push({ at: new Date().toISOString(), method: req.method, path: p + url.search, status, ms: Date.now() - t0, sse: true })
        const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 10000)
        req.on('close', () => { clearInterval(ping); sse.delete(res); state.clients = sse.size })
        return
      }
      if (p === '/pets' || p === '/pets/') {
        status = 302
        res.writeHead(302, { location: '/pets/pet.html' })
        res.end()
        return record()
      }
      if (p === '/pets/diag') {
        return json(200, {
          reports: state.reports.slice(-80),
          cuesSent: state.cuesSent,
          requests: state.requests.slice(-80),
          pngRequests: state.pngRequests,
          staticErrors: state.staticErrors,
        })
      }

      const MAPS = [
        ['/pets/window/', path.join(exportRoot, 'window')],
        ['/pets/runtime/', path.join(exportRoot, 'runtime')],
        ['/pets/web/', path.join(exportRoot, 'packs', 'web')],
        ['/pets/packs/', path.join(exportRoot, 'packs')],
      ]
      let file = null
      if (p === '/pets/pet.html' || p === '/pets/pet.js') file = path.join(exportRoot, 'window', p.slice('/pets/'.length))
      else for (const [prefix, dir] of MAPS) {
        if (p.startsWith(prefix)) {
          const rel = decodeURIComponent(p.slice(prefix.length))
          const candidate = path.resolve(dir, rel)
          if (candidate === dir || candidate.startsWith(dir + path.sep)) file = candidate
          break
        }
      }
      if (!file) {
        state.staticErrors.push({ path: p, reason: 'no route' })
        return json(404, { error: 'not found', path: p })
      }
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        state.staticErrors.push({ path: p, reason: 'missing file', file })
        return json(404, { error: 'not found', path: p })
      }
      status = 200
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' })
      res.end(fs.readFileSync(file))
      return record()
    } catch (err) {
      state.staticErrors.push({ path: p, reason: String(err) })
      try { json(500, { error: String(err) }) } catch {}
    }
  })

  function address() {
    const a = server.address()
    return { port: a?.port }
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const { port: realPort } = address()
  return {
    port: realPort,
    state,
    origin: `http://127.0.0.1:${realPort}`,
    async close() {
      for (const c of sse) { try { c.end() } catch {} }
      sse.clear()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await startServer({ port: Number(process.env.PORT) || 8787 })
  console.log(`动作渲染 demo: ${s.origin}/`)
  console.log(`纯角色页: ${s.origin}/pets/pet.html`)
  console.log('按 Ctrl+C 停止。')
}
