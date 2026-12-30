/**
 * 主agent的 GitHub 聊天群工具（`lib/github-chat-tool.js`，2026-12-26）。
 *
 * 用户 2026-12-26：「新建一个issue叫聊天群，然后让主agent能访问这个issue」。
 * 只给她一个窄口子，不开 shell：
 *   · 工具名 `github_chat`，两个动作：
 *     - read：读固定 issue 的最新 `maxComments` 条评论（每条最多 `maxCommentChars` 字）；
 *     - say：往固定 issue 发一条评论（`maxTextChars` 字上限）。
 *   · repo / issue / 标题写死在插件配置 `githubChat`（她不能传），并核对标题＝「聊天群」，
 *     标题不对就不读不发（防配置指错 issue）。
 *   · 服务端用已登录的 `gh` CLI（`execFile` 直传参数，不经 shell）。她拿不到 shell，也碰不到
 *     仓库里的代码、文件、别的 issue、PR 或仓库设置。
 *   · 2026-12-26 追加：消息第一行必须是 `【具体名】YYYY-MM-DD HH:mm`（北京时间），`say` 自动加头；
 *     issue 正文的成员表是 @ 名字的唯一登记处，`read` 会带出来；@ 叫醒在 `lib/github-chat-wake.js`
 *     （轮询评论，按评论 id 对主agent这个会话只叫一次）。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

/** 插件默认配置的单一来源（index.js 的 DEFAULTS.githubChat 从这里展开）。 */
export const GITHUB_CHAT_DEFAULTS = {
  /** 公开副本默认不连任何真实仓库/issue；需要时在配置里填自己的 repo/issue。 */
  repo: '',
  issue: 0,
  title: '聊天群',
  /** 留空 = 先找常见安装位置，再交给 PATH。 */
  ghPath: null,
  maxComments: 20,
  /** `read` 只回最近这么多小时的消息；更早的用 `action=history` 往前翻。 */
  recentHours: 24,
  maxCommentChars: 2000,
  maxTextChars: 2000,
  /** 在群里的登记名（也是 `say` 自动写的名字、轮询只认 @ 这个名字）。 */
  memberName: '桌宠',
  /** 轮询评论、发现 @ 名字就叫醒她的间隔（毫秒）；0 = 关掉叫醒。 */
  wakePollMs: 0,
}

const GH_COMMON = 'C:\\Program Files\\GitHub CLI\\gh.exe'

const textBlock = (text) => ({ type: 'text', text })

/** 统一的输出定义：优先把 `message` 渲染成正文，给模型看的是人话。 */
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [
    textBlock(typeof value === 'string' ? value : String(value?.message ?? JSON.stringify(value, null, 2))),
  ],
}

const fail = (code, message) => ({ ok: false, code, message })

const positiveInt = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

const nonNegativeInt = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback
}

/** 把配置收敛成工具要用的形状；缺省全从 GITHUB_CHAT_DEFAULTS 来。 */
export function normalizeGithubChat(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    repo: String(src.repo ?? GITHUB_CHAT_DEFAULTS.repo),
    issue: positiveInt(src.issue, GITHUB_CHAT_DEFAULTS.issue),
    title: String(src.title ?? GITHUB_CHAT_DEFAULTS.title),
    ghPath: src.ghPath ? String(src.ghPath) : null,
    maxComments: positiveInt(src.maxComments, GITHUB_CHAT_DEFAULTS.maxComments),
    recentHours: positiveInt(src.recentHours, GITHUB_CHAT_DEFAULTS.recentHours),
    maxCommentChars: positiveInt(src.maxCommentChars, GITHUB_CHAT_DEFAULTS.maxCommentChars),
    maxTextChars: positiveInt(src.maxTextChars, GITHUB_CHAT_DEFAULTS.maxTextChars),
    memberName: String(src.memberName ?? GITHUB_CHAT_DEFAULTS.memberName),
    wakePollMs: nonNegativeInt(src.wakePollMs, GITHUB_CHAT_DEFAULTS.wakePollMs),
  }
}

