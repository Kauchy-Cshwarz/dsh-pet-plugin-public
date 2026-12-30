/**
 * 记忆管理agent的记忆卡工具（lib/memory-card-tools.js）
 *
 * 给「记忆管理agent」agent 用的 12 个 DSH 工具定义（格式照 lib/folder-tool.js：name/description/parameters/
 * output/execute）。卡层走 lib/memory-cards.js 的 API；核验任务单/信号图用注入的
 * `worklist`（lib/memory-worklist.js）与 `graph`（lib/memory-signal.js）；参数里**不接受路径**，
 * 目录在创建时就写死（默认 `~/.dsh-pet/memory`），这样「只碰记忆库」才成立。
 *
 * 工具清单（按这个顺序返回；前 8 个是 12-15 原样，后 3 个是 2026-12-16《记忆信号》§3.3 新加，
 * 第 12 个 memory_card_repair 是 2026-12-21 记忆管理agent兜底清坏关系加）：
 *   memory_cards_list      列卡摘要（可按状态/作者/关键词筛，默认只列有效卡）
 *   memory_cards_search    搜卡：文本/标题/关键词/正文/状态/作者/来源/日期范围/关系类型/关系目标/归档
 *   memory_card_get        看一张卡的全文（含留档状态、取代它的有效卡）
 *   memory_card_update     改有效卡的字段（不补作者、不改关系；状态三选一）
 *   memory_card_relate     声明关系一次，工具补两边与反向/对称；取代/被取代 自动把被取代卡搬去归档卷；
 *                          写成功经信号图记信号（从非正变正记 +0.3、从负翻正清零重记、已正不重复）
 *   memory_card_add        新建记忆管理agent卡（Q-、作者 记忆管理agent、重要度 3、来源 记忆管理agent 写定）
 *   memory_verdicts_list   读判决（默认每卡最新一条；给 cardId 看全部）
 *   memory_cards_check     体检：机械校验 + 信号项（悬空端点/存疑对）+ 粗筛候选
 *   memory_worklist_get    取/重取一个核验任务（常规：一张新卡整个队列；夜间：一对卡）
 *   memory_verify_submit   交判决（一条或 1–15 条一批）；当前任务做完返回下一任务，没做完返回剩余对
 *   memory_signal_get      只读查信号：一对卡的事件/强度/存疑，或一张卡的点亮度/正边邻居
 *   memory_card_repair     修有效卡的关系字段：删掉指定的、解析不了的条目（只能删坏条目；重建索引）
 *
 * 20w 真实 token（已定 49/50）：`memory_worklist_get` / `memory_verify_submit` 用注入的
 * `readPressure(session, {meter, ctx, limitTokens})` 判；`over === true` 时不再给下一任务，返回
 * `{done:true, reason:'context-limit', pressure:{pressureTokens, contextWindow}}` 并记 diag。
 * 没注入 `readPressure` / 读数拿不到就当不拦（不拿估算冒充）；没注入 `graph` / `worklist` 时
 * 三个新工具返回 `{ok:false, message:'未接线'}` 不崩（旧调用方不传新 deps 照常能用）。
 *
 * 说明：记忆管理agent的预算「最多看 10 张卡 / 改卡不限」由提示词和检查程序管，工具这里只报事实；
 * 粗筛候选是给她的线索，不是结论——她自己用 search 工具确认或推翻。
 */

import {
  addMemoryManagerCard,
  archiveCard,
  CANDIDATE_KINDS,
  checkCards,
  DEFAULT_MEMORY_DIR,
  DEFAULT_STALE_DAYS,
  effectiveCards,
  getCard,
  readAllCards,
  readVerdicts,
  RELATION_TYPES,
  repairCardRelations,
  relateCards,
  resolveEffectiveCard,
  searchCards,
  SOURCES,
  STATUSES,
  supersededIds,
  updateCard,
} from './memory-cards.js'
import { SUBMIT_MAX_BATCH } from './memory-worklist.js'
import { VERIFY_VERDICTS } from './memory-verify.js'

/** 工具返回的文本块（ContentBlock 的最小形状）。 */
const textBlock = (text) => ({ type: 'text', text })

/** 统一的输出定义：优先把 `message` 渲染成正文，给模型看的是人话。 */
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [
    textBlock(typeof value === 'string' ? value : String(value?.message ?? JSON.stringify(value, null, 2))),
  ],
}

const fail = (err, prefix = '没办成') => ({ ok: false, message: `${prefix}：${err?.message ?? err}` })

const trim = (value) => String(value ?? '').trim()

