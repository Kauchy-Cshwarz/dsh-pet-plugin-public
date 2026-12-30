/**
 * 记忆信号图（`signal-graph.json`）：卡与卡之间的边信号，记忆管理agent核验与沿边召回共用。
 *
 * 口径见 `docs/03-计划/记忆信号.md` §2.1/2.2/2.3、§4/§5，以及交接已定 50：
 *   · 节点只认有效卡；一条无向对只存一份，`A|B`（两个 ID 排序后用 `|` 连）→ 事件数组 `[{t, d}]`。
 *   · 事件步长 ±0.3，`t` 毫秒时间戳；原始强度 `raw = Σ d·2^(-(at-t)/7天)`（7 天半衰，**内部不削平**）；
 *     显示/概率/排序用 `strength = clamp(raw, -1, 1)`。
 *   · 点亮度（挑点用）＝对每条相邻边取原始值：正边 ×1、负边 ×0.001，再求和（原始值求和，不削平）。
 *   · 三态：不变 → 叠一条 +0.3；改型 → 清空该对事件再记一条 +0.3；无关 → 清空再记 −0.3
 *     （**原来就是负边则不再清，直接再叠一条 −0.3**）；存疑只进 `suspects`，不改事件、不改系数。
 *   · 每一对**从非正变正**时只记一次 +0.3（`ensurePositive`）：正反关系是同一对，不重复记；
 *     原为负/有旧事件先清空再记一条。**事件本身不去重**：同一时刻两次独立验证就是两条事件。
 *   · `suspects: [{a, b, reason, at}]`：不算系数、不改信号；三态写图与 `ensurePositive` 会顺手清掉
 *     该对存疑（判决已下）；`addEvent` / `clearPair` 这种低层操作不动存疑。
 *   · 正边的真相源是卡上的 `关系`；负边、未验证只存在图里。
 *     `reconcile` 会删掉失效端点（归档/被取代/删卡）的边与存疑、删掉没有卡上关系支撑的正边、
 *     给每个关系对 `ensurePositive`、清掉已确认关系对的存疑；负边保留。
 *
 * 写盘：临时文件 + `rename`；所有读写都在 `lib/memory-lock.js` 的目录锁里（卡、图、任务单共用），
 * **不缓存**（每次现读盘，多个实例/多个调用方看到的都是同一份）。读/写失败只记 `diag.memorySignal`、
 * 不抛到调用方（参数不合法才抛）。`at` 可传毫秒数或 Date，省略用注入的 `now` 时钟。
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { withDirLock } from './memory-lock.js'

/** 图文件名（记忆管理agent工作区根目录下）。 */
export const SIGNAL_GRAPH_FILE = 'signal-graph.json'

/** 图文件格式版本。 */
export const SIGNAL_VERSION = 1

/** 一条事件的步长：+0.3 或 -0.3。 */
export const SIGNAL_STEP = 0.3

/** 半衰期：7 天（毫秒）。 */
export const SIGNAL_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000

/** 默认记忆库目录（和 `memory-cards.DEFAULT_MEMORY_DIR` 同值；这里不 import 它，防环）。 */
const DEFAULT_MEMORY_DIR = join(homedir(), '.dsh-pet', 'memory')

/** 点亮度里负边的权重（正边 ×1，负边 ×0.001）。 */
const NEGATIVE_BRIGHTNESS_WEIGHT = 0.001

/** 空图（文件不存在 / 读不出来时的初值）。 */
function emptyState() {
  return { version: SIGNAL_VERSION, updatedAt: null, seededAt: null, edges: {}, suspects: [] }
}

/* ---------------- 时间 / 对 / 事件（纯函数） ---------------- */

/** 把毫秒数 / Date / 函数 / 数字串 / 日期串归一成毫秒数；认不出来就用 fallback。 */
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

/** 无向对规范化：两个 ID 排序后用 `|` 连；空 ID / 自指抛错。 */
function pairOf(a, b) {
  const left = String(a ?? '').trim()
  const right = String(b ?? '').trim()
  if (!left || !right) throw new Error('信号对需要两个卡 ID')
  if (left === right) throw new Error(`信号对不能是同一张卡：${left}`)
  return left < right
    ? { a: left, b: right, key: `${left}|${right}` }
    : { a: right, b: left, key: `${right}|${left}` }
}

