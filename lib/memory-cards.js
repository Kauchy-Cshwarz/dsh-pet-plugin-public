/**
 * 记忆卡数据层（lib/memory-cards.js）
 *
 * 给记忆管理agent的记忆卡工具用的纯数据层：不 import 任何 DSH 模块、也不 import `memory-admin.js`
 * （那边反过来依赖卡目录常量，会成环）；Node 可以直接 import。
 *
 * 目录（默认 `~/.dsh-pet/memory`）：
 *   · 活跃卷 `cards-YYYY-MM.md`；归档卷 `archive/cards-YYYY-MM.md`；
 *   · 判决 `card-updates-YYYY-MM.md`（只读，记忆管理agent不改）；
 *   · 索引 `index.md`（每次写入后由本文件重建，格式 `ID｜标题｜状态｜作者｜日期`）。
 *
 * 卡格式（和 memory-admin / recall-cards 的 v3 同口径）：
 *   ```
 *   ## <ID>｜<标题>
 *   - 日期：…
 *   - 重要度：…
 *   - 情绪：…
 *   - 表情：…        （可选）
 *   - 关键词：…
 *   - 状态：已结清／进行中／待验证
 *   - 来源：用户／主agent／文件／记忆管理agent
 *   - 概括：…
 *   - 正文：…
 *   - 作者：记忆管理agent      （可选，只有记忆管理agent卡有）
 *   - 关系：…        （可选，见下）
 *   ```
 *   编号两类：压缩器 `C-YYYYMMDD-HHMM[小写后缀]*`、记忆管理agent `Q-YYYYMMDD-HHMM[小写后缀]*`。
 *   同分钟撞号补 a/b/c…（第 27 个起 aa，Excel 列名那种）。
 *
 * 关系语法（机器可解析、人也能读）：
 *   `关系：导致 → C-20261214-1319；印证 → Q-20261215-0037`
 *   全角「；」分隔；解析容忍无空格、半角分号、`->`；落盘统一成规范式
 *   `类型 → 目标ID；类型 → 目标ID`。七种类型：
 *   导致↔源于、取代↔被取代（成对反向）；印证、冲突、相关（对称，同类型两边互指）。
 *
 * 日期语法：
 *   · 点：`YYYY-MM-DD HH:MM`
 *   · 至今：`YYYY-MM-DD HH:MM … 至今`（`…` 可省）→ start=那个时刻、end=null
 *   · 今后：`YYYY-MM-DD HH:MM … 今后`（`…` 可省）→ start=那个时刻、end=null
 *   · 区间：`YYYY-MM-DD HH:MM 起 至 YYYY-MM-DD HH:MM 止`（起/止可省）→ start/end 都有
 *   `parseDateRange()` 返回 `{ valid, kind, start, end }`，点日期 end=start，开放范围 end=null。
 *
 * 有效期（「哪些卡有效」）：
 *   有效卡 = 在活跃卷里，且没有出现在被取代关系里（自己带 `被取代`，或被别的卡的 `取代` 指向）。
 *   归档卷的卡一律不算有效卡。写卡操作只改有效卡；归档/被取代的卡是留档，只读。
 *
 * 搜索（searchCards）：按状态/作者/来源/日期范围/标题/关键词/正文/关系类型/目标/是否归档筛卡，
 *   返回摘要 + 命中片段。记忆管理agent可以自己搜重复、搜同主题、搜相关卡。
 * 体检（checkCards）：机械校验（重复 ID、缺字段、状态/来源/重要度/日期非法、关系写法/悬空/
 *   不对称/自引、索引不一致、久挂进行中、孤立卡）+
 *   信号项（悬空信号端点、存疑对；只读图）+ 粗筛候选（重复/可合并/相关，只当线索）。
 *   候选每组有 limit、可按类型关掉，只是线索，不替记忆管理agent做决定、也不算她的看卡/改卡额度。
 *
 * 2026-12-16（计划《记忆信号》§2.3/§3/§4/§5）：
 *   · 目录锁改用 `lib/memory-lock.js` 的 `withDirLock`（卡/图/任务单共用，可重入；原本地
 *     `withLock` 已删）；卷文件和索引仍先写同目录临时文件再 rename，每次写入后重建 `index.md`。
 *   · 旧 `关联` 字段已删（2026-12-17，用户 定）：卡、工具、体检、召回都不再读写它。
 *   · 关系删除/改型 API：`deleteCardRelation({dir,from,to,now})`、
 *     `retypeCardRelation({dir,from,to,type,now})`（按无向对删两边、改型成一条并补反向/对称；
 *     供 `lib/memory-verify.js` 的 verifyPair 调）。
 *   · 落盘对账：`reconcilePersistedRelations({dir,cardIds,now,diag})` 只动卡与索引（校验压缩器
 *     新卡的关系目标、悬空/非法删掉并记 diag、给目标卡补反向/对称），**不记信号**——信号图由
 *     host 另调 `memory-signal.reconcile(effectiveCards(readAllCards()))`。
 */

import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { withDirLock } from './memory-lock.js'
import { createSignalGraph } from './memory-signal.js'

/* ---------------- 常量 ---------------- */

/** 记忆库默认目录（和 memory-admin.js 的 DEFAULT_CARDS_DIR 同值；这里不 import 它，防环）。 */
export const DEFAULT_MEMORY_DIR = join(homedir(), '.dsh-pet', 'memory')

/** 归档卷子目录。 */
export const ARCHIVE_SUBDIR = 'archive'

/** 索引文件名。 */
export const INDEX_NAME = 'index.md'

/** 卡字段的规范顺序（未知字段排在后面、按原顺序保留）。 */
export const CARD_FIELDS = Object.freeze([
  '日期', '重要度', '情绪', '表情', '关键词', '状态', '来源', '概括', '正文', '作者', '关系',
])

/** 体检时的必填字段；表情、作者、关系是可选的。 */
export const REQUIRED_FIELDS = Object.freeze(['日期', '重要度', '情绪', '关键词', '状态', '来源', '概括', '正文'])

/** 状态只有三选一。 */
export const STATUSES = Object.freeze(['已结清', '进行中', '待验证'])

/** 来源四值（前三个是压缩器卡的口径，记忆管理agent卡固定「记忆管理agent」）。 */
export const SOURCES = Object.freeze(['用户', '主agent', '文件', '记忆管理agent'])

/** 关系七种类型（2026-12-10 删定六种 + 2026-12-15 批注加「相关」）。 */
export const RELATION_TYPES = Object.freeze(['导致', '源于', '取代', '被取代', '印证', '冲突', '相关'])

/** 对称关系：两边写同类型、互指。 */
export const SYMMETRIC_RELATIONS = Object.freeze(['印证', '冲突', '相关'])

/** 反向/配对关系：导致↔源于、取代↔被取代；对称关系反回自身。 */
export const RELATION_COUNTERPART = Object.freeze({
  导致: '源于',
  源于: '导致',
  取代: '被取代',
  被取代: '取代',
  印证: '印证',
  冲突: '冲突',
  相关: '相关',
})

/** 「久挂进行中」默认多少天算久（task-4 里还待 用户 定，先给 14，可传参改）。 */
export const DEFAULT_STALE_DAYS = 14

/** 粗筛候选三类：重复 / 可合并 / 相关（只是线索，不替记忆管理agent做决定）。 */
export const CANDIDATE_KINDS = Object.freeze(['duplicate', 'merge', 'related'])

/** 合法的卡 ID：C- 压缩器 / Q- 记忆管理agent，后跟 YYYYMMDD-HHMM 与可选小写字母后缀。 */
const CARD_ID_RE = /^[CQ]-\d{8}-\d{4}[a-z]*$/

/** 标题行（宽松版：也认旧的半角 `-` 分隔符；落盘时统一成 `｜`）。 */
const CARD_HEADING_TEST = /^##\s+[CQ]-\d{8}-\d{4}[a-z]*\s*[｜|-]/
const HEAD_RE = /^##\s+([CQ]-\d{8}-\d{4})([a-z]*)\s*[｜|-]\s*(.*?)\s*$/

/** `- 字段：值` / `字段: 值` 都认（和 memory-admin / recall-cards 的 v3 同口径）。 */
const FIELD_RE = /^[-*]?\s*([^：:]{1,8})[：:]\s*(.*)$/

const VOLUME_RE = /^cards-(\d{4}-\d{2})\.md$/
const VERDICT_RE = /^card-updates-(\d{4}-\d{2})\.md$/

/* ---------------- 小工具 ---------------- */

const pad2 = (n) => String(n).padStart(2, '0')

/** 本地时间 `YYYY-MM-DD HH:MM`。 */
const localStamp = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`

/** 本地月份 `YYYY-MM`。 */
const yearMonth = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`

/** 把 Date / 时间戳 / 可解析字符串统一成 Date；给不出合法值就退回现在。 */
function toDate(value = new Date()) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value)
    if (!Number.isNaN(d.getTime())) return d
  }
  return new Date()
}

/** 同分钟撞号的字母后缀：1→a、26→z、27→aa。 */
function letterSuffix(n) {
  let s = ''
  let v = Math.floor(n)
  while (v > 0) {
    v -= 1
    s = String.fromCharCode(97 + (v % 26)) + s
    v = Math.floor(v / 26)
  }
  return s
}

/** 单行字段值：换行压成空格并去首尾空白（卡格式是一行一个字段）。 */
function oneLine(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').trim()
}

/** 必填单行文本：空就抛。 */
function cleanText(value, label) {
  const text = oneLine(value)
  if (!text) throw new Error(`${label}不能为空`)
  return text
}

/** 枚举字段：不在表里就抛，错误里列合法值。 */
function pickEnum(value, list, label) {
  const v = oneLine(value)
  if (!list.includes(v)) throw new Error(`${label}不合法：${v || '(空)'}（只能 ${list.join('／')}）`)
  return v
}

/** 关键词：数组或分隔字符串 → `、` 连接的规范串。 */
function normalizeKeywords(value) {
  let list
  if (Array.isArray(value)) {
    list = value.map((k) => oneLine(k)).filter(Boolean)
  } else {
    list = String(value ?? '').split(/[,，、;；]+/).map((k) => k.trim()).filter(Boolean)
  }
  if (!list.length) throw new Error('关键词不能为空')
  return list.join('、')
}

/* ---------------- 日期 ---------------- */

/** 解析一个点时刻 `YYYY-MM-DD HH:MM`（容忍 T 分隔）；不合法返回 null。 */
function parsePointTime(text) {
  const m = String(text ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/)
  if (!m) return null
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])]
  const dt = new Date(y, mo - 1, d, h, mi)
  if (
    dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d
    || dt.getHours() !== h || dt.getMinutes() !== mi
  ) return null
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`
}

/**
 * 解析「日期」字段。
 *
 * 支持：点 `YYYY-MM-DD HH:MM`；开放范围 `… 至今` / `… 今后`（`…` 可省）；闭区间
 * `A 起 至 B 止`（起/止可省）。点日期 end=start；至今/今后 end=null（开放）。
 *
 * @param {string} raw
 * @returns {{ raw: string, valid: boolean, kind: 'point'|'open'|'future'|'range'|'invalid', start: string|null, end: string|null, until?: string, error?: string }}
 */
export function parseDateRange(raw) {
  const text = oneLine(raw)
  const bad = (error) => ({ raw: text, valid: false, kind: 'invalid', start: null, end: null, error })
  if (!text) return bad('日期是空的')
  const stripDots = (s) => String(s).replace(/\s*(?:…|\.{3})\s*$/g, '').trim()

  // 至今 / 今后（放在区间前面，免得被「至」抢走）
  const open = text.match(/^(.*?)\s*(?:…|\.{3})?\s*(至今|今后)$/)
  if (open) {
    const start = parsePointTime(stripDots(open[1]))
    if (!start) return bad('不是 YYYY-MM-DD HH:MM（或带 至今/今后/起 至 止 的范围）')
    return { raw: text, valid: true, kind: open[2] === '至今' ? 'open' : 'future', start, end: null, until: open[2] }
  }

  // 起 至 止 / A 至 B
  const range = text.match(/^(.*?)\s*至\s*(.*)$/)
  if (range) {
    const left = stripDots(range[1].replace(/\s*起\s*$/, ''))
    const right = stripDots(range[2].replace(/\s*止\s*$/, ''))
    const start = parsePointTime(left)
    const end = parsePointTime(right)
    if (!start || !end) return bad('不是 YYYY-MM-DD HH:MM（或带 至今/今后/起 至 止 的范围）')
    if (end < start) return bad('结束时间早于开始时间')
    return { raw: text, valid: true, kind: 'range', start, end }
  }

  const point = parsePointTime(text)
  if (!point) return bad('不是 YYYY-MM-DD HH:MM（或带 至今/今后/起 至 止 的范围）')
  return { raw: text, valid: true, kind: 'point', start: point, end: point }
}

/** `YYYY-MM-DD HH:MM` → 毫秒；解析不了返回 null。 */
function dateTimeMs(text) {
  const m = String(text ?? '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/)
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime()
}

/** 搜索的日期边界：`YYYY-MM-DD`（按天）或 `YYYY-MM-DD HH:MM`（按分钟）。 */
function parseBoundary(value, isEnd) {
  const raw = oneLine(value)
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const checked = parseDateRange(`${raw} 00:00`)
    if (!checked.valid) throw new Error(`日期范围写法不对：${raw}（${checked.error}）`)
    return dateTimeMs(isEnd ? `${raw} 23:59` : `${raw} 00:00`)
  }
  const ms = dateTimeMs(raw)
  if (ms === null) throw new Error(`日期范围写法不对：${raw || '(空)'}（要 YYYY-MM-DD 或 YYYY-MM-DD HH:MM）`)
  return ms
}

/* ---------------- 关系 ---------------- */

/**
 * 解析「关系」字段：`类型 → 目标ID；类型 → 目标ID`。
 * 容忍无空格、半角分号、`->`；`—` / `-` / 空 = 没有关系。
 *
 * @param {string} raw
 * @returns {{ relations: { type: string, target: string }[], invalid: { raw: string, reason: string }[] }}
 */
export function parseRelations(raw) {
  const text = oneLine(raw)
  const relations = []
  const invalid = []
  if (!text || text === '—' || text === '-' || text === '无') return { relations, invalid }
  for (const part of text.split(/[；;]/).map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(.+?)\s*(?:→|->)\s*(\S+)$/)
    if (!m) { invalid.push({ raw: part, reason: '缺箭头（要写成「类型 → 卡ID」）' }); continue }
    const type = m[1].trim()
    const target = m[2].trim()
    if (!RELATION_TYPES.includes(type)) { invalid.push({ raw: part, reason: `类型不是七种之一：${type}` }); continue }
    if (!CARD_ID_RE.test(target)) { invalid.push({ raw: part, reason: `目标不是卡 ID：${target}` }); continue }
    relations.push({ type, target })
  }
  return { relations, invalid }
}

/**
 * 把关系数组渲染成规范串：`类型 → 目标ID；类型 → 目标ID`（去重；空数组返回空串）。
 * 无效条目跳过（要校验请在写入前做）。
 *
 * @param {{ type: string, target: string }[]} relations
 * @returns {string}
 */
export function renderRelations(relations) {
  const seen = new Set()
  const out = []
  for (const r of relations ?? []) {
    const type = String(r?.type ?? '').trim()
    const target = String(r?.target ?? '').trim()
    if (!RELATION_TYPES.includes(type) || !CARD_ID_RE.test(target)) continue
    const key = `${type}→${target}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(`${type} → ${target}`)
  }
  return out.join('；')
}

