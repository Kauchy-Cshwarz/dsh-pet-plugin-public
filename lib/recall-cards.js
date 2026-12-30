/**
 * 记忆卡召回（`lib/recall-cards.js`）。
 *
 * 口径来自交接正文已定 6/7/8/15/16，2026-12-16 按已定 33/50 改统一召回（计划 `docs/03-计划/记忆信号.md` §4）：
 *   · 查询：当前消息 ≥50 字就用它；不足 50 字把前面几条用户消息往上补满 50 字（`buildWindow`）。
 *     2026-12-16 修：pre-step 的 `decision.messages` 只有本步 claimed 的用户消息，先前消息要从
 *     `session.deriveMessages()`（会话 surface）取（`historyFromSession`）；只用 用户 的用户消息正文，
 *     跳过 assistant 的 reasoning/正文、tool 结果、runtime-context / time-context / compact-checkpoint /
 *     schedule 等非 user 来源，以及 `[touch]` / `[pet.*]` / `[记忆]` / `[wake]` 注入块和旧格式召回块。
 *     当前消息是 `[wake]` 或别的注入块时，不用它当查询，改用前面的用户消息窗口（没有就跳过这轮召回）。
 *     2026-12-16 21:3x 加消息新旧降权（用户 回「可以」；方案原句：「窗口仍拼 50 字，当前这句权重 1.0，
 *     上一句 0.6，再上一句 0.36……；短句仍能用上下文，新话题词压得住旧词」）：查询词权重按来源消息距
 *     当前第 k 句乘 `0.6^k`（当前句 1.0、上一句 0.6、再上一句 0.36……）；同一个词（bigram/unigram）跨
 *     消息出现取权重最大的一次（最近的），不累加；`query.slice(-50)` 截掉的最老部分自然丢弃。
 *     `buildWindow` 多返回 `parts`（参与最终查询的每条消息的保留文本 + 权重），`scoreDocs(..., { parts })`
 *     按词把权重乘到该项得分上；不传 `parts`（`pushCandidates`）、无历史、当前消息 ≥50 字时权重全 1。
 *   · 时间过滤：只召回**发生时间不晚于现在**的卡（`dateStart <= at`；范围/至今取开始时间）。
 *   · BM25：文档 = **标题 + 关键词 + 正文**；单字权重 0.35；只留 ≥ 第一名 × 0.45 的卡；
 *     第一名低于 1.0 整轮不注入（已定 8；`pushCandidates` 也沿用这道门槛，根 2026-12-16 确认）。
 *     2026-12-16（用户「2可以先对过于频繁的词做降权之类的处理」）加三道降权（口径都在 `scoreDocs`）：
 *     1) 查询去重：同一个词（bigram/unigram）在查询里出现多次只算一次（「哈哈哈哈哈」不按 5 个「哈」放大）；
 *     2) 卡库高频词降权：df ≥ 6 且 df/N > 25% 的词，乘 `1 / (1 + 2 × (df/N − 25%))`（小卡库、稀有词系数 1）；
 *     3) 孤字降权：一个单字/单 token 没落在该卡任何命中的 bigram 里时，只按 0.3 倍计分
 *        （例：只沾「爆」、没有「爆炸」命中，不再单独顶过 1.0）。
 *     消息新旧降权与这三道相乘：`weighted score = bm25 项分 × 消息权重 × 高频词系数 × ...`；
 *     MIN_TOP / REL / 配额 / 邻居 / 略缩 / 窗口组成都没动。
 *   · 张数：基准 3 张，用户消息每多 50 字 +1，封顶 6；多出来的只给「略缩版」
 *     （日期＋标题＋关系，最多 3 条、总数硬封顶 6——规格不变）。
 *   · 沿边补邻居：BM25 种子不足配额（3–6 张）时，空位沿**正边**按 clamp 信号补邻居；邻居只填空位、
 *     不突破配额。信号 API 来自 `lib/memory-signal.js`（host 把 `createSignalGraph()` 的图对象传进
 *     `createRecall({ signal })`，本文件不直接 import 它，免得图没落地时召回起不来）：
 *     `await signal.neighbors(id, { at }) → [{ id, raw, strength }]`（只含正边，strength 已 clamp，
 *     按 strength 降序、同分 id 升序）。多个种子的邻居合并后按 strength 稳定排序（同分保持发现顺序：
 *     种子按 BM25 名次，种子内按信号接口的 id 升序）。
 *   · 输出全文：日期、标题、状态、正文、关系（关系带目标标题与 ID，目标标题从有效卡/归档卡里查）；
 *     去掉 概括/作者/来源/重要度/情绪/表情/关键词。注入文本以 `[记忆]` 开头（`lib/core/memory.js`
 *     的 `petInjected` 会跳过它）；略缩版仍只给标题＋关系。
 *   · 召回去重（2026-12-17 已定 54 / 下一步 11）：一张卡的**全文**（`formatCardFull` 的整段渲染）
 *     如果在当前上下文里已经出现过，再被召回时只给 时间、标题、情绪、邻接关系（不含正文，也不带
 *     状态/ID/关键词/重要度/概括/来源/表情等）。「当前上下文」= 主agent会话当前的 surface 消息
 *     （`session.deriveMessages()`）；压缩把旧消息逐出后自然恢复全文。只认记忆注入消息
 *     （`[记忆]` 开头或 `source.kind === 'pet'`）里出现过的全文，用户正文/assistant/工具结果不算；
 *     缺 `session` 当作什么都没出现过。只在 `recall` 里做，`pushCandidates` 不做去重。
 *   · 末尾提示（2026-12-16；12-21 15:12 改成要求用满 5 个，12-22 用户「把注入改回最多5次」）：
 *     本轮渲染出的卡（全文或略缩版）里至少一张有非空 `关系` 时，注入文本最后加一行 `NEIGHBOR_HINT`，
 *     要求她尽可能调 `memory_card_neighbors` 沿关系看邻居卡（相关的找那些卡、没有就随便挑、每轮最多 5 次）；
 *     无关系卡/未召回不加。
 *   · `pushCandidates({ text, at, limit:20 })`：给记忆管理agent的推送候选（计划 §3.1）。查询＝新卡全文；
 *     不设 6 张上限、BM25 ≥ 第一名×0.45、封顶 20、时间过滤照旧、排除自身/留档/被取代；不补沿边。
 *     查询同词去重 + 高频词/孤字降权与召回同一套（`scoreDocs(..., { dedupe: true })`，2026-12-16）；
 *     新卡全文不是消息窗口，没有历史消息，消息权重全 1（不传 `parts`），评分与 4581e77 一致。
 *
 * 卡从 `cards-YYYY-MM.md`（`lib/memory-admin.js` 落盘的那种 v3 格式）里读，按文件 mtime 缓存。
 * 只读活跃卷当卡源（`archive/` 归档卷不当卡源；只读归档卷来给关系目标补标题）；
 * 记忆管理agent新卡型（`Q-` 编号、作者/来源记忆管理agent、日期范围、带类型关系）照旧认；被取代的卡不进召回/略缩版/推送候选。
 * 关系/日期/被取代的口径与 `lib/memory-admin.js` 共用同一套解析。
 *
 * 2026-12-12 起顺手记「唤起元数据」（交接未定 19）：每张被注入的卡在独立索引
 * `recall-index.json` 里累加 `recallCount`、更新 `lastRecalledAt`——**不改卡文件、不参与排序**。
 * 等卡库到几百张、跨一个月，再拿这套数据测时间/次数排序要不要上。
 */