/** 从 `A|B` 键还原规范化对。 */
function pairFromKey(key) {
  const raw = String(key ?? '')
  const idx = raw.indexOf('|')
  if (idx <= 0 || idx === raw.length - 1) throw new Error(`信号对键不合法：${raw || '(空)'}`)
  return pairOf(raw.slice(0, idx), raw.slice(idx + 1))
}

/** 事件按 t 升序（稳定排序；同一时刻保留写入顺序）。 */
function sortEvents(events) {
  return [...events].sort((x, y) => x.t - y.t)
}

/** 原始强度：Σ d·2^(-(at-t)/7天)，不削平。 */
function rawAt(events, at) {
  let sum = 0
  for (const ev of events ?? []) {
    if (!ev || !Number.isFinite(ev.t) || !Number.isFinite(ev.d)) continue
    sum += ev.d * Math.pow(2, -(at - ev.t) / SIGNAL_HALF_LIFE_MS)
  }
  return sum
}

/** 显示/排序用强度：clamp(raw, -1, 1)。 */
function clampSignal(raw) {
  const s = Math.max(-1, Math.min(1, raw))
  return s === 0 ? 0 : s
}

function isStep(d) {
  return d === SIGNAL_STEP || d === -SIGNAL_STEP
}

/* ---------------- 图 state 读写辅助 ---------------- */

/** 把磁盘上的 JSON 归一成图 state；不合法的记录跳过并计数（不丢整个文件）。 */
function normalizeState(raw) {
  const state = emptyState()
  let dropped = 0
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state, dropped: 1 }
  state.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : null
  state.seededAt = Number.isFinite(raw.seededAt) ? raw.seededAt : null
  const rawEdges = raw.edges && typeof raw.edges === 'object' && !Array.isArray(raw.edges) ? raw.edges : {}
  for (const [key, list] of Object.entries(rawEdges)) {
    let pair
    try { pair = pairFromKey(key) } catch { dropped += 1; continue }
    if (!Array.isArray(list)) { dropped += 1; continue }
    const events = []
    for (const ev of list) {
      if (!ev || typeof ev !== 'object') { dropped += 1; continue }
      const t = Number(ev.t)
      const d = Number(ev.d)
      if (!Number.isFinite(t) || !isStep(d)) { dropped += 1; continue }
      events.push({ t, d })
    }
    if (!events.length) continue
    const existing = state.edges[pair.key] ?? []
    state.edges[pair.key] = sortEvents([...existing, ...events])
  }
  const byKey = new Map()
  for (const s of Array.isArray(raw.suspects) ? raw.suspects : []) {
    if (!s || typeof s !== 'object') { dropped += 1; continue }
    let pair
    try { pair = pairOf(s.a, s.b) } catch { dropped += 1; continue }
    const at = Number(s.at)
    byKey.set(pair.key, { a: pair.a, b: pair.b, reason: String(s.reason ?? ''), at: Number.isFinite(at) ? at : null })
  }
  state.suspects = [...byKey.values()]
  return { state, dropped }
}

function findSuspectIndex(state, pair) {
  return state.suspects.findIndex((s) => s.a === pair.a && s.b === pair.b)
}

/** 清掉某对全部事件，返回清掉的条数。 */
function clearEventsOf(state, pair) {
  const had = state.edges[pair.key]
  delete state.edges[pair.key]
  return Array.isArray(had) ? had.length : 0
}

/** 给某对追加一条事件（保持按 t 排序）。 */
function pushEvent(state, pair, d, at) {
  const list = state.edges[pair.key] ?? []
  list.push({ t: at, d })
  state.edges[pair.key] = sortEvents(list)
}

/** 删掉某对存疑，返回是否删了。 */
function removeSuspectOf(state, pair) {
  const idx = findSuspectIndex(state, pair)
  if (idx < 0) return false
  state.suspects.splice(idx, 1)
  return true
}