/* ---------------- 卡 parse / render ---------------- */

/**
 * 解析一张卡（从标题行开始的一整块）。没标题行返回 null。
 * `entries` 保留字段原文与顺序（含未知字段），`fields` 是便利快照（同名取最后一个）；
 * 关系字段同时解析成 `relations`，解析不了的条目放进 `relationErrors`。
 *
 * @param {string} block
 * @param {{ volume?: 'active'|'archive'|null, file?: string|null, month?: string|null }} [opts]
 * @returns {object|null}
 */
export function parseCard(block, { volume = null, file = null, month = null } = {}) {
  const lines = String(block ?? '').replace(/\r\n?/g, '\n').split('\n')
  const head = lines[0]?.match(HEAD_RE)
  if (!head) return null
  const id = `${head[1]}${head[2]}`
  const title = head[3].trim()
  const entries = []
  for (const line of lines.slice(1)) {
    const m = line.match(FIELD_RE)
    if (m) entries.push({ name: m[1].trim(), value: m[2].trim() })
  }
  const fields = {}
  for (const e of entries) fields[e.name] = e.value
  const dateRaw = fields['日期'] ?? ''
  const dateRange = parseDateRange(dateRaw)
  const rel = parseRelations(fields['关系'] ?? '')
  return {
    id,
    kind: id.startsWith('Q-') ? 'Q' : 'C',
    title,
    entries,
    order: entries.map((e) => e.name),
    fields,
    // 日期（start/end 已解析，供上层做时间过滤/久挂判断）
    date: dateRaw,
    dateRange,
    start: dateRange.start,
    end: dateRange.end,
    // 便利字段
    importance: Number(fields['重要度'] ?? '') || 0,
    emotion: fields['情绪'] ?? '',
    face: fields['表情'] ?? '',
    keywords: String(fields['关键词'] ?? '').split(/[,，、\s]+/).filter(Boolean),
    status: fields['状态'] ?? '',
    source: fields['来源'] ?? '',
    summary: fields['概括'] ?? '',
    body: fields['正文'] ?? '',
    author: fields['作者'] ?? '',
    // 关系字段：解析出带类型的关系
    relations: rel.relations,
    relationErrors: rel.invalid,
    volume,
    file,
    month,
  }
}

/**
 * 渲染一张卡。接受：
 *   · 解析出来的卡（用它的 `entries`，保留字段顺序与未知字段）；
 *   · `{ id, title, fields: { 字段名: 值 } }`（按规范顺序排字段，未知字段排后面）；
 *   · `{ id, title, 日期: …, 状态: … }`（顶层直接写中文字段名）。
 * `关系` 字段输出统一成规范式；解析得了就规范化，解析不了的原样保留（不丢坏数据）。
 *
 * @param {object} card
 * @returns {string}
 */
export function renderCard(card) {
  if (!card || typeof card !== 'object') throw new Error('renderCard 需要卡对象')
  const id = String(card.id ?? '').trim()
  if (!CARD_ID_RE.test(id)) throw new Error(`卡 ID 不合法：${id || '(空)'}`)
  const title = oneLine(card.title)

  let entries
  if (Array.isArray(card.entries)) {
    entries = card.entries.map((e) => ({ name: String(e?.name ?? '').trim(), value: String(e?.value ?? '') }))
  } else if (card.fields && typeof card.fields === 'object') {
    entries = []
    const src = card.fields
    for (const name of CARD_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(src, name) && src[name] !== undefined && src[name] !== null) {
        entries.push({ name, value: String(src[name]) })
      }
    }
    for (const [name, value] of Object.entries(src)) {
      if (CARD_FIELDS.includes(name) || value === undefined || value === null) continue
      entries.push({ name, value: String(value) })
    }
  } else {
    entries = []
    for (const name of CARD_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(card, name) && card[name] !== undefined && card[name] !== null) {
        entries.push({ name, value: String(card[name]) })
      }
    }
  }

  const lines = [`## ${id}｜${title}`]
  for (const e of entries) {
    if (!e.name) continue
    let value = oneLine(e.value)
    if (e.name === '关系') {
      const parsed = parseRelations(value)
      // 有坏条目就原样保留（免得悄悄丢数据）；否则统一成规范式
      if (parsed.invalid.length === 0 && parsed.relations.length > 0) value = renderRelations(parsed.relations)
    }
    lines.push(`- ${e.name}：${value}`)
  }
  return lines.join('\n')
}

/** 卡文本 → 卡数组（卷里的卡；不解析卷头/批次注释）。 */
export function parseCards(text, opts = {}) {
  return scanVolume(text).blocks
    .filter((b) => b.type === 'card')
    .map((b) => parseCard(b.lines.join('\n'), opts))
    .filter(Boolean)
}

/* ---------------- 卷扫描 / 编辑 ---------------- */