import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_CARDS_DIR, parseCardDate, parseRelations, supersededIds } from './memory-admin.js'

/* ---- 口径常数（改这里就是改行为，别散在代码里） ---- */
export const WINDOW_CHARS = 50
/**
 * 消息新旧降权的底数（2026-12-16 21:3x，用户 回「可以」）：距当前第 k 句的查询词权重 = 0.6^k。
 * 当前句 1.0、上一句 0.6、再上一句 0.36……；同一词跨消息出现取最大权重（最近的），不累加。
 */
export const MESSAGE_WEIGHT_DECAY = 0.6
export const BASE_K = 3
export const MAX_K = 6
export const SHORT_EXTRA = 3
/** 往会话 surface 回看先前用户消息的上限：50 字窗口够用（1 字一句也能凑满 50 字），别整份历史都扫。 */
const HISTORY_MAX_MESSAGES = 50
const HISTORY_MAX_CHARS = 100
const W_UNI = 0.35
const REL = 0.45
const MIN_TOP = 1.0
/**
 * 孤字降权（2026-12-16）：一个 unigram 没落在该卡任何命中的 bigram 里时，只按这个系数计分。
 * 单字单独命中（「爆」「嗯」「正」「猜」）就算 idf 高，也不该独自顶过 1.0。
 */
const W_UNI_LONE = 0.3
/**
 * 卡库高频词降权（2026-12-16）：词至少出现在 DF_COMMON_MIN 张卡里、且占比超过 DF_COMMON_FLOOR
 * 才开始压，系数 = 1 / (1 + DF_COMMON_K × (df/N − DF_COMMON_FLOOR))。
 * 两个门槛一起用：「大量卡里都出现」既看绝对张数（小卡库不误伤），也看占比；稀有词/中期词系数仍是 1。
 */
const DF_COMMON_MIN = 6
const DF_COMMON_FLOOR = 0.25
const DF_COMMON_K = 2
/** 记忆管理agent推送候选的硬封顶（计划 §3.1：不设 6 张上限、封顶 20）。 */
const PUSH_MAX = 20
/** 归档卷子目录：只读来给关系目标补标题，不当卡源。 */
const ARCHIVE_SUBDIR = 'archive'
/**
 * 召回注入文本末尾的邻居提示（2026-12-16，用户 要求；20:5x 又要求缩短）。
 * 2026-12-21 15:12 用户：「改成要求主agent尽可能用工具邻接记忆卡。有和当前话题相关的就找那些卡，
 * 没有相关的就随便用，必须用满5个。这是为了收集数据。」→ 由「可以」改成「尽可能用、用满 5 个」。
 * 2026-12-22 18:2x 用户：「你把注入改回最多5次。」→ 去掉「必须用满 5 个」，只留「每轮最多 5 次」。
 * 只有本轮渲染出的卡里至少一张带非空 `关系` 时才加；只点出工具名、挑选口径和次数（填法在工具 schema 里）。
 */
export const NEIGHBOR_HINT = '（尽可能用 memory_card_neighbors 看邻居卡：有和当前话题相关的就找那些卡，没有相关的就随便挑；每轮最多 5 次。）'

/** `## C-/Q-YYYYMMDD-HHMM[a-z]*｜短标题`（同分钟第 2 张起带字母后缀；分隔符也认半角 `-`） */
const CARD_HEAD = /^##\s+([CQ]-\d{8}-\d{4})([a-z]*)\s*[｜|-]\s*(.+?)\s*$/
/** `- 日期：…` / `日期: …` 两种都认（v3 手写稿和插件落盘稿不一样） */
const FIELD = /^[-*]?\s*([^：:]{1,8})[：:]\s*(.*)$/

const pad = (n) => String(n).padStart(2, '0')

/**
 * 日期字段的时间起点（毫秒）；解析不了返回 null。
 *
 * 旧调用照旧：点 `YYYY-MM-DD HH:MM` 给那一刻；范围 `… 至今/今后` / `起 至 止` 取**开始时间**
 * （2026-12-15 口径：时间过滤只看开始时间，`至今/今后` 只要开始不晚于现在就算有效）。
 */
export function cardTime(text) {
  return parseCardDate(text).start
}

/**
 * 一张卡（v3）→ 对象；缺字段给空值，别抛。
 *
 * 2026-12-15 起：`author`（作者）、`relations`（关系字段解析成 `[{ type, target }]`）、
 * 日期范围（`dateStart/dateEnd/dateOpen/dateKind`）。
 */