/** 一对的对外快照：事件是拷贝、按 t 排序；suspect 是记录或 null。 */
function pairSnapshot(state, pair, at) {
  const events = sortEvents((state.edges[pair.key] ?? []).map((ev) => ({ t: ev.t, d: ev.d })))
  const raw = rawAt(events, at)
  const suspect = state.suspects.find((s) => s.a === pair.a && s.b === pair.b) ?? null
  return {
    a: pair.a,
    b: pair.b,
    raw,
    strength: clampSignal(raw),
    events,
    suspect: suspect ? { a: suspect.a, b: suspect.b, reason: suspect.reason, at: suspect.at } : null,
  }
}

/**
 * 从卡列表推出「有效卡」与 ID 集：有效卡 = 活跃卷且不被取代（与 `memory-cards.effectiveCards` 同口径）。
 * 传进来的若是 `effectiveCards()` 的结果（没有归档/被取代卡），结果就是它自己；
 * 若是 `readAllCards()` 的结果，这里按 `volume` 与 `取代/被取代` 关系再滤一遍。
 */
function resolveEffective(cards) {
  const list = cards.filter((c) => c && typeof c === 'object' && c.id !== undefined && c.id !== null && String(c.id).trim() !== '')
  const hasVolume = list.some((c) => typeof c.volume === 'string')
  const base = hasVolume ? list.filter((c) => c.volume === 'active') : list
  const superseded = new Set()
  for (const c of list) {
    for (const r of Array.isArray(c.relations) ? c.relations : []) {
      if (r?.type === '被取代') superseded.add(String(c.id))
      else if (r?.type === '取代' && r.target !== undefined && r.target !== null) superseded.add(String(r.target))
    }
  }
  const effective = base.filter((c) => !superseded.has(String(c.id)))
  return { cards: effective, ids: new Set(effective.map((c) => String(c.id))) }
}

/**
 * 从有效卡的关系推出「关系对」集合（无向、去重、只认两端都有效的对）。
 * 只读 `relations`（卡层解析出的七型关系）。
 * 悬空目标（不在有效卡里）、自指、坏条目跳过（卡层负责校验/清理并记 diag）。
 */
function relationPairsOf(cards, ids) {
  const pairs = new Map()
  for (const card of cards) {
    const from = String(card.id)
    if (!ids.has(from)) continue
    for (const r of Array.isArray(card.relations) ? card.relations : []) {
      const type = String(r?.type ?? '').trim()
      const target = String(r?.target ?? '').trim()
      if (!type || !target) continue
      if (target === from || !ids.has(target)) continue
      const pair = pairOf(from, target)
      pairs.set(pair.key, pair)
    }
  }
  return pairs
}

/* ---------------- 工厂 ---------------- */

/**
 * 建一个信号图句柄。所有方法都是 async；每次调用在目录锁里现读 `signal-graph.json`、改完原子写回。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir] - 记忆管理agent工作区目录（默认同记忆库）
 * @param {(() => number|Date)|number|Date} [opts.now] - 注入时钟（测试可钉死）
 * @param {object} [opts.diag] - `/pets/diag` 那类可变诊断对象；读写失败记进 `diag.memorySignal`
 * @returns {object}
 */
