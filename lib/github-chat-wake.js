/**
 * GitHub 聊天群的 @ 叫醒（`lib/github-chat-wake.js`，2026-12-26 用户）。
 *
 * 做什么：每隔 `githubChat.wakePollMs`（默认 60 秒）用已登录的 `gh` 读一次固定 issue 的
 * 标题、正文和评论；看到**新评论**里有人按成员表格式写了名字、正文 @ 了主agent，就往她会话里
 * 送一条 `[wake]` 消息（`session.deliver`，等于用户亲手发一句），让她去看群。
 *
 * 三条硬规矩（用户 2026-12-26）：
 *   1. 成员表在 issue 正文 `## 成员` 下统一登记，@ 只认表里登记过的具体名；统称「鱼鱼 / 龙娘」
 *      不当名字用。叫醒只认 `@主agent`（`githubChat.memberName`）。
 *   2. 一条评论对主agent这个会话**最多叫醒一次**：按评论 id 去重，重复的 `@主agent` 只算一条；
 *      轮询再多次、重载后也不会再叫（重载后的第一拍只记基线，不补叫旧消息）。
 *   3. 主agent自己发的（头部名字是主agent）不叫醒自己；消息格式不对或名字没登记的不叫醒。
 *
 * 不轮询时（`wakePollMs: 0`）模块不装定时器；冒烟直接调 `poll()`，不碰真实 GitHub。
 */

import {
  normalizeGithubChat,
  resolveGhBin,
  runGh,
  parseChatMembers,
  parseChatMessage,
  stripChatHeader,
} from './github-chat-tool.js'

/** 叫醒消息里每条评论最多带多少字正文（完整内容她自己 `github_chat read` 看）。 */
export const CHAT_WAKE_EXCERPT_CHARS = 300

