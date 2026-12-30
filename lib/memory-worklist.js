/**
 * 核验任务单状态机（`lib/memory-worklist.js`）：程序选对、记忆管理agent只判；**一次只发一个任务**。
 *
 * 口径见 `docs/03-计划/记忆信号.md` §3.1/3.2/3.3、交接已定 50/51：
 *
 *   常规（新卡批）：一张 pending 新卡一个任务，队列里的对一次给全（`pendingCardIds` 队首）：
 *     ① 推送候选：队首新卡全文跑 `recall.pushCandidates`（宽参数：封顶 20、≥第一名×0.45、
 *        第一名<1.0 整轮不给、时间过滤照旧），排除自身/留档/被取代/别的 pending 新卡/已有正负信号对/存疑对；
 *     ② 5 个未验证点：新卡与别的有效卡（不含 pending 新卡）里系数＝0 且不在存疑表的，按对方点亮度降序取 5；
 *     ③ 后备：新卡一个未验证点都没有时，在旧卡（有效、非 pending）里挑「最亮且身上有未验证边」的一张，
 *        取它的 5 条未验证边（按对方点亮度）；这些旧-旧对也算在这张新卡的队列里；
 *     ④ 队首新卡的队列全部验完 → 从 `pendingCardIds` 出队，它从此算旧卡，下一张新卡可以和它成对。
 *     任何任务至多含一张 pending 新卡；新-新对推迟到其中一张离开 pending 才可能出现。
 *
 *   夜间（单独规则，22:30 由 memoryManager 调度；`beginNight` 幂等开始/续跑当天夜跑）：
 *     ① 先验存疑表里的对（`graph.suspects()`，两端有效、非「两张 pending 新卡」）；存疑占 30 次计数；
 *     ② 起点：从「有正边的有效卡」里随机抽 3 个（去重；不足全取；用注入随机源，seed 记进状态）；
 *     ③ DFS：沿正边走，深度 ≤3；每条正边走之前独立试跳跃（p=0.5×clamp(s,0,1)）：
 *          - 跳：目标先从「当前点的推送候选里与当前点没有正边」的点按点亮度挑，没有再从其余没有正边的点
 *            里挑最亮；跳后验无关 → 回原本要去的点、**跳过到达验证、不计数**、继续深搜；验有关 → 从跳点
 *            继续深搜；存疑 → 记下来，按「回原本要去的点」继续；
 *          - 不跳：沿边到 v，以 p=clamp(1−clamp(s),0,1) 决定到达时验不验（验则 +1 计数）；
 *     ④ 每晚最多 30 次验证（**计的是真正交给记忆管理agent判的夜间对**：旧边复核/跳跃发现/存疑复核/到达验证；
 *        被跳过的到达验证不计；存疑占 1 次）；到 30 或 DFS 走完 → `done`，submit 返回 `{done:true}`；
 *     ⑤ 也是一次只发一对：`submit` 记完这一对直接返回下一对（或 done），不额外 `get`。
 *     新-新对（两张都在 pending）一律跳过；起点/跳跃目标/到达对都过这道检查。
 *
 *   状态文件：`<记忆管理agent工作区>/signal-worklist.json`（临时文件＋rename；读写失败只记 diag，不抛到 DSH 事件上）。
 *   锁：和卡、信号图共用 `lib/memory-lock.js` 的目录锁（可重入）；进程内按目录串行。
 *   pending 队列：由 host 注入 `pending: { list(): string[]|Promise<string[]>, done(id): void|Promise<void> }`
 *     （接 memory-manager.js 的 `getPendingCardIds` / `dequeuePendingCard`）；没注入时兜底直接读写
 *     `memory-manager-state.json` 的 `pendingCardIds` 字段（只动这一个字段，读改写）。
 *   20w 上下文上限由工具层用 memory-manager.js 的 `readContextPressure` 判；本模块不读 session。
 *
 * 导出给工具/根（B1 的 memory_worklist_get / memory_verify_submit 调）：
 *   `createWorklist({ dir, graph, recall, now, random, diag, pending }) → { getTask, submit, beginNight, stateFile, dir }`
 *   `getTask()` → 任务对象或 `{done:true, reason}`；
 *   `submit(items)` → `{ applied, results, remaining, next }`；
 *   `beginNight({at?, seed?})` → `{ active, done, day, seed, resumed, current, verifiedCount }`。
 *
 * 任务对象：
 *   常规：`{ mode:'regular', newCard:{id,title,status,text}, pairs:[{a,b,理由,当前信号}], cards:{[旧卡ID]:全文}, remaining }`
 *   夜间：`{ mode:'night', pair:{a,b}, 理由, 来源, 当前信号, cards:{[a]:全文,[b]:全文}, night:{day,seed,verifiedCount,max}, remaining:1 }`
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { withDirLock } from './memory-lock.js'
import { DEFAULT_MEMORY_DIR, effectiveCards, readAllCards, RELATION_TYPES } from './memory-cards.js'
import { formatCardFull } from './recall-cards.js'
import { normalizeVerdict, verifyPair } from './memory-verify.js'

/** 任务单状态文件（记忆管理agent工作区根目录下）。 */
export const WORKLIST_STATE_FILE = 'signal-worklist.json'

/** `memory_verify_submit` 单次最多条数（已定 51）。 */
export const SUBMIT_MAX_BATCH = 15

/** 常规：新卡挑几个未验证点。 */
export const UNVERIFIED_POINTS = 5

/** 常规后备：旧卡身上取几条未验证边。 */
export const FALLBACK_PAIRS = 5

/** 推送候选封顶（与 recall-cards 的 PUSH_MAX 同值；超了 recall 自己也会夹）。 */
export const PUSH_CANDIDATE_LIMIT = 20

/** 夜间：随机起点个数。 */
export const NIGHT_START_POINTS = 3

/** 夜间：每晚最多验证次数。 */
export const NIGHT_MAX_VERIFY = 30

/** 夜间：DFS 最大深度。 */
export const NIGHT_MAX_DEPTH = 3

/** 任务单状态文件格式版本。 */
const WORKLIST_VERSION = 1