export function createSignalGraph({ dir = DEFAULT_MEMORY_DIR, now = () => Date.now(), diag = null } = {}) {
  const workDir = resolve(String(dir || DEFAULT_MEMORY_DIR))
  const file = join(workDir, SIGNAL_GRAPH_FILE)
  const clock = () => toMs(now, Date.now())
  const atOf = (value) => toMs(value, clock())
  let tmpSeq = 0

  /* ---- diag：读写失败只记这里，不往调用方抛 ---- */

  const patchDiag = (patch) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memorySignal && typeof diag.memorySignal === 'object' ? diag.memorySignal : {}
    diag.memorySignal = { ...prev, ...patch }
  }
  const noteWriteError = (err) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memorySignal && typeof diag.memorySignal === 'object' ? diag.memorySignal : {}
    diag.memorySignal = {
      ...prev,
      failedWrites: (prev.failedWrites ?? 0) + 1,
      lastWriteError: String(err?.message ?? err),
      lastWriteErrorAt: Date.now(),
    }
  }
  const noteReadError = (err, tag) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memorySignal && typeof diag.memorySignal === 'object' ? diag.memorySignal : {}
    diag.memorySignal = {
      ...prev,
      readErrors: (prev.readErrors ?? 0) + 1,
      lastReadError: `${tag}: ${String(err?.message ?? err)}`,
      lastReadErrorAt: Date.now(),
    }
  }
  const noteWrote = (at) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memorySignal && typeof diag.memorySignal === 'object' ? diag.memorySignal : {}
    diag.memorySignal = { ...prev, writes: (prev.writes ?? 0) + 1, lastWriteAt: at }
  }

  /* ---- 磁盘读写（调用方已持锁） ---- */

  async function loadState() {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') return emptyState()
      noteReadError(err, 'read')
      return emptyState()
    }
    try {
      const { state, dropped } = normalizeState(JSON.parse(text))
      if (dropped > 0) patchDiag({ lastNormalizeWarning: `signal-graph.json 有 ${dropped} 条不合法记录，已跳过`, lastNormalizeWarningAt: Date.now() })
      return state
    } catch (err) {
      noteReadError(err, 'parse')
      return emptyState()
    }
  }

  /** 原子写盘：临时文件 + rename；失败清临时文件、记 diag、返回 false（不抛）。 */
  async function persist(state, at) {
    state.version = SIGNAL_VERSION
    state.updatedAt = at
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${tmpSeq += 1}`
    let cleanup = false
    try {
      await mkdir(workDir, { recursive: true })
      cleanup = true
      await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
      await rename(tmp, file)
      cleanup = false
      noteWrote(at)
      return true
    } catch (err) {
      if (cleanup) { try { await unlink(tmp) } catch { /* 已经 rename 走或根本没写成 */ } }
      noteWriteError(err)
      return false
    }
  }

  const inLock = (fn) => withDirLock(workDir, fn)

  /* ---- 公共 API ---- */

  return {
    dir: workDir,
    file,

    /**
     * 查一对的信号：`{a, b, raw, strength, events, suspect}`。`a/b` 按排序后的规范序；
     * `raw` 不削平、`strength = clamp(raw,-1,1)`；`events` 是拷贝（按 t 升序）；`suspect` 记录或 null。
     *
     * @param {string} a
     * @param {string} b
     * @param {{ at?: number|Date }} [opts]
     */
    async getPair(a, b, { at } = {}) {
      const pair = pairOf(a, b)
      return inLock(async () => {
        const when = atOf(at)
        return pairSnapshot(await loadState(), pair, when)
      })
    },

    /** 列出图里所有「有事件或有存疑」的对（按对键升序）；没边也没存疑的对不出现（系数 0 = 未验证）。 */
    async pairs({ at } = {}) {
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        const byKey = new Map()
        for (const key of Object.keys(state.edges)) {
          try { const pair = pairFromKey(key); byKey.set(pair.key, pair) } catch { /* 坏键在归一化时已跳过 */ }
        }
        for (const s of state.suspects) byKey.set(`${s.a}|${s.b}`, { a: s.a, b: s.b, key: `${s.a}|${s.b}` })
        return [...byKey.entries()]
          .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
          .map(([, pair]) => pairSnapshot(state, pair, when))
      })
    },

    /**
     * 一张卡的正边邻居：只含 raw>0 的边；按 `strength`（clamp 后）降序，同分按邻居 ID 升序。
     * 返回 `[{id, raw, strength}]`（负边、未验证不出现）。
     */
    async neighbors(id, { at } = {}) {
      const me = String(id ?? '').trim()
      if (!me) return []
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        const out = []
        for (const [key, events] of Object.entries(state.edges)) {
          if (!Array.isArray(events) || !events.length) continue
          let pair
          try { pair = pairFromKey(key) } catch { continue }
          if (pair.a !== me && pair.b !== me) continue
          const raw = rawAt(events, when)
          if (!(raw > 0)) continue
          out.push({ id: pair.a === me ? pair.b : pair.a, raw, strength: clampSignal(raw) })
        }
        out.sort((x, y) => (y.strength - x.strength) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
        return out
      })
    },

    /**
     * 点亮度（挑点用）：相邻边原始值加权和——正边 ×1、负边 ×0.001。**不 clamp、不削平**（raw 可超过 1）。
     */
    async pointBrightness(id, { at } = {}) {
      const me = String(id ?? '').trim()
      if (!me) return 0
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        let sum = 0
        for (const [key, events] of Object.entries(state.edges)) {
          if (!Array.isArray(events) || !events.length) continue
          let pair
          try { pair = pairFromKey(key) } catch { continue }
          if (pair.a !== me && pair.b !== me) continue
          const raw = rawAt(events, when)
          sum += raw > 0 ? raw : raw * NEGATIVE_BRIGHTNESS_WEIGHT
        }
        return sum === 0 ? 0 : sum
      })
    },

    /** 存疑表（拷贝，按写入顺序）。 */
    async suspects() {
      return inLock(async () => {
        const state = await loadState()
        return state.suspects.map((s) => ({ a: s.a, b: s.b, reason: s.reason, at: s.at }))
      })
    },

    /** 这一对是否在存疑表里。 */
    async isSuspect(a, b) {
      const pair = pairOf(a, b)
      return inLock(async () => findSuspectIndex(await loadState(), pair) >= 0)
    },

    /* ---- 低层写：只动事件 / 存疑，不顺手清存疑 ---- */

    /**
     * 追加一条事件（`d` 只能是 +0.3 / -0.3）。**不去重**：同一时刻两条独立验证就是两条事件。
     * 返回写后该对快照（写盘失败时快照仍按内存结果返回；失败记 diag）。
     */
    async addEvent(a, b, d, at) {
      const pair = pairOf(a, b)
      const step = Number(d)
      if (!isStep(step)) throw new Error(`事件步长只能是 +0.3 或 -0.3：${d}`)
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        pushEvent(state, pair, step, when)
        await persist(state, when)
        return pairSnapshot(state, pair, when)
      })
    },

    /** 清掉这一对全部事件（不动存疑）；返回清完的快照。 */
    async clearPair(a, b) {
      const pair = pairOf(a, b)
      return inLock(async () => {
        const when = clock()
        const state = await loadState()
        if (clearEventsOf(state, pair) > 0) await persist(state, when)
        return pairSnapshot(state, pair, when)
      })
    },

    /** 记存疑：写进 `suspects`（同对覆盖 reason/at），**不改事件、不改系数**。返回记录。 */
    async setSuspect(a, b, reason, at) {
      const pair = pairOf(a, b)
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        const rec = { a: pair.a, b: pair.b, reason: String(reason ?? '').trim(), at: when }
        const idx = findSuspectIndex(state, pair)
        if (idx >= 0) state.suspects[idx] = rec
        else state.suspects.push(rec)
        await persist(state, when)
        return { ...rec }
      })
    },

    /** 从存疑表删掉这一对；返回是否删了（不在表里不写盘）。 */
    async clearSuspect(a, b) {
      const pair = pairOf(a, b)
      return inLock(async () => {
        const state = await loadState()
        const removed = removeSuspectOf(state, pair)
        if (removed) await persist(state, clock())
        return removed
      })
    },

    /* ---- 三态 / 对账原子操作（都顺手清该对存疑） ---- */

    /**
     * 「从非正变正」：新确认的边、压缩器写的边、自动补出的反向边都走这里。
     * 已是正边（raw>0）→ 不再记（正反同一对不重复）；否则清掉旧事件（若有）再记一条 +0.3。清该对存疑。
     * 返回 `{added, cleared, suspectCleared, pair}`。
     */
    async ensurePositive(a, b, { at } = {}) {
      const pair = pairOf(a, b)
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        const events = state.edges[pair.key] ?? []
        const raw = rawAt(events, when)
        let added = false
        let cleared = false
        if (!(raw > 0)) {
          if (events.length && clearEventsOf(state, pair) > 0) cleared = true
          pushEvent(state, pair, SIGNAL_STEP, when)
          added = true
        }
        const suspectCleared = removeSuspectOf(state, pair)
        if (added || suspectCleared) await persist(state, when)
        return { added, cleared, suspectCleared, pair: pairSnapshot(state, pair, when) }
      })
    },

    /**
     * 验证结果「不变」（有关且类型相同）：已正边 → 再叠一条 +0.3；万一是非正边（旧负边等）→ 按
     * 「从非正变正」清空后记一条 +0.3。清该对存疑。返回 `{added, cleared, suspectCleared, pair}`。
     */
    async recordSame(a, b, { at } = {}) {
      const pair = pairOf(a, b)
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        const events = state.edges[pair.key] ?? []
        const raw = rawAt(events, when)
        let cleared = false
        if (!(raw > 0) && events.length && clearEventsOf(state, pair) > 0) cleared = true
        pushEvent(state, pair, SIGNAL_STEP, when)
        const suspectCleared = removeSuspectOf(state, pair)
        await persist(state, when)
        return { added: true, cleared, suspectCleared, pair: pairSnapshot(state, pair, when) }
      })
    },

    /** 验证结果「改型」：清空该对全部事件再记一条 +0.3；清该对存疑。卡面改型由卡层做。 */
    async recordRetyped(a, b, { at } = {}) {
      const pair = pairOf(a, b)
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        const cleared = clearEventsOf(state, pair) > 0
        pushEvent(state, pair, SIGNAL_STEP, when)
        const suspectCleared = removeSuspectOf(state, pair)
        await persist(state, when)
        return { added: true, cleared, suspectCleared, pair: pairSnapshot(state, pair, when) }
      })
    },

    /**
     * 验证结果「无关」：**原来就是负边（raw<0）→ 不再清，直接再叠一条 -0.3**；否则清空事件再记一条
     * -0.3。清该对存疑。返回 `{added, cleared, stacked, suspectCleared, pair}`。
     */
    async recordUnrelated(a, b, { at } = {}) {
      const pair = pairOf(a, b)
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        const events = state.edges[pair.key] ?? []
        const raw = rawAt(events, when)
        let cleared = false
        let stacked = false
        if (raw < 0) {
          stacked = true
        } else if (events.length && clearEventsOf(state, pair) > 0) {
          cleared = true
        }
        pushEvent(state, pair, -SIGNAL_STEP, when)
        const suspectCleared = removeSuspectOf(state, pair)
        await persist(state, when)
        return { added: true, cleared, stacked, suspectCleared, pair: pairSnapshot(state, pair, when) }
      })
    },

    /**
     * 首次 seed（§5 迁移）：图第一次出现时，用现有卡上的 `关系` 给每个无向对补一条 +0.3，按无向对去重；
     * `seededAt` 防重（已 seed 过 → 什么都不写，返回 `already:true`）。不动存疑、不删边、不写卡。
     *
     * @param {object[]} cards - 全库或全部有效卡（建议 `effectiveCards(readAllCards())`）
     * @param {{ at?: number|Date }} [opts]
     * @returns {Promise<{seeded:boolean, already:boolean, added:number, cleared:number, seededAt:number|null, pairs:number, effective:number}>}
     */
    async seedFromCards(cards, { at } = {}) {
      if (!Array.isArray(cards)) throw new TypeError('seedFromCards 需要卡数组（effectiveCards 的结果）')
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        if (state.seededAt !== null && state.seededAt !== undefined) {
          return { seeded: false, already: true, added: 0, cleared: 0, seededAt: state.seededAt, pairs: 0, effective: 0 }
        }
        const { cards: effective, ids } = resolveEffective(cards)
        const pairs = relationPairsOf(effective, ids)
        let added = 0
        let cleared = 0
        for (const pair of pairs.values()) {
          const events = state.edges[pair.key] ?? []
          if (rawAt(events, when) > 0) continue
          if (events.length && clearEventsOf(state, pair) > 0) cleared += 1
          pushEvent(state, pair, SIGNAL_STEP, when)
          added += 1
        }
        state.seededAt = when
        await persist(state, when)
        return { seeded: true, already: false, added, cleared, seededAt: when, pairs: pairs.size, effective: ids.size }
      })
    },

    /**
     * 对账（§4/§5）：`cards` 必须是**全库或全部有效卡**（`effectiveCards(readAllCards())` 也行）——
     * 只传新卡会把别的边当「端点失效」删掉。做五件事：
     *   ① 删掉端点已不是有效卡（归档/被取代/删卡）的边；
     *   ② 删掉端点已失效的存疑；
     *   ③ 删掉没有卡上 `关系` 支撑的正边（正边真相源是卡）；负边、未验证保留；
     *   ④ 每个关系对 `ensurePositive`（从非正变正只记一次 +0.3；原负先清；正反同一对不重复），清该对存疑；
     *   ⑤ `seededAt` 为空时置为这次 `at`（前一步已给现有关系对各补一条 +0.3，按无向对去重）。
     * 只读写 `signal-graph.json`，**不写卡**（反向边由调用方先用卡层 API 补好再调这里）。
     *
     * @param {object[]} cards
     * @param {{ at?: number|Date }} [opts]
     * @returns {Promise<{seeded:boolean, seededAt:number|null, added:number, cleared:number, droppedEdges:number, droppedSuspects:number, suspectsCleared:number, pairs:number, effective:number}>}
     */
    async reconcile(cards, { at } = {}) {
      if (!Array.isArray(cards)) throw new TypeError('reconcile 需要全库卡数组（effectiveCards 的结果）')
      return inLock(async () => {
        const when = atOf(at)
        const state = await loadState()
        const { cards: effective, ids } = resolveEffective(cards)
        const relPairs = relationPairsOf(effective, ids)
        const summary = {
          seeded: false,
          seededAt: state.seededAt,
          added: 0,
          cleared: 0,
          droppedEdges: 0,
          droppedSuspects: 0,
          suspectsCleared: 0,
          pairs: relPairs.size,
          effective: ids.size,
        }
        let changed = false

        // ① 端点失效的边
        for (const key of Object.keys(state.edges)) {
          let pair
          try { pair = pairFromKey(key) } catch { delete state.edges[key]; summary.droppedEdges += 1; changed = true; continue }
          if (!ids.has(pair.a) || !ids.has(pair.b)) {
            delete state.edges[key]
            summary.droppedEdges += 1
            changed = true
          }
        }

        // ② 端点失效的存疑
        if (state.suspects.length) {
          const kept = []
          for (const s of state.suspects) {
            if (ids.has(s.a) && ids.has(s.b)) kept.push(s)
            else { summary.droppedSuspects += 1; changed = true }
          }
          state.suspects = kept
        }

        // ③ 没有卡上关系支撑的正边
        for (const key of Object.keys(state.edges)) {
          const events = state.edges[key] ?? []
          if (!events.length) { delete state.edges[key]; summary.droppedEdges += 1; changed = true; continue }
          if (rawAt(events, when) > 0 && !relPairs.has(key)) {
            delete state.edges[key]
            summary.droppedEdges += 1
            changed = true
          }
        }

        // ④ 关系对 ensurePositive + 清存疑
        for (const [key, pair] of relPairs) {
          const events = state.edges[key] ?? []
          if (!(rawAt(events, when) > 0)) {
            if (events.length && clearEventsOf(state, pair) > 0) summary.cleared += 1
            pushEvent(state, pair, SIGNAL_STEP, when)
            summary.added += 1
            changed = true
          }
          if (removeSuspectOf(state, pair)) { summary.suspectsCleared += 1; changed = true }
        }

        // ⑤ 首次出现
        if (state.seededAt === null || state.seededAt === undefined) {
          state.seededAt = when
          summary.seeded = true
          summary.seededAt = when
          changed = true
        }

        if (changed) await persist(state, when)
        return summary
      })
    },
  }
}