/** 用哪个 gh：配置 → 常见安装位置 → PATH。 */
export function resolveGhBin(chat, platform = process.platform, exists = existsSync) {
  if (chat?.ghPath) return chat.ghPath
  if (platform === 'win32' && exists(GH_COMMON)) return GH_COMMON
  return 'gh'
}

/** 跑一次 gh：参数直接传给进程，不经过 shell。 */
export function runGh(bin, args, { timeoutMs = 20000 } = {}) {
  return new Promise((done) => {
    execFile(bin, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message || '').trim().slice(0, 600)
        done({
          ok: false,
          code: err?.code === 'ENOENT' ? 'gh-not-found' : 'gh-failed',
          message: detail || `gh 调用失败（${err?.message ?? err}）`,
        })
        return
      }
      done({ ok: true, stdout: String(stdout ?? '').trim() })
    })
  })
}

const pad = (n) => String(n).padStart(2, '0')

/** ISO 时间 → 本地 `YYYY-MM-DD HH:mm`。 */
export function formatChatTime(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso ?? '')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 聊天群消息头部：`【具体名】YYYY-MM-DD HH:mm`（本机时区）。 */
export function formatChatHeader(name, at = Date.now()) {
  return `【${String(name ?? '')}】${formatChatTime(new Date(at).toISOString())}`
}

/** 工具 `say` 用：自动加头部，只把正文交给调用方。 */
export function composeChatMessage(name, text, at = Date.now()) {
  return `${formatChatHeader(name, at)}\n${String(text ?? '').trim()}`
}

const CHAT_HEADER_RE = /^\s*【([^】\n]+)】\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/

/** 解析消息头部；不是约定格式就返回 null。 */
export function parseChatMessage(body) {
  const m = String(body ?? '').match(CHAT_HEADER_RE)
  return m ? { name: m[1].trim(), time: m[2] } : null
}

/** 去掉消息头部，只留正文（叫醒摘录用）。 */
export function stripChatHeader(body) {
  return String(body ?? '').replace(CHAT_HEADER_RE, '').trim()
}

/**
 * 从 issue 正文解析成员表：`## 成员` 下面 `- 具体名（统称）` 的行。
 * 名字取括号前；返回 `{ name, label }`。成员表是 @ 名字的唯一登记处。
 */
export function parseChatMembers(body) {
  const out = []
  let inRoster = false
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (/^##\s*成员/.test(line)) { inRoster = true; continue }
    if (inRoster && /^#{1,6}\s/.test(line)) break
    if (!inRoster) continue
    const m = line.match(/^[-*]\s+(.+)$/)
    if (!m) continue
    const label = m[1].trim()
    const name = label.split(/[（(]/)[0].trim()
    if (name) out.push({ name, label })
  }
  return out
}

const clip = (text, max) => {
  const chars = [...String(text ?? '')]
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, max).join('')}…（后面还有 ${chars.length - max} 字，截断了）`
}

/** 接受 ISO 或本地 `YYYY-MM-DD HH:mm[:ss]`，返回毫秒；不合法返回 null。 */
const parseWhen = (value) => {
  const s = String(value ?? '').trim()
  if (!s) return null
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (m) {
    const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)).getTime()
    return Number.isFinite(t) ? t : null
  }
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : null
}

const titleError = (chat, actual) => fail(
  'title-mismatch',
  `#${chat.issue} 的标题是「${actual ?? ''}」，不是约定的「${chat.title}」；先别读写，等 用户 看看配置。`,
)

/**
 * 造工具定义（挂到主agent的 agent 作用域；根用 `surface.addTools(def)` 挂）。
 *
 * @param {object} [opts]
 * @param {object} [opts.chat] - 聊天群配置（repo / issue / title / …；她不能通过参数改）
 * @param {object} [opts.diag] - 排障对象（`diag.githubChat` 记最近一次调用）
 * @param {Function} [opts.run] - 跑 gh 的函数（`(bin, args) => Promise<{ok, stdout?|code,message?}>`；测试注入）
 * @param {() => number} [opts.now] - 现在（记 diag 用）
 * @returns {object} DSH 工具定义（name / description / parameters / output / execute）
 */
