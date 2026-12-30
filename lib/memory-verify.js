/**
 * 核验引擎（`lib/memory-verify.js`）：把一次「记忆管理agent判决」落成卡关系 + 信号图事件。
 *
 * 口径见 `docs/03-计划/记忆信号.md` §2.2/§3.3、交接已定 50：
 *   · 三态（工具 `memory_verify_submit` 的判定只有三种，工具层/记忆管理agent规则按此）：
 *       - **有关**（不变）：卡上这对已有等价关系 → 卡不动，信号 `recordSame`（再叠一条 +0.3）。
 *       - **改型**：有关但卡上这对没有等价关系（类型不同/没建过边）→ 卡层 `retypeCardRelation`
 *         改成新类型一条并补反向/对称，再 `recordRetyped`（清该对旧事件、记一条 +0.3）。
 *       - **取代/被取代**（有关且类型是这两种）：已定 49「被取代卡自动搬 archive」——卡层写关系后
 *         `archiveCard` 把被取代卡搬归档、改指它卡的关系，再对信号图 `reconcile`（该对不再算有效边；
 *         改指出来的新对按「从非正变正」+0.3）。结果 `outcome:'superseded'`、`archived:{id,superseder,...}`；
 *         不会给这对记 +0.3（它不是有效卡对了）。
 *       - **无关**：卡层 `deleteCardRelation` 删掉两边关系，再 `recordUnrelated`（原负边再叠 -0.3，
 *         否则清空后记 -0.3）。
 *       - **存疑**：不写卡、不改事件；`setSuspect` 记进存疑表（留夜间验）。
 *   · 「等价关系」：卡上这对关系（两边都看）按方向判断——`a→b 类型` 或 `b→a 反向类型` 都算；
 *     对称三型（印证/冲突/相关）两边同型。只有卡上这对关系**全部**都等价于这次给的关系才算「不变」，
 *     否则按「改型」清成一条（计划：卡上多条类型关系不主动合并，判到改型就清成新类型一条）。
 *   · 顺序：先写卡、后记图（卡写失败不会留下无卡支撑的正边）；存疑只动存疑表。
 *   · 写依据：每次验证（含存疑）追一行到 `<记忆管理agent工作区>/signal-verify-log.jsonl`：
 *       `{at, a, b, 判定, 关系, 依据, 结果, 来源}`；写失败只记 `diag.memoryVerify`，不影响判决生效。
 *   · `verifyPair` 不吞错：卡不存在/已不是有效卡、判定非法、有关没给关系类型都会抛错，由调用方
 *     （worklist 的 submit）决定保留/丢弃这一对并报给工具层。
 *
 * 卡层 API 见 `lib/memory-cards.js` 的 `deleteCardRelation` / `retypeCardRelation`（B1 落地）。
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { withDirLock } from './memory-lock.js'
import {
  archiveCard,
  DEFAULT_MEMORY_DIR,
  deleteCardRelation,
  effectiveCards,
  readAllCards,
  RELATION_COUNTERPART,
  RELATION_TYPES,
  retypeCardRelation,
} from './memory-cards.js'

/** 依据日志文件名（记忆管理agent工作区根目录下，JSON Lines，只追加）。 */
export const VERIFY_LOG_FILE = 'signal-verify-log.jsonl'

/** 三态判定（工具层按这个枚举）。 */
export const VERIFY_VERDICTS = Object.freeze(['有关', '无关', '存疑'])

/** 判定别名归一：工具/规则允许写「不变/改型」也当「有关」（类型由卡面比较决定）。 */
const VERDICT_ALIASES = Object.freeze({
  有关: '有关',
  不变: '有关',
  改型: '有关',
  无关: '无关',
  存疑: '存疑',
  related: '有关',
  same: '有关',
  retype: '有关',
  unrelated: '无关',
  suspect: '存疑',
})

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

/** 归一判定；认不出来抛错。 */
export function normalizeVerdict(value) {
  const key = String(value ?? '').trim()
  const mapped = VERDICT_ALIASES[key]
  if (!mapped) throw new Error(`判定不合法：${key || '(空)'}（只能 有关／无关／存疑）`)
  return mapped
}