export function parseCard(block) {
  const lines = String(block).split(/\r?\n/)
  const head = lines[0].match(CARD_HEAD)
  if (!head) return null
  const fields = {}
  for (const line of lines.slice(1)) {
    const m = line.match(FIELD)
    if (m) fields[m[1].trim()] = m[2].trim()
  }
  const date = parseCardDate(fields['日期'] ?? '')
  return {
    id: `${head[1]}${head[2]}`,
    title: head[3],
    date: fields['日期'] ?? '',
    dateStart: date.start,
    dateEnd: date.end,
    dateOpen: date.open,
    dateKind: date.kind,
    importance: Number(fields['重要度']) || 0,
    emotion: fields['情绪'] ?? '',
    keywords: String(fields['关键词'] ?? '').split(/[,，、\s]+/).filter(Boolean),
    relations: parseRelations(fields['关系'] ?? ''),
    status: fields['状态'] ?? '',
    source: fields['来源'] ?? '',
    author: fields['作者'] ?? '',
    summary: fields['概括'] ?? '',
    body: fields['正文'] ?? '',
  }
}

/** 一个 md 文件 → 卡数组。 */
export function parseCards(text) {
  return String(text)
    .split(/(?=^##\s+[CQ]-\d{8}-\d{4})/m)
    .map((block) => parseCard(block))
    .filter(Boolean)
}

/* ---------------- 切分 ---------------- */

export function bigrams(s) {
  const norm = String(s ?? '').toLowerCase()
  const out = []
  for (const m of norm.matchAll(/[a-z0-9]+/g)) out.push(m[0])
  for (const seg of norm.replace(/[^\u4e00-\u9fff]+/g, ' ').split(/\s+/)) {
    for (let i = 0; i < seg.length - 1; i += 1) out.push(seg.slice(i, i + 2))
  }
  return out
}

export function unigrams(s) {
  const norm = String(s ?? '').toLowerCase()
  const out = []
  for (const m of norm.matchAll(/[a-z0-9]+/g)) out.push(m[0])
  for (const seg of norm.replace(/[^\u4e00-\u9fff]+/g, ' ').split(/\s+/)) {
    for (const ch of seg) out.push(ch)
  }
  return out
}

function buildIndex(docs) {
  const tf = docs.map((words) => {
    const m = new Map()
    for (const w of words) m.set(w, (m.get(w) ?? 0) + 1)
    return m
  })
  const df = new Map()
  for (const m of tf) for (const w of m.keys()) df.set(w, (df.get(w) ?? 0) + 1)
  const lens = tf.map((m) => [...m.values()].reduce((a, c) => a + c, 0))
  const total = lens.reduce((a, c) => a + c, 0)
  return { tf, df, lens, N: docs.length, avgdl: docs.length ? total / docs.length : 1 }
}

/** 一个词在单张卡里的 BM25 分量（idf × 词频饱和），不含查询侧权重。 */
function termScore(w, i, idx, k1 = 1.2, b = 0.75) {
  const f = idx.tf[i].get(w)
  if (!f) return 0
  const dfw = idx.df.get(w) ?? 0
  const idf = Math.log(1 + (idx.N - dfw + 0.5) / (dfw + 0.5))
  return idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * idx.lens[i] / idx.avgdl))
}

/**
 * 卡库高频词降权系数（2026-12-16）：词至少出现在 DF_COMMON_MIN 张卡、且占全部卡的比例超过
 * DF_COMMON_FLOOR 时，按 `1 / (1 + DF_COMMON_K × (df/N − DF_COMMON_FLOOR))` 缩小；否则为 1。
 * 例（N=82）：df=17（21%）不压；df=60（73%）≈ 0.51；df=77（94%）≈ 0.41。
 */
function commonFactor(df, n) {
  if (!n || df < DF_COMMON_MIN) return 1
  const share = df / n
  if (share <= DF_COMMON_FLOOR) return 1
  return 1 / (1 + DF_COMMON_K * (share - DF_COMMON_FLOOR))
}

/**
 * 每段消息的保留文本 + 权重 → 词 → 权重。
 *
 * 2026-12-16 21:3x 消息新旧降权：同一个词（bigram/unigram）跨消息出现取**最大**权重（最近那次），
 * 不累加（与 `dedupe` 去重语义一致）；`parts` 里被 50 字窗口截掉的旧文本不在其中，自然丢弃。
 * 不传 `parts` 时返回空 Map，所有词权重按 1 算（`pushCandidates` / 无历史 / 长消息与 4581e77 一致）。
 */
function termWeightsOf(parts) {
  const weights = new Map()
  if (!Array.isArray(parts)) return weights
  for (const part of parts) {
    const text = String(part?.text ?? '')
    if (!text) continue
    const weight = Number.isFinite(part?.weight) ? part.weight : 1
    for (const w of [...bigrams(text), ...unigrams(text)]) {
      const prev = weights.get(w)
      if (prev === undefined || weight > prev) weights.set(w, weight)
    }
  }
  return weights
}

/**
 * 查询 → 每张卡的分数（召回和 `pushCandidates` 共用这一套口径）。
 *
 * 2026-12-16（用户：「2可以先对过于频繁的词做降权之类的处理」）：
 *   · 查询去重（`dedupe`）：同一个词（bigram / unigram）在查询里出现多次只算一次；
 *   · 卡库高频词降权：`commonFactor(df, N)` 乘到该词的 idf × 词频分量上；
 *   · 孤字降权：unigram 没落在该卡任何命中的 bigram 里（例：只命中「爆」而没命中「爆炸」）
 *     时只按 `W_UNI_LONE` 计分；落在命中 bigram 里的字（中文按字、英文/数字按整 token）照旧。
 * 2026-12-16 21:3x 消息新旧降权：给了 `parts` 就按词取来源消息权重（同一词跨消息取最大权重，
 * 最近的；不累加），乘到该项得分上：`weighted score = bm25 项分 × 消息权重 × 高频词系数…`；
 * 不传 `parts` 时权重全 1，行为与 4581e77 一致。
 * 文档仍是 标题 + 关键词 + 正文；bigram 分 + 0.35 × unigram 分（`W_UNI` 不变）。
 *
 * @param {string} query
 * @param {{ idxBi: object, idxUni: object, dedupe?: boolean, parts?: Array<{ text: string, weight: number }> }}
 *   opts - `idxBi`/`idxUni` 来自 `createCardReader().load()`；`parts` 是 `buildWindow().parts`（可选）
 * @returns {number[]} 与索引文档同序的分数
 */