/** 把一卷文本切成 `text` 与 `card` 块（保留注释、空行等原文，方便原样写回）。 */
function scanVolume(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let textLines = []
  let i = 0
  const flush = () => { if (textLines.length) { blocks.push({ type: 'text', lines: textLines }); textLines = [] } }
  while (i < lines.length) {
    const line = lines[i]
    if (CARD_HEADING_TEST.test(line)) {
      flush()
      const cardLines = [line]
      i += 1
      while (i < lines.length) {
        const next = lines[i]
        if (CARD_HEADING_TEST.test(next) || next.trim() === '' || /^\s*<!--/.test(next) || /^#{1,6}\s/.test(next)) break
        cardLines.push(next)
        i += 1
      }
      blocks.push({ type: 'card', lines: cardLines })
    } else {
      textLines.push(line)
      i += 1
    }
  }
  flush()
  return { blocks }
}

/**
 * 在一卷文本里逐卡编辑：`edit(card)` 返回 `{ card }`（改成新卡）、`{ remove: true }`（删段）
 * 或 null（不动）。返回新文本与改动列表；删卡后把 3 个以上连续换行压成一个空行。
 */
function editVolumeCards(text, edit) {
  const { blocks } = scanVolume(text)
  const out = []
  const changed = []
  let removed = false
  for (const block of blocks) {
    if (block.type === 'text') { out.push(block); continue }
    const card = parseCard(block.lines.join('\n'))
    if (!card) { out.push(block); continue }
    const result = edit(card)
    if (!result) { out.push(block); continue }
    if (result.remove) {
      removed = true
      changed.push({ id: card.id, action: 'remove' })
      continue
    }
    out.push({ type: 'card', lines: renderCard(result.card).split('\n') })
    changed.push({ id: card.id, action: 'update' })
  }
  let next = out.flatMap((b) => b.lines).join('\n')
  if (removed) next = next.replace(/\n{3,}/g, '\n\n')
  return { text: next, changed }
}

/** 把卡块追加到一卷末尾（保持空行；空卷就只放卡）。 */
function appendCardBlock(text, block) {
  const base = String(text ?? '').replace(/\r\n?/g, '\n').trimEnd()
  if (!base) return `${block}\n`
  return `${base}\n\n${block}\n`
}

/* ---------------- 有效性（哪些卡有效） ---------------- */

/**
 * 「被取代」的卡 ID 集合：自己带 `被取代`，或被别的卡的 `取代` 指向。
 * 两种都认是为了防旧数据只写了一边。
 *
 * @param {object[]} cards
 * @returns {Set<string>}
 */
export function supersededIds(cards) {
  const out = new Set()
  for (const card of cards ?? []) {
    for (const r of card.relations ?? []) {
      if (r.type === '被取代') out.add(card.id)
      else if (r.type === '取代') out.add(r.target)
    }
  }
  return out
}

/** 一张卡是否有效：在活跃卷 + 没出现在被取代关系里。 */
export function isEffectiveCard(card, allCards) {
  return Boolean(card && card.volume === 'active' && !supersededIds(allCards).has(card.id))
}

/** 从全库卡里筛出有效卡（活跃卷且没被取代）。 */
export function effectiveCards(allCards) {
  const sup = supersededIds(allCards)
  return (allCards ?? []).filter((card) => card.volume === 'active' && !sup.has(card.id))
}

/** 沿「取代」链找最终的有效卡；找不到（或在环里）返回 null。 */
export function resolveEffectiveCard(id, allCards) {
  const cards = allCards ?? []
  const sup = supersededIds(cards)
  const byId = new Map(cards.map((c) => [c.id, c]))
  const supersedersOf = (targetId) => {
    const list = []
    for (const c of cards) {
      for (const r of c.relations ?? []) {
        if (r.type === '取代' && r.target === targetId) list.push(c.id)
        if (c.id === targetId && r.type === '被取代') list.push(r.target)
      }
    }
    return [...new Set(list)]
  }
  const seen = new Set()
  const queue = [id]
  while (queue.length) {
    const cur = queue.shift()
    if (seen.has(cur)) continue
    seen.add(cur)
    for (const next of supersedersOf(cur)) {
      const card = byId.get(next)
      if (card && card.volume === 'active' && !sup.has(next)) return { id: next, card }
      if (!seen.has(next)) queue.push(next)
    }
  }
  return null
}

/* ---------------- 读取 ---------------- */

/** 读一卷卡文件，按所在卷标 volume / file / month（读不到就空数组）。 */
async function readCardsFromFile(vol, volume) {
  let text = ''
  try { text = await readFile(vol.file, 'utf8') } catch { return [] }
  return parseCards(text, { volume, file: vol.file, month: vol.month })
}

async function listVolumes(dir, sub = '') {
  const base = sub ? join(dir, sub) : dir
  let names = []
  try { names = await readdir(base) } catch { return [] }
  return names
    .filter((name) => VOLUME_RE.test(name))
    .sort()
    .map((name) => ({ name, month: name.match(VOLUME_RE)[1], file: join(base, name), archive: Boolean(sub) }))
}

async function readVolumes(dir, sub = '') {
  const vols = await listVolumes(dir, sub)
  const out = []
  for (const vol of vols) {
    let text = ''
    try { text = await readFile(vol.file, 'utf8') } catch { /* 读不到就当空卷 */ }
    out.push({ ...vol, text })
  }
  return out
}

/** 读活跃卷的卡（带 `volume: 'active'`、`file`、`month`）。 */
export async function readActiveCards({ dir = DEFAULT_MEMORY_DIR } = {}) {
  const vols = await readVolumes(dir)
  const out = []
  for (const vol of vols) out.push(...(await readCardsFromFile(vol, 'active')))
  return out
}

/** 读归档卷的卡（带 `volume: 'archive'`）。归档卡一律不是有效卡。 */
export async function readArchiveCards({ dir = DEFAULT_MEMORY_DIR } = {}) {
  const vols = await readVolumes(dir, ARCHIVE_SUBDIR)
  const out = []
  for (const vol of vols) out.push(...(await readCardsFromFile(vol, 'archive')))
  return out
}

/** 读全库（活跃卷 + 归档卷）的卡，顺序：先活跃卷（按月份），再归档卷。 */
export async function readAllCards({ dir = DEFAULT_MEMORY_DIR } = {}) {
  return [...(await readActiveCards({ dir })), ...(await readArchiveCards({ dir }))]
}

async function loadLibrary(dir) {
  return {
    dir: resolve(dir),
    active: await readVolumes(dir),
    archive: await readVolumes(dir, ARCHIVE_SUBDIR),
  }
}

/** 卷数组 → 卡数组（给内部算索引/校验用）。 */
function cardsOfVolumes(volumes, volumeLabel) {
  const out = []
  for (const vol of volumes ?? []) {
    out.push(...parseCards(vol.text, { volume: volumeLabel, file: vol.file, month: vol.month }))
  }
  return out
}

function allCardsOf(lib) {
  return [...cardsOfVolumes(lib.active, 'active'), ...cardsOfVolumes(lib.archive, 'archive')]
}

/**
 * 取一张卡（活跃或归档）。ID 格式不对抛错；库里没有返回 null。
 * 返回 `{ card, found, matches, effective, superseded, replacement }`；`replacement` 是取代它的有效卡。
 */
export async function getCard({ dir = DEFAULT_MEMORY_DIR, id } = {}) {
  const cardId = String(id ?? '').trim()
  if (!CARD_ID_RE.test(cardId)) throw new Error(`卡 ID 不合法：${cardId || '(空)'}`)
  const all = await readAllCards({ dir })
  const matches = all.filter((c) => c.id === cardId)
  if (!matches.length) return null
  const sup = supersededIds(all)
  const card = matches[0]
  return {
    card,
    found: true,
    matches: matches.length,
    effective: isEffectiveCard(card, all),
    superseded: sup.has(cardId),
    replacement: card.volume === 'active' && !sup.has(cardId) ? null : resolveEffectiveCard(cardId, all),
  }
}

/* ---------------- 搜索（语义找卡归记忆管理agent，这里只提供筛子） ---------------- */

/** 取一段命中片段（大小写不敏感；找不到返回空串）。 */
function makeSnippet(text, needle, radius = 24) {
  const src = String(text ?? '')
  const n = String(needle ?? '')
  if (!n) return ''
  const i = src.toLowerCase().indexOf(n.toLowerCase())
  if (i < 0) return ''
  const start = Math.max(0, i - radius)
  const end = Math.min(src.length, i + n.length + radius)
  return `${start > 0 ? '…' : ''}${src.slice(start, end)}${end < src.length ? '…' : ''}`
}

/**
 * 搜卡：按状态/作者/来源/日期范围/文本（标题、关键词、概括、正文）/关系类型/关系目标/是否归档筛，
 * 返回摘要 + 命中片段。排序：日期新的在前。找重复、同主题、相关卡由调用方自己判断，不做粗筛打分。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]
 * @param {string} [opts.text] - 全文子串：标题/关键词/概括/正文任一处包含
 * @param {string} [opts.title] - 只搜标题子串
 * @param {string} [opts.keyword] - 只搜关键词字段子串
 * @param {string} [opts.body] - 只搜正文子串
 * @param {string} [opts.status] - 已结清／进行中／待验证
 * @param {string} [opts.author] - 「记忆管理agent」或「—」（没有作者，即压缩器的卡）
 * @param {string} [opts.source] - 用户／主agent／文件／记忆管理agent
 * @param {string} [opts.dateFrom] - YYYY-MM-DD 或 YYYY-MM-DD HH:MM（含）
 * @param {string} [opts.dateTo] - YYYY-MM-DD 或 YYYY-MM-DD HH:MM（含；只写日期按当天 23:59）
 * @param {string} [opts.relationType] - 七种关系类型之一：卡身上要有这种关系
 * @param {string} [opts.relationTarget] - 卡 ID：卡身上要有指向它的关系
 * @param {boolean} [opts.includeArchived=false] - 连归档卷一起搜
 * @param {boolean} [opts.includeSuperseded=false] - 连活跃卷里被取代的卡一起搜
 * @param {number} [opts.limit=20] - 1–100
 * @returns {Promise<{ total: number, shown: number, limit: number, hits: object[] }>}
 */
export async function searchCards({
  dir = DEFAULT_MEMORY_DIR,
  text,
  title,
  keyword,
  body,
  status,
  author,
  source,
  dateFrom,
  dateTo,
  relationType,
  relationTarget,
  includeArchived = false,
  includeSuperseded = false,
  limit = 20,
} = {}) {
  const needleText = oneLine(text)
  const needleTitle = oneLine(title)
  const needleKeyword = oneLine(keyword)
  const needleBody = oneLine(body)
  const wantStatus = status === undefined || status === null || oneLine(status) === '' ? null : pickEnum(status, STATUSES, '状态')
  const wantSource = source === undefined || source === null || oneLine(source) === '' ? null : pickEnum(source, SOURCES, '来源')
  let wantAuthor = null
  if (author !== undefined && author !== null && oneLine(author) !== '') {
    const a = oneLine(author)
    wantAuthor = a === '—' || a === '压缩器' || a === '无' ? '' : a
  }
  const wantType = relationType === undefined || relationType === null || oneLine(relationType) === '' ? null : pickEnum(relationType, RELATION_TYPES, '关系类型')
  let wantTarget = null
  if (relationTarget !== undefined && relationTarget !== null && oneLine(relationTarget) !== '') {
    const t = oneLine(relationTarget)
    if (!CARD_ID_RE.test(t)) throw new Error(`relationTarget 不是合法卡 ID：${t}`)
    wantTarget = t
  }
  const fromMs = dateFrom !== undefined && dateFrom !== null && oneLine(dateFrom) !== '' ? parseBoundary(dateFrom, false) : null
  const toMs = dateTo !== undefined && dateTo !== null && oneLine(dateTo) !== '' ? parseBoundary(dateTo, true) : null
  if (fromMs !== null && toMs !== null && fromMs > toMs) throw new Error('dateFrom 晚于 dateTo')
  const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 20))

  const all = await readAllCards({ dir })
  const sup = supersededIds(all)
  const hits = []
  for (const card of all) {
    if (card.volume === 'archive' && !includeArchived) continue
    if (card.volume === 'active' && sup.has(card.id) && !includeSuperseded) continue
    if (wantStatus && card.status !== wantStatus) continue
    if (wantSource && card.source !== wantSource) continue
    if (wantAuthor !== null && card.author !== wantAuthor) continue

    const titleText = card.title
    const keywordText = card.fields['关键词'] ?? ''
    const summaryText = card.fields['概括'] ?? ''
    const bodyText = card.fields['正文'] ?? ''
    const has = (haystack, needle) => String(haystack).toLowerCase().includes(needle.toLowerCase())
    if (needleText && !(has(titleText, needleText) || has(keywordText, needleText) || has(summaryText, needleText) || has(bodyText, needleText))) continue
    if (needleTitle && !has(titleText, needleTitle)) continue
    if (needleKeyword && !has(keywordText, needleKeyword)) continue
    if (needleBody && !has(bodyText, needleBody)) continue
    if (wantType || wantTarget) {
      const ok = card.relations.some((r) => (!wantType || r.type === wantType) && (!wantTarget || r.target === wantTarget))
      if (!ok) continue
    }
    if (fromMs !== null || toMs !== null) {
      const startMs = dateTimeMs(card.dateRange.start)
      if (startMs === null) continue
      const endMs = card.dateRange.end ? dateTimeMs(card.dateRange.end) : Infinity
      if (fromMs !== null && !(endMs >= fromMs)) continue
      if (toMs !== null && !(startMs <= toMs)) continue
    }

    const matches = []
    const addMatch = (field, source, needle) => {
      if (!needle) return
      const snippet = makeSnippet(source, needle)
      if (snippet && !matches.some((m) => m.field === field && m.snippet === snippet)) matches.push({ field, snippet })
    }
    if (needleText || needleTitle) {
      for (const needle of [needleText, needleTitle].filter(Boolean)) addMatch('标题', titleText, needle)
    }
    if (needleText || needleKeyword) {
      for (const needle of [needleText, needleKeyword].filter(Boolean)) addMatch('关键词', keywordText, needle)
    }
    if (needleText) addMatch('概括', summaryText, needleText)
    if (needleText || needleBody) {
      for (const needle of [needleText, needleBody].filter(Boolean)) addMatch('正文', bodyText, needle)
    }

    hits.push({
      id: card.id,
      title: card.title,
      status: card.status,
      author: card.author,
      source: card.source,
      date: card.date,
      keywords: card.keywords,
      summary: card.summary,
      volume: card.volume,
      effective: card.volume === 'active' && !sup.has(card.id),
      superseded: sup.has(card.id),
      relations: card.relations,
      matches,
      _start: dateTimeMs(card.dateRange.start),
    })
  }
  hits.sort((a, b) => {
    const sa = a._start ?? -Infinity
    const sb = b._start ?? -Infinity
    return sa === sb ? b.id.localeCompare(a.id) : sb - sa
  })
  const total = hits.length
  const out = hits.slice(0, lim).map(({ _start, ...rest }) => rest)
  return { total, shown: out.length, limit: lim, hits: out }
}

/* ---------------- 判决读取（只读） ---------------- */

/**
 * 解析一份判决文件文本：`- C-…｜状态｜依据：…` 行与 `<!-- 批次 YYYY-MM-DD HH:MM -->` 注释。
 *
 * @param {string} text
 * @param {{ file?: string|null }} [opts]
 * @returns {{ stamp: string|null, file: string|null, updates: { id: string, status: string, basis: string }[] }[]}
 */
export function parseVerdictsText(text, { file = null } = {}) {
  const batches = []
  let cur = null
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const batch = line.match(/^\s*<!--\s*批次\s+(.+?)\s*-->\s*$/)
    if (batch) {
      cur = { stamp: batch[1].trim(), file, updates: [] }
      batches.push(cur)
      continue
    }
    const m = line.match(/^\s*[-*]?\s*([CQ]-\d{8}-\d{4}[a-z]*)\s*[｜|]\s*([^｜|]+?)\s*[｜|]\s*(.*)$/)
    if (!m) continue
    if (!cur) {
      cur = { stamp: null, file, updates: [] }
      batches.push(cur)
    }
    cur.updates.push({
      id: m[1],
      status: m[2].trim(),
      basis: m[3].replace(/^依据\s*[:：]\s*/, '').trim(),
    })
  }
  return batches
}

/**
 * 读判决（`card-updates-YYYY-MM.md`，只读；记忆管理agent不改判决文件）。
 * 按文件名（月份）升序、月内按批次原顺序排列；`latest` 是每张卡最新一条判决。
 *
 * @param {{ dir?: string, month?: string|null }} [opts]
 * @returns {Promise<{ files: string[], batches: object[], updates: object[], latest: Record<string, object> }>}
 */
export async function readVerdicts({ dir = DEFAULT_MEMORY_DIR, month = null } = {}) {
  let names = []
  try { names = await readdir(dir) } catch { return { files: [], batches: [], updates: [], latest: {} } }
  let files = names.filter((n) => VERDICT_RE.test(n)).sort()
  const wantMonth = month ? String(month).trim() : ''
  if (wantMonth) files = files.filter((n) => n.match(VERDICT_RE)[1] === wantMonth)
  const batches = []
  const updates = []
  const filePaths = []
  for (const name of files) {
    const file = join(dir, name)
    let text = ''
    try { text = await readFile(file, 'utf8') } catch { continue }
    filePaths.push(file)
    const fileMonth = name.match(VERDICT_RE)[1]
    for (const batch of parseVerdictsText(text, { file })) {
      batches.push({ ...batch, name, month: fileMonth })
      for (const u of batch.updates) updates.push({ ...u, stamp: batch.stamp, file, month: fileMonth })
    }
  }
  const latest = {}
  for (const u of updates) latest[u.id] = u
  return { files: filePaths, batches, updates, latest }
}

/* ---------------- 索引 ---------------- */

/**
 * 渲染索引文本（有效卡，按日期/ID 升序；一行 `- ID｜标题｜状态｜作者｜日期`，无作者写 `—`）。
 * 只有有效卡进索引；归档/被取代的留档卡不在里面。
 */
export function renderIndex(cards, { now = new Date() } = {}) {
  const effective = effectiveCards(cards)
    .slice()
    .sort((a, b) => {
      const ka = a.start ?? ''
      const kb = b.start ?? ''
      return ka === kb ? a.id.localeCompare(b.id) : ka.localeCompare(kb)
    })
  const lines = [
    '# 记忆卡索引',
    '',
    '> 自动生成（记忆卡工具），别手改；以卡文件为准。',
    `<!-- 生成时间 ${localStamp(toDate(now))} -->`,
    '',
  ]
  for (const card of effective) {
    lines.push(`- ${card.id}｜${card.title || '（无标题）'}｜${card.status || '—'}｜${card.author || '—'}｜${card.date || '—'}`)
  }
  lines.push('')
  return lines.join('\n')
}

