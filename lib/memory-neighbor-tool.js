/**
 * 主agent的邻居读卡工具（`lib/memory-neighbor-tool.js`，2026-12-16）。
 *
 * 计划：`docs/03-计划/记忆信号.md` §4「主agent邻居工具」＋ §8。交接已定 33/50。
 *
 * 她要沿关系边想起老卡：召回给全文时，关系项带目标标题和 ID；拿不准时可以再读一张邻居卡的全文。
 *   · 工具名 `memory_card_neighbors`，只读：参数 `{ from, to }`（不给路径，目录写死）；
 *   · **校验** `to` 是 `from` 的关系邻居：两张都是有效卡（活跃卷、没被取代），且卡上「关系」字段
 *     任一侧指到对方（正边真相源仍是卡里的 `关系`；图是无向对，所以单向旧数据也认）；
 *   · 返回 `to` 的**全文**，格式与召回完全一致（`lib/recall-cards.js` 的 `formatCardFull`：
 *     日期、标题、状态、卡片 ID、正文、关系；关系带目标标题和 ID）；
 *   · **每轮最多 5 次**（`NEIGHBOR_MAX_PER_TURN`，暂定）：按「用户消息轮」计数——用
 *     `exec.agent.session.ownEvents()` 里最后一条用户消息的 `seq/time` 当轮次键，换了一条用户消息
 *     就重新给 5 次；同一轮第 6 次直接拒绝。计数在工具内部（宿主只需正常挂工具、`execute` 会收到
 *     `exec.agent`）；每次调用都计数（含没找到/不是邻居的失败调用）。
 *   · **不写盘**：只读卡卷与内存里的计数；`diag.memoryNeighbor` 记最近一次调用（排障用）。
 *   · 不按时间过滤（时间是召回的口径；邻居是沿她手上那张卡的关系边读到的）。
 *
 * `readNeighborCard()` 是纯读函数，导出给夜间旧边复核共用（记忆管理agent那边「用与主agent同一套沿边读卡」）。
 */

import { DEFAULT_CARDS_DIR } from './memory-admin.js'
import { createCardReader, formatCardFull } from './recall-cards.js'

/** 每轮（用户消息轮）最多看几张邻居卡。 */
export const NEIGHBOR_MAX_PER_TURN = 5

/** 卡 ID：`C-/Q-YYYYMMDD-HHMM` + 小写字母后缀（同分钟撞号）。 */
const CARD_ID = /^[CQ]-\d{8}-\d{4}[a-z]*$/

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