/** 把工具参数里的 limit 夹到 [min, max]；没给/非法用 fallback。 */
const clampLimit = (value, fallback, min, max) => {
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 作者筛选口径：「记忆管理agent」= 记忆管理agent卡；「—」/「压缩器」/「无」= 没有作者（压缩器的卡）。 */
const authorWanted = (value) => {
  const a = trim(value)
  if (!a) return null
  return a === '—' || a === '压缩器' || a === '无' ? '' : a
}

/** 卡日期的人话写法（区间/开放范围不糊成一团）。导出给主agent的 `memory_card_search` 用同一口径。 */
export const dateLabel = (card) => {
  const r = card.dateRange
  if (!r.valid) return `${card.date || '(空)'}（日期格式不对：${r.error}）`
  if (r.kind === 'point') return r.start
  if (r.kind === 'open') return `${r.start} … 至今`
  if (r.kind === 'future') return `${r.start} … 今后`
  return `${r.start} 起 至 ${r.end} 止`
}

/** 事件时间（毫秒）→ 本地 `YYYY-MM-DD HH:MM`。 */
const eventTime = (t) => {
  const d = new Date(Number(t))
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 信号快照（`{raw, strength, events, suspect}`）的人话写法。 */
const signalLabel = (sig) => {
  if (!sig || typeof sig !== 'object') return '无记录'
  const raw = Number(sig.raw) || 0
  const strength = Number(sig.strength) || 0
  const events = Array.isArray(sig.events) ? sig.events : []
  const kind = raw > 0 ? '正边' : raw < 0 ? '负边' : '未验证'
  const evText = events.length
    ? events.map((e) => `${Number(e.d) >= 0 ? '+' : ''}${(Number(e.d) || 0).toFixed(1)} @ ${eventTime(e.t)}`).join('、')
    : '无事件'
  let text = `${kind}（raw ${raw.toFixed(3)}，显示 ${strength.toFixed(3)}，事件 ${events.length} 条：${evText}）`
  if (sig.suspect) text += `；存疑：${sig.suspect.reason || '（没写理由）'}`
  return text
}

/** 没有核验任务时的人话（按 reason 归一）。 */
const doneMessage = (task) => {
  const reason = String(task?.reason ?? 'done')
  const map = {
    'no-pending': '没有待验的新卡了（pending 为空）',
    'night-complete': '今晚的夜间核验跑完了',
    stuck: '任务单暂时没有可验的对',
  }
  const tail = reason === 'night-complete' && task?.verifiedCount !== undefined && task?.verifiedCount !== null
    ? `（今晚已验 ${task.verifiedCount} 对）` : ''
  return `没有核验任务了：${map[reason] ?? reason}${tail}。把已判的写进交活报告，别再取新任务。`
}

/** 核验任务 → 给模型看的全文（新卡/两张卡全文 + 待验对 + 怎么交）。output.render 只渲染 message，全文必须在这里。 */
const taskMessage = (task) => {
  if (!task || task.done) return doneMessage(task)
  const lines = []
  if (task.mode === 'night') {
    const pair = task.pair ?? {}
    lines.push(`核验任务（夜间，一次只交当前这一对）：${pair.a} ↔ ${pair.b}`)
    const n = task.night ?? {}
    if (n.day) lines.push(`夜跑：${n.day}｜seed ${n.seed ?? '—'}｜已验 ${n.verifiedCount ?? 0} / 最多 ${n.max ?? '—'} 对`)
    lines.push(`理由：${task.理由 || '—'}${task.来源 ? `｜来源：${task.来源}` : ''}`)
    lines.push(`当前信号：${signalLabel(task.当前信号)}`)
    lines.push('【两张卡全文】')
    for (const id of [pair.a, pair.b]) {
      const text = task.cards?.[id]
      if (text) lines.push(String(text).trim())
    }
    lines.push('【怎么交】判完调 memory_verify_submit（一次只交这一对，交完返回里直接带下一对或 done，不用再 get）。'
      + '三态三操作：有关→按 a → b 写关系类型，工具在卡上建边/改型并记信号；无关→删两边关系并记负信号；存疑→不改信号、留到夜里。必须写依据。')
    return lines.join('\n')
  }
  const nc = task.newCard ?? {}
  const pairs = Array.isArray(task.pairs) ? task.pairs : []
  const cards = task.cards && typeof task.cards === 'object' ? task.cards : {}
  lines.push(`核验任务（常规｜一张新卡一个任务）：新卡 ${nc.id}｜${nc.title || '（无标题）'}（${nc.status || '—'}）`)
  lines.push(`待验对 ${pairs.length} 个；候选旧卡 ${Object.keys(cards).length} 张（下面已带全文，读这些不算看卡额度）。`)
  lines.push('【新卡全文】')
  lines.push(String(nc.text ?? '').trim())
  lines.push('【待验对】（关系类型按 a → b 写；「有关」必须给七型之一 + 依据；「无关」写依据；拿不准判「存疑」）')
  pairs.forEach((p, i) => {
    lines.push(`${i + 1}. ${p.a} ↔ ${p.b}｜理由：${p.理由 || '—'}｜当前信号：${signalLabel(p.当前信号)}`)
  })
  const ids = Object.keys(cards)
  if (ids.length) {
    lines.push('【候选旧卡全文】')
    for (const id of ids) lines.push(String(cards[id]).trim())
  }
  lines.push('【怎么交】用 memory_verify_submit 交（单次 ≤15 条，可一条或一批，也可分几次交）；这张新卡的对全交完，返回里自动带下一张新卡。')
  return lines.join('\n')
}

/**
 * 造记忆管理agent的记忆卡工具集。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir] - 记忆库目录（写死，不给工具参数改；测试里指到临时目录）
 * @param {() => Date|Date} [opts.now] - 现在（测试里钉死）
 * @param {object|null} [opts.graph] - 信号图句柄（`createSignalGraph` 的返回值）；relate 记信号、
 *   signal_get 只读、取代后对账都靠它；不传则这三件事跳过（旧调用方兼容）
 * @param {object|null} [opts.worklist] - 任务单句柄（`createWorklist` 的返回值）；不传则
 *   worklist_get / verify_submit 返回 `{ok:false, message:'未接线'}`
 * @param {Function|null} [opts.readPressure] - 20w 判定 `(session, {meter, ctx, limitTokens}) => {over,...}`；
 *   不传则跳过检查（不拿估算冒充）
 * @param {() => object|null} [opts.getTokenMeter] - 取 tokenMeter（传给 readPressure.meter）
 * @param {number} [opts.limitTokens] - 20w 上限（传给 readPressure.limitTokens）
 * @param {object|null} [opts.diag] - `/pets/diag` 那类诊断对象；挂 `diag.memoryCardTools`
 *   （20w 读数/超限、信号出错、取代后对账）；memoryManager 的 `toolDeps` 可以传进来
 * @returns {object[]} 12 个工具定义（前 8 个原样，后 3 个新加，第 12 个是 memory_card_repair）
 */
export function createMemoryCardTools({
  dir = DEFAULT_MEMORY_DIR,
  now = () => new Date(),
  graph = null,
  worklist = null,
  readPressure = null,
  getTokenMeter = null,
  limitTokens = undefined,
  diag = null,
} = {}) {
  const clock = () => {
    const value = typeof now === 'function' ? now() : now
    return value instanceof Date ? value : new Date(value ?? Date.now())
  }

  /* ---------------- 公共小件：diag / 20w / 取代后的信号图对账 ---------------- */

  const patchDiag = (patch) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memoryCardTools && typeof diag.memoryCardTools === 'object' ? diag.memoryCardTools : {}
    diag.memoryCardTools = { ...prev, ...patch }
  }

  /** 读 20w 读数；拿不到 / 没注入 / 抛错 → null（当不拦）。读数记 diag。 */
  const pressureOf = (exec) => {
    if (typeof readPressure !== 'function') return null
    let meter = null
    try { meter = typeof getTokenMeter === 'function' ? getTokenMeter() : null } catch { meter = null }
    try {
      const p = readPressure(exec?.agent?.session ?? exec?.session, { meter, ctx: exec?.agent?.ctx, limitTokens })
      if (p && typeof p === 'object') {
        patchDiag({
          pressureAt: clock().getTime(),
          pressure: {
            checked: p.checked === true,
            over: p.over === true,
            pressureTokens: p.pressureTokens ?? null,
            contextWindow: p.contextWindow ?? null,
            limitTokens: p.limitTokens ?? null,
            reason: String(p.reason ?? ''),
          },
          ...(p.over === true ? { lastOverAt: clock().getTime() } : {}),
        })
      }
      return p ?? null
    } catch (err) {
      patchDiag({ pressureError: String(err?.message ?? err), pressureErrorAt: clock().getTime() })
      return null
    }
  }

  /** 20w 到顶的统一返回：不再给下一任务（get 直接用它；submit 落在 next 上）。 */
  const overResult = (p) => ({
    ok: true,
    done: true,
    reason: 'context-limit',
    pressure: {
      pressureTokens: p?.pressureTokens ?? null,
      contextWindow: p?.contextWindow ?? null,
      limitTokens: p?.limitTokens ?? null,
    },
    message: `到上下文上限了（${p?.pressureTokens ?? '?'} / ${p?.limitTokens ?? '?'} token）：不再给下一任务。把已判的写进交活报告、收尾，别再取任务。`,
  })

  /** 取代/被取代 搬归档后：按有效卡对账信号图（失效边删、改指新对补 +0.3）。失败只记 diag。 */
  const reconcileGraph = async () => {
    if (!graph || typeof graph.reconcile !== 'function') return null
    try {
      const eff = effectiveCards(await readAllCards({ dir }))
      const summary = await graph.reconcile(eff, { at: clock() })
      patchDiag({
        lastGraphReconcileAt: clock().getTime(),
        lastGraphReconcile: { cards: eff.length, added: summary?.added ?? 0, droppedEdges: summary?.droppedEdges ?? 0 },
      })
      return summary
    } catch (err) {
      patchDiag({ lastGraphReconcileError: String(err?.message ?? err) })
      return null
    }
  }

  /* ---------------- 1. memory_cards_list ---------------- */
  const listTool = {
    name: 'memory_cards_list',
    description: '列记忆卡摘要（只读）：ID、标题、状态、作者、日期、关键词、是否有效。默认只列有效卡（活跃卷、没被取代）；'
      + '要连留档卡一起列就标 includeArchived（归档卷）/ includeSuperseded（活跃卷里被取代的）。'
      + '要按日期范围、关系、正文/概括全文搜，或者自己找重复/同主题卡，用 memory_cards_search。',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...STATUSES], description: '只看这个状态：已结清／进行中／待验证。' },
        author: { type: 'string', description: '按作者筛：「记忆管理agent」= 记忆管理agent卡；「—」= 没有作者（压缩器的卡）。' },
        keyword: { type: 'string', description: '按词筛：标题/关键词/概括/正文里包含这个词的卡。' },
        includeArchived: { type: 'boolean', description: '连归档卷的留档卡一起列（默认 false）。' },
        includeSuperseded: { type: 'boolean', description: '连活跃卷里已被取代的留档卡一起列（默认 false）。' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回多少张（默认 50）。' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      try {
        const all = await readAllCards({ dir })
        const sup = supersededIds(all)
        const wantStatus = trim(args.status)
        if (wantStatus && !STATUSES.includes(wantStatus)) throw new Error(`状态不合法：${wantStatus}（只能 ${STATUSES.join('／')}）`)
        const wantAuthor = authorWanted(args.author)
        const needle = trim(args.keyword).toLowerCase()
        const includeArchived = args.includeArchived === true
        const includeSuperseded = args.includeSuperseded === true
        const lim = clampLimit(args.limit, 50, 1, 200)
        let cards = all.filter((c) => {
          if (c.volume === 'archive') return includeArchived
          if (sup.has(c.id)) return includeSuperseded
          return true
        })
        if (wantStatus) cards = cards.filter((c) => c.status === wantStatus)
        if (wantAuthor !== null) cards = cards.filter((c) => c.author === wantAuthor)
        if (needle) {
          cards = cards.filter((c) => [c.title, c.fields['关键词'] ?? '', c.fields['概括'] ?? '', c.fields['正文'] ?? '', c.id]
            .some((s) => String(s).toLowerCase().includes(needle)))
        }
        cards = cards.slice().sort((a, b) => (b.start ?? '').localeCompare(a.start ?? '') || b.id.localeCompare(a.id))
        const total = cards.length
        const shown = cards.slice(0, lim)
        const lines = [`共 ${total} 张（显示 ${shown.length} 张；默认不含留档）`]
        for (const c of shown) {
          const effective = c.volume === 'active' && !sup.has(c.id)
          lines.push(`- ${c.id}｜${c.title || '（无标题）'}｜${c.status || '—'}｜${c.author || '—'}｜${dateLabel(c)}｜${effective ? '有效' : '留档'}`)
        }
        if (!total) lines.push('（没有符合条件的卡）')
        return {
          ok: true,
          total,
          shown: shown.length,
          cards: shown.map((c) => ({
            id: c.id,
            title: c.title,
            status: c.status,
            author: c.author || '—',
            date: c.date,
            keywords: c.keywords,
            volume: c.volume,
            effective: c.volume === 'active' && !sup.has(c.id),
          })),
          message: lines.join('\n'),
        }
      } catch (err) {
        return fail(err)
      }
    },
  }

  /* ---------------- 2. memory_cards_search ---------------- */
  const searchTool = {
    name: 'memory_cards_search',
    description: '搜卡（只读）：按文本（标题/关键词/概括/正文）、状态、作者、来源、日期范围、关系类型/关系目标、是否归档筛，'
      + '返回摘要（ID/标题/状态/日期/作者/关键词）+ 命中片段，按日期新的在前。'
      + '找重复、合并、同主题、相关卡都自己用它搜；粗筛候选只是线索，用它去确认或推翻。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '全文子串：标题、关键词、概括、正文任一处包含这个词。' },
        title: { type: 'string', description: '只搜标题子串。' },
        keyword: { type: 'string', description: '只搜「关键词」字段子串。' },
        body: { type: 'string', description: '只搜「正文」子串。' },
        status: { type: 'string', enum: [...STATUSES], description: '按状态筛：已结清／进行中／待验证。' },
        author: { type: 'string', description: '按作者筛：「记忆管理agent」= 记忆管理agent卡；「—」= 没有作者（压缩器的卡）。' },
        source: { type: 'string', enum: [...SOURCES], description: '按来源筛：用户／主agent／文件／记忆管理agent。' },
        dateFrom: { type: 'string', description: '日期范围起点：YYYY-MM-DD 或 YYYY-MM-DD HH:MM（含）；按卡日期的 start/end 与范围相交算。' },
        dateTo: { type: 'string', description: '日期范围终点：YYYY-MM-DD（按当天 23:59）或 YYYY-MM-DD HH:MM（含）。' },
        relationType: { type: 'string', enum: [...RELATION_TYPES], description: '卡身上要有这种类型的关系（七选一）。' },
        relationTarget: { type: 'string', description: '卡 ID：卡身上要有指向这张卡的关系。' },
        includeArchived: { type: 'boolean', description: '连归档卷一起搜（默认 false）。' },
        includeSuperseded: { type: 'boolean', description: '连活跃卷里被取代的留档卡一起搜（默认 false）。' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多返回多少张（默认 20）。' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      try {
        const result = await searchCards({
          dir,
          text: args.text,
          title: args.title,
          keyword: args.keyword,
          body: args.body,
          status: args.status,
          author: args.author,
          source: args.source,
          dateFrom: args.dateFrom,
          dateTo: args.dateTo,
          relationType: args.relationType,
          relationTarget: args.relationTarget,
          includeArchived: args.includeArchived === true,
          includeSuperseded: args.includeSuperseded === true,
          limit: args.limit,
        })
        const lines = [`搜到 ${result.total} 张（显示 ${result.shown} 张）`]
        for (const hit of result.hits) {
          lines.push(`- ${hit.id}｜${hit.title || '（无标题）'}｜${hit.status || '—'}｜${hit.author || '—'}｜${hit.date || '—'}｜${hit.keywords.join('、') || '—'}${hit.effective ? '' : '｜留档'}`)
          for (const m of hit.matches) lines.push(`    ↳ ${m.field}：${m.snippet}`)
        }
        if (!result.hits.length) lines.push('（没有符合条件的卡；可以换个词，或把 includeArchived / includeSuperseded 打开）')
        return { ok: true, total: result.total, shown: result.shown, limit: result.limit, hits: result.hits, message: lines.join('\n') }
      } catch (err) {
        return fail(err)
      }
    },
  }

  /* ---------------- 3. memory_card_get ---------------- */
  const getTool = {
    name: 'memory_card_get',
    description: '看一张卡的全文（只读）：所有字段、日期范围、关系、是否有效；留档卡会标出取代它的有效卡。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '卡 ID，例如 C-20261214-1319 或 Q-20261215-0045。' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      try {
        const found = await getCard({ dir, id: args.id })
        if (!found) return { ok: false, message: `没有这张卡：${trim(args.id) || '(空)'}` }
        const { card, effective, superseded, replacement } = found
        const lines = [`${card.id}｜${card.title || '（无标题）'}`]
        if (effective) lines.push('状态：有效卡（可以改）')
        else if (card.volume === 'archive') lines.push(`状态：留档卡（在归档卷里，不改）${replacement ? `；取代它的有效卡：${replacement.id}` : ''}`)
        else lines.push(`状态：留档卡（已被取代，不改）${replacement ? `；取代它的有效卡：${replacement.id}` : ''}`)
        lines.push(`日期：${dateLabel(card)}`)
        lines.push(`状态字段：${card.status || '—'}｜重要度：${card.importance || '—'}｜来源：${card.source || '—'}｜作者：${card.author || '—'}`)
        lines.push(`情绪：${card.emotion || '—'}｜表情：${card.face || '—'}`)
        lines.push(`关键词：${card.fields['关键词'] || '—'}`)
        lines.push(`关系：${card.relations.length ? card.relations.map((r) => `${r.type} → ${r.target}`).join('；') : '—'}`)
        if (card.relationErrors.length) lines.push(`关系里解析不了的条目：${card.relationErrors.map((e) => `${e.raw}（${e.reason}）`).join('；')}`)
        lines.push(`概括：${card.summary || '—'}`)
        lines.push(`正文：${card.body || '—'}`)
        return {
          ok: true,
          id: card.id,
          title: card.title,
          effective,
          superseded,
          replacement: replacement ? replacement.id : null,
          card,
          message: lines.join('\n'),
        }
      } catch (err) {
        return fail(err)
      }
    },
  }

  /* ---------------- 4. memory_card_update ---------------- */
  const updateTool = {
    name: 'memory_card_update',
    description: '改一张有效卡的字段（只改给的字段，其它原样保留）：状态只能三选一，来源四选一，日期可点或范围；'
      + '不能改作者/关系/ID（关系用 memory_card_relate 声明）；记忆管理agent卡的重要度固定 3、来源固定 记忆管理agent。'
      + '留档卡（归档/被取代）不改；值全没变就不写。写完自动重建索引。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要改的卡 ID（必须是有效卡）。' },
        title: { type: 'string', description: '新标题。' },
        date: { type: 'string', description: '新日期：YYYY-MM-DD HH:MM，或 YYYY-MM-DD HH:MM … 至今 / … 今后 / YYYY-MM-DD HH:MM 起 至 YYYY-MM-DD HH:MM 止。' },
        importance: { type: 'integer', minimum: 1, maximum: 5, description: '新重要度 1–5（记忆管理agent卡固定 3，别改）。' },
        emotion: { type: 'string', description: '新情绪（1～2 个，逗号分隔；不知道写 平静）。' },
        face: { type: 'string', description: '新表情；传空字符串 "": 清掉表情。' },
        keywords: { type: 'array', items: { type: 'string' }, description: '新关键词列表（3～5 个）。' },
        status: { type: 'string', enum: [...STATUSES], description: '新状态：已结清／进行中／待验证。' },
        source: { type: 'string', enum: [...SOURCES], description: '新来源：用户／主agent／文件／记忆管理agent（记忆管理agent卡固定 记忆管理agent）。' },
        summary: { type: 'string', description: '新概括（一句话）。' },
        body: { type: 'string', description: '新正文（两三句，关键原话照抄）。' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      try {
        const id = trim(args.id)
        if (!id) throw new Error('id 不能为空')
        const updates = {}
        for (const key of ['title', 'date', 'importance', 'emotion', 'face', 'keywords', 'status', 'source', 'summary', 'body']) {
          if (args[key] !== undefined) updates[key] = args[key]
        }
        if (!Object.keys(updates).length) throw new Error('至少给一个要改的字段（id 之外）')
        const result = await updateCard({ dir, id, updates, now: clock() })
        const message = result.noChange
          ? `值没变，没写：${id}`
          : `改好了 ${id}：改了 ${result.changed.join('、')}（已重建索引）`
        return { ok: true, id, changed: result.changed, noChange: result.noChange, message }
      } catch (err) {
        return fail(err, '卡没改成')
      }
    },
  }

  /* ---------------- 5. memory_card_relate ---------------- */
  const relateTool = {
    name: 'memory_card_relate',
    description: '声明一对卡的逻辑关系（只声明一次）：给 from、relation、to，工具自动把两边写上并补反向/对称——'
      + '导致↔源于、取代↔被取代（A 导致 B ⇔ B 源于 A；A 取代 B ⇔ B 被取代 A）；印证/冲突/相关两边写同类型互指。'
      + '校验两端都是有效卡、不能指向自己、类型合法；已有的不重复写，只补缺的一边。'
      + '目标已被取代/归档时按报错提示指向取代它的有效卡。写完自动重建索引。'
      + '写的是「取代」或「被取代」时，工具还会自动把被取代的那张卡搬到 archive/ 归档卷、'
      + '把别的卡指向它的关系改指到取代它的有效卡——你不用手动搬；重复调用是幂等的（关系已在就补归档，已归档的重复调用按已完成返回）。'
      + '写成功后记信号（若接了信号图）：这对从非正变正记一条 +0.3；已是正边不重复记；原来是负边/旧事件先清零再记一条 +0.3。'
      + '写「取代/被取代」时被取代卡自动搬归档，该对不再计入信号图（节点只认有效卡）；改指出来的新对由对账补 +0.3。'
      + '卡的关系字段有解析不了的坏条目时，先用 memory_card_repair 清掉再来写。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '关系从哪张卡发出（有效卡 ID）。' },
        relation: { type: 'string', enum: [...RELATION_TYPES], description: '关系类型（从 from 这一侧看）：导致／源于／取代／被取代／印证／冲突／相关。' },
        to: { type: 'string', description: '关系指向哪张卡（有效卡 ID；不能是 from 自己）。' },
      },
      required: ['from', 'relation', 'to'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      const relType = trim(args.relation)
      const fromArg = trim(args.from)
      const toArg = trim(args.to)
      let result = null
      try {
        result = await relateCards({ dir, from: args.from, type: relType, to: args.to, now: clock() })
      } catch (err) {
        /* 幂等：取代/被取代 已经生效、被取代卡已经归档时，重复调用会因「目标/来源在归档卷里」被
           relateCards 拒；这里按「已经做过」返回成功，别让记忆管理agent在超时重试时以为没写成。 */
        const msg = String(err?.message ?? err)
        if ((relType === '取代' || relType === '被取代') && /在归档卷里/.test(msg)) {
          const archivedId = relType === '取代' ? toArg : fromArg
          const activeId = relType === '取代' ? fromArg : toArg
          try {
            const archivedInfo = await getCard({ dir, id: archivedId })
            const activeInfo = await getCard({ dir, id: activeId })
            const archivedRels = archivedInfo?.card?.relations ?? []
            const activeRels = activeInfo?.card?.relations ?? []
            const done = archivedInfo?.card?.volume === 'archive' && activeInfo?.card?.volume === 'active'
              && archivedRels.some((r) => r.type === '被取代' && r.target === activeId)
              && activeRels.some((r) => r.type === '取代' && r.target === archivedId)
            if (done) {
              /* 关系上次已写成并归档过：顺手对一下信号图（幂等，失败只记 diag），再按已完成返回 */
              if (graph) await reconcileGraph()
              return {
                ok: true,
                from: fromArg,
                to: toArg,
                relation: relType,
                reverse: relType === '取代' ? '被取代' : '取代',
                already: true,
                added: [],
                archived: null,
                signal: null,
                graphReconciled: false,
                message: `这条关系已经生效：${archivedId} 已在归档卷（被 ${activeId} 取代），不用再写`,
              }
            }
          } catch { /* 回落原来的错误 */ }
        }
        return fail(err, '关系没写成')
      }
      const superseding = result.type === '取代' || result.type === '被取代'
      const baseMessage = `${result.message}${result.already ? '' : '（已重建索引）'}`
      /* 信号：卡写成功后记（先写卡、后记图）。普通关系——这对从非正变正记 +0.3（已有正边不重复记；原为负边/旧事件
         先清零再记一条）。取代/被取代：被取代卡随后搬归档、该对不再算有效边，不记；改指出来的新对由对账补。 */
      let signal = null
      if (graph && !superseding) {
        try {
          const res = await graph.ensurePositive(result.from, result.to, { at: clock() })
          signal = {
            raw: res?.pair?.raw ?? 0,
            strength: res?.pair?.strength ?? 0,
            added: res?.added === true,
            cleared: res?.cleared === true,
          }
          patchDiag({ lastSignalAt: clock().getTime(), lastSignal: { from: result.from, to: result.to, ...signal } })
        } catch (err) {
          patchDiag({ signalError: String(err?.message ?? err), signalErrorAt: clock().getTime() })
        }
      }
      const signalNote = signal
        ? (signal.added
          ? `；信号${signal.cleared ? '已清零重记 +0.3（原来不是正边）' : '记一条 +0.3'}（raw ${(Number(signal.raw) || 0).toFixed(3)}）`
          : '；这对已有正信号，不重复记')
        : ''
      /* 取代/被取代：关系写成功后自动把被取代卡搬去归档卷（用户：搬运也该给工具做，别让记忆管理agent手动搬）。
         关系已在（already）也试一次归档——上次关系写成、归档失败时，再调一次就能补上。 */
      let archived = null
      let archiveNote = ''
      if (superseding) {
        const supersededId = result.type === '取代' ? result.to : result.from
        try {
          const info = await getCard({ dir, id: supersededId })
          if (info?.card?.volume === 'active') {
            const arc = await archiveCard({ dir, id: supersededId, now: clock() })
            archived = {
              id: arc.id,
              superseder: arc.superseder,
              archiveFile: arc.archiveFile,
              activeFile: arc.activeFile,
              redirected: arc.redirected,
              added: arc.added,
              dropped: arc.dropped,
            }
            archiveNote = `；已自动把被取代卡 ${arc.id} 搬到归档卷（指向它的关系改指到 ${arc.superseder}，已重建索引）`
          } else if (info?.card?.volume === 'archive') {
            archiveNote = `；被取代卡 ${supersededId} 已在归档卷`
          }
        } catch (err) {
          const archiveError = String(err?.message ?? err)
          /* 关系已经落盘了：别报成「关系没写成」，告诉记忆管理agent再调一次 memory_card_relate 可重试归档。
             归档没成也要对一下信号图（被取代卡已失效，旧边该删）。 */
          const graphSummary = superseding && graph ? await reconcileGraph() : null
          return {
            ok: false,
            from: result.from,
            to: result.to,
            relation: result.type,
            reverse: result.reverse,
            already: result.already,
            added: result.added,
            archived: null,
            archiveError,
            signal,
            graphReconciled: Boolean(graphSummary),
            message: `关系已写好（${baseMessage}），但自动归档被取代卡 ${supersededId} 失败：${archiveError}。再调一次 memory_card_relate 可重试归档。`,
          }
        }
      }
      /* 取代/被取代 会改指别的卡的关系、并把被取代卡搬归档：卡关系变了，信号图里失效端点与缺边按对账重建
         （节点只认有效卡；原来指向旧卡的对删掉，改指出来的新对从非正变正记 +0.3）。失败只记 diag。 */
      let graphReconciled = false
      let reconcileNote = ''
      if (superseding && graph) {
        const summary = await reconcileGraph()
        if (summary) {
          graphReconciled = true
          reconcileNote = '；被取代卡搬归档后该对不再计入信号图，改指关系已对账重建'
        }
      }
      return {
        ok: true,
        from: result.from,
        to: result.to,
        relation: result.type,
        reverse: result.reverse,
        already: result.already,
        added: result.added,
        archived,
        signal,
        graphReconciled,
        message: `${baseMessage}${signalNote}${archiveNote}${reconcileNote}`,
      }
    },
  }

  /* ---------------- 6. memory_card_add ---------------- */
  const addTool = {
    name: 'memory_card_add',
    description: '新建一张记忆管理agent卡（总结卡、想法卡、分裂出来的新卡）：编号（Q-）、作者 记忆管理agent、重要度 3、来源 记忆管理agent 都由工具写定，'
      + '你不用自己编 ID。日期可写点或范围；关键词 3～5 个；情绪不知道写「平静」。'
      + '写完自动重建索引。要带关系的话，建完再用 memory_card_relate 声明（只声明一次）。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '标题（短句）。' },
        date: { type: 'string', description: '日期：YYYY-MM-DD HH:MM，或 YYYY-MM-DD HH:MM … 至今 / … 今后 / YYYY-MM-DD HH:MM 起 至 YYYY-MM-DD HH:MM 止。' },
        status: { type: 'string', enum: [...STATUSES], description: '状态：已结清／进行中／待验证。' },
        emotion: { type: 'string', description: '情绪 1～2 个，逗号分隔；不知道写「平静」（默认）。' },
        face: { type: 'string', description: '可选表情（同一个表情表里的词）。' },
        keywords: { type: 'array', items: { type: 'string' }, description: '关键词 3～5 个（对话里出现过的词）。' },
        summary: { type: 'string', description: '概括（一句话）。' },
        body: { type: 'string', description: '正文（两三句，关键原话照抄）。' },
      },
      required: ['title', 'date', 'status', 'keywords', 'summary', 'body'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      try {
        const result = await addMemoryManagerCard({
          dir,
          now: clock(),
          title: args.title,
          date: args.date,
          status: args.status,
          emotion: args.emotion,
          face: args.face,
          keywords: args.keywords,
          summary: args.summary,
          body: args.body,
        })
        return {
          ok: true,
          id: result.id,
          title: result.card.title,
          date: result.card.date,
          status: result.card.status,
          author: result.card.author,
          source: result.card.source,
          importance: result.card.importance,
          message: `新建记忆管理agent卡 ${result.id}｜${result.card.title}（作者：${result.card.author}、重要度：${result.card.importance}、来源：${result.card.source}；已重建索引）`,
        }
      } catch (err) {
        return fail(err, '卡没写成')
      }
    },
  }

  /* ---------------- 7. memory_verdicts_list ---------------- */
  const verdictsTool = {
    name: 'memory_verdicts_list',
    description: '读压缩器落盘的状态判决（card-updates-YYYY-MM.md，只读；你不改判决文件）：默认给每张卡最新一条'
      + '（同一张卡多条以最新为准），标出卡当前状态和是否留档；给 cardId 就给这张卡的**全部**判决（按批次先后）。'
      + '判决只是压缩器按当时那段对话出的建议，核过再改卡。',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '只看这张卡的全部判决（给卡 ID）。' },
        month: { type: 'string', description: '只看某个月的判决：YYYY-MM（例如 2026-12）。' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '默认给最新多少张卡（默认 20，仅未给 cardId 时生效）。' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      try {
        const month = trim(args.month)
        if (month && !/^\d{4}-\d{2}$/.test(month)) throw new Error(`month 要写 YYYY-MM：${month}`)
        const verdicts = await readVerdicts({ dir, month: month || null })
        const all = await readAllCards({ dir })
        const sup = supersededIds(all)
        const byId = new Map(all.map((c) => [c.id, c]))

        const cardId = trim(args.cardId)
        if (cardId) {
          const mine = verdicts.updates.filter((u) => u.id === cardId)
          const card = byId.get(cardId)
          const lines = []
          if (card) {
            const effective = card.volume === 'active' && !sup.has(cardId)
            const tail = effective ? '有效' : `留档，跳过复核；取代它的有效卡：${resolveEffectiveCard(cardId, all)?.id ?? '找不到'}`
            lines.push(`卡：${card.id}｜${card.title || '（无标题）'}｜当前状态：${card.status || '—'}｜${tail}`)
          } else {
            lines.push(`卡：${cardId}（记忆库里没有这张卡）`)
          }
          if (!mine.length) {
            lines.push('这张卡还没有判决。')
          } else {
            lines.push(`全部判决（${mine.length} 条，旧→新）：`)
            for (const u of mine) lines.push(`- 批次 ${u.stamp || '—'}：${u.status}｜依据：${u.basis || '—'}`)
            const last = mine[mine.length - 1]
            lines.push(`最新一条：${last.status}（批次 ${last.stamp || '—'}，依据：${last.basis || '—'}）`)
          }
          return {
            ok: true,
            cardId,
            card: card ? { id: card.id, title: card.title, status: card.status, effective: card.volume === 'active' && !sup.has(cardId) } : null,
            updates: mine,
            latest: mine.length ? mine[mine.length - 1] : null,
            message: lines.join('\n'),
          }
        }

        const entries = Object.keys(verdicts.latest)
          .map((id) => ({ id, u: verdicts.latest[id], card: byId.get(id) }))
          .sort((x, y) => String(y.u.stamp ?? '').localeCompare(String(x.u.stamp ?? '')) || x.id.localeCompare(y.id))
        const lim = clampLimit(args.limit, 20, 1, 100)
        const shown = entries.slice(0, lim)
        const lines = []
        if (!entries.length) {
          lines.push('还没有判决（card-updates-YYYY-MM.md 不存在或没有判决行）。')
        } else {
          lines.push(`最新判决：共 ${entries.length} 张卡有判决，显示 ${shown.length} 条（同一张卡多条以最新为准）`)
          for (const { id, u, card } of shown) {
            if (!card) {
              lines.push(`- ${id}｜（记忆库里没有这张卡）｜判决：${u.status}｜依据：${u.basis || '—'}｜批次 ${u.stamp || '—'}`)
              continue
            }
            const effective = card.volume === 'active' && !sup.has(id)
            const state = effective ? `当前状态：${card.status || '—'}` : `留档（当前状态：${card.status || '—'}，跳过复核）`
            lines.push(`- ${id}｜${card.title || '（无标题）'}｜${state}｜判决：${u.status}｜依据：${u.basis || '—'}｜批次 ${u.stamp || '—'}`)
          }
        }
        return {
          ok: true,
          total: entries.length,
          shown: shown.length,
          latest: shown.map(({ id, u, card }) => ({
            id,
            title: card?.title ?? '',
            cardStatus: card?.status ?? '',
            effective: card ? card.volume === 'active' && !sup.has(id) : false,
            status: u.status,
            basis: u.basis,
            stamp: u.stamp,
          })),
          message: lines.join('\n'),
        }
      } catch (err) {
        return fail(err)
      }
    },
  }

  /* ---------------- 8. memory_cards_check ---------------- */
  const checkTool = {
    name: 'memory_cards_check',
    description: '跑记忆卡体检（只读，不改卡、不改图）。三块：'
      + '①机械校验：重复 ID、缺字段、状态/来源/重要度/日期非法、关系写法/悬空/不对称/自引、索引不一致、久挂进行中、孤立卡，'
      + '另单列提醒（关系指向留档旧卡）；'
      + '②信号项（只读信号图）：悬空信号端点算问题（图里的边/存疑挂着已不是有效卡的端点，该跑对账）、存疑对列提醒（留到夜里验）；'
      + '③粗筛候选：重复/可合并/相关三组，只有 ID+标题+一句为什么，每类默认最多 5 条、可关掉或只要某类。'
      + '候选只是线索（不占看卡/改卡额度，不替你做决定）；查真假用 memory_cards_search / memory_card_get。修卡用 update / relate。',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '只报这些卡相关的条目（判定仍按全库算；索引缺失这类全局项照报）。' },
        staleDays: { type: 'integer', minimum: 1, maximum: 365, description: `「进行中」挂超过多少天算久（默认 ${DEFAULT_STALE_DAYS} 天）。` },
        includeCandidates: { type: 'boolean', description: '是否输出粗筛候选（默认 true；false = 只看机械校验）。' },
        candidateTypes: { type: 'array', items: { type: 'string', enum: [...CANDIDATE_KINDS] }, description: '只要哪几类候选：duplicate（重复）/ merge（可合并）/ related（相关）；不传/空 = 全要。' },
        candidateLimit: { type: 'integer', minimum: 1, maximum: 20, description: '每类候选最多列几条（默认 5，最多 20）。' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      try {
        const report = await checkCards({
          dir,
          now: clock(),
          staleDays: args.staleDays ?? DEFAULT_STALE_DAYS,
          ids: Array.isArray(args.ids) ? args.ids : null,
          includeCandidates: args.includeCandidates !== false,
          candidateTypes: Array.isArray(args.candidateTypes) ? args.candidateTypes : null,
          candidateLimit: args.candidateLimit ?? 5,
        })
        const lines = []
        lines.push(`体检（${report.at}）：活跃 ${report.counts.active} 张 / 归档 ${report.counts.archive} 张 / 有效 ${report.counts.effective} 张；问题 ${report.issues.length} 条，提醒 ${report.hints.length} 条。`)
        if (report.issues.length) {
          lines.push('机械校验问题：')
          for (const it of report.issues) lines.push(`- [${it.kind}] ${it.id}：${it.message}`)
        } else {
          lines.push('机械校验：没有问题。')
        }
        if (report.hints.length) {
          lines.push('提醒（不是问题）：')
          for (const h of report.hints) lines.push(`- [${h.kind}] ${h.id}：${h.message}`)
        }
        if (report.signal) {
          const s = report.signal
          lines.push(s.available
            ? `信号图（只读）：边 ${s.edges} 条、存疑 ${s.suspects} 对、悬空端点 ${s.dangling} 个`
            : `信号图（只读）：没读成（${s.error || '未知错误'}）`)
        }
        if (report.candidates) {
          const labels = { duplicate: '重复候选', merge: '可合并候选', related: '相关候选' }
          lines.push(`粗筛候选（只是线索、不占看卡/改卡额度；每类最多 ${report.candidates.limit} 条；对错自己用 search/get 核）：`)
          let any = false
          for (const kind of CANDIDATE_KINDS) {
            const list = report.candidates[kind] ?? []
            const found = report.candidates.found?.[kind] ?? list.length
            if (!list.length && !found) continue
            any = true
            lines.push(`${labels[kind]}（${list.length}${found > list.length ? ` / 共 ${found}` : ''} 条）：`)
            for (const c of list) lines.push(`- ${c.a.id}｜${c.a.title || '（无标题）'} ↔ ${c.b.id}｜${c.b.title || '（无标题）'}：${c.reason}`)
            if (found > list.length) lines.push(`  （同类还有 ${found - list.length} 条没列；要更多把 candidateLimit 调大或按 type 单独看）`)
          }
          if (!any) lines.push('（没有粗筛候选）')
        }
        return { ok: true, report, message: lines.join('\n') }
      } catch (err) {
        return fail(err, '体检没跑成')
      }
    },
  }

  /* ---------------- 9. memory_worklist_get ---------------- */
  const worklistGetTool = {
    name: 'memory_worklist_get',
    description: '取/重取一个核验任务（只给一个任务，不是整张清单；可以重复调，之间不丢进度）。'
      + '常规任务（一张新卡一个任务）：newCard 全文只给一次、pairs 待验对（它 × 旧卡，或后备的旧-旧对，带理由与当前信号）、'
      + 'cards 去重后的候选旧卡全文（任务已带全文，读这些不算看卡额度）；这张新卡的对全交完才出队、才带下一张新卡。'
      + '夜间任务：pair 一对卡 + 理由 + 来源 + 当前信号 + 两张卡全文。没有任务返回 done。'
      + '20w 真实 token 到上限时返回 done / reason:"context-limit"，不再给任务。'
      + '拿到任务后逐对判，用 memory_verify_submit 交；关系类型按 a → b 写，判「有关」必须给类型与依据。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output,
    async execute(_args = {}, exec = {}) {
      if (!worklist || typeof worklist.getTask !== 'function') return { ok: false, message: '未接线' }
      const p = pressureOf(exec)
      if (p?.over === true) return overResult(p)
      try {
        const task = await worklist.getTask()
        if (!task || task.done) return { ok: true, ...(task ?? { done: true, reason: 'done' }), done: true, message: doneMessage(task) }
        return { ok: true, ...task, message: taskMessage(task) }
      } catch (err) {
        return fail(err, '任务单没取成')
      }
    },
  }

  /* ---------------- 10. memory_verify_submit ---------------- */
  const verifySubmitTool = {
    name: 'memory_verify_submit',
    description: `交核验判决（写卡 + 写信号图；一条或一批，单次最多 ${SUBMIT_MAX_BATCH} 条）：每项 {a, b, 判定:'有关'|'无关'|'存疑', 关系?, 依据?}；`
      + '也可以直接给单个 a、b、判定、关系、依据。'
      + '三态三操作：有关→按 a → b 给七型之一，卡上这对没有等价关系就改成新类型一条并补反向/对称、信号记 +0.3（类型相同只叠加 +0.3）；'
      + '无关→删掉两边关系、信号记 −0.3；存疑→不写卡、不改信号、记进存疑表留到夜里验。每对都必须写依据（存进验证日志）。'
      + '当前任务没做完：返回里带还剩哪些对；做完了：直接带下一个任务（常规下一张新卡、夜间下一对），不用再 get；'
      + '夜间一次只能交当前这一对。20w 真实 token 到上限时：这一批判决照常落盘，但不再给下一任务（done / context-limit）。'
      + '有关写不进、报「关系字段有无法解析的条目」时，先用 memory_card_repair 清掉坏条目再交。',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: SUBMIT_MAX_BATCH,
          description: `一批判决（1–${SUBMIT_MAX_BATCH} 条）；每条 {a, b, 判定, 关系?, 依据?}。`,
          items: {
            type: 'object',
            properties: {
              a: { type: 'string', description: '卡 A 的 ID（关系方向按 a → b）' },
              b: { type: 'string', description: '卡 B 的 ID' },
              判定: { type: 'string', enum: [...VERIFY_VERDICTS], description: '三态：有关／无关／存疑' },
              关系: { type: 'string', enum: [...RELATION_TYPES], description: '判定「有关」时必填：七型之一（方向按 a → b）' },
              依据: { type: 'string', description: '必写：来自哪张卡的哪句话/片段/事实，怎么看出这个判定与类型' },
            },
            required: ['a', 'b', '判定'],
            additionalProperties: false,
          },
        },
        a: { type: 'string', description: '单条形式：卡 A 的 ID（与 b、判定 一起给；或改用 items）' },
        b: { type: 'string', description: '单条形式：卡 B 的 ID' },
        判定: { type: 'string', enum: [...VERIFY_VERDICTS], description: '单条形式：三态：有关／无关／存疑' },
        关系: { type: 'string', enum: [...RELATION_TYPES], description: '单条形式：判定「有关」时必填：七型之一（方向按 a → b）' },
        依据: { type: 'string', description: '单条形式：必写的依据' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args = {}, exec = {}) {
      if (!worklist || typeof worklist.submit !== 'function') return { ok: false, message: '未接线' }
      const items = Array.isArray(args.items)
        ? args.items
        : (args.items && typeof args.items === 'object' ? [args.items]
          : (args.a !== undefined || args.b !== undefined || args.判定 !== undefined
            ? [{ a: args.a, b: args.b, 判定: args.判定, 关系: args.关系, 依据: args.依据 }]
            : []))
      if (!items.length) return { ok: false, message: `判决没交上：要给 items 数组（1–${SUBMIT_MAX_BATCH} 条）或单条 a、b、判定` }
      const p = pressureOf(exec)
      try {
        const res = await worklist.submit(items)
        const over = p?.over === true
        const results = Array.isArray(res?.results) ? res.results : []
        const applied = Number(res?.applied) || 0
        const next = over
          ? { done: true, reason: 'context-limit', pressure: { pressureTokens: p?.pressureTokens ?? null, contextWindow: p?.contextWindow ?? null, limitTokens: p?.limitTokens ?? null } }
          : res?.next
        const remaining = over ? [] : (Array.isArray(res?.remaining) ? res.remaining : [])
        const lines = []
        lines.push(`交了 ${items.length} 条：落盘 ${applied} 条${items.length > applied ? `，没落 ${items.length - applied} 条` : ''}`)
        for (const r of results) {
          if (r.ok) lines.push(`- ✓ ${r.a} ↔ ${r.b}：${r.判定}${r.关系 ? `（${r.关系}）` : ''} → ${r.outcome ?? r.结果 ?? '已落'}${r.signal != null ? `，信号 ${Number(r.signal).toFixed(2)}` : ''}`)
          else lines.push(`- ✗ ${r.a} ↔ ${r.b}：${r.判定} → ${r.error || '没落上'}`)
        }
        if (over) {
          lines.push(overResult(p).message)
        } else {
          if (remaining.length) {
            lines.push(`当前任务还剩 ${remaining.length} 对：${remaining.map((r) => `${r.a}↔${r.b}`).join('、')}（继续判，再用 memory_verify_submit 交）`)
          }
          if (next?.done) lines.push(doneMessage(next))
          else if (next) {
            lines.push('')
            lines.push('【下一任务（直接接着判，不用再 get）】')
            lines.push(taskMessage(next))
          }
        }
        return {
          ok: true,
          applied,
          results,
          remaining,
          next,
          done: next?.done === true,
          ...(over ? { reason: 'context-limit', pressure: next.pressure } : {}),
          message: lines.join('\n'),
        }
      } catch (err) {
        return fail(err, '判决没交上')
      }
    },
  }

  /* ---------------- 11. memory_signal_get ---------------- */
  const signalGetTool = {
    name: 'memory_signal_get',
    description: '只读查信号（不改卡、不改图）：给 a、b 查这一对的事件/强度/是否存疑；或给一张卡（card 或 id）查点亮度（挑点用）与正边邻居。'
      + '图按无向对记；正边=有关、负边=已证实无关、0=没验过；事件每次 ±0.3、7 天半衰，显示强度削到 ±1。'
      + '卡上正边的真相源是「关系」；负边/未验证只在图里。用来核对「当前信号」或挑点，不写任何东西。',
    parameters: {
      type: 'object',
      properties: {
        a: { type: 'string', description: '一对卡的 A 卡 ID（与 b 一起给）' },
        b: { type: 'string', description: '一对卡的 B 卡 ID' },
        card: { type: 'string', description: '一张卡的 ID（查点亮度与正边邻居；与 id 二选一）' },
        id: { type: 'string', description: '同 card：一张卡的 ID' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      if (!graph) return { ok: false, message: '未接线' }
      const a = trim(args.a)
      const b = trim(args.b)
      const id = trim(args.card) || trim(args.id)
      try {
        if (a && b) {
          const pair = await graph.getPair(a, b, { at: clock() })
          return {
            ok: true,
            mode: 'pair',
            a: pair.a,
            b: pair.b,
            raw: pair.raw,
            strength: pair.strength,
            events: pair.events,
            suspect: pair.suspect,
            message: `信号 ${pair.a} ↔ ${pair.b}：${signalLabel(pair)}\n（只读；正边真相源是卡上的「关系」，负边/未验证只在图里。）`,
          }
        }
        if (a || b) return { ok: false, message: '查一对要同时给 a 和 b；查一张卡给 card 或 id' }
        if (!id) return { ok: false, message: '要给一对卡（a、b）或一张卡（card／id）' }
        const brightness = await graph.pointBrightness(id, { at: clock() })
        const neighbors = await graph.neighbors(id, { at: clock() })
        let info = null
        try {
          const found = await getCard({ dir, id })
          if (found) info = { title: found.card.title, effective: found.effective, volume: found.card.volume }
        } catch { info = null }
        const lines = []
        lines.push(`卡 ${id}${info ? `｜${info.title || '（无标题）'}（${info.effective ? '有效' : '留档'}）` : '（记忆库里没有这张卡）'}`)
        lines.push(`点亮度：${Number(brightness).toFixed(3)}（正边强度 ×1 + 负边强度 ×0.001，不削平）`)
        if (neighbors.length) {
          lines.push(`正边邻居 ${neighbors.length} 个（强度从强到弱）：`)
          for (const n of neighbors) lines.push(`- ${n.id}｜强度 ${Number(n.strength).toFixed(3)}（raw ${Number(n.raw).toFixed(3)}）`)
        } else {
          lines.push('正边邻居：没有')
        }
        lines.push('（只读；挑点用点亮度，沿边读引用正边邻居。）')
        return { ok: true, mode: 'card', id, brightness, neighbors, card: info, message: lines.join('\n') }
      } catch (err) {
        return fail(err, '信号没查到')
      }
    },
  }

  /* ---------------- 12. memory_card_repair ---------------- */
  const repairTool = {
    name: 'memory_card_repair',
    description: '修一张有效卡的「关系」字段：删掉指定的、解析不了的条目。'
      + '只能删 memory_card_get 里「关系里解析不了的条目」列出的坏条目；合法关系一条不动，别的坏条目也留着；'
      + '删完关系字段空了就删掉该字段，写完重建索引。'
      + '只负责清坏条目，不猜该连谁；看清上下文后要建立关系，照常用 memory_card_relate 写。'
      + '遇到「关系字段有无法解析的条目」写不了关系时，先用 memory_card_get 看坏条目原文，再调这个删掉它。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要修的卡 ID（必须是有效卡）。' },
        drop: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: '要删的坏条目原文，照 memory_card_get 的「关系里解析不了的条目」原样抄，例如「相关 → —」。',
        },
      },
      required: ['id', 'drop'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}) {
      try {
        const id = trim(args.id)
        if (!id) throw new Error('id 不能为空')
        const drop = Array.isArray(args.drop) ? args.drop : (typeof args.drop === 'string' ? [args.drop] : [])
        const result = await repairCardRelations({ dir, id, drop, now: clock() })
        const lines = [`修好了 ${id}：删掉读不懂的条目 ${result.removed.join('、')}（已重建索引）`]
        if (result.remaining.length) {
          lines.push(`还剩读不懂的条目：${result.remaining.map((e) => `${e.raw}（${e.reason}）`).join('；')}`)
        }
        lines.push('要建立关系，照常用 memory_card_relate 写。')
        return { ok: true, id, removed: result.removed, remaining: result.remaining, message: lines.join('\n') }
      } catch (err) {
        return fail(err, '关系没修成')
      }
    },
  }

  return [
    listTool, searchTool, getTool, updateTool, relateTool, addTool, verdictsTool, checkTool,
    worklistGetTool, verifySubmitTool, signalGetTool, repairTool,
  ]
}