/** 解析索引文件里的 `- ID｜标题｜状态｜作者｜日期` 行（只认 bullet 行）。 */
function parseIndexText(text) {
  const out = []
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const m = line.match(/^\s*[-*]\s*([CQ]-\d{8}-\d{4}[a-z]*)\s*[｜|]\s*(.*)$/)
    if (!m) continue
    const parts = m[2].split(/[｜|]/).map((s) => s.trim())
    out.push({ id: m[1], title: parts[0] ?? '', status: parts[1] ?? '', author: parts[2] ?? '', date: parts[3] ?? '' })
  }
  return out
}

/** 索引里一张有效卡应有的五列（和 renderIndex 同一口径）。 */
function expectedIndexRow(card) {
  return {
    id: card.id,
    title: card.title || '（无标题）',
    status: card.status || '—',
    author: card.author || '—',
    date: card.date || '—',
  }
}

/* ---------------- 写：原子写（目录锁在 lib/memory-lock.js） ---------------- */

let tmpSeq = 0

/** 原子写一批文件：先全部写临时文件，再逐个 rename；失败清掉临时文件。 */
async function writeFilesAtomic(entries) {
  const temps = []
  try {
    for (const { file, text } of entries) {
      await mkdir(dirname(file), { recursive: true })
      const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${tmpSeq += 1}`
      await writeFile(tmp, text, 'utf8')
      temps.push({ tmp, file })
    }
    for (const item of temps) await rename(item.tmp, item.file)
    temps.length = 0
  } finally {
    for (const item of temps) {
      try { await unlink(item.tmp) } catch { /* 已经 rename 走或本来就没写成 */ }
    }
  }
}

/**
 * 收尾一次写操作：从最终的各卷文本算索引，和改过的卷一起原子写。
 * `dirty` 是改过的卷文件路径集合（含新建的卷）。
 */
async function writeState({ dir, activeVolumes, archiveVolumes, dirty, now }) {
  const all = [...cardsOfVolumes(activeVolumes, 'active'), ...cardsOfVolumes(archiveVolumes, 'archive')]
  const indexFile = join(dir, INDEX_NAME)
  const writes = []
  for (const vol of activeVolumes) if (dirty.has(vol.file)) writes.push({ file: vol.file, text: vol.text })
  for (const vol of archiveVolumes) if (dirty.has(vol.file)) writes.push({ file: vol.file, text: vol.text })
  writes.push({ file: indexFile, text: renderIndex(all, { now }) })
  await writeFilesAtomic(writes)
  return { indexFile, all }
}

/* ---------------- 写：记忆管理agent卡 add ---------------- */

/**
 * 新建一张记忆管理agent卡：ID 由工具分配（Q-YYYYMMDD-HHMM[a-z]*）、作者=记忆管理agent、重要度=3、来源=记忆管理agent，
 * 日期可点可范围；写进当前月份活跃卷，写完重建索引。
 *
 * @param {object} opts
 * @param {string} [opts.dir]
 * @param {Date} [opts.now] - 分配 ID / 选卷 / 索引时间用的「现在」
 * @param {string} opts.title
 * @param {string} opts.date - 点或范围（见 parseDateRange）
 * @param {string} opts.status - 已结清／进行中／待验证
 * @param {string} [opts.emotion='平静'] - 1～2 个，逗号分隔；不知道写「平静」
 * @param {string} [opts.face] - 可选表情
 * @param {string|string[]} opts.keywords
 * @param {string} opts.summary
 * @param {string} opts.body
 * @returns {Promise<{ id: string, card: object, file: string, indexFile: string }>}
 */
export async function addMemoryManagerCard({
  dir = DEFAULT_MEMORY_DIR,
  now = new Date(),
  title,
  date,
  status,
  emotion = '平静',
  face,
  keywords,
  summary,
  body,
} = {}) {
  const when = toDate(now)
  const clean = {
    title: cleanText(title, '标题'),
    date: oneLine(date),
    status: pickEnum(status, STATUSES, '状态'),
    emotion: oneLine(emotion) || '平静',
    face: oneLine(face),
    keywords: normalizeKeywords(keywords),
    summary: cleanText(summary, '概括'),
    body: cleanText(body, '正文'),
  }
  const parsedDate = parseDateRange(clean.date)
  if (!parsedDate.valid) throw new Error(`日期格式不对：${clean.date || '(空)'}（${parsedDate.error}）`)
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const taken = new Set(all.map((c) => c.id))
    const id = nextCardId(when, taken, 'Q')
    const fields = {
      日期: clean.date,
      重要度: '3',
      情绪: clean.emotion,
      ...(clean.face ? { 表情: clean.face } : {}),
      关键词: clean.keywords,
      状态: clean.status,
      来源: '记忆管理agent',
      概括: clean.summary,
      正文: clean.body,
      作者: '记忆管理agent',
    }
    const block = renderCard({ id, title: clean.title, fields })
    const month = yearMonth(when)
    const activeVolumes = lib.active.map((v) => ({ ...v }))
    const archiveVolumes = lib.archive
    const dirty = new Set()
    let vol = activeVolumes.find((v) => v.month === month)
    if (!vol) {
      const file = join(dir, `cards-${month}.md`)
      const header = [
        `# 记忆卡 ${month}`,
        '',
        '> 压缩器自动产出、插件落盘。卡片格式 v3；整理归记忆管理agent。',
        '',
      ].join('\n')
      vol = { name: `cards-${month}.md`, month, file, archive: false, text: header }
      activeVolumes.push(vol)
    }
    vol.text = appendCardBlock(vol.text, block)
    dirty.add(vol.file)
    const { indexFile } = await writeState({ dir, activeVolumes, archiveVolumes, dirty, now: when })
    const card = parseCard(block, { volume: 'active', file: vol.file, month })
    return { id, card, file: vol.file, indexFile }
  })
}

/* ---------------- 写：改卡 update ---------------- */

/** update 的字段别名（英文键方便工具/调用方；中文键直接认）。 */
const UPDATE_KEYS = {
  title: '标题', 标题: '标题',
  date: '日期', 日期: '日期',
  importance: '重要度', 重要度: '重要度',
  emotion: '情绪', 情绪: '情绪',
  face: '表情', 表情: '表情',
  keywords: '关键词', 关键词: '关键词',
  status: '状态', 状态: '状态',
  source: '来源', 来源: '来源',
  summary: '概括', 概括: '概括',
  body: '正文', 正文: '正文',
}

const FORBIDDEN_UPDATE_KEYS = {
  作者: '作者', author: '作者',
  关系: '关系', relations: '关系',
  id: 'ID', ID: 'ID',
}

function resolveUpdateKey(rawKey) {
  const key = String(rawKey ?? '').trim()
  if (Object.prototype.hasOwnProperty.call(UPDATE_KEYS, key)) return UPDATE_KEYS[key]
  if (Object.prototype.hasOwnProperty.call(FORBIDDEN_UPDATE_KEYS, key)) {
    const field = FORBIDDEN_UPDATE_KEYS[key]
    if (field === '关系') throw new Error('「关系」不通过 update 改；用 memory_card_relate 声明（工具补两边）')
    if (field === '作者') throw new Error('「作者」不能改：压缩器的旧卡不补作者，记忆管理agent卡固定「记忆管理agent」')
    throw new Error('「ID」不能改')
  }
  throw new Error(`不认识要改的字段：${key || '(空)'}（能改：标题、日期、重要度、情绪、表情、关键词、状态、来源、概括、正文）`)
}

/** 校验并规范化一个要写进卡的字段值（返回最终字符串）。 */
function normalizeUpdateValue(field, value, card) {
  if (field === '标题') return cleanText(value, '标题')
  if (field === '日期') {
    const raw = oneLine(value)
    const parsed = parseDateRange(raw)
    if (!parsed.valid) throw new Error(`日期格式不对：${raw || '(空)'}（${parsed.error}）`)
    return raw
  }
  if (field === '重要度') {
    const n = Number(value)
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error(`重要度不合法：${String(value)}（只能 1–5 的整数）`)
    if (card.kind === 'Q' && n !== 3) throw new Error('记忆管理agent卡重要度固定 3')
    return String(n)
  }
  if (field === '情绪') return cleanText(value, '情绪')
  if (field === '表情') return oneLine(value)
  if (field === '关键词') return normalizeKeywords(value)
  if (field === '状态') return pickEnum(value, STATUSES, '状态')
  if (field === '来源') {
    const source = pickEnum(value, SOURCES, '来源')
    if (card.kind === 'Q' && source !== '记忆管理agent') throw new Error('记忆管理agent卡来源固定「记忆管理agent」')
    return source
  }
  if (field === '概括') return cleanText(value, '概括')
  if (field === '正文') return cleanText(value, '正文')
  return oneLine(value)
}

/** 在字段表里设置/删除一个字段；新增字段按 CARD_FIELDS 的规范顺序插进去。 */
function setField(entries, name, value, { remove = false } = {}) {
  const idx = entries.findIndex((e) => e.name === name)
  if (remove) {
    if (idx >= 0) entries.splice(idx, 1)
    return
  }
  if (idx >= 0) { entries[idx] = { name, value }; return }
  const rank = CARD_FIELDS.indexOf(name)
  let at = entries.length
  if (rank >= 0) {
    for (let i = 0; i < entries.length; i += 1) {
      const r = CARD_FIELDS.indexOf(entries[i].name)
      if (r > rank) { at = i; break }
    }
  }
  entries.splice(at, 0, { name, value })
}

/**
 * 改一张有效卡的字段。只改给的字段，其它字段原样保留；不补「作者」、不改「关系」。
 * 卡不存在 / 重复 ID / 归档或被取代的留档卡 / 非法取值都抛错；值全没变则 `noChange: true` 不写。
 *
 * @param {object} opts
 * @param {string} [opts.dir]
 * @param {string} opts.id
 * @param {object} opts.updates - 字段名（中文或英文别名）→ 新值；见 UPDATE_KEYS
 * @param {Date} [opts.now]
 * @returns {Promise<{ id: string, card: object, changed: string[], noChange: boolean, file: string, indexFile: string|null }>}
 */
export async function updateCard({ dir = DEFAULT_MEMORY_DIR, id, updates, now = new Date() } = {}) {
  const when = toDate(now)
  const cardId = String(id ?? '').trim()
  if (!CARD_ID_RE.test(cardId)) throw new Error(`卡 ID 不合法：${cardId || '(空)'}`)
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) throw new Error('updates 要是「字段名 → 新值」的对象')
  const keys = Object.keys(updates).filter((k) => updates[k] !== undefined && updates[k] !== null)
  if (!keys.length) throw new Error('没有要改的字段')
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const matches = all.filter((c) => c.id === cardId)
    if (!matches.length) throw new Error(`没有这张卡：${cardId}`)
    if (matches.length > 1) throw new Error(`ID 重复（${matches.length} 张）：${cardId}，先处理重复 ID 再改`)
    const card = matches[0]
    if (card.volume !== 'active') throw new Error(`卡在归档卷里，是留档，不改：${cardId}`)
    const sup = supersededIds(all)
    if (sup.has(cardId)) {
      const next = resolveEffectiveCard(cardId, all)
      throw new Error(`卡已被取代（留档不改）：${cardId}${next ? `，有效卡是 ${next.id}` : ''}`)
    }
    const nextEntries = card.entries.map((e) => ({ name: e.name, value: e.value }))
    let nextTitle = card.title
    const changed = []
    for (const key of keys) {
      const field = resolveUpdateKey(key)
      const rawValue = updates[key]
      if (field === '标题') {
        const next = cleanText(rawValue, '标题')
        if (next !== nextTitle) { nextTitle = next; changed.push('标题') }
        continue
      }
      const value = normalizeUpdateValue(field, rawValue, card)
      if (field === '表情' && value === '') {
        if (nextEntries.some((e) => e.name === '表情')) { setField(nextEntries, '表情', '', { remove: true }); changed.push('表情') }
        continue
      }
      const existing = nextEntries.find((e) => e.name === field)
      if (existing && existing.value === value) continue
      setField(nextEntries, field, value)
      changed.push(field)
    }
    const month = card.month
    if (!changed.length) {
      return { id: cardId, card, changed: [], noChange: true, file: card.file, indexFile: null }
    }
    const block = renderCard({ id: cardId, title: nextTitle, entries: nextEntries })
    const activeVolumes = lib.active.map((v) => ({ ...v }))
    const target = activeVolumes.find((v) => v.file === card.file)
    if (!target) throw new Error(`找不到卡所在的卷文件：${card.file}`)
    const edited = editVolumeCards(target.text, (c) => (c.id === cardId ? { card: parseCard(block) } : null))
    target.text = edited.text
    const dirty = new Set([target.file])
    const { indexFile } = await writeState({ dir, activeVolumes, archiveVolumes: lib.archive, dirty, now: when })
    const updated = parseCard(block, { volume: 'active', file: target.file, month })
    return { id: cardId, card: updated, changed, noChange: false, file: target.file, indexFile }
  })
}

/* ---------------- 写：声明关系 relate ---------------- */

/** 在卡上改关系字段（空就删掉该字段），返回可交给 renderCard 的卡对象。 */
function cardWithRelations(card, relations) {
  const entries = card.entries.map((e) => ({ name: e.name, value: e.value }))
  if (relations.length) setField(entries, '关系', renderRelations(relations))
  else setField(entries, '关系', '', { remove: true })
  return { id: card.id, title: card.title, entries }
}