export function scoreDocs(query, { idxBi, idxUni, dedupe = true, parts = null } = {}) {
  const qbAll = bigrams(query)
  const quAll = unigrams(query)
  const qb = dedupe ? [...new Set(qbAll)] : qbAll
  const qu = dedupe ? [...new Set(quAll)] : quAll
  const termWeights = termWeightsOf(parts)
  const weightOf = (w) => termWeights.get(w) ?? 1
  const out = new Array(idxBi.N).fill(0)
  for (let i = 0; i < idxBi.N; i += 1) {
    let s = 0
    const matched = new Set()
    for (const w of qb) {
      if (!idxBi.tf[i].has(w)) continue
      matched.add(w)
      // 消息权重在前：weight=1 时与 4581e77 的乘法顺序/结果完全一致（x×1 === x）。
      s += weightOf(w) * commonFactor(idxBi.df.get(w), idxBi.N) * termScore(w, i, idxBi)
    }
    // 「有 bigram 撑着」：命中 bigram 里含这个字（中文），或 bigram 就是这个整词（英文/数字 token）。
    const covered = new Set()
    for (const w of matched) { covered.add(w); for (const ch of w) covered.add(ch) }
    for (const w of qu) {
      if (!idxUni.tf[i].has(w)) continue
      const lone = covered.has(w) ? 1 : W_UNI_LONE
      s += weightOf(w) * W_UNI * lone * commonFactor(idxUni.df.get(w), idxUni.N) * termScore(w, i, idxUni)
    }
    out[i] = s
  }
  return out
}

/* ---------------- 窗口 ---------------- */

/**
 * 插件 / DSH 塞进去的注记不算「他说的」：注入块以这些前缀开头。
 * 2026-12-16 起含 `[记忆]`、`[wake]` 和旧格式召回块（开头「你想起了几件事」）。
 */
const isPetNote = (text) => text.startsWith('[touch]')
  || text.startsWith('[pet.')
  || text.startsWith('[记忆]')
  || text.startsWith('[wake]')
  || text.startsWith('你想起了几件事')
  || text.startsWith('[SCHEDULE REMINDER BATCH]')
  || text.startsWith('Time sampled')

/** 一条消息的「他说的」文本：跳过同一条消息里并进来的注入块（`[pet.*]` / `[touch]` / `[记忆]` / `[wake]` / 旧召回块）。 */
const textOfMessage = (message) => (Array.isArray(message?.content) ? message.content : [])
  .filter((b) => b?.type === 'text' && typeof b.text === 'string' && !isPetNote(b.text.trim()))
  .map((b) => b.text)
  .join('\n')

/**
 * 先前的用户消息：从会话 surface（`session.deriveMessages()`）往回取，最多 50 条 / 100 字。
 *
 * 为什么用 surface 而不是本步的 `decision.messages`：`agent/pre-step` 的 `payload.messages`
 * 只含本步 claimed 的用户消息（`dsh-agent-loop/src/agent.ts:302-310`）；当前消息要等 pre-step
 * 返回后才 append 成 `user/message`（同文件 469-479），所以此刻 surface 里正好是「先前」的记录，
 * 不会把当前消息算两遍；压缩也不会让它从已压掉的老消息里翻（surface 就是当前上下文）。
 *
 * 只认 `role: 'user'` 且 `source.kind` 缺省或为 `'user'` 的消息；assistant（含 reasoning）、
 * tool 结果、runtime-context / time-context / compact-checkpoint / schedule 都跳过。
 * 返回的仍是原消息对象；单个块再由 `buildWindow` 的 `textOfMessage` 过滤注入块。
 *
 * @param {object} session - `payload.agent.session`；没有或没这个方法就返回空数组
 * @returns {object[]} 按时间正序的先前用户消息
 */
export function historyFromSession(session, { maxMessages = HISTORY_MAX_MESSAGES, maxChars = HISTORY_MAX_CHARS } = {}) {
  const all = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : null
  if (!Array.isArray(all)) return []
  const kept = []
  let chars = 0
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const m = all[i]
    if (m?.role !== 'user') continue
    const kind = m?.source?.kind
    if (kind && kind !== 'user') continue
    const text = textOfMessage(m).trim()
    if (!text) continue
    kept.unshift(m)
    chars += text.length
    if (kept.length >= maxMessages || chars >= maxChars) break
  }
  return kept
}

/**
 * 查询窗口：当前消息够长就用它，不够就把前面几条用户消息往上补到 50 字；取最近 50 字。
 *
 * 传入的 `messages` 应已经按时间顺序排好（`historyFromSession(session)` 在前、本步的
 * `decision.messages` 在后）；没有当前用户消息、只有 `[wake]` 或注入块时，`current` 退回
 * 最后一条真实用户消息，`query` 就用先前窗口；一条都没有就返回空串（调用方跳过这轮召回）。
 *
 * 2026-12-16 21:3x 消息新旧降权：返回的 `parts` 是参与最终 `query` 的每条消息的保留片段与权重
 * （从旧到新）。权重按来源消息距当前（最后一条真实用户消息）第 k 句乘 `MESSAGE_WEIGHT_DECAY^k`：
 * 当前句 1.0、上一句 0.6、再上一句 0.36……；`slice(-windowChars)` 截掉的最旧文本不在 `parts` 里
 * （自然丢弃）。调用方把 `parts` 传给 `scoreDocs`；只看 `query`/`current` 的旧调用不受影响。
 *
 * @param {readonly object[]} messages
 * @param {number} [windowChars]
 * @returns {{ query: string, current: string, parts: Array<{ text: string, weight: number }> }}
 */
