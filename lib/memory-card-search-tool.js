/**
 * 主agent的直接搜卡工具（`lib/memory-card-search-tool.js`，2026-12-27）。
 *
 * 交接已定 29：主agent原来只有 `memory_card_neighbors`（沿关系边读邻居），不能按编号或名字找卡。
 * 新写只读工具 `memory_card_search`，参数 `query` + `id` 二选一：
 *   · `query`：按标题/关键词/概括/正文子串搜（`lib/memory-cards.js` 的 `searchCards({ dir, text })`），
 *     只搜有效卡（活跃卷、没被取代），返回摘要 + 命中片段，日期新的在前，最多 `SEARCH_LIMIT` 条；
 *   · `id`：打开一张卡的全文（`getCard`）；留档/被取代的卡会标出取代它的有效卡；
 *   · 目录固定记忆管理agent工作区（工具参数不接受路径）；只读、不写盘，不扩 `memory_card_neighbors`；
 *   · `diag.memorySearch` 记最近一次调用（排障用）。
 */

import { DEFAULT_CARDS_DIR } from './memory-admin.js'
import { getCard, searchCards } from './memory-cards.js'
import { dateLabel } from './memory-card-tools.js'

/** `query` 一次最多给几条摘要。 */
export const SEARCH_LIMIT = 10

/** 工具返回的文本块（ContentBlock 的最小形状）。 */
const textBlock = (text) => ({ type: 'text', text })

/** 统一的输出定义：优先把 `message` 渲染成正文，给模型看的是人话。 */
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [
    textBlock(typeof value === 'string' ? value : String(value?.message ?? JSON.stringify(value, null, 2))),
  ],
}

const fail = (code, message) => ({ ok: false, code, message })
const trim = (value) => String(value ?? '').trim()

/** query 命中的一行摘要 + 命中片段（同记忆管理agent memory_cards_search 的写法）。 */
const queryMessage = (result) => {
  const lines = [`搜到 ${result.total} 张（显示 ${result.shown} 张；只搜有效卡，留档/被取代的卡不在内）`]
  for (const hit of result.hits) {
    lines.push(`- ${hit.id}｜${hit.title || '（无标题）'}｜${hit.status || '—'}｜${hit.author || '—'}｜${hit.date || '—'}｜${hit.keywords?.join('、') || '—'}`)
    for (const m of hit.matches ?? []) lines.push(`    ↳ ${m.field}：${m.snippet}`)
  }
  if (!result.hits.length) lines.push('（没有符合条件的卡；换个词试试，或者用 id 直接打开你知道编号的那张）')
  return lines.join('\n')
}

/** id 打开的全文（同记忆管理agent memory_card_get 的字段口径，另标留档/取代关系）。 */
const idMessage = (found) => {
  const { card, effective, superseded, replacement } = found
  const lines = [`${card.id}｜${card.title || '（无标题）'}`]
  if (effective) lines.push('状态：有效卡')
  else if (card.volume === 'archive') lines.push(`状态：留档卡（在归档卷里，只读）${replacement ? `；取代它的有效卡：${replacement.id}` : ''}`)
  else lines.push(`状态：留档卡（已被取代，只读）${replacement ? `；取代它的有效卡：${replacement.id}` : ''}`)
  lines.push(`日期：${dateLabel(card)}`)
  lines.push(`状态字段：${card.status || '—'}｜重要度：${card.importance || '—'}｜来源：${card.source || '—'}｜作者：${card.author || '—'}`)
  lines.push(`情绪：${card.emotion || '—'}｜表情：${card.face || '—'}`)
  lines.push(`关键词：${card.fields['关键词'] || '—'}`)
  lines.push(`关系：${card.relations?.length ? card.relations.map((r) => `${r.type} → ${r.target}`).join('；') : '—'}`)
  if (card.relationErrors?.length) lines.push(`关系里解析不了的条目：${card.relationErrors.map((e) => `${e.raw}（${e.reason}）`).join('；')}`)
  lines.push(`概括：${card.summary || '—'}`)
  lines.push(`正文：${card.body || '—'}`)
  return lines.join('\n')
}

/**
 * 造直接搜卡工具定义（挂到主agent的 agent 作用域；根用 `surface.addTools(def)` 挂）。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir] - 记忆库目录（默认记忆管理agent工作区；工具参数里不接受路径）
 * @param {number} [opts.limit] - `query` 最多显示几条（默认 10，夹到 1–100）
 * @param {() => number} [opts.now] - 现在（记 diag 用；测试可钉死）
 * @param {object} [opts.diag] - 排障对象（`diag.memorySearch` 记最近一次调用）
 * @returns {object} DSH 工具定义（name / description / parameters / output / execute）
 */
export function createMemoryCardSearchTool({
  dir = DEFAULT_CARDS_DIR,
  limit = SEARCH_LIMIT,
  now = () => Date.now(),
  diag = null,
} = {}) {
  const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || SEARCH_LIMIT))
  const record = (args, result) => {
    if (!diag || typeof diag !== 'object') return
    diag.memorySearch = {
      at: now(),
      query: trim(args?.query),
      id: trim(args?.id),
      ok: Boolean(result?.ok),
      code: result?.code ?? '',
      total: result?.total ?? null,
      shown: result?.shown ?? null,
    }
  }

  return {
    name: 'memory_card_search',
    description: '直接搜记忆卡（只读）：给 query 按标题/关键词/概括/正文子串搜，返回摘要（卡 ID/标题/状态/作者/日期/关键词）+ 命中片段，'
      + '日期新的在前，一次最多 10 条，只在有效卡里搜；给 id（例如 C-20261214-1319）打开那一张卡全文。'
      + 'query 和 id 二选一，不能都填或都不填。想沿关系边看邻居用 memory_card_neighbors。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜什么：标题、关键词、概括、正文里包含这个词的卡（子串匹配，不分大小写）。' },
        id: { type: 'string', description: '要打开全文的卡 ID（例如 C-20261214-1319 / Q-20261215-0038）；留档卡会标出取代它的有效卡。' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args = {}, _exec = null) {
      const query = trim(args?.query)
      const id = trim(args?.id)
      if (query && id) {
        const refused = fail('bad-args', 'query 和 id 只能给一个：搜卡用 query，打开某张卡用 id。')
        record(args, refused)
        return refused
      }
      if (!query && !id) {
        const refused = fail('bad-args', '给 query（搜卡）或 id（打开一张卡全文），二选一。')
        record(args, refused)
        return refused
      }
      try {
        if (id) {
          const found = await getCard({ dir, id })
          if (!found) {
            const miss = fail('not-found', `没有这张卡：${id}。可能已归档/被取代，或 ID 写错。`)
            record(args, miss)
            return miss
          }
          const result = {
            ok: true,
            mode: 'id',
            id: found.card.id,
            title: found.card.title,
            effective: found.effective,
            superseded: found.superseded,
            replacement: found.replacement ? found.replacement.id : null,
            card: found.card,
            message: idMessage(found),
          }
          record(args, result)
          return result
        }
        const sr = await searchCards({ dir, text: query, limit: lim })
        const result = {
          ok: true,
          mode: 'query',
          total: sr.total,
          shown: sr.shown,
          limit: sr.limit,
          hits: sr.hits,
          message: queryMessage(sr),
        }
        record(args, result)
        return result
      } catch (err) {
        const bad = fail('read-error', `搜卡失败：${err?.message ?? err}`)
        record(args, bad)
        return bad
      }
    },
  }
}