/**
 * 声明一条关系（记忆管理agent只声明一次）：校验两端都是有效卡、不是自引、类型合法；
 * 自动推导反向（导致↔源于、取代↔被取代）或两边写同类型（印证/冲突/相关），
 * 已有的一边不重复写，只补缺的那边。写完重建索引。
 *
 * @param {object} opts
 * @param {string} [opts.dir]
 * @param {string} opts.from - 关系从哪张卡发出
 * @param {string} opts.type - 七种类型之一（从 from 这一侧看）
 * @param {string} opts.to - 指向哪张卡（必须是有效卡）
 * @param {Date} [opts.now]
 * @returns {Promise<{ from: string, to: string, type: string, reverse: string, added: object[], already: boolean, message: string, files: string[] }>}
 */
export async function relateCards({ dir = DEFAULT_MEMORY_DIR, from, type, to, now = new Date() } = {}) {
  const when = toDate(now)
  const fromId = String(from ?? '').trim()
  const toId = String(to ?? '').trim()
  const relType = String(type ?? '').trim()
  if (!RELATION_TYPES.includes(relType)) {
    throw new Error(`关系类型不合法：${relType || '(空)'}（只能 ${RELATION_TYPES.join('／')}）`)
  }
  if (!CARD_ID_RE.test(fromId)) throw new Error(`from 不是合法卡 ID：${fromId || '(空)'}`)
  if (!CARD_ID_RE.test(toId)) throw new Error(`to 不是合法卡 ID：${toId || '(空)'}`)
  if (fromId === toId) throw new Error('不能指向自己')
  const reverse = RELATION_COUNTERPART[relType]
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const sup = supersededIds(all)
    const resolveEndpoint = (cardId, label) => {
      const matches = all.filter((c) => c.id === cardId)
      if (!matches.length) throw new Error(`${label}卡不存在：${cardId}`)
      if (matches.length > 1) throw new Error(`${label}卡 ID 重复（${matches.length} 张）：${cardId}，先处理重复 ID`)
      const card = matches[0]
      if (card.volume !== 'active' || sup.has(cardId)) {
        const next = resolveEffectiveCard(cardId, all)
        const where = card.volume !== 'active' ? '在归档卷里' : '已被取代'
        throw new Error(`${label}卡${where}，不是有效卡：${cardId}${next ? `；它已被 ${next.id} 取代，请指向 ${next.id}` : ''}`)
      }
      return card
    }
    const fromCard = resolveEndpoint(fromId, '来源')
    const toCard = resolveEndpoint(toId, '目标')
    for (const card of [fromCard, toCard]) {
      if (card.relationErrors.length) {
        throw new Error(`卡 ${card.id} 的「关系」字段有无法解析的条目（${card.relationErrors.map((e) => e.raw).join('、')}），先修好再声明关系（可用 memory_card_repair 清掉解析不了的条目）`)
      }
    }
    // 两边各要写什么：from 写 (type → to)，to 写 (reverse → from)
    const wants = [
      { card: fromCard, entry: { type: relType, target: toCard.id } },
      { card: toCard, entry: { type: reverse, target: fromCard.id } },
    ]
    const added = []
    const updates = new Map()
    for (const { card, entry } of wants) {
      const existing = card.relations.some((r) => r.type === entry.type && r.target === entry.target)
      if (existing) continue
      if (!updates.has(card.id)) updates.set(card.id, { card, list: [] })
      updates.get(card.id).list.push(entry)
      added.push({ id: card.id, type: entry.type, target: entry.target })
    }
    const already = added.length === 0
    let files = []
    if (!already) {
      const activeVolumes = lib.active.map((v) => ({ ...v }))
      const dirty = new Set()
      for (const { card, list } of updates.values()) {
        const target = activeVolumes.find((v) => v.file === card.file)
        if (!target) throw new Error(`找不到卡所在的卷文件：${card.file}`)
        const relations = [...card.relations, ...list]
        const edited = editVolumeCards(target.text, (c) => (c.id === card.id ? { card: cardWithRelations(c, relations) } : null))
        target.text = edited.text
        dirty.add(target.file)
      }
      const { indexFile } = await writeState({ dir, activeVolumes, archiveVolumes: lib.archive, dirty, now: when })
      files = [...dirty, indexFile]
    }
    const msg = already
      ? `已有这条关系，没重复写：${fromId} ${relType} → ${toId}`
      : `写好了：${fromId} ${relType} → ${toId}；反向 ${toId} ${reverse} → ${fromId}${added.length < 2 ? '（另一边本来就有，只补了缺的一边）' : ''}`
    return { from: fromId, to: toId, type: relType, reverse, added, already, message: msg, files }
  })
}

/**
 * 修卡的关系字段：从一张有效卡的「关系」字段里删掉指定的、解析不了的条目。
 * 只能删 relationErrors 里出现的原文；合法关系不动，别的坏条目也留着；删完关系字段空了就删掉该字段，重建索引。
 *
 * @param {object} opts
 * @param {string} [opts.dir]
 * @param {string} opts.id - 有效卡 ID
 * @param {string[]} opts.drop - 要删的坏条目原文（照 memory_card_get 里「关系里解析不了的条目」写）
 * @param {Date} [opts.now]
 * @returns {Promise<{ id: string, removed: string[], remaining: object[], file: string, indexFile: string|null, card: object }>}
 */
export async function repairCardRelations({ dir = DEFAULT_MEMORY_DIR, id, drop, now = new Date() } = {}) {
  const when = toDate(now)
  const cardId = String(id ?? '').trim()
  if (!CARD_ID_RE.test(cardId)) throw new Error(`卡 ID 不合法：${cardId || '(空)'}`)
  const wanted = Array.isArray(drop) ? drop.map((x) => oneLine(x)).filter(Boolean) : []
  if (!wanted.length) throw new Error('要给要删的坏条目原文（drop 至少一条）')
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const matches = all.filter((c) => c.id === cardId)
    if (!matches.length) throw new Error(`没有这张卡：${cardId}`)
    if (matches.length > 1) throw new Error(`ID 重复（${matches.length} 张）：${cardId}，先处理重复 ID 再修`)
    const card = matches[0]
    if (card.volume !== 'active') throw new Error(`卡在归档卷里，是留档，不改：${cardId}`)
    const sup = supersededIds(all)
    if (sup.has(cardId)) {
      const next = resolveEffectiveCard(cardId, all)
      throw new Error(`卡已被取代（留档不改）：${cardId}${next ? `，有效卡是 ${next.id}` : ''}`)
    }
    const bad = new Set(card.relationErrors.map((e) => e.raw))
    const missing = wanted.filter((w) => !bad.has(w))
    if (missing.length) {
      throw new Error(`这些不是这张卡解析不了的条目：${missing.join('、')}（能删的：${[...bad].join('、') || '无'}）`)
    }
    const dropSet = new Set(wanted)
    const entries = card.entries.map((e) => ({ name: e.name, value: e.value }))
    const relEntry = entries.find((e) => e.name === '关系')
    if (!relEntry) throw new Error(`这张卡没有「关系」字段：${cardId}`)
    const parts = String(relEntry.value).split(/[；;]/).map((s) => s.trim()).filter(Boolean)
    const kept = []
    const removed = []
    for (const part of parts) {
      if (dropSet.has(part) && parseRelations(part).invalid.length) removed.push(part)
      else kept.push(part)
    }
    if (!removed.length) throw new Error('没删掉任何条目（原文没对上）')
    if (kept.length) setField(entries, '关系', kept.join('；'))
    else setField(entries, '关系', '', { remove: true })
    const block = renderCard({ id: cardId, title: card.title, entries })
    const activeVolumes = lib.active.map((v) => ({ ...v }))
    const target = activeVolumes.find((v) => v.file === card.file)
    if (!target) throw new Error(`找不到卡所在的卷文件：${card.file}`)
    const edited = editVolumeCards(target.text, (c) => (c.id === cardId ? { card: parseCard(block) } : null))
    target.text = edited.text
    const dirty = new Set([target.file])
    const { indexFile } = await writeState({ dir, activeVolumes, archiveVolumes: lib.archive, dirty, now: when })
    const updated = parseCard(block, { volume: 'active', file: target.file, month: card.month })
    return { id: cardId, removed, remaining: updated.relationErrors, file: target.file, indexFile, card: updated }
  })
}

/* ---------------- 写：删边 / 改型（按无向对，供 verifyPair 与对账调） ---------------- */

/** 这条关系是不是 from↔to 之间的（两个方向都算）。 */
const isPairRelation = (cardId, relation, fromId, toId) => (
  (cardId === fromId && relation.target === toId) || (cardId === toId && relation.target === fromId)
)

/**
 * 删掉一对卡之间两边所有关系（A→B、B→A 全删），别的卡、别的关系不动；写完重建索引。
 * 只删「两张都还是有效卡」的对：任一端不存在 / 在归档卷 / 已被取代 → 不动卡、`removed:0`（不抛错）；
 * 取代/被取代 的历史记录因此不会被删掉。`removed` 只算真删掉的条数。
 *
 * @param {object} opts
 * @param {string} [opts.dir]
 * @param {string} opts.from - 卡 ID
 * @param {string} opts.to - 卡 ID
 * @param {Date} [opts.now]
 * @returns {Promise<{ ok: boolean, removed: number, from: string, to: string, files: string[], indexFile: string|null }>}
 */
export async function deleteCardRelation({ dir = DEFAULT_MEMORY_DIR, from, to, now = new Date() } = {}) {
  const when = toDate(now)
  const fromId = String(from ?? '').trim()
  const toId = String(to ?? '').trim()
  if (!CARD_ID_RE.test(fromId)) throw new Error(`from 不是合法卡 ID：${fromId || '(空)'}`)
  if (!CARD_ID_RE.test(toId)) throw new Error(`to 不是合法卡 ID：${toId || '(空)'}`)
  if (fromId === toId) throw new Error('不能删同一张卡的关系')
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const sup = supersededIds(all)
    const byId = new Map()
    for (const c of all) {
      if (c.volume !== 'active' || sup.has(c.id)) continue
      if (!byId.has(c.id)) byId.set(c.id, c)
    }
    // 只删两张都还是有效卡的对（留档卡只读；取代历史记录不动）；找不到/留档 → removed:0
    if (!byId.has(fromId) || !byId.has(toId)) {
      return { ok: true, removed: 0, from: fromId, to: toId, files: [], indexFile: null }
    }
    const next = new Map()
    let removed = 0
    for (const id of [fromId, toId]) {
      const card = byId.get(id)
      if (!card) continue
      const kept = card.relations.filter((r) => !isPairRelation(card.id, r, fromId, toId))
      if (kept.length === card.relations.length) continue
      removed += card.relations.length - kept.length
      next.set(card.id, kept)
    }
    if (!next.size) return { ok: true, removed: 0, from: fromId, to: toId, files: [], indexFile: null }
    const activeVolumes = lib.active.map((v) => ({ ...v }))
    const dirty = new Set()
    for (const vol of activeVolumes) {
      const edited = editVolumeCards(vol.text, (c) => (next.has(c.id) ? { card: cardWithRelations(c, next.get(c.id)) } : null))
      if (edited.changed.length) { vol.text = edited.text; dirty.add(vol.file) }
    }
    const { indexFile } = await writeState({ dir, activeVolumes, archiveVolumes: lib.archive, dirty, now: when })
    return { ok: true, removed, from: fromId, to: toId, files: [...dirty, indexFile], indexFile }
  })
}

/**
 * 改型：删掉一对卡之间两边所有关系，再写 `from type → to` 一条，并在 to 卡补反向/对称
 * （导致↔源于、取代↔被取代；印证/冲突/相关 两边同型互指）；其它关系不动，写完重建索引。
 * 两端必须都是有效卡（不存在 / 归档 / 已被取代 / 自引 都抛错）；卡上有解析不了的「关系」条目也抛错
 * （免得改型把坏数据冲掉）。两边都已经正好是这次要的结果 → `changed:false`、不写盘。
 *
 * @param {object} opts
 * @param {string} [opts.dir]
 * @param {string} opts.from
 * @param {string} opts.to
 * @param {string} opts.type - 七型之一（方向按 from → to）
 * @param {Date} [opts.now]
 * @returns {Promise<{ ok: boolean, type: string, from: string, to: string, changed: boolean, removed: number, added: object[], files: string[], indexFile: string|null }>}
 */