export function buildWindow(messages, windowChars = WINDOW_CHARS) {
  const users = []
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    // 只认他本人发的（或测试里没带 source 的纯消息）；runtime-context / time-context /
    // compact-checkpoint / schedule / user-approval 都不是他打的字。
    const kind = m?.source?.kind
    if (kind && kind !== 'user') continue
    const text = textOfMessage(m).trim()
    if (!text || isPetNote(text)) continue
    users.unshift(text)
  }
  const current = users[users.length - 1] ?? ''
  if (current.length >= windowChars) {
    return { query: current, current, parts: current ? [{ text: current, weight: 1 }] : [] }
  }
  let query = ''
  let first = users.length
  for (let i = users.length - 1; i >= 0; i -= 1) {
    query = query ? `${users[i]} ${query}` : users[i]
    first = i
    if (query.length >= windowChars) break
  }
  const cut = Math.max(0, query.length - windowChars)
  // 每条消息在拼好的 query 里的起始偏移（消息之间隔一个空格）；slice(-windowChars) 从左边
  // 截掉的部分从最旧消息起扣，剩下的文本才是真正进入 query 的片段（截掉的词不参与评分）。
  const parts = []
  let offset = 0
  for (let i = first; i < users.length; i += 1) {
    const text = users[i]
    const dropped = Math.min(text.length, Math.max(0, cut - offset))
    const kept = text.slice(dropped)
    if (kept) {
      let weight = 1
      for (let k = 0; k < users.length - 1 - i; k += 1) weight *= MESSAGE_WEIGHT_DECAY
      parts.push({ text: kept, weight })
    }
    offset += text.length + 1
  }
  return { query: query.slice(-windowChars), current, parts }
}

/** 这一轮最多给几张：3 + 每多 50 字 1 张，封顶 6。 */
export function quotaFor(currentText) {
  const len = String(currentText ?? '').length
  return Math.min(MAX_K, BASE_K + Math.floor(Math.max(0, len - WINDOW_CHARS) / WINDOW_CHARS))
}

/** 注入文本里的日期：点日期照旧取原串后 5 位；范围/至今取开始时间；坏日期退回 ID。 */
const whenOf = (card) => {
  if (card.dateKind === 'point') return card.date.slice(5)
  if (card.dateStart !== null && card.dateStart !== undefined) {
    const d = new Date(card.dateStart)
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  return card.date ? card.date.slice(5) : card.id.slice(2, 10)
}

/* ---------------- 渲染：全文（召回 / 邻居工具同一格式） ---------------- */

/** 关系目标的显示串：有标题就 `标题（ID）`，找不到标题就只给 ID（目标可能已从活跃卷搬走）。 */
const targetLabel = (target, titleOf) => {
  if (!titleOf) return target
  const title = titleOf instanceof Map ? titleOf.get(target) : titleOf[target]
  return typeof title === 'string' && title ? `${title}（${target}）` : target
}

/** 关系字段的显示串：`类型 → 目标标题（目标ID）；…`（空关系给空串）。 */
const relationsText = (card, titleOf) => (Array.isArray(card.relations) ? card.relations : [])
  .map((r) => `${r.type} → ${targetLabel(r.target, titleOf)}`)
  .join('；')

/**
 * 一张卡的**全文**（召回和 `memory_card_neighbors` 共用，格式只在这里定）：
 *
 *   - 2026-12-14 13:19 至今｜记忆管理agent开始值班（进行中，Q-20261214-1319）：记忆管理agent从今天下午开始值班，负责盯消息。
 *     关系：印证 → 记忆卡检索改好了（C-20261214-1200）
 *
 * 字段：日期、标题、状态、卡片 ID、正文；有关系才另起一行。去掉 概括/作者/来源/重要度/情绪/表情/关键词。
 * 日期用卡上的原串（保留 `至今/今后/起 至 止` 信息）；缺日期退回原紧凑写法。
 *
 * @param {object} card - `parseCard` 解析出来的卡
 * @param {{ titleOf?: Map<string,string>|Record<string,string>|null }} [opts] - 关系目标标题查询表
 * @returns {string}
 */
export function formatCardFull(card, { titleOf = null } = {}) {
  const date = card.date || whenOf(card)
  const meta = [card.status, card.id].filter(Boolean).join('，')
  const head = `- ${date}｜${card.title}（${meta}）`
  const body = String(card.body ?? '').trim()
  const lines = [body ? `${head}：${body}` : head]
  const rel = relationsText(card, titleOf)
  if (rel) lines.push(`  关系：${rel}`)
  return lines.join('\n')
}

/** 略缩版（规格不变）：日期＋标题＋关系，只记得个标题。 */
const formatCardShort = (card, { titleOf = null } = {}) => {
  const when = whenOf(card)
  const parts = []
  const rel = relationsText(card, titleOf)
  if (rel) parts.push(`关系 ${rel}`)
  const tail = parts.length ? `，${parts.join('；')}` : ''
  return `- ${when}｜${card.title}（只记得个标题${tail}）`
}

/* ---------------- 渲染：去重短版（2026-12-17 已定 54 / 下一步 11） ---------------- */

/**
 * 去重短版：一张卡的**全文**已经在本轮上下文里出现过时，再被召回只给：
 * 时间、标题、情绪、邻接关系；不含正文，也不带状态/ID/关键词/重要度/概括/来源/表情等。
 * 时间用卡上的原串（保留 `至今/起 至 止`）；关系沿用 `formatCardFull` 的显示口径
 * （`类型 → 目标标题（目标ID）`，多条用 `；`）；缺情绪给 `—`（与记忆卡工具一致）。
 *
 *   - 2026-12-14 13:19 至今｜记忆管理agent开始值班（情绪：愧疚）
 *     关系：印证 → 记忆卡检索改好了（C-20261214-1200）；相关 → 旧卡归档（C-20261214-1400）
 */
const formatCardSeen = (card, { titleOf = null } = {}) => {
  const date = card.date || whenOf(card)
  const head = `- ${date}｜${card.title}（情绪：${card.emotion || '—'}）`
  const rel = relationsText(card, titleOf)
  return rel ? `${head}\n  关系：${rel}` : head
}

/**
 * 当前上下文里「已经给过全文」的卡 ID 集合。
 *
 *   · 「当前上下文」= 主agent会话当前的 surface 消息（`session.deriveMessages()`）：压缩把旧消息逐出后，
 *     这里自然看不到旧注入，卡就恢复全文。缺 `session` / 无 `deriveMessages` / 读不了 → 空集合（当作没出现过）。
 *   · 只认**记忆注入消息**里的全文：`source.kind === 'pet'` 的整条消息，或以 `[记忆]` 开头的文本块
 *     （兼容旧格式里并进用户消息的 `[记忆]` 块）；用户正文、assistant、工具结果都不算——
 *     用户正文里碰巧写出卡 ID/标题不会让卡被当成「出现过全文」。
 *   · 「全文出现过」= 该卡经 `formatCardFull` 渲染的整段字符串出现在注入文本里；只出现 ID/标题
 *     （例如作为别张卡的关系目标）不算。
 *
 * @param {object|null} session
 * @param {object[]} cards - 本轮要渲染的卡
 * @param {Map<string,string>|Record<string,string>|null} titleOf
 * @returns {Set<string>}
 */
const fullTextsSeen = (session, cards, titleOf) => {
  const seen = new Set()
  if (!Array.isArray(cards) || !cards.length) return seen
  if (!session || typeof session.deriveMessages !== 'function') return seen
  let messages
  try { messages = session.deriveMessages() } catch { return seen }
  if (!Array.isArray(messages)) return seen
  const injected = []
  for (const message of messages) {
    const blocks = Array.isArray(message?.content) ? message.content : []
    const pet = message?.source?.kind === 'pet'
    for (const block of blocks) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      if (pet || block.text.trimStart().startsWith('[记忆]')) injected.push(block.text)
    }
  }
  if (!injected.length) return seen
  for (const card of cards) {
    const full = formatCardFull(card, { titleOf })
    if (full && injected.some((text) => text.includes(full))) seen.add(card.id)
  }
  return seen
}

