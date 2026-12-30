/**
 * 她的目录工具（2026-11-28）：在她**工作区**里建目录 / 列目录 / 改名 / 删进回收站。
 *
 * 为什么自己注册，而不是借 DSH 原生工具：她手上根本没有目录工具（glob 只找文件），
 * 借原生定义还得猜 `ScopeKey`（见 tool-face.js 的坑）；自己注册只需要 `agent.ctx`，
 * 文案全中文、范围锁死在工作区。
 *
 * 范围：所有 path 一律相对 `root`，绝对路径和跑出 root 的 `..` 直接拒。
 * 删除（2026-12-10 改）：不再走 Windows 回收站，改成 `rename` 进工作区里的回收站目录
 *       （`cfg.trashDir`，默认 `.trash`），名字是 `YYYYMMDD-HHMMSS-原名`，能直接从
 *       资源管理器拖回来。按 用户 2026-11-28 定："删改成进垃圾桶，不要确认"。
 */
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** 工具返回的文本块（ContentBlock 的最小形状）。 */
const textBlock = (text) => ({ type: 'text', text })

/** 目标是否还在 root 里面（Windows 大小写不敏感）。 */
const inside = (root, target) => {
  const r = resolve(root)
  const t = resolve(target)
  return t === r || t.toLowerCase().startsWith((r + sep).toLowerCase())
}

const DEFAULT_TRASH = '.trash'
const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase()
const pad2 = (n) => String(n).padStart(2, '0')
/** 本地时间戳，形状 `20261210-015500`（回收站里的新名字前缀）。 */
const stamp = (d = new Date()) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`

/**
 * 造工具定义（挂到她的 agent 作用域）。
 * @param root - 她工作区的绝对路径；所有操作都锁在它下面
 * @param trashDir - 回收站目录，相对 root（默认 `.trash`）
 * @param diag - 排障对象（`/pets/diag` 的 `folderTool`）
 */
export const folderToolDefinition = ({ root, trashDir = DEFAULT_TRASH, diag = {} } = {}) => {
  const base = resolve(root || '.')
  const safe = (rel) => {
    const s = String(rel ?? '').trim()
    if (!s) throw new Error('path 不能为空')
    if (isAbsolute(s)) throw new Error('path 要写相对工作区的路径，不要写盘符')
    const abs = resolve(base, s)
    if (!inside(base, abs)) throw new Error('path 跑出工作区了')
    return abs
  }
  const rel = (abs) => {
    const r = resolve(abs)
    return r === base ? '.' : r.slice(base.length + 1)
  }
  /** 回收站目录的绝对路径：配置写相对 root，绝对路径 / 跑出 root / 指向 root 都直接报错。 */
  const trashRoot = () => {
    const raw = String(trashDir ?? '').trim() || DEFAULT_TRASH
    if (isAbsolute(raw)) throw new Error('trashDir 要写相对工作区的路径，不要写盘符')
    const abs = resolve(base, raw)
    if (abs === base) throw new Error('trashDir 不能是工作区根目录')
    if (!inside(base, abs)) throw new Error('trashDir 跑出工作区了')
    return abs
  }
  /** 回收站里同一秒重名：加 `-2`、`-3`……直到不冲突。 */
  const freeName = (dir, wanted) => {
    let name = wanted
    for (let i = 2; existsSync(join(dir, name)); i += 1) name = `${wanted}-${i}`
    return name
  }

  return {
    name: 'pet_folder',
    description: '管理你工作区里的文件夹（也能删文件）：建（create）、列（list）、改名（rename）、删进回收站（delete）。path 一律写相对工作区的相对路径。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['create', 'list', 'rename', 'delete'], description: '要做什么：create 建目录；list 列目录；rename 改名；delete 删进工作区的回收站（能捞回来）。' },
        path: { type: 'string', description: '目标路径，相对工作区，例如 日记/2026-11；delete 时也能是文件。' },
        newName: { type: 'string', description: 'rename 时的新名字（只改名，不能带斜杠）。' },
      },
      required: ['op', 'path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [textBlock(typeof value === 'string' ? value : JSON.stringify(value, null, 2))],
    },
    async execute(args) {
      const op = String(args?.op ?? '')
      const abs = safe(args?.path)
      if (op === 'create') {
        mkdirSync(abs, { recursive: true })
        diag.folderTool = { ...(diag.folderTool ?? {}), last: 'create', path: rel(abs), at: Date.now() }
        return { ok: true, text: `已建目录：${rel(abs)}` }
      }
      if (op === 'list') {
        const entries = readdirSync(abs, { withFileTypes: true }).map((d) => {
          let size = null
          try { size = statSync(join(abs, d.name)).size } catch { /* 读不到就算了 */ }
          return { name: d.name, type: d.isDirectory() ? '目录' : '文件', size }
        }).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === '目录' ? -1 : 1))
        diag.folderTool = { ...(diag.folderTool ?? {}), last: 'list', path: rel(abs), at: Date.now() }
        return { ok: true, path: rel(abs), entries }
      }
      if (op === 'rename') {
        const nn = String(args?.newName ?? '').trim()
        if (!nn || nn === '.' || nn === '..') throw new Error('newName 不能为空 / . / ..')
        if (/[\\/]/.test(nn)) throw new Error('newName 只能是名字，不能带路径分隔符')
        const target = join(dirname(abs), nn)
        if (!inside(base, target)) throw new Error('改名目标跑出工作区了')
        renameSync(abs, target)
        diag.folderTool = { ...(diag.folderTool ?? {}), last: 'rename', path: rel(abs), at: Date.now() }
        return { ok: true, text: `${rel(abs)} → ${rel(target)}` }
      }
      if (op === 'delete') {
        const trash = trashRoot()
        const trashRel = rel(trash).split(sep).join('/')
        if (abs === base) throw new Error('不能删工作区根目录')
        if (samePath(abs, trash)) throw new Error(`不能删回收站本身（${trashRel} 是删东西的去处）`)
        if (inside(trash, abs)) throw new Error(`目标已经在回收站里了（${rel(abs)}）`)
        if (inside(abs, trash)) throw new Error(`不能删回收站所在的目录（${rel(abs)}）`)
        mkdirSync(trash, { recursive: true })
        const moved = freeName(trash, `${stamp()}-${basename(abs)}`)
        renameSync(abs, join(trash, moved))
        diag.folderTool = { ...(diag.folderTool ?? {}), last: 'delete', path: rel(abs), at: Date.now() }
        return { ok: true, text: `已移到回收站：${trashRel}/${moved}（要恢复就从资源管理器把它拖回工作区）` }
      }
      throw new Error(`不认识的 op：${op || '(空)'}`)
    },
  }
}

/**
 * 把目录工具挂到她的 agent 作用域（和人格同一份清理函数，换绑/卸载一起揭掉）。
 * @param actx - 她 agent 的 ctx
 * @param options - `{ cfg, diag }`
 * @returns 已登记的清理函数数组
 */
export const installFolderTool = (actx, { cfg = {}, diag = {} } = {}) => {
  const tools = typeof actx?.get === 'function' ? actx.get('tools') : actx?.tools
  if (!tools || typeof tools.register !== 'function') return []
  try {
    const dispose = tools.register(folderToolDefinition({ root: cfg.folderRoot, trashDir: cfg.trashDir, diag }))
    diag.folderTool = { ...(diag.folderTool ?? {}), name: 'pet_folder', root: resolve(cfg.folderRoot || '.'), at: Date.now() }
    return [dispose]
  } catch (err) {
    diag.folderTool = { ...(diag.folderTool ?? {}), error: String(err?.message ?? err) }
    return []
  }
}