export async function retypeCardRelation({ dir = DEFAULT_MEMORY_DIR, from, to, type, now = new Date() } = {}) {
  const when = toDate(now)
  const fromId = String(from ?? '').trim()
  const toId = String(to ?? '').trim()
  const relType = String(type ?? '').trim()
  if (!RELATION_TYPES.includes(relType)) throw new Error(`关系类型不合法：${relType || '(空)'}（只能 ${RELATION_TYPES.join('／')}）`)
  if (!CARD_ID_RE.test(fromId)) throw new Error(`from 不是合法卡 ID：${fromId || '(空)'}`)
  if (!CARD_ID_RE.test(toId)) throw new Error(`to 不是合法卡 ID：${toId || '(空)'}`)
  if (fromId === toId) throw new Error('不能指向自己')
  const back = RELATION_COUNTERPART[relType]
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const sup = supersededIds(all)
    const pick = (cardId, label) => {
      const matches = all.filter((c) => c.id === cardId)
      if (matches.length > 1) throw new Error(`${label}卡 ID 重复（${matches.length} 张）：${cardId}，先处理重复 ID`)
      const card = matches[0]
      if (!card) throw new Error(`${label}卡不存在：${cardId}`)
      if (card.volume !== 'active' || sup.has(cardId)) {
        const next = resolveEffectiveCard(cardId, all)
        const where = card.volume !== 'active' ? '在归档卷里' : '已被取代'
        throw new Error(`${label}卡${where}，不是有效卡：${cardId}${next ? `；它已被 ${next.id} 取代` : ''}`)
      }
      return card
    }
    const fromCard = pick(fromId, '来源')
    const toCard = pick(toId, '目标')
    for (const card of [fromCard, toCard]) {
      if (card.relationErrors.length) {
        throw new Error(`卡 ${card.id} 的「关系」字段有无法解析的条目（${card.relationErrors.map((e) => e.raw).join('、')}），先修好再改型（可用 memory_card_repair 清掉解析不了的条目）`)
      }
    }
    const nextFrom = [...fromCard.relations.filter((r) => r.target !== toId), { type: relType, target: toId }]
    const nextTo = [...toCard.relations.filter((r) => r.target !== fromId), { type: back, target: fromId }]
    const same = (a, b) => a.length === b.length && renderRelations(a) === renderRelations(b)
    const changed = !same(fromCard.relations, nextFrom) || !same(toCard.relations, nextTo)
    const removed = fromCard.relations.filter((r) => r.target === toId).length + toCard.relations.filter((r) => r.target === fromId).length
    const added = [{ id: fromId, type: relType, target: toId }, { id: toId, type: back, target: fromId }]
    if (!changed) return { ok: true, type: relType, from: fromId, to: toId, changed: false, removed, added, files: [], indexFile: null }
    const next = new Map([[fromId, nextFrom], [toId, nextTo]])
    const activeVolumes = lib.active.map((v) => ({ ...v }))
    const dirty = new Set()
    for (const vol of activeVolumes) {
      const edited = editVolumeCards(vol.text, (c) => (next.has(c.id) ? { card: cardWithRelations(c, next.get(c.id)) } : null))
      if (edited.changed.length) { vol.text = edited.text; dirty.add(vol.file) }
    }
    const { indexFile } = await writeState({ dir, activeVolumes, archiveVolumes: lib.archive, dirty, now: when })
    return { ok: true, type: relType, from: fromId, to: toId, changed: true, removed, added, files: [...dirty, indexFile], indexFile }
  })
}

/* ---------------- 写：归档 archive ---------------- */

/**
 * 归档一张被取代的卡：从活跃卷搬到 `archive/cards-YYYY-MM.md`（同月份归档卷）；
 * 活跃卷里别的卡指向它的关系改指到「取代它的有效卡」（并补反向）；
 * 「取代 → 旧卡」这条历史记录两边保留（旧卡带上「被取代 → 有效卡」）；指向旧卡的卡要是
 * 就是取代者自己，那条关系会自指，直接删掉。写完重建索引。
 *
 * @param {object} opts
 * @param {string} [opts.dir]
 * @param {string} opts.id - 要被归档的卡（必须已被取代）
 * @param {Date} [opts.now]
 * @returns {Promise<{ id: string, superseder: string, archiveFile: string, activeFile: string, redirected: object[], added: object[], dropped: object[], indexFile: string }>}
 */
export async function archiveCard({ dir = DEFAULT_MEMORY_DIR, id, now = new Date() } = {}) {
  const when = toDate(now)
  const cardId = String(id ?? '').trim()
  if (!CARD_ID_RE.test(cardId)) throw new Error(`卡 ID 不合法：${cardId || '(空)'}`)
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const matches = all.filter((c) => c.id === cardId)
    if (!matches.length) throw new Error(`没有这张卡：${cardId}`)
    if (matches.length > 1) throw new Error(`ID 重复（${matches.length} 张）：${cardId}，先处理重复 ID 再归档`)
    const card = matches[0]
    if (card.volume !== 'active') throw new Error(`卡已经在归档卷里：${cardId}`)
    // 归档会按 ID 改好几张卡；库里还有别的重复 ID 就先拒绝，免得改错
    const idCount = new Map()
    for (const c of all) idCount.set(c.id, (idCount.get(c.id) ?? 0) + 1)
    const dupIds = [...idCount.entries()].filter(([, n]) => n > 1).map(([id]) => id)
    if (dupIds.length) throw new Error(`库里存在重复 ID（${dupIds.join('、')}），先处理重复 ID 再归档`)
    const byId = new Map(all.map((c) => [c.id, c]))
    const sup = supersededIds(all)
    if (!sup.has(cardId)) {
      throw new Error(`卡没有被取代关系，不能归档：${cardId}（先用 memory_card_relate 声明「X 取代 ${cardId}」）`)
    }
    const next = resolveEffectiveCard(cardId, all)
    if (!next) throw new Error(`找不到取代 ${cardId} 的有效卡，不能归档（取代链断了或成环，先体检）`)
    const targetId = next.id
    const activeCards = all.filter((c) => c.volume === 'active')
    const badRel = activeCards.find((c) => c.relationErrors.length)
    if (badRel) {
      throw new Error(`卡 ${badRel.id} 的「关系」字段有无法解析的条目，先修好再归档（免得改指时丢数据；可用 memory_card_repair 清掉解析不了的条目）`)
    }
    // 先算要补/要删/要改指的关系（不改原卡对象）
    const additions = new Map() // cardId -> [{ type, target }]
    const removals = new Map() // cardId -> Set("type→target")
    const redirected = []
    const add = (cid, rType, rTarget) => {
      if (!additions.has(cid)) additions.set(cid, [])
      const list = additions.get(cid)
      if (!list.some((x) => x.type === rType && x.target === rTarget)) list.push({ type: rType, target: rTarget })
    }
    const drop = (cid, rType, rTarget) => {
      if (!removals.has(cid)) removals.set(cid, new Set())
      removals.get(cid).add(`${rType}→${rTarget}`)
    }
    // 取代者 ↔ 被取代卡的历史记录：两边补齐（旧数据只写了一边时也补上）
    add(targetId, '取代', cardId)
    for (const r of card.relations) {
      if (r.type !== '被取代') continue
      const holder = byId.get(r.target)
      if (holder && holder.volume === 'active') add(holder.id, '取代', cardId)
    }
    for (const c of activeCards) {
      if (c.id === cardId) continue
      for (const r of c.relations) {
        if (r.target !== cardId || r.type === '取代') continue
        if (c.id === targetId) { drop(c.id, r.type, r.target); continue }
        redirected.push({ from: c.id, type: r.type, oldTarget: cardId, newTarget: targetId })
        add(c.id, r.type, targetId)
        add(targetId, RELATION_COUNTERPART[r.type], c.id)
      }
    }
    const additionsList = []
    for (const [cid, list] of additions) for (const r of list) additionsList.push({ id: cid, ...r })
    const droppedList = []
    for (const [cid, set] of removals) for (const key of set) {
      const idx = key.indexOf('→')
      droppedList.push({ id: cid, type: key.slice(0, idx), target: key.slice(idx + 1) })
    }
    // 活跃卷：搬走旧卡 + 改指别的卡
    const activeVolumes = lib.active.map((v) => ({ ...v }))
    const dirty = new Set()
    for (const vol of activeVolumes) {
      const edited = editVolumeCards(vol.text, (c) => {
        if (c.id === cardId) return { remove: true }
        const adds = additions.get(c.id)
        const dels = removals.get(c.id)
        if (!adds?.length && !dels?.size) return null
        // 旧指向（指向被归档卡、且不是「取代」历史记录）先删掉，再由 additions 写成改指后的目标
        const relations = c.relations.filter((r) => {
          if (dels && dels.has(`${r.type}→${r.target}`)) return false
          if (r.target === cardId && r.type !== '取代') return false
          return true
        })
        for (const r of adds ?? []) {
          if (!relations.some((x) => x.type === r.type && x.target === r.target)) relations.push(r)
        }
        return { card: cardWithRelations(c, relations) }
      })
      if (edited.changed.length) { vol.text = edited.text; dirty.add(vol.file) }
    }
    // 归档卷：旧卡带「被取代 → 有效卡」搬过去
    const month = card.month || yearMonth(when)
    const archiveFile = join(dir, ARCHIVE_SUBDIR, `cards-${month}.md`)
    const archiveVolumes = lib.archive.map((v) => ({ ...v }))
    let archiveVol = archiveVolumes.find((v) => v.file === archiveFile)
    if (!archiveVol) {
      const header = [
        `# 记忆卡归档 ${month}`,
        '',
        '> 被取代的卡从活跃卷搬到这里留档；不再作为有效卡参与关系/召回。',
        '',
      ].join('\n')
      archiveVol = { name: `cards-${month}.md`, month, file: archiveFile, archive: true, text: header }
      archiveVolumes.push(archiveVol)
    }
    const archivedRelations = [...card.relations]
    if (!archivedRelations.some((r) => r.type === '被取代' && r.target === targetId)) archivedRelations.push({ type: '被取代', target: targetId })
    const archivedBlock = renderCard(cardWithRelations(card, archivedRelations))
    archiveVol.text = appendCardBlock(archiveVol.text, archivedBlock)
    dirty.add(archiveFile)
    const { indexFile } = await writeState({ dir, activeVolumes, archiveVolumes, dirty, now: when })
    return {
      id: cardId,
      superseder: targetId,
      archiveFile,
      activeFile: card.file,
      redirected,
      added: additionsList,
      dropped: droppedList,
      indexFile,
    }
  })
}

/* ---------------- 写：压缩器落盘卡的关系统一（校验/补反向，不记信号） ---------------- */

/**
 * 压缩器落盘后的卡层对账（2026-12-16 计划 §4）：只处理 `cardIds` 里的新卡，**不记信号**。
 *   · 校验每条「关系」：目标须存在且有效（活跃卷、没被取代、不是自己）；悬空/自指/写法非法的
 *     条目从新卡删掉并记 diag + 返回明细；
 *   · 保留下来的每条给目标卡补反向/对称（导致↔源于、取代↔被取代；印证/冲突/相关 两边同型），
 *     目标卡已有对应反向就不重复写；其它卡、其它关系不动；
 *   · 只写卡卷与索引（一次原子写）；不碰 `signal-graph.json`——信号图由 host 另调
 *     `memory-signal.reconcile(effectiveCards(readAllCards()))` 对齐。
 * 不是有效卡（不存在 / 归档 / 被取代）的 cardIds 跳过、记 `skipped`。幂等：第二次跑无改动。
 * 注意：压缩器写「取代」时这里只补目标卡的「被取代」反向，不自动搬归档卷（搬归档是记忆管理agent/工具的事）。
 *
 * @param {object} opts
 * @param {string} [opts.dir]
 * @param {string[]|string} opts.cardIds - 这次落盘的新卡 ID（`persistCards` 返回的 cardIds）
 * @param {Date} [opts.now]
 * @param {object} [opts.diag] - `/pets/diag` 那类诊断对象；挂 `diag.memoryCardReconcile`
 * @returns {Promise<{ ok: boolean, cards: number, checked: number, kept: number, added: number,
 *   addedEdges: object[], removedDangling: object[], removedInvalid: object[], skipped: object[],
 *   changed: string[], files: string[], indexFile: string|null }>}
 */