/** 两张卡之间的现有关系（两边都看）：`[{from, to, type}]`。 */
function pairRelations(cards, a, b) {
  const out = []
  for (const card of cards) {
    if (!card || (card.id !== a && card.id !== b)) continue
    for (const r of Array.isArray(card.relations) ? card.relations : []) {
      const type = String(r?.type ?? '').trim()
      const target = String(r?.target ?? '').trim()
      if (!RELATION_TYPES.includes(type)) continue
      if (card.id === a && target === b) out.push({ from: a, to: b, type })
      else if (card.id === b && target === a) out.push({ from: b, to: a, type })
    }
  }
  return out
}

/** 现有关系里的每一条是否都等价于「a→b 类型 type」（含反向/对称的等价写法）。 */
function sameRelation(pairRels, a, b, type) {
  if (!pairRels.length) return false
  const back = RELATION_COUNTERPART[type]
  return pairRels.every((r) => (r.from === a && r.to === b && r.type === type)
    || (r.from === b && r.to === a && r.type === back))
}

/**
 * 核验一对卡：写卡关系 + 信号事件 + 依据日志。
 *
 * @param {object} opts
 * @param {string} [opts.dir] - 记忆管理agent工作区（记忆库）目录
 * @param {object} opts.graph - `createSignalGraph({dir})` 的句柄
 * @param {string} opts.a - 卡 ID（关系方向 a → b；对称关系不分方向）
 * @param {string} opts.b - 卡 ID
 * @param {'有关'|'无关'|'存疑'|'不变'|'改型'} opts.verdict - 判定（别名归一成三态）
 * @param {string} [opts.relation] - 判定「有关」时的关系类型（七型之一；方向按 a→b）
 * @param {string} [opts.evidence] - 依据（记忆管理agent写的理由；写进日志与存疑表）
 * @param {number|Date|(() => number|Date)} [opts.now] - 注入时钟
 * @param {string} [opts.source] - 来源标记（'regular' | 'night' | 'manual'），只进日志/诊断
 * @param {object} [opts.diag] - `/pets/diag` 那类诊断对象；挂 `diag.memoryVerify`
 * @returns {Promise<{
 *   ok: true, a: string, b: string, verdict: string,
 *   outcome: 'same'|'retyped'|'unrelated'|'suspect',
 *   relation: string|null, evidence: string,
 *   signal: {raw: number, strength: number, events: object[], suspect: object|null},
 * }>}
 */