/** 记忆管理agent状态文件名（兜底读写 pendingCardIds 用；正常走 host 注入的 pending 适配器）。 */
const MEMORY_MANAGER_STATE_FILE = 'memory-manager-state.json'

/* ---------------- 小工具 ---------------- */

function toMs(value, fallback) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value === 'function') return toMs(value(), fallback)
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

const clamp01 = (x) => Math.max(0, Math.min(1, Number.isFinite(Number(x)) ? Number(x) : 0))
const cmpId = (x, y) => (x < y ? -1 : x > y ? 1 : 0)

/** 两个卡 ID 的无向对键（与信号图的 `A|B` 同序）。 */
function pairKey(a, b) {
  const x = String(a ?? '')
  const y = String(b ?? '')
  return x < y ? `${x}|${y}` : `${y}|${x}`
}

/** 本地日期 `YYYY-MM-DD`（「本地每天 22:30–23:59 一次」按本地日算）。 */
function dayOf(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 两张卡都在 pending 新卡队列里 → 这一对推迟（任务至多含一张 pending 新卡）。 */
const pairAllowed = (a, b, pendingSet) => !(pendingSet.has(a) && pendingSet.has(b))

/** 可复现随机数：mulberry32；状态存 `night.rngState`（跨 submit 续跑也确定）。 */
function nextRandom(night) {
  let a = (night.rngState >>> 0)
  a = (a + 0x6d2b79f5) | 0
  let t = Math.imul(a ^ (a >>> 15), 1 | a)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  night.rngState = a
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

function shuffleInPlace(list, night) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRandom(night) * (i + 1))
    const tmp = list[i]
    list[i] = list[j]
    list[j] = tmp
  }
  return list
}

function emptyState() {
  return { version: WORKLIST_VERSION, updatedAt: null, regular: null, night: null }
}

const strList = (value) => (Array.isArray(value) ? value.filter((x) => typeof x === 'string' && x) : [])

function normalizeState(raw) {
  const state = emptyState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state
  if (Number(raw.version) && Number(raw.version) > WORKLIST_VERSION) return state
  state.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : null

  const reg = raw.regular
  if (reg && typeof reg === 'object' && typeof reg.cardId === 'string' && Array.isArray(reg.pairs)) {
    state.regular = {
      cardId: reg.cardId,
      openedAt: Number.isFinite(reg.openedAt) ? reg.openedAt : null,
      pairs: reg.pairs
        .filter((p) => p && typeof p.a === 'string' && typeof p.b === 'string' && p.a && p.b)
        .map((p) => ({ a: p.a, b: p.b, 理由: String(p.理由 ?? '') })),
    }
  }

  const n = raw.night
  if (n && typeof n === 'object' && typeof n.day === 'string' && n.day) {
    state.night = {
      day: n.day,
      seed: Number.isFinite(n.seed) ? n.seed : 0,
      rngState: Number.isFinite(n.rngState) ? n.rngState : 0,
      startedAt: Number.isFinite(n.startedAt) ? n.startedAt : null,
      updatedAt: Number.isFinite(n.updatedAt) ? n.updatedAt : null,
      done: n.done === true,
      finishedAt: Number.isFinite(n.finishedAt) ? n.finishedAt : null,
      verifiedCount: Math.max(0, Math.trunc(Number(n.verifiedCount) || 0)),
      starts: strList(n.starts),
      suspects: Array.isArray(n.suspects)
        ? n.suspects.filter((s) => s && typeof s.a === 'string' && typeof s.b === 'string').map((s) => ({ a: s.a, b: s.b, 理由: String(s.理由 ?? '') }))
        : [],
      visited: strList(n.visited),
      stack: Array.isArray(n.stack) ? n.stack.filter((a) => a && typeof a === 'object' && typeof a.op === 'string') : [],
      current: n.current && typeof n.current.a === 'string' && typeof n.current.b === 'string'
        ? { a: n.current.a, b: n.current.b, 理由: String(n.current.理由 ?? ''), 来源: String(n.current.来源 ?? '') }
        : null,
      continuation: n.continuation && typeof n.continuation === 'object' && typeof n.continuation.kind === 'string'
        ? n.continuation
        : null,
    }
  }
  return state
}

/* ---------------- 工厂 ---------------- */

/**
 * 建任务单句柄。所有公开方法都走目录锁、读写 `signal-worklist.json`。
 *
 * @param {object} opts
 * @param {string} [opts.dir] - 记忆管理agent工作区（记忆库）目录；工具参数改不了
 * @param {object} opts.graph - `createSignalGraph({dir})` 句柄（必需）
 * @param {Function} opts.recall - `createRecall({dir, signal})` 的返回值（pushCandidates 挂在上面）；缺了推送/跳跃候选就空
 * @param {() => number|Date} [opts.now] - 注入时钟（测试钉死）
 * @param {() => number} [opts.random] - 注入随机源（夜间 seed 从这里抽；测试可钉死）
 * @param {object} [opts.diag] - `/pets/diag` 那类诊断对象；挂 `diag.memoryWorklist`
 * @param {{ list?: () => string[]|Promise<string[]>, done?: (id: string) => void|Promise<void> }} [opts.pending]
 *   - pending 队列适配器；不做时兜底读写 `memory-manager-state.json` 的 `pendingCardIds`
 * @returns {{ getTask: Function, submit: Function, beginNight: Function, stateFile: string, dir: string }}
 */