/* ---------------- 卡库 ---------------- */

/**
 * 卡库读取器（召回、推送候选、邻居工具共用同一份读法/缓存）。
 *
 * 卡源 = 活跃卷 `cards-*.md`（直接躺在 `dir` 里）；被取代的卡剔掉。`archive/` 只读来给关系目标补标题
 * （`titleById` 含有效卡 + 被取代卡 + 归档卡），不会让归档卡变成可召回/可读邻居的卡。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir] - 卡片目录（默认记忆管理agent工作区）
 * @returns {{ load: () => Promise<{ stamp: string, cards: object[], titleById: Map<string,string>, idxBi: object, idxUni: object } | null> }}
 */
export function createCardReader({ dir = DEFAULT_CARDS_DIR } = {}) {
  let cache = { stamp: '', cards: [], titleById: new Map(), idxBi: null, idxUni: null }

  /** 读一个目录里的 `cards-*.md`，按文件名排序；目录不存在/读不了给空数组。 */
  const readVolumes = async (base) => {
    let files
    try {
      files = (await readdir(base, { withFileTypes: true }))
        .filter((entry) => !entry.isDirectory() && /^cards-.*\.md$/.test(entry.name))
        .map((entry) => entry.name)
        .sort()
    } catch { return [] }
    const out = []
    for (const f of files) {
      try {
        const st = await stat(join(base, f))
        const text = await readFile(join(base, f), 'utf8')
        out.push({ file: f, stamp: `${f}:${st.mtimeMs}:${st.size}`, text })
      } catch { /* 文件刚被删：跳过 */ }
    }
    return out
  }

  const load = async () => {
    try { await readdir(dir) } catch { return null }
    const activeVols = await readVolumes(dir)
    const archiveVols = await readVolumes(join(dir, ARCHIVE_SUBDIR))
    const stamp = [
      ...activeVols.map((v) => v.stamp),
      ...archiveVols.map((v) => `archive/${v.stamp}`),
    ].join('|')
    if (stamp === cache.stamp) return cache
    const allCards = activeVols.flatMap((v) => parseCards(v.text))
    const archiveCards = archiveVols.flatMap((v) => parseCards(v.text))
    // 被取代的卡不进召回/略缩版/推送候选：活跃卷里理论上不该有（工具会搬去 archive/），防旧数据。
    const superseded = supersededIds(allCards)
    const cards = allCards.filter((card) => !superseded.has(card.id))
    const titleById = new Map()
    // 归档/被取代卡也可能被关系指到：先放它们，再用活跃卷覆盖（同 ID 以活跃卷为准）。
    for (const card of archiveCards) titleById.set(card.id, card.title)
    for (const card of allCards) titleById.set(card.id, card.title)
    // 2026-12-16：BM25 文档改 标题 + 关键词 + 正文（不再用概括）。
    const docs = cards.map((c) => `${c.title} ${c.keywords.join(' ')} ${c.body}`)
    cache = {
      stamp,
      cards,
      titleById,
      idxBi: buildIndex(docs.map(bigrams)),
      idxUni: buildIndex(docs.map(unigrams)),
    }
    return cache
  }

  return { load }
}

/* ---------------- 召回 / 推送 ---------------- */