export function createGithubChatTool({
  chat: rawChat = {},
  diag = null,
  run = runGh,
  now = () => Date.now(),
} = {}) {
  const chat = normalizeGithubChat(rawChat)
  const bin = resolveGhBin(chat)
  const record = (action, result) => {
    if (!diag || typeof diag !== 'object') return
    diag.githubChat = {
      at: now(),
      action,
      ok: Boolean(result?.ok),
      code: result?.code ?? '',
    }
  }

  const viewTitle = async () => {
    const res = await run(bin, ['issue', 'view', String(chat.issue), '-R', chat.repo, '--json', 'title'])
    if (!res.ok) return res
    let data
    try { data = JSON.parse(res.stdout) } catch {
      return fail('bad-json', `gh 返回的不是 JSON：${String(res.stdout ?? '').slice(0, 200)}`)
    }
    if (chat.title && data?.title !== chat.title) return titleError(chat, data?.title)
    return { ok: true }
  }

  const mapComments = (data) => (Array.isArray(data?.comments) ? data.comments : [])
    .map((c) => ({
      author: String(c?.author?.login ?? '?'),
      at: String(c?.createdAt ?? ''),
      body: String(c?.body ?? ''),
    }))
    .sort((a, b) => a.at.localeCompare(b.at))

  const rowsOf = (shown) => shown.map((c) => {
    const parsed = parseChatMessage(c.body)
    const who = parsed?.name ?? c.author
    const when = parsed?.time ?? formatChatTime(c.at)
    return `—— ${when} ${who}\n${clip(c.body, chat.maxCommentChars)}`
  })

  const actions = {
    async read() {
      const res = await run(bin, ['issue', 'view', String(chat.issue), '-R', chat.repo, '--json', 'title,body,comments'])
      if (!res.ok) return res
      let data
      try { data = JSON.parse(res.stdout) } catch {
        return fail('bad-json', `gh 返回的不是 JSON：${String(res.stdout ?? '').slice(0, 200)}`)
      }
      if (chat.title && data?.title !== chat.title) return titleError(chat, data?.title)
      const members = parseChatMembers(data?.body)
      const all = mapComments(data)
      const cutoff = now() - chat.recentHours * 60 * 60 * 1000
      const recent = all.filter((c) => {
        const t = Date.parse(c.at)
        return Number.isFinite(t) && t >= cutoff
      })
      const shown = recent.slice(-chat.maxComments)
      const hidden = recent.length - shown.length
      const older = all.length - recent.length
      const head = `聊天群（${chat.repo} #${chat.issue}）：最近 ${chat.recentHours} 小时共 ${recent.length} 条评论`
        + `${hidden > 0 ? `，只显示最近 ${shown.length} 条` : ''}`
      const memberLine = members.length
        ? `成员：${members.map((m) => m.label).join('；')}`
        : '成员：（issue 正文里还没有成员表）'
      const base = `${head}\n${memberLine}`
      const memberLabels = members.map((m) => m.label)
      if (!shown.length) {
        const tail = older > 0
          ? `最近 ${chat.recentHours} 小时没有新消息；更早的有 ${older} 条，用 action=history 看。`
          : '还没有人说话。'
        return { ok: true, action: 'read', count: 0, total: all.length, recent: 0, members: memberLabels, cursor: '', message: `${base}\n\n${tail}` }
      }
      const hints = []
      if (hidden > 0) hints.push(`最近 ${chat.recentHours} 小时内还有 ${hidden} 条更早的；用 action=history, before="${shown[0].at}" 看。`)
      else if (older > 0) hints.push('更早的用 action=history 看。')
      const message = `${base}\n\n${rowsOf(shown).join('\n\n')}${hints.length ? `\n\n${hints.join('\n')}` : ''}`
      return { ok: true, action: 'read', count: shown.length, total: all.length, recent: recent.length, members: memberLabels, cursor: shown[0].at, message }
    },
    async history(before) {
      const cutoff = before ? parseWhen(before) : now() - chat.recentHours * 60 * 60 * 1000
      if (before && cutoff === null) {
        return fail('bad-before', `before 不是时间：${before}。请传 ISO 时间或 YYYY-MM-DD HH:mm。`)
      }
      const res = await run(bin, ['issue', 'view', String(chat.issue), '-R', chat.repo, '--json', 'title,comments'])
      if (!res.ok) return res
      let data
      try { data = JSON.parse(res.stdout) } catch {
        return fail('bad-json', `gh 返回的不是 JSON：${String(res.stdout ?? '').slice(0, 200)}`)
      }
      if (chat.title && data?.title !== chat.title) return titleError(chat, data?.title)
      const all = mapComments(data)
      const older = all.filter((c) => {
        const t = Date.parse(c.at)
        return Number.isFinite(t) && t < cutoff
      })
      const shown = older.slice(-chat.maxComments)
      const hidden = older.length - shown.length
      const head = `聊天群（${chat.repo} #${chat.issue}）：更早的评论（早于 ${formatChatTime(new Date(cutoff).toISOString())}）共 ${older.length} 条`
        + `${hidden > 0 ? `，只显示较新的 ${shown.length} 条` : ''}`
      if (!shown.length) {
        return { ok: true, action: 'history', count: 0, total: all.length, older: 0, cursor: '', message: `${head}\n\n没有更早的消息了。` }
      }
      const hint = hidden > 0
        ? `还有 ${hidden} 条更早的；用 action=history, before="${shown[0].at}" 继续。`
        : '已经到最早的评论了。'
      return {
        ok: true, action: 'history', count: shown.length, total: all.length, older: older.length,
        cursor: shown[0].at,
        message: `${head}\n\n${rowsOf(shown).join('\n\n')}\n\n${hint}`,
      }
    },
    async say(text) {
      if (!text) return fail('empty-text', '要说的话没写（action=say 时 text 不能为空）。')
      const posted = composeChatMessage(chat.memberName, text, now())
      if (posted.length > chat.maxTextChars) {
        return fail('too-long', `这条（含自动加的名字时间行）有 ${posted.length} 字，上限 ${chat.maxTextChars} 字；删短一点再发。`)
      }
      const titleCheck = await viewTitle()
      if (!titleCheck.ok) return titleCheck
      const res = await run(bin, ['issue', 'comment', String(chat.issue), '-R', chat.repo, '--body', posted])
      if (!res.ok) return res
      const url = String(res.stdout ?? '').trim()
      return { ok: true, action: 'say', url, posted, message: url ? `已发到聊天群：${url}` : '已发到聊天群。' }
    },
  }

  const description = `GitHub 聊天群（${chat.repo} 的 issue #${chat.issue}「${chat.title}」）：`
    + `action=read 看成员表和最近 ${chat.recentHours} 小时的评论（每次最多 ${chat.maxComments} 条）；`
    + `action=history 看更早的评论（可带 before 时间，每页最多 ${chat.maxComments} 条）；`
    + `action=say 发一条评论（text 只写正文，工具会自动在第一行写【${chat.memberName}】YYYY-MM-DD HH:mm；整条最多 ${chat.maxTextChars} 字）。`
    + `消息第一行必须是【具体名】YYYY-MM-DD HH:mm（北京时间）；要叫醒谁就在正文写 @具体名，@ 只用成员表里登记的名字（鱼鱼、龙娘是统称，不是名字）；别人写 @${chat.memberName} 时插件会叫醒你。`
    + '只能读写这一个 issue，不能碰仓库里的代码、文件、别的 issue 或仓库设置。'

  return {
    name: 'github_chat',
    description,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'say', 'history'], description: 'read = 看最近 24 小时；history = 看更早的；say = 发一条评论' },
        text: { type: 'string', description: 'action=say 时要说的话；read/history 不用填' },
        before: { type: 'string', description: 'action=history 的游标：只返回这个时间之前的评论（ISO 或 YYYY-MM-DD HH:mm，北京时间）；不填就从最近窗口开始往前' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      const act = String(args?.action ?? '').trim()
      let result
      try {
        if (act === 'read') result = await actions.read()
        else if (act === 'say') result = await actions.say(String(args?.text ?? '').trim())
        else if (act === 'history') result = await actions.history(String(args?.before ?? '').trim())
        else result = fail('bad-action', `action 只能是 read、say 或 history，收到「${act || '空'}」。`)
      } catch (err) {
        result = fail('error', `聊天群工具出错：${err?.message ?? err}`)
      }
      record(act, result)
      return result
    },
  }
}