export async function reconcilePersistedRelations({ dir = DEFAULT_MEMORY_DIR, cardIds = [], now = new Date(), diag = null } = {}) {
  const when = toDate(now)
  const rawIds = Array.isArray(cardIds) ? cardIds : (cardIds === undefined || cardIds === null ? [] : [cardIds])
  const ids = [...new Set(rawIds.map((x) => String(x ?? '').trim()).filter(Boolean))]
  const patchDiag = (patch) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memoryCardReconcile && typeof diag.memoryCardReconcile === 'object' ? diag.memoryCardReconcile : {}
    diag.memoryCardReconcile = { ...prev, ...patch }
  }
  if (!ids.length) {
    patchDiag({ at: when.getTime(), cards: 0, checked: 0, kept: 0, added: 0, removedDangling: 0, removedInvalid: 0, skipped: 0 })
    return { ok: true, cards: 0, checked: 0, kept: 0, added: 0, addedEdges: [], removedDangling: [], removedInvalid: [], skipped: [], changed: [], files: [], indexFile: null }
  }
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const sup = supersededIds(all)
    const activeById = new Map()
    const effective = new Map()
    for (const c of all) {
      if (c.volume !== 'active') continue
      if (!activeById.has(c.id)) activeById.set(c.id, c)
      if (!sup.has(c.id) && !effective.has(c.id)) effective.set(c.id, c)
    }
    // 每张活跃卡的可变关系表（只有改到的才写回）
    const relOf = new Map()
    const original = new Map()
    for (const c of activeById.values()) {
      relOf.set(c.id, c.relations.map((r) => ({ type: r.type, target: r.target })))
      original.set(c.id, c.relations.map((r) => `${r.type}→${r.target}`).join('；'))
    }
    const removedDangling = []
    const removedInvalid = []
    const addedEdges = []
    const skipped = []
    let cards = 0
    let checked = 0
    let kept = 0
    for (const cardId of ids) {
      const newCard = effective.get(cardId)
      if (!newCard) {
        const matches = all.filter((c) => c.id === cardId)
        const reason = !matches.length ? '不存在' : (matches.every((c) => c.volume === 'archive') ? '在归档卷里' : '已被取代')
        skipped.push({ id: cardId, reason })
        continue
      }
      cards += 1
      for (const bad of newCard.relationErrors) removedInvalid.push({ card: cardId, raw: bad.raw, reason: bad.reason })
      const next = []
      const seen = new Set()
      for (const r of relOf.get(cardId) ?? []) {
        checked += 1
        if (r.target === cardId) { removedInvalid.push({ card: cardId, type: r.type, target: r.target, reason: '指向自己' }); continue }
        const key = `${r.type}→${r.target}`
        if (seen.has(key)) { removedInvalid.push({ card: cardId, type: r.type, target: r.target, reason: '重复条目' }); continue }
        if (!effective.has(r.target)) { removedDangling.push({ card: cardId, type: r.type, target: r.target }); continue }
        seen.add(key)
        next.push(r)
        kept += 1
        const targetRels = relOf.get(r.target) ?? []
        relOf.set(r.target, targetRels)
        const back = RELATION_COUNTERPART[r.type]
        if (!targetRels.some((x) => x.type === back && x.target === cardId)) {
          targetRels.push({ type: back, target: cardId })
          addedEdges.push({ id: r.target, type: back, target: cardId })
        }
      }
      relOf.set(cardId, next)
    }
    // 改到的卡（按规范串比对；顺序/重复上的等价不算改动）
    const changed = []
    for (const [id, list] of relOf) {
      if (!activeById.has(id)) continue
      const before = original.get(id) ?? ''
      const after = list.map((r) => `${r.type}→${r.target}`).join('；')
      const hadBadEntries = (activeById.get(id)?.relationErrors?.length ?? 0) > 0
      if (before !== after || hadBadEntries) changed.push(id)
    }
    const activeVolumes = lib.active.map((v) => ({ ...v }))
    const dirty = new Set()
    let indexFile = null
    if (changed.length) {
      const changedSet = new Set(changed)
      for (const vol of activeVolumes) {
        const edited = editVolumeCards(vol.text, (c) => (changedSet.has(c.id) ? { card: cardWithRelations(c, relOf.get(c.id)) } : null))
        if (edited.changed.length) { vol.text = edited.text; dirty.add(vol.file) }
      }
      if (dirty.size) {
        const written = await writeState({ dir, activeVolumes, archiveVolumes: lib.archive, dirty, now: when })
        indexFile = written.indexFile
      }
    }
    const summary = {
      ok: true,
      cards,
      checked,
      kept,
      added: addedEdges.length,
      addedEdges,
      removedDangling,
      removedInvalid,
      skipped,
      changed,
      files: dirty.size ? [...dirty, indexFile] : [],
      indexFile,
    }
    patchDiag({
      at: when.getTime(),
      cards,
      checked,
      kept,
      added: addedEdges.length,
      removedDangling: removedDangling.length,
      removedInvalid: removedInvalid.length,
      skipped: skipped.length,
      changed: changed.length,
      ...(removedDangling.length || removedInvalid.length
        ? { lastDropped: [...removedDangling, ...removedInvalid].slice(0, 5) }
        : {}),
    })
    return summary
  })
}

/* ---------------- 写：手动重建索引 ---------------- */

/**
 * 重建 `index.md`（有效卡列表）。正常写操作会自动重建；这个给「索引和卡对不上」时手动跑。
 *
 * @param {{ dir?: string, now?: Date }} [opts]
 * @returns {Promise<{ file: string, effective: number, cards: string[] }>}
 */
export async function rebuildIndex({ dir = DEFAULT_MEMORY_DIR, now = new Date() } = {}) {
  const when = toDate(now)
  return withDirLock(resolve(dir), async () => {
    const lib = await loadLibrary(dir)
    const all = allCardsOf(lib)
    const indexFile = join(dir, INDEX_NAME)
    await writeFilesAtomic([{ file: indexFile, text: renderIndex(all, { now: when }) }])
    const effective = effectiveCards(all)
    return { file: indexFile, effective: effective.length, cards: effective.map((c) => c.id) }
  })
}

/* ---------------- 粗筛候选（只是线索，不替记忆管理agent做决定） ---------------- */

/** 归一化文本（小写、去空白），给相似度用。 */
function normForSim(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, '')
}

/** 字符二元组（中文按相邻两个字）。 */
function charBigrams(text) {
  const s = normForSim(text)
  const out = []
  for (let i = 0; i < s.length - 1; i += 1) out.push(s.slice(i, i + 2))
  return out
}

/** 多重集 Dice 系数（0–1）。 */
function diceSimilarity(aText, bText) {
  const a = charBigrams(aText)
  const b = charBigrams(bText)
  if (!a.length || !b.length) return 0
  const counts = new Map()
  for (const g of a) counts.set(g, (counts.get(g) ?? 0) + 1)
  let inter = 0
  for (const g of b) {
    const c = counts.get(g) ?? 0
    if (c > 0) { inter += 1; counts.set(g, c - 1) }
  }
  return (2 * inter) / (a.length + b.length)
}

const pct = (x) => `${Math.round(x * 100)}%`

/** 两张卡的关键词交集（小写比较），附带交集/并集与交集/较小集比例。 */
function keywordOverlap(a, b) {
  const al = [...new Set(a.keywords.map((k) => k.toLowerCase()))]
  const bl = [...new Set(b.keywords.map((k) => k.toLowerCase()))]
  const bSet = new Set(bl)
  const shared = al.filter((k) => bSet.has(k))
  const union = new Set([...al, ...bl])
  const smaller = Math.min(al.length, bl.length)
  return { shared, ratio: union.size ? shared.length / union.size : 0, minRatio: smaller ? shared.length / smaller : 0 }
}

/** 交集关键词按 a 卡的原始写法显示（最多 4 个）。 */
function sharedKeywordsText(card, sharedLower) {
  const set = new Set(sharedLower)
  const seen = new Set()
  const out = []
  for (const k of card.keywords) {
    const l = k.toLowerCase()
    if (set.has(l) && !seen.has(l)) { seen.add(l); out.push(k) }
  }
  return out.slice(0, 4)
}

/**
 * 两张有效卡之间的粗筛判断：重复 / 可合并 / 相关，给一个分和一句理由；都不是返回 null。
 * 只是线索：标题/概括/正文用字符二元组 Dice 相似度，关键词按交集数，另看共同关系目标。
 */
function classifyPair(a, b) {
  const titleSim = diceSimilarity(a.title, b.title)
  const summarySim = diceSimilarity(a.summary, b.summary)
  const bodySim = diceSimilarity(a.body, b.body)
  const kw = keywordOverlap(a, b)
  const linked = a.relations.some((r) => r.target === b.id) || b.relations.some((r) => r.target === a.id)

  // 1) 重复候选
  let best = { score: 0, reason: '' }
  const consider = (score, reason) => { if (score > best.score) best = { score, reason } }
  if (titleSim >= 0.7) consider(titleSim, `标题相似 ${pct(titleSim)}`)
  if (summarySim >= 0.65) consider(summarySim * 0.9, `概括相似 ${pct(summarySim)}`)
  if (bodySim >= 0.55) consider(bodySim * 0.85, `正文相似 ${pct(bodySim)}`)
  if (titleSim >= 0.4 && summarySim >= 0.5) consider((titleSim + summarySim) / 2, `标题和概括都像（${pct(titleSim)} / ${pct(summarySim)}）`)
  if (kw.shared.length >= 3 && kw.minRatio >= 0.8) {
    consider(0.7 + kw.minRatio * 0.1, `关键词大部分相同：${sharedKeywordsText(a, kw.shared).join('、')}`)
  }
  if (best.score > 0) return { kind: 'duplicate', ...best }

  // 2) 可合并候选
  if (kw.shared.length >= 2) return { kind: 'merge', score: 0.5 + Math.min(0.3, kw.shared.length * 0.05), reason: `共享 ${kw.shared.length} 个关键词：${sharedKeywordsText(a, kw.shared).join('、')}` }
  if (titleSim >= 0.4) return { kind: 'merge', score: 0.45 + titleSim * 0.2, reason: `标题有共同词（相似 ${pct(titleSim)}）` }
  if (summarySim >= 0.4) return { kind: 'merge', score: 0.4 + summarySim * 0.2, reason: `概括相近（${pct(summarySim)}）` }

  // 3) 相关候选（已经有直接关系的卡不用再提示「相关」）
  if (linked) return null
  if (kw.shared.length >= 1) return { kind: 'related', score: 0.3 + kw.shared.length * 0.05, reason: `共享关键词：${sharedKeywordsText(a, kw.shared).join('、')}` }
  const targetsA = new Set(a.relations.map((r) => r.target))
  const commonTargets = [...new Set(b.relations.map((r) => r.target))].filter((t) => targetsA.has(t))
  if (commonTargets.length) return { kind: 'related', score: 0.25, reason: `都指向 ${commonTargets.slice(0, 2).join('、')}` }
  return null
}

/** 给有效卡两两算候选，按类分组、每组取前 limit 条；`found` 是截断前的条数。 */
function buildCandidates(effective, { types, limit, ids }) {
  const allowed = new Set(types)
  const buckets = { duplicate: [], merge: [], related: [] }
  for (let i = 0; i < effective.length; i += 1) {
    for (let j = i + 1; j < effective.length; j += 1) {
      const a = effective[i]
      const b = effective[j]
      if (a.id === b.id) continue // 重复 ID 是机械校验的事，不拿同 ID 两张卡做候选
      if (ids && !ids.includes(a.id) && !ids.includes(b.id)) continue
      const hit = classifyPair(a, b)
      if (!hit || !allowed.has(hit.kind)) continue
      buckets[hit.kind].push({
        kind: hit.kind,
        a: { id: a.id, title: a.title },
        b: { id: b.id, title: b.title },
        reason: hit.reason,
        _score: hit.score,
      })
    }
  }
  const found = {}
  const out = {
    note: '粗筛线索（只有 ID+标题+一句为什么），只当线索用，不替记忆管理agent判断；查真假用 memory_cards_search / memory_card_get。候选不占看卡/改卡额度。',
    limit,
    found,
  }
  for (const kind of CANDIDATE_KINDS) {
    const list = buckets[kind].sort((x, y) => (y._score - x._score) || `${x.a.id}>${x.b.id}`.localeCompare(`${y.a.id}>${y.b.id}`))
    found[kind] = allowed.has(kind) ? list.length : 0
    out[kind] = allowed.has(kind) ? list.slice(0, limit).map(({ _score, ...rest }) => rest) : []
  }
  return out
}

/** 解析候选参数：关掉/类型/每组条数（1–20，默认 5）。 */
function candidateOptions({ includeCandidates, candidateTypes, candidateLimit }) {
  if (includeCandidates === false) return null
  let types = CANDIDATE_KINDS.slice()
  if (candidateTypes !== undefined && candidateTypes !== null && !(Array.isArray(candidateTypes) && candidateTypes.length === 0)) {
    const list = Array.isArray(candidateTypes) ? candidateTypes : [candidateTypes]
    types = []
    for (const t of list) {
      const v = oneLine(t)
      if (!CANDIDATE_KINDS.includes(v)) throw new Error(`候选类型不合法：${v || '(空)'}（只能 ${CANDIDATE_KINDS.join('／')}）`)
      if (!types.includes(v)) types.push(v)
    }
  }
  let limit = Math.trunc(Number(candidateLimit))
  if (!Number.isFinite(limit) || limit <= 0) limit = 5
  return { types, limit: Math.min(20, limit) }
}

/* ---------------- 体检（只读，只报告不改；机械校验 + 粗筛候选） ---------------- */