/** 一条会话事件里的文本（两种事件形状都认：`data.message.content` / `data.content`）。 */
const eventText = (event) => {
  const blocks = event?.data?.message?.content ?? event?.data?.content ?? event?.content ?? []
  return (Array.isArray(blocks) ? blocks : [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/**
 * 轮次键：最后一条「用户消息」的 `seq/time`（换一条用户消息＝新一轮）。
 *
 * 跳过不是他说的：`runtime-context`、`compact-checkpoint` 等非 `user` 来源，以及整条是插件注记
 * （`[pet.*]` / `[touch]` / `[记忆]`）的消息。没有会话对象（理论上不会有，`exec.agent` 可用）时用
 * 固定键 `no-session`：宁可整轮只剩 5 次，也不放成无限。
 */
const turnKeyOf = (session) => {
  const events = typeof session?.ownEvents === 'function' ? session.ownEvents() : null
  if (!Array.isArray(events)) return 'no-session'
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'user/message') continue
    const kind = event?.data?.source?.kind ?? event?.data?.message?.source?.kind
    if (kind && kind !== 'user') continue
    const text = eventText(event).trim()
    if (text && (text.startsWith('[pet.') || text.startsWith('[touch]') || text.startsWith('[记忆]'))) continue
    const seq = Number.isFinite(Number(event.seq)) ? `s${Number(event.seq)}` : ''
    return `${seq}@${event.time ?? ''}`
  }
  return 'no-user-message'
}

/**
 * 读一张邻居卡的全文（纯读、不写盘、不计数）。
 *
 * 校验：`from`、`to` 都要是有效卡（活跃卷、没被取代）；`to` 必须是 `from` 的关系邻居——
 * 卡上「关系」里 `from → to` 或 `to → from` 任一侧指到对方都算（图是无向对）。
 * 归档/被取代的卡不算有效卡（读不到邻居；它们本来也不该在有效图的节点里）。
 *
 * @param {object} input
 * @param {string} [input.dir] - 记忆库目录（默认记忆管理agent工作区）
 * @param {string} input.from - 手上那张卡的 ID
 * @param {string} input.to - 要读的邻居卡 ID
 * @param {{ load: Function }} [input.reader] - 复用 `createCardReader({dir})`（邻居工具里传同一个，避免每次新建）
 * @returns {Promise<{ ok: true, from: string, to: string, relation: string, card: object, message: string }
 *   | { ok: false, code: string, message: string }>}
 */
export async function readNeighborCard({ dir = DEFAULT_CARDS_DIR, from, to, reader = null } = {}) {
  const fromId = String(from ?? '').trim()
  const toId = String(to ?? '').trim()
  if (!CARD_ID.test(fromId) || !CARD_ID.test(toId)) {
    return fail('bad-args', `from 和 to 都要写卡 ID（例如 C-20261214-1319），收到 from=${fromId || '(空)'}、to=${toId || '(空)'}`)
  }
  if (fromId === toId) return fail('bad-args', 'from 和 to 不能是同一张卡：邻居得是另一张卡')
  let lib
  try {
    lib = await (reader ?? createCardReader({ dir })).load()
  } catch (err) {
    return fail('read-error', `读记忆库失败：${err?.message ?? err}`)
  }
  if (!lib) return fail('no-library', '读不到记忆库（卡目录不存在或读不了）')
  const fromCard = lib.cards.find((c) => c.id === fromId)
  if (!fromCard) return fail('not-found', `没有这张有效卡（from）：${fromId}。可能已归档/被取代，或 ID 写错。`)
  const toCard = lib.cards.find((c) => c.id === toId)
  if (!toCard) return fail('not-found', `没有这张有效卡（to）：${toId}。可能已归档/被取代，或 ID 写错。`)
  const fromSide = (fromCard.relations ?? []).filter((r) => r.target === toId)
  const toSide = (toCard.relations ?? []).filter((r) => r.target === fromId)
  if (!fromSide.length && !toSide.length) {
    return fail('not-neighbor', `${toId} 不是 ${fromId} 的关系邻居：${fromId} 的「关系」里没有指向它，${toId} 的「关系」里也没有指回 ${fromId}。只能沿关系边读邻居。`)
  }
  const relation = (fromSide[0] ?? toSide[0])?.type ?? ''
  const message = formatCardFull(toCard, { titleOf: lib.titleById })
  return { ok: true, from: fromId, to: toId, relation, card: toCard, message }
}

/**
 * 造邻居读卡工具定义（挂到主agent的 agent 作用域；根用 `surface.addTools(def)` 挂）。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir] - 记忆库目录（默认记忆管理agent工作区；工具参数里不接受路径）
 * @param {object} [opts.graph] - `lib/memory-signal.js` 的图对象；接收备用（邻居资格以卡上 `关系` 为准，
 *   不依赖图文件是否已 seed，免得图没就绪时邻居工具全拒）
 * @param {number} [opts.maxPerTurn] - 每个用户消息轮最多看几张（默认 5）
 * @param {() => number} [opts.now] - 现在（记 diag 用；测试可钉死）
 * @param {object} [opts.diag] - 排障对象（`diag.memoryNeighbor` 记最近一次调用：轮次、次数、结果、关系）
 * @param {{ load: Function }} [opts.reader] - 复用卡库读取器（默认自己建一个）
 * @returns {object} DSH 工具定义（name / description / parameters / output / execute）
 */
export function createMemoryNeighborTool({
  dir = DEFAULT_CARDS_DIR,
  graph = null,
  maxPerTurn = NEIGHBOR_MAX_PER_TURN,
  now = () => Date.now(),
  diag = null,
  reader = null,
} = {}) {
  const cap = Number.isFinite(Number(maxPerTurn)) && Number(maxPerTurn) > 0
    ? Math.trunc(Number(maxPerTurn))
    : NEIGHBOR_MAX_PER_TURN
  const libReader = reader ?? createCardReader({ dir })
  let turnKey = null
  let used = 0
  const record = (args, key, result) => {
    if (!diag || typeof diag !== 'object') return
    diag.memoryNeighbor = {
      at: now(),
      turn: key,
      used,
      maxPerTurn: cap,
      from: String(args?.from ?? ''),
      to: String(args?.to ?? ''),
      ok: Boolean(result?.ok),
      code: result?.code ?? '',
      relation: result?.relation ?? '',
      signalReady: Boolean(graph),
    }
  }

  return {
    name: 'memory_card_neighbors',
    description: '沿关系边看一张邻居卡的全文（只读）：给 from（你召回里看到的一张卡 ID）和 to（from 的「关系」里指到的邻居卡 ID）；'
      + '校验 to 确实是 from 的关系邻居后，返回 to 的全文（和召回同一格式：日期、标题、状态、正文、关系）。'
      + '每轮最多看 5 张邻居卡，第 6 次会被拒绝；不写盘。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '你手上那张卡的 ID（召回里每条开头的卡 ID，例如 C-20261214-1319 / Q-20261215-0038）。' },
        to: { type: 'string', description: '想看的邻居卡 ID：必须是 from 的关系邻居（两张卡的「关系」里有一侧指到对方）。' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}, exec = null) {
      try {
        const key = turnKeyOf(exec?.agent?.session ?? exec?.session)
        if (key !== turnKey) { turnKey = key; used = 0 }
        if (used >= cap) {
          const refused = fail('quota', `这一轮已经看满 ${cap} 张邻居卡了（每轮最多 ${cap} 次），这次不算；等下一轮再问。`)
          record(args, key, refused)
          return refused
        }
        used += 1
        const result = await readNeighborCard({ dir, from: args?.from, to: args?.to, reader: libReader })
        record(args, key, result)
        return result
      } catch (err) {
        return fail('error', `没读到邻居卡：${err?.message ?? err}`)
      }
    },
  }
}