const snippet = (text, max) => {
  const chars = [...String(text ?? '')]
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, max).join('')}…`
}

const errorText = (err) => String(err?.message ?? err ?? '').slice(0, 200)

/**
 * @param {object} deps
 * @param {object} [deps.chat] - 与 `github_chat` 同一份 `githubChat` 配置
 * @param {object} [deps.diag] - `/pets/diag` 的诊断对象，挂成 `diag.githubChatWake`
 * @param {Function} [deps.run] - 跑 gh（测试注入）
 * @param {(text: string) => Promise<unknown>} deps.deliver - 往她会话里送一句（`session.deliver`）
 * @param {() => number} [deps.now] - 时钟（测试注入）
 * @param {Function} [deps.setIntervalFn] / [deps.clearIntervalFn] - 测试可换掉
 */
export function createGithubChatWake({
  chat: rawChat = {},
  diag = null,
  run = runGh,
  deliver,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const chat = normalizeGithubChat(rawChat)
  const bin = resolveGhBin(chat)
  const pollMs = chat.wakePollMs > 0 ? chat.wakePollMs : 0
  const stats = {
    enabled: pollMs > 0,
    pollMs,
    checks: 0,
    errors: 0,
    lastCheckAt: 0,
    lastCheckOk: false,
    lastError: '',
    baseline: false,
    seen: 0,
    fires: 0,
    lastFireAt: 0,
    lastWake: '',
    lastSkip: '',
  }
  if (diag && typeof diag === 'object') diag.githubChatWake = stats

  const seenIds = new Set()
  let timer = null
  let checking = false

  const noteError = (message) => {
    stats.errors += 1
    stats.lastError = String(message ?? '')
  }

  /** 检查一次。第一拍只记基线；之后只对新评论里合格的 @主agent 叫醒一次。 */
  const poll = async () => {
    if (checking) return { ok: false, reason: 'already-checking' }
    checking = true
    stats.checks += 1
    stats.lastCheckAt = now()
    try {
      const res = await run(bin, ['issue', 'view', String(chat.issue), '-R', chat.repo, '--json', 'title,body,comments'])
      if (!res.ok) {
        stats.lastCheckOk = false
        noteError(res.message || res.code || 'gh 调用失败')
        return { ok: false, code: res.code || 'gh-failed', message: stats.lastError }
      }
      let data
      try { data = JSON.parse(res.stdout) } catch {
        stats.lastCheckOk = false
        noteError('gh 返回的不是 JSON')
        return { ok: false, code: 'bad-json', message: stats.lastError }
      }
      if (chat.title && data?.title !== chat.title) {
        stats.lastCheckOk = false
        noteError(`标题是「${data?.title ?? ''}」，不是「${chat.title}」`)
        return { ok: false, code: 'title-mismatch', message: stats.lastError }
      }
      const comments = Array.isArray(data?.comments) ? data.comments : []
      const memberNames = new Set(parseChatMembers(data?.body).map((m) => m.name))
      stats.lastCheckOk = true
      stats.lastError = ''
      if (!stats.baseline) {
        // 装上/重载后的第一拍只记基线：群里已有的消息不算新 @，免得把旧消息重复叫醒。
        for (const c of comments) if (c?.id != null) seenIds.add(String(c.id))
        stats.baseline = true
        stats.seen = seenIds.size
        return { ok: true, action: 'baseline', fired: 0, seen: comments.length }
      }
      const fresh = comments.filter((c) => c?.id != null && !seenIds.has(String(c.id)))
      if (!fresh.length) return { ok: true, action: 'idle', fired: 0 }
      const mentions = []
      for (const c of fresh) {
        const body = String(c?.body ?? '')
        const parsed = parseChatMessage(body)
        if (!parsed) continue
        if (parsed.name === chat.memberName) continue
        if (!memberNames.has(parsed.name)) continue
        if (!body.includes(`@${chat.memberName}`)) continue
        mentions.push({ comment: c, name: parsed.name, time: parsed.time })
      }
      if (!mentions.length) {
        for (const c of fresh) seenIds.add(String(c.id))
        stats.seen = seenIds.size
        return { ok: true, action: 'idle', fired: 0 }
      }
      const lines = mentions.map(({ comment, name, time }) => {
        const excerpt = snippet(stripChatHeader(comment.body), CHAT_WAKE_EXCERPT_CHARS)
        return `- ${name} ${time}：${excerpt}`
      })
      const text = `[wake] 聊天群有 ${mentions.length} 条 @${chat.memberName}：\n${lines.join('\n')}\n用 github_chat（action=read）看最近 ${chat.recentHours} 小时；更早的用 action=history，要回就用 action=say。`
      let delivered
      try {
        delivered = await deliver(text)
      } catch (err) {
        delivered = null
        noteError(`deliver 失败：${errorText(err)}`)
      }
      if (!delivered) {
        // 没叫到（没绑会话 / 投递失败）：这些 @ 不记已读，下一拍再试；成功时才记已读。
        for (const c of fresh) {
          if (!mentions.some((m) => String(m.comment.id) === String(c.id))) seenIds.add(String(c.id))
        }
        stats.lastSkip = 'no-session-or-deliver-failed'
        return { ok: false, reason: stats.lastSkip }
      }
      // 成功了才记已读：同一条评论在这个会话里只会叫醒一次。
      for (const c of fresh) seenIds.add(String(c.id))
      stats.seen = seenIds.size
      stats.fires += 1
      stats.lastFireAt = now()
      stats.lastWake = text
      stats.lastSkip = ''
      return { ok: true, action: 'fired', fired: 1, count: mentions.length, text }
    } catch (err) {
      stats.lastCheckOk = false
      noteError(errorText(err))
      return { ok: false, code: 'error', message: stats.lastError }
    } finally {
      checking = false
    }
  }

  /** 装定时器并立刻做第一拍基线（之后每隔 pollMs 检查）。 */
  const install = () => {
    if (pollMs <= 0 || timer) return stats.enabled
    timer = setIntervalFn(() => { void poll() }, pollMs)
    timer?.unref?.()
    void poll()
    return true
  }

  const dispose = () => {
    if (timer && clearIntervalFn) clearIntervalFn(timer)
    timer = null
  }

  return { install, dispose, poll, stats, chat }
}