/** 新卡全文里解析自己的 ID（推送候选要排除自身）；`##` 标题行是卡的标准开头。 */
const selfIdOfText = (text) => {
  const m = String(text ?? '').match(/(?:^|\n)\s*##\s+([CQ]-\d{8}-\d{4}[a-z]*)\s*[｜|-]/)
  return m ? m[1] : ''
}

/**
 * @param {object} [opts]
 * @param {string} [opts.dir] - 卡片目录（默认记忆管理agent工作区）
 * @param {() => number} [opts.now] - 现在；冒烟里可以钉死
 * @param {object} [opts.diag] - `/pets/diag` 里能看到的诊断对象（记命中/重复注入）
 * @param {string} [opts.indexFile] - 唤起元数据索引；默认落在卡片目录的 `recall-index.json`
 * @param {object} [opts.signal] - `lib/memory-signal.js` 的图对象（`createSignalGraph({ dir })`）；
 *   要沿正边补邻居就传它。缺省不补邻居（只做 BM25 种子 + 略缩版）。
 * @param {object} [opts.graph] - `signal` 的别名（接线时叫哪个都行）
 */
export function createRecall({ dir = DEFAULT_CARDS_DIR, now = () => Date.now(), diag = null, indexFile = null, signal = null, graph = null } = {}) {
  const reader = createCardReader({ dir })
  const signalGraph = signal ?? graph ?? null

  /* 唤起元数据索引（2026-12-12 交接未定 19）：卡 ID → { recallCount, lastRecalledAt }。
     单独一个 JSON 文件，不动卡文件；读写失败只记 diag，不影响召回。 */
  const INDEX_FILE = indexFile ?? join(dir, 'recall-index.json')
  let recallCalls = 0
  let recallHits = 0
  const readIndex = async () => {
    try {
      const parsed = JSON.parse(await readFile(INDEX_FILE, 'utf8'))
      return parsed && typeof parsed === 'object' && typeof parsed.cards === 'object' && parsed.cards ? parsed : null
    } catch { return null }
  }
  const rememberHits = async (cards, at) => {
    const index = await readIndex() ?? { version: 1, cards: {} }
    const known = index.cards && typeof index.cards === 'object' ? index.cards : {}
    let repeated = 0
    for (const card of cards) {
      const prev = known[card.id]
      if ((Number(prev?.recallCount) || 0) > 0) repeated += 1
      known[card.id] = {
        recallCount: (Number(prev?.recallCount) || 0) + 1,
        lastRecalledAt: at,
      }
    }
    const next = { version: 1, updatedAt: at, cards: known }
    await writeFile(INDEX_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    recallCalls += 1
    recallHits += cards.length
    if (diag) diag.recallIndex = { at, hits: cards.length, repeated, total: Object.keys(known).length, calls: recallCalls, totalHits: recallHits }
  }

  /**
   * 沿正边给 BM25 种子补邻居（只填空位、不突破配额）。
   * `signal.neighbors(id, { at })` 只回正边、已按 clamp 强度降序 + 同分 id 升序（A 的接口约定）；
   * 多个种子合并后按 strength 稳定排序（同分保持发现顺序）。
   */
  const collectNeighbors = async ({ seeds, at, loaded }) => {
    if (!signalGraph || typeof signalGraph.neighbors !== 'function') return []
    const byId = new Map(loaded.cards.map((c) => [c.id, c]))
    const seen = new Set(seeds.map((x) => x.card.id))
    const found = []
    for (const seed of seeds) {
      let list
      try { list = await signalGraph.neighbors(seed.card.id, { at }) } catch (err) {
        if (diag) diag.recallNeighborError = String(err?.message ?? err)
        continue
      }
      for (const entry of Array.isArray(list) ? list : []) {
        const id = typeof entry === 'string' ? entry : String(entry?.id ?? '')
        const rawStrength = Number(entry?.strength)
        const strength = Number.isFinite(rawStrength)
          ? rawStrength
          : (Number.isFinite(Number(entry?.raw)) ? Math.max(-1, Math.min(1, Number(entry.raw))) : 0)
        // 只认正边（防御：信号接口只该回正边；strength 已 clamp）。
        if (!id || strength <= 0 || seen.has(id)) continue
        const card = byId.get(id)
        if (!card) continue
        // 时间过滤照旧：邻居也不许晚于当前消息。
        if (card.dateStart === null || card.dateStart === undefined || card.dateStart > at) continue
        seen.add(id)
        found.push({ card, strength })
      }
    }
    found.sort((a, b) => b.strength - a.strength) // 稳定排序：同分保持发现顺序
    return found
  }

  /**
   * 召回一次。
   *
   * @param {object} input
   * @param {readonly object[]} input.messages - 本步 claimed 的消息（用来做当前消息窗口）
   * @param {object} [input.session] - `payload.agent.session`；给了就从会话 surface 取先前的用户消息
   * @param {number} [input.at] - 现在；晚于它的卡不召回
   * @returns {Promise<{ text: string, cards: object[], skipped: string, query: string, queryLen: number } | null>}
   */
  const recall = async function recall({ messages, session = null, at = now() } = {}) {
    const loaded = await reader.load()
    if (!loaded || !loaded.cards.length) return null
    const stepMessages = Array.isArray(messages) ? messages : []
    let history = []
    try { history = historyFromSession(session) } catch (err) {
      // 会话 surface 读不了就退回只用本步消息（旧行为），别把这一轮召回弄挂。
      if (diag) diag.recallHistoryError = String(err?.message ?? err)
    }
    const { query, parts } = buildWindow([...history, ...stepMessages])
    if (!query) return null
    // 配额仍按「本步当前用户消息」算，不按补出来的历史窗口算（口径：当前消息每多 50 字 +1）；
    // 当前只有 [wake]/注入块、没有真实用户消息时 current 为空 → 配额回到基准 3。
    const { current } = buildWindow(stepMessages)
    const queryLen = query.length
    // 用户消息查询：同词去重 + 高频词/孤字降权（2026-12-16）+ 按消息新旧降权（2026-12-16 21:3x）。
    const scores = scoreDocs(query, { idxBi: loaded.idxBi, idxUni: loaded.idxUni, dedupe: true, parts })
    const scored = loaded.cards
      .map((card, i) => {
        // 时间过滤只用日期起点：范围 `… 至今/今后` 只要开始不晚于现在就算有效（2026-12-15）。
        const time = card.dateStart
        return { card, time, score: scores[i] }
      })
      .filter((x) => x.time !== null && x.time !== undefined && x.time <= at)
      .sort((a, b) => b.score - a.score)

    const top = scored[0]
    if (!top || top.score < MIN_TOP) return { text: '', cards: [], skipped: '下面没有够得着的卡', query, queryLen }

    const cut = top.score * REL
    const pass = scored.filter((x) => x.score >= cut)
    const k = quotaFor(current)
    const kept = pass.slice(0, k)

    // 2026-12-16：BM25 种子没占满配额时，空位沿正边按 clamp 信号补邻居；只填空位、不突破配额。
    if (kept.length < k && signalGraph) {
      const neighbors = await collectNeighbors({ seeds: kept, at, loaded })
      for (const item of neighbors.slice(0, k - kept.length)) {
        kept.push({ card: item.card, time: item.card.dateStart, score: 0, neighbor: true })
      }
    }

    // 略缩版只补「封顶 6 张」的空位，不能把总数顶过 6（2026-12-10 22:1x 他实测报「抛了 7 条」）。
    const extra = pass.slice(k, k + Math.min(SHORT_EXTRA, Math.max(0, MAX_K - kept.length)))

    // 记唤起元数据（只写独立索引；排序一个字不改）。失败只记 diag，不影响这轮注入。
    try { await rememberHits([...kept, ...extra].map((x) => x.card), at) } catch (err) {
      if (diag) diag.recallIndexError = String(err?.message ?? err)
    }

    // 2026-12-17 已定 54 / 下一步 11：本轮这些卡的全文如果已经在当前上下文（会话 surface 的
    // 记忆注入消息）里出现过，就只给 时间/标题/情绪/邻接关系；没出现过照旧全文或略缩版。
    const rendered = [...kept, ...extra]
    const titleOf = loaded.titleById
    const seen = fullTextsSeen(session, rendered.map((x) => x.card), titleOf)

    const lines = ['[记忆] 你想起了几件事（照旧聊，不用念）：']
    for (const { card } of kept) {
      lines.push(seen.has(card.id) ? formatCardSeen(card, { titleOf }) : formatCardFull(card, { titleOf }))
    }
    for (const { card } of extra) {
      lines.push(seen.has(card.id) ? formatCardSeen(card, { titleOf }) : formatCardShort(card, { titleOf }))
    }
    // 本轮渲染出的卡（全文 + 略缩版）里至少一张带非空 关系 才提示，否则是死路。
    const hasRelation = rendered.some(({ card }) => (card.relations?.length ?? 0) > 0)
    // 2026-12-17：邻居提示不再塞进召回文本，单独返回给 merge 另开一条消息（用户 定）。
    return {
      text: lines.join('\n'),
      hint: hasRelation ? NEIGHBOR_HINT : '',
      cards: kept.map((x) => x.card),
      skipped: '',
      query,
      queryLen,
    }
  }

  /**
   * 记忆管理agent推送候选（计划 §3.1；宽参数）：
   *   · 查询＝新卡全文（`text`）；不设 6 张上限、BM25 ≥ 第一名×0.45、封顶 20；
   *   · 第一名 < 1.0 整轮不给（沿用已定 8 的本套召回门槛，根 2026-12-16 确认）；
   *   · 时间过滤照旧（卡片日期起点 ≤ at）；
   *   · 排除自身（`selfId` 或从 `text` 的 `## 卡ID｜标题` 行解析）、留档卡（归档卷）、被取代卡；
   *   · 不补沿边（候选是待验对；沿边的正边本来就是已有关系）。
   *
   * `exclude` 是可选 ID 数组（B 可以传别的 pending 新卡 ID，一次排掉）；不传也行。
   *
   * @param {object} input
   * @param {string} input.text - 新卡全文（含 `## 卡ID｜标题` 行时自动排除自身）
   * @param {number} [input.at] - 现在；晚于它的卡不推
   * @param {number} [input.limit] - 最多推几张（默认 20，硬封顶 20）
   * @param {string} [input.selfId] - 自身卡 ID（不给就从 `text` 解析）
   * @param {string[]} [input.exclude] - 额外要排除的卡 ID
   * @returns {Promise<{ cards: object[] }>}
   */
  recall.pushCandidates = async ({ text, at = now(), limit = PUSH_MAX, selfId = '', exclude = [] } = {}) => {
    const loaded = await reader.load()
    if (!loaded || !loaded.cards.length) return { cards: [] }
    const query = String(text ?? '')
    if (!query.trim()) return { cards: [] }
    const skip = new Set()
    const self = String(selfId ?? '').trim() || selfIdOfText(query)
    if (self) skip.add(self)
    if (Array.isArray(exclude)) for (const id of exclude) { const s = String(id ?? '').trim(); if (s) skip.add(s) }
    // 推送查询是新卡全文（长文档）：同词去重 + 高频词/孤字降权同样生效（2026-12-16）；
    // 新卡全文不是消息窗口，没有历史消息，不传 parts（权重全 1，与 4581e77 一致）。
    const scores = scoreDocs(query, { idxBi: loaded.idxBi, idxUni: loaded.idxUni, dedupe: true })
    const scored = loaded.cards
      .map((card, i) => ({ card, time: card.dateStart, score: scores[i] }))
      .filter((x) => !skip.has(x.card.id))
      .filter((x) => x.time !== null && x.time !== undefined && x.time <= at)
      .sort((a, b) => b.score - a.score)
    const top = scored[0]
    if (!top || top.score < MIN_TOP) return { cards: [] }
    const cut = top.score * REL
    const pass = scored.filter((x) => x.score >= cut)
    const n = Number(limit)
    const lim = Number.isFinite(n) && n > 0 ? Math.min(PUSH_MAX, Math.trunc(n)) : PUSH_MAX
    return { cards: pass.slice(0, lim).map((x) => x.card) }
  }

  return recall
}