/**
 * 体检：对整个记忆库出报告，不改任何卡/图。分三块：
 *   1) 机械校验（issues/hints）+ 信号项（只读信号图）。
 *   2) 粗筛候选（candidates）：重复/可合并/相关三组，只有 ID+标题+一句为什么；每组有 limit、
 *      可用 candidateTypes 关掉某类或 includeCandidates=false 全关。候选只是线索，不替记忆管理agent判断。
 *   3) 信号项（2026-12-16 计划 §8）：悬空信号端点（图里的边/存疑挂着已不是有效卡的端点）算
 *      issue（`signal-dangling-endpoint`，该跑对账）；存疑对列提醒（`signal-suspect`，留到夜里验）。
 *      `report.signal` 给只读摘要 `{ available, edges, suspects, dangling, error }`；不读写图文件。
 *
 * 问题（issues）：
 *   duplicate-id、missing-field、invalid-status、invalid-source、invalid-importance、invalid-date、
 *   invalid-relation（关系写法/类型/目标 ID 非法）、relation-target-missing、
 *   relation-asymmetric、self-reference、stale-in-progress、orphan-card、
 *   index-mismatch（索引缺失 / 少卡 / 多卡 / 字段对不上 / 重复行）、signal-dangling-endpoint。
 * 提醒（hints）：relation-to-archived（关系指向留档旧卡）、signal-suspect（存疑对）。
 * 关系不对称只在有效卡的每条关系上查（留档卡的普通关系不看，只看「被取代」要配对）；
 * 孤立卡只查有效卡：没有任何「关系」，也没有别的卡指向它。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]
 * @param {Date} [opts.now]
 * @param {number} [opts.staleDays=14] - 「进行中」挂超过多少天算久
 * @param {string[]|null} [opts.ids] - 只报这些卡相关的条目（判定仍按全库算；索引缺失这类全局项照报；候选留一端在 ids 里）
 * @param {boolean} [opts.includeCandidates=true] - false = 不算/不返回粗筛候选
 * @param {string[]|null} [opts.candidateTypes] - 只要哪几类（duplicate／merge／related；空/不传=全要）
 * @param {number} [opts.candidateLimit=5] - 每类最多几条（1–20）
 * @returns {Promise<{ at: string, staleDays: number, ok: boolean, counts: object, issues: object[], hints: object[], candidates: object|null }>}
 */
export async function checkCards({
  dir = DEFAULT_MEMORY_DIR,
  now = new Date(),
  staleDays = DEFAULT_STALE_DAYS,
  ids = null,
  includeCandidates = true,
  candidateTypes = null,
  candidateLimit = 5,
} = {}) {
  const when = toDate(now)
  const days = Number(staleDays)
  if (!Number.isFinite(days) || days <= 0) throw new Error(`staleDays 要是正数：${String(staleDays)}`)
  const candOpts = candidateOptions({ includeCandidates, candidateTypes, candidateLimit })
  const all = await readAllCards({ dir })
  let indexText = null
  try { indexText = await readFile(join(dir, INDEX_NAME), 'utf8') } catch { indexText = null }
  // 信号项只读（计划 §8）：读图里的边/存疑，不写图；读失败也不影响体检其它项
  let signalPairs = null
  let signalError = ''
  try {
    const graph = createSignalGraph({ dir })
    signalPairs = await graph.pairs({ at: when.getTime() })
  } catch (err) {
    signalError = String(err?.message ?? err)
  }
  return buildCheckReport(all, {
    now: when,
    staleDays: days,
    ids: Array.isArray(ids) ? ids.map((x) => String(x).trim()).filter(Boolean) : null,
    indexText,
    candOpts,
    signalPairs,
    signalError,
  })
}

/** 体检报告本体（纯函数；checkCards 读盘后调它）。 */
function buildCheckReport(all, { now, staleDays, ids, indexText, candOpts, signalPairs = null, signalError = '' }) {
  const sup = supersededIds(all)
  const byId = new Map()
  for (const card of all) {
    if (!byId.has(card.id)) byId.set(card.id, [])
    byId.get(card.id).push(card)
  }
  const effective = all.filter((c) => c.volume === 'active' && !sup.has(c.id))
  const effectiveIds = new Set(effective.map((c) => c.id))
  const nowMs = now.getTime()
  const scoped = (id) => !ids || ids.includes(id)
  const issues = []
  const hints = []
  const issue = (kind, id, message, extra = {}) => {
    if (!scoped(id)) return
    issues.push({ kind, id, message, ...extra })
  }
  const hint = (kind, id, message, extra = {}) => {
    if (!scoped(id)) return
    hints.push({ kind, id, message, ...extra })
  }

  // 0) 索引一致性（机械比对 index.md 和当前有效卡）
  if (indexText === null) {
    issues.push({ kind: 'index-mismatch', id: INDEX_NAME, reason: 'missing', message: '索引文件不存在：index.md（应由工具自动生成；跑一次写操作或 rebuildIndex）' })
  } else {
    const rows = parseIndexText(indexText)
    const rowsById = new Map()
    for (const row of rows) {
      if (!rowsById.has(row.id)) rowsById.set(row.id, [])
      rowsById.get(row.id).push(row)
    }
    for (const [id, list] of rowsById) {
      if (list.length > 1) {
        issue('index-mismatch', id, `索引里重复出现 ${list.length} 行：${id}`, { reason: 'duplicate' })
      }
    }
    for (const card of effective) {
      const rowsForCard = rowsById.get(card.id) ?? []
      if (!rowsForCard.length) {
        issue('index-mismatch', card.id, `索引里没有这张有效卡：${card.id}`, { reason: 'card-missing' })
        continue
      }
      const row = rowsForCard[0]
      const want = expectedIndexRow(card)
      const badFields = ['title', 'status', 'author', 'date'].filter((k) => row[k] !== want[k])
      if (badFields.length) {
        const labels = { title: '标题', status: '状态', author: '作者', date: '日期' }
        issue('index-mismatch', card.id, `索引和卡对不上（${badFields.map((k) => labels[k]).join('、')}）：${card.id}`, {
          reason: 'field',
          fields: badFields,
          expected: want,
          actual: row,
        })
      }
    }
    for (const row of rows) {
      if (!effectiveIds.has(row.id)) {
        issue('index-mismatch', row.id, `索引里有这张卡，但它不是有效卡（归档/被取代/不存在）：${row.id}`, { reason: 'stale' })
      }
    }
  }

  // 1) 重复 ID（活跃 + 归档一起算）
  for (const [id, list] of byId) {
    if (list.length > 1) {
      issue('duplicate-id', id, `ID 重复 ${list.length} 次：${id}（出现在 ${list.map((c) => (c.volume === 'archive' ? '归档卷' : '活跃卷')).join('、')}）`, {
        count: list.length,
        where: list.map((c) => ({ volume: c.volume, file: c.file })),
      })
    }
  }

  for (const card of all) {
    // 2) 缺字段（必填；标题也为空算缺）
    if (!card.title) issue('missing-field', card.id, '缺标题', { field: '标题' })
    for (const field of REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(card.fields, field) || card.fields[field] === '') {
        issue('missing-field', card.id, `缺字段「${field}」`, { field })
      }
    }
    // 状态 / 来源 / 重要度
    if (Object.prototype.hasOwnProperty.call(card.fields, '状态') && !STATUSES.includes(card.status)) {
      issue('invalid-status', card.id, `状态不合法：${card.status || '(空)'}（只能 ${STATUSES.join('／')}）`, { value: card.status })
    }
    if (card.source && !SOURCES.includes(card.source)) {
      issue('invalid-source', card.id, `来源不合法：${card.source}（只能 ${SOURCES.join('／')}）`, { value: card.source })
    }
    if (Object.prototype.hasOwnProperty.call(card.fields, '重要度')) {
      const n = card.importance
      if (!(Number.isInteger(n) && n >= 1 && n <= 5)) {
        issue('invalid-importance', card.id, `重要度不合法：${card.fields['重要度']}（只能 1–5）`, { value: card.fields['重要度'] })
      }
    }
    // 3) 日期格式
    if (Object.prototype.hasOwnProperty.call(card.fields, '日期') && !card.dateRange.valid) {
      issue('invalid-date', card.id, `日期格式不对：${card.date || '(空)'}（${card.dateRange.error}）`, { value: card.date })
    }
    // 4) 关系写法（语法/类型/目标 ID 格式）
    for (const bad of card.relationErrors) {
      issue('invalid-relation', card.id, `关系写法不对：${bad.raw}（${bad.reason}）`, { raw: bad.raw, reason: bad.reason })
    }
    // 5) 自引（关系）
    for (const r of card.relations) {
      if (r.target === card.id) issue('self-reference', card.id, `关系指向自己：${r.type} → ${card.id}`, { type: r.type })
    }
    // 6) 关系目标 / 不对称 / 指向留档
    const fromEffective = card.volume === 'active' && !sup.has(card.id)
    for (const r of card.relations) {
      if (r.target === card.id) continue
      const targets = byId.get(r.target) ?? []
      if (!targets.length) {
        issue('relation-target-missing', card.id, `关系目标不存在：${r.type} → ${r.target}`, { type: r.type, target: r.target })
        continue
      }
      if (targets.every((t) => t.volume === 'archive' || sup.has(t.id))) {
        hint('relation-to-archived', card.id, `关系指向留档旧卡：${r.type} → ${r.target}`, { type: r.type, target: r.target, field: '关系' })
      }
      // 不对称：有效卡的每条关系都查；留档卡只查「被取代」（配对的那条）
      if (!fromEffective && r.type !== '被取代') continue
      const counterpart = RELATION_COUNTERPART[r.type]
      const hasReverse = targets.some((t) => t.relations.some((x) => x.type === counterpart && x.target === card.id))
      if (!hasReverse) {
        issue('relation-asymmetric', card.id, `关系不对称：${card.id} ${r.type} → ${r.target}，但 ${r.target} 没有 ${counterpart} → ${card.id}`, {
          type: r.type,
          target: r.target,
          expected: counterpart,
        })
      }
    }
    // 7) 久挂进行中（只算有效卡；按日期 start 算，阈值可传）
    if (fromEffective && card.status === '进行中') {
      const startMs = dateTimeMs(card.dateRange.start)
      if (startMs !== null && nowMs - startMs > staleDays * 86400000) {
        const ageDays = Math.floor((nowMs - startMs) / 86400000)
        issue('stale-in-progress', card.id, `进行中挂了 ${ageDays} 天（阈值 ${staleDays} 天）：${card.dateRange.start} 至今`, { days: ageDays, threshold: staleDays })
      }
    }
  }

  // 8) 孤立卡：有效卡，没有任何关系、也没有别的卡指向它
  for (const card of effective) {
    if (card.relations.length > 0) continue
    const hasIn = all.some((c) => c.id !== card.id && c.relations.some((r) => r.target === card.id))
    if (!hasIn) {
      issue('orphan-card', card.id, '孤立卡：没有「关系」，也没有别的卡指向它', {})
    }
  }

  // 10) 信号项（只读图）：悬空信号端点（边/存疑挂着非有效卡 → 该跑对账）与存疑对（留到夜里验）
  const signal = { available: Array.isArray(signalPairs), edges: 0, suspects: 0, dangling: 0, error: signalError }
  const inScope = (pair) => !ids || ids.includes(pair.a) || ids.includes(pair.b)
  for (const pair of Array.isArray(signalPairs) ? signalPairs : []) {
    if (!pair || typeof pair.a !== 'string' || typeof pair.b !== 'string') continue
    const hasEvents = Array.isArray(pair.events) && pair.events.length > 0
    const suspect = pair.suspect && typeof pair.suspect === 'object' ? pair.suspect : null
    if (hasEvents) signal.edges += 1
    if (suspect) signal.suspects += 1
    const missing = [pair.a, pair.b].filter((id) => !effectiveIds.has(id))
    if ((hasEvents || suspect) && missing.length) {
      signal.dangling += 1
      if (inScope(pair)) {
        issues.push({
          kind: 'signal-dangling-endpoint',
          id: missing[0],
          message: `信号图里的对 ${pair.a} ↔ ${pair.b} 有端点不是有效卡：${missing.join('、')}（应跑对账；正边真相源是卡上的「关系」）`,
          a: pair.a, b: pair.b, missing, entry: hasEvents ? 'edge' : 'suspect',
        })
      }
    }
    if (suspect && inScope(pair)) {
      hints.push({
        kind: 'signal-suspect',
        id: pair.a,
        message: `存疑对 ${pair.a} ↔ ${pair.b}：${suspect.reason || '（没写理由）'}（不改信号，留到夜里验）`,
        a: pair.a, b: pair.b, reason: suspect.reason ?? '',
      })
    }
  }

  const candidates = candOpts ? buildCandidates(effective, { types: candOpts.types, limit: candOpts.limit, ids }) : null

  return {
    at: localStamp(now),
    staleDays,
    ok: issues.length === 0,
    counts: {
      active: all.filter((c) => c.volume === 'active').length,
      archive: all.filter((c) => c.volume === 'archive').length,
      effective: effectiveIds.size,
      supersededInActive: all.filter((c) => c.volume === 'active' && sup.has(c.id)).length,
      issues: issues.length,
      hints: hints.length,
    },
    issues,
    hints,
    signal,
    candidates,
  }
}

/* ---------------- 新卡 ID ---------------- */

/**
 * 分配新卡 ID：`<prefix>-YYYYMMDD-HHMM`，同分钟撞号补 a/b/c…（第 27 个起 aa）。
 *
 * @param {Date} [now]
 * @param {Set<string>|string[]} [taken] - 库里已经用掉的 ID
 * @param {'C'|'Q'} [prefix='Q']
 * @returns {string}
 */
export function nextCardId(now = new Date(), taken = new Set(), prefix = 'Q') {
  const p = String(prefix ?? 'Q')
  if (p !== 'C' && p !== 'Q') throw new Error(`前缀只能是 C 或 Q：${p}`)
  const d = toDate(now)
  const base = `${p}-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`
  const used = taken instanceof Set ? taken : new Set(taken ?? [])
  if (!used.has(base)) return base
  for (let i = 1; ; i += 1) {
    const candidate = `${base}${letterSuffix(i)}`
    if (!used.has(candidate)) return candidate
  }
}