export async function verifyPair({
  dir = DEFAULT_MEMORY_DIR,
  graph,
  a,
  b,
  verdict,
  relation = '',
  evidence = '',
  now = () => Date.now(),
  source = 'manual',
  diag = null,
} = {}) {
  if (!graph || typeof graph.recordSame !== 'function' || typeof graph.recordRetyped !== 'function'
    || typeof graph.recordUnrelated !== 'function' || typeof graph.setSuspect !== 'function') {
    throw new Error('verifyPair 需要信号图句柄（createSignalGraph 的返回值）')
  }
  const workDir = resolve(String(dir || DEFAULT_MEMORY_DIR))
  const ida = String(a ?? '').trim()
  const idb = String(b ?? '').trim()
  if (!ida || !idb) throw new Error('核验需要两张卡的 ID（a、b）')
  if (ida === idb) throw new Error(`核验不能是同一张卡：${ida}`)
  const v = normalizeVerdict(verdict)
  const rel = String(relation ?? '').trim()
  const ev = String(evidence ?? '').trim()
  if (v === '有关' && !RELATION_TYPES.includes(rel)) {
    throw new Error(`判定「有关」必须给关系类型（只能 ${RELATION_TYPES.join('／')}）：${rel || '(空)'}`)
  }
  const when = toMs(now, Date.now())

  const patchDiag = (patch) => {
    if (!diag || typeof diag !== 'object') return
    const prev = diag.memoryVerify && typeof diag.memoryVerify === 'object' ? diag.memoryVerify : {}
    diag.memoryVerify = { ...prev, ...patch }
  }

  const run = () => withDirLock(workDir, async () => {
    const all = await readAllCards({ dir: workDir })
    const effective = effectiveCards(all)
    const ids = new Set(effective.map((c) => c.id))
    const missing = [ida, idb].filter((id) => !ids.has(id))
    if (missing.length) throw new Error(`卡不存在或已不是有效卡：${missing.join('、')}`)

    let outcome
    let signal
    let retyped = false
    let removed = 0
    let archived = null

    if (v === '存疑') {
      await graph.setSuspect(ida, idb, ev || '存疑', when)
      outcome = 'suspect'
      signal = await graph.getPair(ida, idb, { at: when })
    } else if (v === '无关') {
      const del = await deleteCardRelation({ dir: workDir, from: ida, to: idb, now: when })
      removed = Number(del?.removed) || 0
      const res = await graph.recordUnrelated(ida, idb, { at: when })
      outcome = 'unrelated'
      signal = res.pair
    } else {
      const pairRels = pairRelations(effective, ida, idb)
      const same = sameRelation(pairRels, ida, idb, rel)
      const superseding = rel === '取代' || rel === '被取代'
      if (superseding) {
        /* 已定 49：被取代卡自动搬 archive；改指别的卡的关系由 archiveCard 做，信号图按有效卡对账重建。 */
        if (!same) {
          await retypeCardRelation({ dir: workDir, from: ida, to: idb, type: rel, now: when })
          retyped = true
        }
        const supersededId = rel === '取代' ? idb : ida
        const arc = await archiveCard({ dir: workDir, id: supersededId, now: when })
        archived = {
          id: supersededId,
          superseder: arc?.superseder ?? (rel === '取代' ? ida : idb),
          archiveFile: arc?.archiveFile ?? '',
          redirected: Array.isArray(arc?.redirected) ? arc.redirected.length : 0,
        }
        await graph.reconcile(effectiveCards(await readAllCards({ dir: workDir })), { at: when })
        outcome = 'superseded'
        signal = await graph.getPair(ida, idb, { at: when })
      } else if (same) {
        const res = await graph.recordSame(ida, idb, { at: when })
        outcome = 'same'
        signal = res.pair
      } else {
        await retypeCardRelation({ dir: workDir, from: ida, to: idb, type: rel, now: when })
        retyped = true
        const res = await graph.recordRetyped(ida, idb, { at: when })
        outcome = 'retyped'
        signal = res.pair
      }
    }

    // 依据日志：只追加；写失败只记 diag（判决已经生效，不因日志失败回滚）
    const line = JSON.stringify({
      at: when,
      a: ida,
      b: idb,
      判定: v,
      关系: rel || '',
      依据: ev,
      结果: outcome,
      来源: String(source ?? 'manual'),
    })
    let logError = ''
    try {
      await mkdir(workDir, { recursive: true })
      await appendFile(join(workDir, VERIFY_LOG_FILE), `${line}\n`, 'utf8')
    } catch (err) {
      logError = String(err?.message ?? err)
    }

    const prev = diag?.memoryVerify && typeof diag.memoryVerify === 'object' ? diag.memoryVerify : {}
    patchDiag({
      count: (Number(prev.count) || 0) + 1,
      lastAt: when,
      last: { a: ida, b: idb, 判定: v, 关系: rel || '', 结果: outcome, 来源: String(source ?? 'manual') },
      ...(logError ? { logErrors: (Number(prev.logErrors) || 0) + 1, lastLogError: logError } : {}),
    })

    return {
      ok: true,
      a: ida,
      b: idb,
      verdict: v,
      outcome,
      relation: rel || null,
      evidence: ev,
      retyped,
      removed,
      archived,
      signal: {
        raw: signal?.raw ?? 0,
        strength: signal?.strength ?? 0,
        events: Array.isArray(signal?.events) ? signal.events : [],
        suspect: signal?.suspect ?? null,
      },
    }
  })

  try {
    return await run()
  } catch (err) {
    patchDiag({ lastError: String(err?.message ?? err), lastErrorAt: Date.now() })
    throw err
  }
}