export function createWorklist({
  dir = DEFAULT_MEMORY_DIR,
  graph,
  recall = null,
  now = () => Date.now(),
  random = Math.random,
  diag = null,
  pending = null,
} = {}) {
  if (!graph || typeof graph.pairs !== 'function') throw new Error('createWorklist 需要信号图句柄（createSignalGraph 的返回值）')
  const workDir = resolve(String(dir || DEFAULT_MEMORY_DIR))
  const stateFile = join(workDir, WORKLIST_STATE_FILE)
  const clock = () => toMs(now, Date.now())
  const pendingAdapter = pending && (typeof pending.list === 'function' || typeof pending.done === 'function') ? pending : null
  let tmpSeq = 0

  /* ---- diag ---- */
  const patchDiag = (patch) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memoryWorklist && typeof diag.memoryWorklist === 'object' ? diag.memoryWorklist : {}
    diag.memoryWorklist = { ...prev, ...patch, updatedAt: clock() }
  }
  const noteError = (err, tag) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memoryWorklist && typeof diag.memoryWorklist === 'object' ? diag.memoryWorklist : {}
    diag.memoryWorklist = {
      ...prev,
      errors: (Number(prev.errors) || 0) + 1,
      lastError: `${tag}: ${String(err?.message ?? err)}`,
      lastErrorAt: clock(),
      updatedAt: clock(),
    }
  }

  /* ---- 状态文件读写（调用方已持锁） ---- */
  async function loadState() {
    let text
    try {
      text = await readFile(stateFile, 'utf8')
    } catch (err) {
      if (err?.code !== 'ENOENT') noteError(err, 'state-read')
      return emptyState()
    }
    try {
      return normalizeState(JSON.parse(text))
    } catch (err) {
      noteError(err, 'state-parse')
      return emptyState()
    }
  }

  async function saveState(state) {
    state.version = WORKLIST_VERSION
    state.updatedAt = clock()
    const tmp = `${stateFile}.tmp-${process.pid}-${Date.now().toString(36)}-${tmpSeq += 1}`
    let cleanup = false
    try {
      await mkdir(workDir, { recursive: true })
      cleanup = true
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      await rename(tmp, stateFile)
      cleanup = false
      return true
    } catch (err) {
      if (cleanup) { try { await unlink(tmp) } catch { /* 已经 rename 走或没写成 */ } }
      noteError(err, 'state-write')
      return false
    }
  }

  /* ---- pendingCardIds 适配器 / 兜底 ---- */
  async function readMemoryManagerPending() {
    try {
      const raw = JSON.parse(await readFile(join(workDir, MEMORY_MANAGER_STATE_FILE), 'utf8'))
      return Array.isArray(raw?.pendingCardIds) ? raw.pendingCardIds.filter((s) => typeof s === 'string' && s) : []
    } catch { return [] }
  }

  async function writeMemoryManagerPending(list) {
    const file = join(workDir, MEMORY_MANAGER_STATE_FILE)
    let raw = {}
    try { raw = JSON.parse(await readFile(file, 'utf8')) } catch { raw = {} }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
    raw.pendingCardIds = list
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${tmpSeq += 1}`
    let cleanup = false
    try {
      await mkdir(workDir, { recursive: true })
      cleanup = true
      await writeFile(tmp, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
      await rename(tmp, file)
      cleanup = false
      return true
    } catch (err) {
      if (cleanup) { try { await unlink(tmp) } catch { /* 没写成 */ } }
      noteError(err, 'pending-write')
      return false
    }
  }

  async function pendingList() {
    let list = []
    if (pendingAdapter && typeof pendingAdapter.list === 'function') {
      try { list = await pendingAdapter.list() } catch (err) {
        noteError(err, 'pending-list')
        list = await readMemoryManagerPending()
      }
    } else {
      list = await readMemoryManagerPending()
    }
    const seen = new Set()
    const out = []
    for (const id of Array.isArray(list) ? list : []) {
      const s = String(id ?? '').trim()
      if (!s || seen.has(s)) continue
      seen.add(s)
      out.push(s)
    }
    return out
  }

  async function pendingDone(id) {
    if (pendingAdapter && typeof pendingAdapter.done === 'function') {
      try { await pendingAdapter.done(id); return true } catch (err) { noteError(err, 'pending-done'); return false }
    }
    const list = await readMemoryManagerPending()
    if (!list.includes(id)) return true
    return await writeMemoryManagerPending(list.filter((x) => x !== id))
  }

  /* ---- 卡 / 图读取（调用方已持锁） ---- */
  async function loadCtx() {
    const all = await readAllCards({ dir: workDir })
    const eff = effectiveCards(all)
    return {
      all,
      eff,
      byId: new Map(eff.map((c) => [c.id, c])),
      effective: new Set(eff.map((c) => c.id)),
      titleById: new Map(all.map((c) => [c.id, c.title])),
    }
  }

  /** memory-cards 的卡 → recall-cards 的 `formatCardFull` 认得的样子（字段同口径）。 */
  function viewCard(card) {
    const range = card.dateRange ?? {}
    return {
      id: card.id,
      title: card.title,
      date: card.date,
      dateKind: range.kind,
      dateStart: range.start,
      dateEnd: range.end,
      status: card.status,
      body: card.body,
      relations: Array.isArray(card.relations) ? card.relations : [],
    }
  }

  /** 卡全文（召回/任务单/邻居工具同一格式）。 */
  function fullText(card, ctx) {
    if (!card) return ''
    return formatCardFull(viewCard(card), { titleOf: ctx.titleById })
  }

  async function readSnapshot(at) {
    const map = new Map()
    try {
      const list = await graph.pairs({ at })
      for (const p of Array.isArray(list) ? list : []) {
        if (!p || typeof p.a !== 'string' || typeof p.b !== 'string') continue
        map.set(pairKey(p.a, p.b), p)
      }
    } catch (err) { noteError(err, 'snapshot') }
    return map
  }

  const entryOf = (snapshot, a, b) => snapshot.get(pairKey(a, b)) ?? null
  const isUnverified = (snapshot, a, b) => {
    const e = entryOf(snapshot, a, b)
    return !e || (e.raw === 0 && !e.suspect)
  }
  const hasPositive = (snapshot, a, b) => {
    const e = entryOf(snapshot, a, b)
    return Boolean(e && e.raw > 0)
  }
  const isSuspect = (snapshot, a, b) => {
    const e = entryOf(snapshot, a, b)
    return Boolean(e && e.suspect)
  }
  function signalView(snapshot, a, b) {
    const e = entryOf(snapshot, a, b)
    return {
      raw: e?.raw ?? 0,
      strength: e?.strength ?? 0,
      events: Array.isArray(e?.events) ? e.events : [],
      suspect: e?.suspect ?? null,
    }
  }

  async function brightnessMap(ids, at) {
    const map = new Map()
    for (const id of ids) {
      let b = 0
      try { b = await graph.pointBrightness(id, { at }) } catch (err) { noteError(err, 'brightness') }
      map.set(id, Number.isFinite(b) ? b : 0)
    }
    return map
  }

  /* ==================== 常规（新卡批） ==================== */

  /**
   * 为队首新卡建队列：推送候选 + 5 个未验证点（或后备旧卡 5 条未验证边）。
   * 排除：自身、别的 pending 新卡、已有正负信号对、存疑对。
   */
  async function buildRegularPairs({ card, ctx, at, snapshot, pendingSet }) {
    const selfId = card.id
    const pairs = []
    const seen = new Set()
    const addPair = (a, b, 理由) => {
      const k = pairKey(a, b)
      if (seen.has(k)) return false
      seen.add(k)
      pairs.push({ a, b, 理由 })
      return true
    }
    const oldIds = ctx.eff.map((c) => c.id).filter((id) => id !== selfId && !pendingSet.has(id))

    // ① 推送候选（宽参数；recall 自己排除自身/留档/被取代，这里再按图/存疑/pending 过滤）
    if (recall && typeof recall.pushCandidates === 'function') {
      try {
        const res = await recall.pushCandidates({
          text: fullText(card, ctx),
          at,
          limit: PUSH_CANDIDATE_LIMIT,
          selfId,
          exclude: [...pendingSet].filter((id) => id !== selfId),
        })
        for (const c of Array.isArray(res?.cards) ? res.cards : []) {
          const id = String(c?.id ?? '')
          if (!id || id === selfId || pendingSet.has(id) || !ctx.effective.has(id)) continue
          if (!isUnverified(snapshot, selfId, id)) continue
          addPair(selfId, id, '推送候选')
        }
      } catch (err) { noteError(err, 'push') }
    }

    // ② 5 个未验证点（该卡与别的有效卡，不含 pending 新卡；系数 0 且不在存疑表）
    const unverified = oldIds.filter((id) => isUnverified(snapshot, selfId, id))
    if (unverified.length) {
      const bright = await brightnessMap(unverified, at)
      unverified.sort((x, y) => (bright.get(y) - bright.get(x)) || cmpId(x, y))
      for (const id of unverified.slice(0, UNVERIFIED_POINTS)) addPair(selfId, id, '未验证点')
      return pairs
    }

    // ③ 后备：旧卡里「最亮且身上有未验证边」的一张，取它的 5 条未验证边（按对方点亮度）
    const hubs = oldIds.filter((id) => oldIds.some((o) => o !== id && isUnverified(snapshot, id, o)))
    if (!hubs.length) return pairs
    const hubBright = await brightnessMap(hubs, at)
    hubs.sort((x, y) => (hubBright.get(y) - hubBright.get(x)) || cmpId(x, y))
    const hub = hubs[0]
    const nbrs = oldIds.filter((o) => o !== hub && isUnverified(snapshot, hub, o))
    const nbrBright = await brightnessMap(nbrs, at)
    nbrs.sort((x, y) => (nbrBright.get(y) - nbrBright.get(x)) || cmpId(x, y))
    for (const other of nbrs.slice(0, FALLBACK_PAIRS)) addPair(hub, other, '后备未验证边')
    return pairs
  }

  /** 常规任务视图：新卡全文一次、候选旧卡全文去重、待验对逐条列（带当前信号）。 */
  function regularTaskView(t, ctx, snapshot) {
    const newCard = ctx.byId.get(t.cardId)
    if (!newCard) return null
    const pairs = t.pairs.map((p) => ({
      a: p.a,
      b: p.b,
      理由: p.理由,
      当前信号: signalView(snapshot, p.a, p.b),
    }))
    const cards = {}
    const seen = new Set()
    for (const p of t.pairs) {
      for (const id of [p.a, p.b]) {
        if (id === t.cardId || seen.has(id)) continue
        seen.add(id)
        const c = ctx.byId.get(id)
        if (c) cards[id] = fullText(c, ctx)
      }
    }
    return {
      mode: 'regular',
      newCard: { id: newCard.id, title: newCard.title, status: newCard.status, text: fullText(newCard, ctx) },
      pairs,
      cards,
      remaining: pairs.length,
    }
  }

  /** 常规取任务：有进行中的任务就续上；没有就开队首新卡；没有 pending 就 done。 */
  async function regularGet(state, ctx, at) {
    for (let guard = 0; guard < 100; guard += 1) {
      const pendingIds = await pendingList()
      const activePending = pendingIds.filter((id) => ctx.effective.has(id))
      const pendingSet = new Set(activePending)
      const snapshot = await readSnapshot(at)

      if (state.regular) {
        const t = state.regular
        if (!pendingIds.includes(t.cardId) || !ctx.effective.has(t.cardId) || !ctx.byId.has(t.cardId)) {
          // 新卡已不在 pending / 已失效：丢弃任务；若还在 pending 里就出队（失效卡不再验）
          state.regular = null
          await saveState(state)
          if (pendingIds.includes(t.cardId)) await pendingDone(t.cardId)
          continue
        }
        const before = t.pairs.length
        t.pairs = t.pairs.filter((p) => ctx.effective.has(p.a) && ctx.effective.has(p.b) && ctx.byId.has(p.a) && ctx.byId.has(p.b))
        if (t.pairs.length !== before) await saveState(state)
        if (!t.pairs.length) {
          state.regular = null
          await saveState(state)
          await pendingDone(t.cardId)
          continue
        }
        const task = regularTaskView(t, ctx, snapshot)
        if (task) return task
        state.regular = null
        await saveState(state)
        continue
      }

      if (!pendingIds.length) return { done: true, reason: 'no-pending' }
      const headId = pendingIds[0]
      if (!ctx.effective.has(headId) || !ctx.byId.has(headId)) {
        await pendingDone(headId)
        continue
      }
      const card = ctx.byId.get(headId)
      const pairs = await buildRegularPairs({ card, ctx, at, snapshot, pendingSet })
      if (!pairs.length) {
        // 一个可验对都没有（如库里只有这张新卡）：队列算验完，直接出队
        await pendingDone(headId)
        continue
      }
      state.regular = { cardId: headId, openedAt: at, pairs: pairs.map(({ a, b, 理由 }) => ({ a, b, 理由 })) }
      await saveState(state)
      const task = regularTaskView(state.regular, ctx, snapshot)
      if (task) return task
      state.regular = null
      await saveState(state)
    }
    return { done: true, reason: 'stuck' }
  }

  /* ==================== 夜间 ==================== */

  function finishNight(night, at) {
    night.done = true
    night.finishedAt = at
    night.updatedAt = at
    night.current = null
    night.continuation = null
  }

  async function nightTaskView(night, ctx, at) {
    const cur = night.current
    const ca = ctx.byId.get(cur.a)
    const cb = ctx.byId.get(cur.b)
    if (!ca || !cb) throw new Error(`夜间核验的卡已不是有效卡：${[cur.a, cur.b].join('、')}`)
    let snap = null
    try { snap = await graph.getPair(cur.a, cur.b, { at }) } catch (err) { noteError(err, 'night-pair') }
    return {
      mode: 'night',
      pair: { a: cur.a, b: cur.b },
      理由: cur.理由 || '夜间核验',
      来源: cur.来源 || '',
      当前信号: {
        raw: snap?.raw ?? 0,
        strength: snap?.strength ?? 0,
        events: Array.isArray(snap?.events) ? snap.events : [],
        suspect: snap?.suspect ?? null,
      },
      cards: { [cur.a]: fullText(ca, ctx), [cur.b]: fullText(cb, ctx) },
      night: { day: night.day, seed: night.seed, verifiedCount: night.verifiedCount, max: NIGHT_MAX_VERIFY },
      remaining: 1,
    }
  }

  /** 跳跃目标：先看当前点的推送候选里「没有正边」的点（按点亮度），没有再看其余没有正边的点。 */
  async function pickJumpTarget({ u, ctx, at, pendingSet, snapshot }) {
    const snap = snapshot ?? await readSnapshot(at)
    const eligible = (id) => id && id !== u && ctx.effective.has(id) && !hasPositive(snap, u, id) && pairAllowed(u, id, pendingSet)
    const pick = async (ids) => {
      const list = ids.filter(eligible)
      if (!list.length) return null
      const bright = await brightnessMap(list, at)
      list.sort((x, y) => (bright.get(y) - bright.get(x)) || cmpId(x, y))
      return list[0]
    }
    const candIds = []
    if (recall && typeof recall.pushCandidates === 'function') {
      try {
        const res = await recall.pushCandidates({
          text: fullText(ctx.byId.get(u), ctx),
          at,
          limit: PUSH_CANDIDATE_LIMIT,
          selfId: u,
          exclude: [...pendingSet].filter((id) => id !== u),
        })
        for (const c of Array.isArray(res?.cards) ? res.cards : []) candIds.push(String(c?.id ?? ''))
      } catch (err) { noteError(err, 'jump-push') }
    }
    const fromPush = await pick(candIds)
    if (fromPush) return fromPush
    return await pick(ctx.eff.map((c) => c.id))
  }

  /** 提交后按这一对的判决推进 DFS：跳后无关→回原本要去的点（跳过到达验证）；有关→从跳点继续。 */
  function applyContinuation(night, continuation, verdict) {
    if (!continuation || typeof continuation !== 'object') return
    if (continuation.kind === 'walk') {
      night.stack.push({ op: 'descend', u: continuation.v, depth: continuation.depth + 1 })
    } else if (continuation.kind === 'jump') {
      if (verdict === '有关') night.stack.push({ op: 'descend', u: continuation.w, depth: continuation.depth + 1 })
      else night.stack.push({ op: 'descend', u: continuation.v, depth: continuation.depth + 1 })
    }
    // kind === 'suspect'：验完继续原来的栈
  }

  /**
   * 推进夜间状态机直到给出下一对（或 done）。栈里每条动作都要么被消耗、要么产出一对。
   * 动作：suspect（存疑复核）/ descend（到点展开正边）/ edge（沿边：先试跳跃，再到达验证）。
   */
  async function processNight(state, ctx, at) {
    const night = state.night
    if (!night) return
    const activePending = await pendingList()
    const pendingSet = new Set(activePending.filter((id) => ctx.effective.has(id)))
    for (let guard = 0; guard < 2000; guard += 1) {
      if (night.done || night.current) return
      if (night.verifiedCount >= NIGHT_MAX_VERIFY) { finishNight(night, at); return }
      const action = night.stack.pop()
      if (!action) { finishNight(night, at); return }

      if (action.op === 'suspect') {
        const a = String(action.a ?? '')
        const b = String(action.b ?? '')
        if (!a || !b || a === b) continue
        if (!ctx.effective.has(a) || !ctx.effective.has(b)) continue
        if (!pairAllowed(a, b, pendingSet)) continue
        const snapshot = await readSnapshot(at)
        if (!isSuspect(snapshot, a, b)) continue // 整理时已清掉存疑，不用再验
        night.current = { a, b, 理由: '存疑复核', 来源: '存疑' }
        night.continuation = { kind: 'suspect' }
        return
      }

      if (action.op === 'descend') {
        const u = String(action.u ?? '')
        const depth = Number(action.depth) || 0
        if (!u || depth > NIGHT_MAX_DEPTH) continue
        if (night.visited.includes(u)) continue
        if (!ctx.effective.has(u)) continue
        night.visited.push(u)
        let nbrs = []
        try { nbrs = await graph.neighbors(u, { at }) } catch (err) { noteError(err, 'night-neighbors') }
        for (let i = nbrs.length - 1; i >= 0; i -= 1) {
          const n = nbrs[i]
          const v = String(n?.id ?? '')
          if (!v || v === u) continue
          const s = Number.isFinite(Number(n?.strength)) ? Number(n.strength) : 0
          night.stack.push({ op: 'edge', u, v, s, depth })
        }
        continue
      }

      if (action.op === 'edge') {
        const u = String(action.u ?? '')
        const v = String(action.v ?? '')
        const s = Number.isFinite(Number(action.s)) ? Number(action.s) : 0
        const depth = Number(action.depth) || 0
        if (!u || !v || u === v) continue
        if (depth + 1 > NIGHT_MAX_DEPTH) continue
        if (!ctx.effective.has(u) || !ctx.effective.has(v)) continue
        if (!pairAllowed(u, v, pendingSet)) continue

        // 每条正边独立试跳跃：p = 0.5 × clamp(s, 0, 1)
        if (nextRandom(night) < 0.5 * clamp01(s)) {
          const target = await pickJumpTarget({ u, ctx, at, pendingSet, snapshot: await readSnapshot(at) })
          if (target) {
            night.current = { a: u, b: target, 理由: '跳跃发现', 来源: '跳跃' }
            night.continuation = { kind: 'jump', u, v, w: target, depth }
            return
          }
        }
        // 不跳：沿边到 v；到达时以 p = clamp(1 − clamp(s), 0, 1) 决定验不验
        if (nextRandom(night) < clamp01(1 - clamp01(s))) {
          night.current = { a: u, b: v, 理由: '旧边复核', 来源: '旧边' }
          night.continuation = { kind: 'walk', u, v, depth }
          return
        }
        night.stack.push({ op: 'descend', u: v, depth: depth + 1 })
        continue
      }
    }
    finishNight(night, at)
  }

  /* ==================== 提交 ==================== */

  function normalizeItems(items) {
    const arr = Array.isArray(items) ? items : (items && typeof items === 'object' ? [items] : [])
    if (!arr.length) throw new Error('没有可提交的判决（至少一条）')
    if (arr.length > SUBMIT_MAX_BATCH) throw new Error(`单次最多提交 ${SUBMIT_MAX_BATCH} 条判决（现在 ${arr.length} 条）`)
    return arr.map((raw, i) => {
      if (!raw || typeof raw !== 'object') throw new Error(`第 ${i + 1} 条判决不是对象`)
      const a = String(raw.a ?? raw.from ?? '').trim()
      const b = String(raw.b ?? raw.to ?? '').trim()
      if (!a || !b) throw new Error(`第 ${i + 1} 条判决缺少卡 ID（a、b）`)
      if (a === b) throw new Error(`第 ${i + 1} 条判决的 a、b 是同一张卡：${a}`)
      const verdict = normalizeVerdict(raw.判定 ?? raw.verdict ?? raw.结果)
      const relation = String(raw.关系 ?? raw.relation ?? raw.type ?? '').trim()
      const evidence = String(raw.依据 ?? raw.evidence ?? '').trim()
      return { a, b, 判定: verdict, 关系: relation, 依据: evidence }
    })
  }

  const remainingOf = (task) => {
    if (!task || task.done) return []
    if (task.mode === 'night') return [{ a: task.pair.a, b: task.pair.b }]
    return (task.pairs ?? []).map(({ a, b }) => ({ a, b }))
  }

  async function submitRegular(state, ctx, at, items) {
    const results = []
    let applied = 0
    const t = state.regular
    if (!t) {
      for (const item of items) results.push({ a: item.a, b: item.b, 判定: item.判定, ok: false, error: '当前没有待提交的常规任务' })
      const next = await regularGet(state, ctx, at)
      return { applied: 0, results, remaining: remainingOf(next), next }
    }
    let curCtx = ctx
    const used = new Set()
    for (const item of items) {
      const key = pairKey(item.a, item.b)
      const pair = t.pairs.find((p) => pairKey(p.a, p.b) === key)
      if (!pair || used.has(key)) {
        results.push({ a: item.a, b: item.b, 判定: item.判定, ok: false, error: pair ? '这一对已经提交过了' : '这一对不在当前任务里' })
        continue
      }
      used.add(key)
      if (item.判定 === '有关' && !RELATION_TYPES.includes(item.关系)) {
        results.push({ a: item.a, b: item.b, 判定: item.判定, 关系: item.关系 || '', ok: false, error: `判定「有关」必须给关系类型（只能 ${RELATION_TYPES.join('／')}）` })
        continue
      }
      // 端点已不是有效卡（记忆管理agent在整理时归档/取代了）：这一对无法再验，从队列里丢掉
      if (!curCtx.effective.has(item.a) || !curCtx.effective.has(item.b) || !curCtx.byId.has(item.a) || !curCtx.byId.has(item.b)) {
        t.pairs = t.pairs.filter((p) => pairKey(p.a, p.b) !== key)
        results.push({ a: item.a, b: item.b, 判定: item.判定, ok: false, skipped: true, error: '端点已不是有效卡，这一对从队列里丢掉' })
        await saveState(state)
        continue
      }
      try {
        const out = await verifyPair({
          dir: workDir, graph,
          a: item.a, b: item.b, verdict: item.判定, relation: item.关系, evidence: item.依据,
          now: at, source: 'regular', diag,
        })
        applied += 1
        t.pairs = t.pairs.filter((p) => pairKey(p.a, p.b) !== key)
        results.push({
          a: item.a, b: item.b, 判定: item.判定, 关系: item.关系 || '',
          ok: true, outcome: out.outcome, 结果: out.outcome,
          signal: out.signal?.strength ?? 0,
        })
        await saveState(state)
        // 改型可能写入 取代/被取代 让卡失效：重读一次，后面的对按最新有效卡判
        curCtx = await loadCtx()
      } catch (err) {
        results.push({ a: item.a, b: item.b, 判定: item.判定, ok: false, error: String(err?.message ?? err) })
      }
    }

    // 这一批里若改型写了 取代/被取代 让剩余卡失效：把这类对从队列里丢掉（下一批不会再验）
    const beforePrune = t.pairs.length
    t.pairs = t.pairs.filter((p) => curCtx.effective.has(p.a) && curCtx.effective.has(p.b) && curCtx.byId.has(p.a) && curCtx.byId.has(p.b))
    if (t.pairs.length !== beforePrune) await saveState(state)

    // 队列空了 → 新卡出队（它从此算旧卡），直接带下一张新卡的任务
    let next
    if (!t.pairs.length) {
      state.regular = null
      await saveState(state)
      await pendingDone(t.cardId)
      next = await regularGet(state, curCtx, at)
    } else {
      await saveState(state)
      const snapshot = await readSnapshot(at)
      next = regularTaskView(t, curCtx, snapshot)
      if (!next) next = await regularGet(state, curCtx, at)
    }
    patchDiag({
      lastSubmit: { at, mode: 'regular', applied, total: items.length, cardId: t.cardId, remaining: next.done ? 0 : remainingOf(next).length },
      mode: next.done ? 'idle' : next.mode,
    })
    return { applied, results, remaining: remainingOf(next), next }
  }

  /** 夜跑推进后给下一任务（done 或下一对）：submit 与失效跳过共用。 */
  async function afterNight(state, night, at, ctx2) {
    if (!night.done && night.current) return await nightTaskView(night, ctx2, at)
    return { done: true, reason: 'night-complete', day: night.day, seed: night.seed, verifiedCount: night.verifiedCount }
  }

  async function submitNight(state, ctx, at, night, items) {
    const results = []
    let applied = 0
    let verdictApplied = null
    const cur = night.current

    // 整理时把当前这一对的卡归档/取代了：跳过这一对、接着走（不计数）
    if (!ctx.effective.has(cur.a) || !ctx.effective.has(cur.b) || !ctx.byId.has(cur.a) || !ctx.byId.has(cur.b)) {
      night.current = null
      night.continuation = null
      await saveState(state)
      const ctx2 = await loadCtx()
      await processNight(state, ctx2, at)
      await saveState(state)
      const next = await afterNight(state, night, at, ctx2)
      return {
        applied: 0,
        results: [{ a: cur.a, b: cur.b, 判定: '', ok: false, skipped: true, error: '当前这一对的卡已不是有效卡，已跳过' }],
        remaining: remainingOf(next),
        next,
      }
    }

    const curKey = pairKey(cur.a, cur.b)
    const used = new Set()
    for (const item of items) {
      const key = pairKey(item.a, item.b)
      if (key !== curKey) {
        results.push({ a: item.a, b: item.b, 判定: item.判定, ok: false, error: '夜间一次只交当前这一对' })
        continue
      }
      if (used.has(key)) {
        results.push({ a: item.a, b: item.b, 判定: item.判定, ok: false, error: '这一对已经提交过了' })
        continue
      }
      used.add(key)
      if (item.判定 === '有关' && !RELATION_TYPES.includes(item.关系)) {
        results.push({ a: item.a, b: item.b, 判定: item.判定, 关系: item.关系 || '', ok: false, error: `判定「有关」必须给关系类型（只能 ${RELATION_TYPES.join('／')}）` })
        continue
      }
      try {
        const out = await verifyPair({
          dir: workDir, graph,
          a: item.a, b: item.b, verdict: item.判定, relation: item.关系, evidence: item.依据,
          now: at, source: 'night', diag,
        })
        applied += 1
        verdictApplied = item.判定
        results.push({
          a: item.a, b: item.b, 判定: item.判定, 关系: item.关系 || '',
          ok: true, outcome: out.outcome, 结果: out.outcome,
          signal: out.signal?.strength ?? 0,
        })
      } catch (err) {
        results.push({ a: item.a, b: item.b, 判定: item.判定, ok: false, error: String(err?.message ?? err) })
      }
    }

    if (!applied) {
      // 一条都没落：不改计数/不推进，下一步重发同一对
      await saveState(state)
      const next = await nightTaskView(night, ctx, at)
      return { applied: 0, results, remaining: remainingOf(next), next }
    }

    night.verifiedCount += 1
    const continuation = night.continuation
    night.current = null
    night.continuation = null
    applyContinuation(night, continuation, verdictApplied)
    await saveState(state)

    // 写盘后重读卡/图再推进（改型/删边会改图与卡）
    const ctx2 = await loadCtx()
    await processNight(state, ctx2, at)
    await saveState(state)

    const next = await afterNight(state, night, at, ctx2)
    patchDiag({
      lastSubmit: { at, mode: 'night', applied, total: items.length, verifiedCount: night.verifiedCount, remaining: next.done ? 0 : 1 },
      mode: next.done ? 'idle' : 'night',
      night: { day: night.day, seed: night.seed, verifiedCount: night.verifiedCount, done: night.done },
    })
    return { applied, results, remaining: remainingOf(next), next }
  }

  /* ==================== 公开方法 ==================== */

  /* 和卡、信号图共用同一把目录锁（计划 §2.3）：同目录的读改写排成一队。
     锁可重入：submit 持锁 → verifyPair 卡层/图方法还在同一条调用链里，直接执行不排队。
     注意锁内不要用 `Promise.all` 并发调会读改写同目录的函数（重入直通，并发重入不串行）。 */
  const inLock = (fn) => withDirLock(workDir, fn)

  /** 取/重取一个任务：当天夜跑未完成先给夜间对；否则常规 pending 队首新卡；都没有 `{done:true}`。 */
  const getTask = () => inLock(async () => {
    const at = clock()
    const state = await loadState()
    const ctx = await loadCtx()
    try {
      const today = dayOf(at)
      let night = state.night && state.night.day === today && !state.night.done ? state.night : null
      if (night) {
        // 当前这一对的卡在整理时被归档/取代：跳过它接着走
        if (night.current && (!ctx.effective.has(night.current.a) || !ctx.effective.has(night.current.b))) {
          night.current = null
          night.continuation = null
        }
        if (!night.current) await processNight(state, ctx, at)
        if (night.current) {
          const task = await nightTaskView(night, ctx, at)
          await saveState(state)
          patchDiag({ mode: 'night', night: { day: night.day, seed: night.seed, verifiedCount: night.verifiedCount, done: false, starts: night.starts.length }, lastTask: { mode: 'night', a: night.current.a, b: night.current.b } })
          return task
        }
        await saveState(state)
        night = null
        if (state.night?.day === today && state.night.done) {
          patchDiag({ mode: 'idle', night: { day: state.night.day, seed: state.night.seed, verifiedCount: state.night.verifiedCount, done: true } })
        }
      }
      const task = await regularGet(state, ctx, at)
      if (!task.done) {
        patchDiag({ mode: 'regular', lastTask: { mode: 'regular', cardId: task.newCard?.id, remaining: task.remaining } })
      } else {
        patchDiag({ mode: 'idle', lastTask: { done: true, reason: task.reason } })
      }
      return task
    } catch (err) {
      noteError(err, 'getTask')
      throw err
    }
  })

  /** 交判决（一条或数组，≤15）：逐条写卡和信号；当前任务做完/没做完都在返回里带下一任务或剩余对。 */
  const submit = (items) => inLock(async () => {
    const at = clock()
    const list = normalizeItems(items)
    const state = await loadState()
    const ctx = await loadCtx()
    try {
      const today = dayOf(at)
      const night = state.night && state.night.day === today && !state.night.done ? state.night : null
      if (night) {
        if (!night.current) await processNight(state, ctx, at)
        if (night.current) return await submitNight(state, ctx, at, night, list)
        // 夜跑刚走完 → 这一批落到常规（若没有常规任务会给错误 + 下一任务）
        await saveState(state)
      }
      return await submitRegular(state, ctx, at, list)
    } catch (err) {
      noteError(err, 'submit')
      throw err
    }
  })

  /**
   * 开始/续跑当天的夜跑（幂等）：当天已有夜跑 → 续跑（不重置 DFS/计数）；已完成 → no-op；
   * 新的一天 → 3 起点 + 存疑队列。返回 `{active, done, day, seed, resumed, current, verifiedCount, starts, suspects}`。
   */
  const beginNight = ({ at, seed } = {}) => inLock(async () => {
    const when = toMs(at, clock())
    const day = dayOf(when)
    const state = await loadState()
    const ctx = await loadCtx()
    try {
      const existing = state.night && state.night.day === day ? state.night : null
      if (existing) {
        if (existing.done) {
          patchDiag({ mode: 'idle', night: { day: existing.day, seed: existing.seed, verifiedCount: existing.verifiedCount, done: true } })
          return { active: false, done: true, day, seed: existing.seed, resumed: true, current: null, verifiedCount: existing.verifiedCount, starts: existing.starts.length, startIds: existing.starts.slice(), suspects: existing.suspects.length }
        }
        if (!existing.current) await processNight(state, ctx, when)
        await saveState(state)
        const done = existing.done
        patchDiag({
          mode: done ? 'idle' : 'night',
          night: { day: existing.day, seed: existing.seed, verifiedCount: existing.verifiedCount, done, starts: existing.starts.length, suspects: existing.suspects.length, resumed: true },
        })
        return {
          active: !done,
          done,
          day,
          seed: existing.seed,
          resumed: true,
          current: existing.current ? { a: existing.current.a, b: existing.current.b } : null,
          verifiedCount: existing.verifiedCount,
          starts: existing.starts.length,
          startIds: existing.starts.slice(),
          suspects: existing.suspects.length,
        }
      }

      // 新的一天：全新的夜跑（seed 没给就从注入的 random 抽一次；抽到就记进状态，可复现）
      let seedNum
      if (Number.isFinite(Number(seed))) {
        seedNum = Number(seed) >>> 0
      } else {
        const draw = typeof random === 'function' ? Number(random()) : Math.random()
        seedNum = Math.floor((Number.isFinite(draw) ? Math.abs(draw) % 1 : 0.5) * 0x7fffffff) >>> 0
      }
      const night = {
        day,
        seed: seedNum,
        rngState: seedNum >>> 0,
        startedAt: when,
        updatedAt: when,
        done: false,
        finishedAt: null,
        verifiedCount: 0,
        starts: [],
        suspects: [],
        visited: [],
        stack: [],
        current: null,
        continuation: null,
      }
      state.night = night

      const snapshot = await readSnapshot(when)
      const pendingListNow = (await pendingList()).filter((id) => ctx.effective.has(id))
      const pendingSet = new Set(pendingListNow)

      // 存疑对先验（留到夜里的「已审无关/存疑」欠账）
      const suspects = []
      try {
        for (const s of await graph.suspects()) {
          const a = String(s?.a ?? '')
          const b = String(s?.b ?? '')
          if (!a || !b || a === b) continue
          if (!ctx.effective.has(a) || !ctx.effective.has(b)) continue
          if (!pairAllowed(a, b, pendingSet)) continue
          suspects.push({ a, b, 理由: String(s?.reason ?? '') || '存疑复核' })
        }
      } catch (err) { noteError(err, 'night-suspects') }
      night.suspects = suspects

      // 起点：有正边的有效卡里随机抽 3 个（去重；不足全取）
      const posIds = new Set()
      for (const p of snapshot.values()) {
        if (!p || !(p.raw > 0)) continue
        if (ctx.effective.has(p.a)) posIds.add(p.a)
        if (ctx.effective.has(p.b)) posIds.add(p.b)
      }
      const candidates = [...posIds].sort(cmpId)
      shuffleInPlace(candidates, night)
      const starts = candidates.slice(0, NIGHT_START_POINTS)
      night.starts = starts

      const actions = [
        ...suspects.map((s) => ({ op: 'suspect', a: s.a, b: s.b, 理由: s.理由 })),
        ...starts.map((u) => ({ op: 'descend', u, depth: 0 })),
      ]
      night.stack = actions.reverse()

      await processNight(state, ctx, when)
      await saveState(state)
      const done = night.done
      patchDiag({
        mode: done ? 'idle' : 'night',
        night: { day, seed: seedNum, verifiedCount: night.verifiedCount, done, starts: starts.length, suspects: suspects.length, resumed: false },
      })
      return {
        active: !done,
        done,
        day,
        seed: seedNum,
        resumed: false,
        current: night.current ? { a: night.current.a, b: night.current.b } : null,
        verifiedCount: night.verifiedCount,
        starts: starts.length,
        startIds: starts.slice(),
        suspects: suspects.length,
      }
    } catch (err) {
      noteError(err, 'beginNight')
      throw err
    }
  })

  return { getTask, submit, beginNight, stateFile, dir: workDir }
}
