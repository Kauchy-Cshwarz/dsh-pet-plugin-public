/**
 * 记忆管理agent（lib/memory-manager.js）：记忆卡整理子代理的 preset + 工具作用域 + 自动唤醒检查程序。
 *
 * 2026-12-15 接线（task-7）；2026-12-16 按《记忆信号》计划 §3 改（task-6）：
 *   1. 注册独立 preset `memoryManager`：系统提示 = persona.md + memory-manager.md（`@deepseek-ai/dsh-persona`，
 *      `complete:true` 唯一段、`includeRuntimeContext:false` 去掉可选运行时上下文；必需的 cwd /
 *      子代理委派身份仍在）。spawn 是 fresh child：不继承主agent的对话、人格注入和工具。
 *   2. `agent/created` 只给 memoryManager 孩子装记忆卡工具（`lib/memory-card-tools.js`，目录写死），
 *      再 `tools.restrict({ deny: 全局工具名 })` 挡住 usage_report 这类 host 级全局工具。
 *      记忆管理agent没有 fs / shell 工具；dsh-toolbox 的 `skipPresets` 要在 profile 里加 `memoryManager`。
 *   3. 检查程序：状态文件 `<记忆库>\memory-manager-state.json` 记 `pendingCardIds`（压缩器落盘的最终新卡 ID；
 *      一张新卡的整个队列验完才由任务单调 `dequeuePendingCard` 出队）和 `pendingCards`（队列数 +
 *      无 ID 的遗留计数）。`pendingCards >= 阈值(5)` 且主agent live agent 在、`spawn` provider 在、
 *      preset 注好了、没有在跑的唤醒、过了重试间隔 → `subagents.startActivation(...)`。
 *      等 `activation.result`：`stopReason === 'completed'` 才结算（有 ID 的队列靠 `dequeuePendingCard`
 *      逐张出队，completed 只清旧格式留下的无 ID 计数）；失败 / 非 completed / 主agent离线 / 名额满
 *      都保留队列，靠 pre-step、60s 巡检、压缩事件低频重试。inFlight 串行（同一时刻最多一个孩子）。
 *   4. 夜间 22:30–23:59（本地时间）每天一次额外唤醒：`lastNightDay` 防重、过点不补、不占 pendingCards；
 *      主agent live、无 inFlight、preset ok 才叫醒，否则 60s 巡检重试；叫醒前先调注入的 `onNightWake({at})`
 *      让任务单开夜间会话（`beginNight`）；返回 `{active:false,done:true}` 时记当天已跑、不叫醒。
 *      夜间 prompt/label 与常规分开（默认「夜间核验记忆信号」）。
 *   5. `pendingCardIds` 落盘读改写：`saveState` 以磁盘上的 `pendingCardIds` 为准（任务单兜底可能直接改它），
 *      不用内存旧值覆盖；`onCardsPersisted(writtenCount, meta)` 的 `meta.cardIds` 按序去重入队，
 *      `indexOk:false` 只记 diag、不丢队列（验证不依赖索引）。
 *   6. diag：`diag.memoryAdmin.memoryManager`（统计）与 `diag.memoryAdmin.probe.memoryManager`（环境事实，启动自检）。
 *
 * 20w 真实 token：`readContextPressure(session, { ctx, meter, limitTokens })` 读
 * `tokenMeter.contextPressure(session).pressureTokens`（provider 上报；≥200000 视为到上限）。
 * 拿不到 `checked:false/over:false`，只记 diag、不拿估算冒充。工具层（`memory_worklist_get` /
 * `memory_verify_submit`）用 `exec.agent.session` 调它，超限不再给下一任务/返回 done；
 * 唤醒层不拿它当叫醒条件（已定 49「常规醒来也套 20w」由工具层执行）。
 *
 * 依据 `_scratch/verify/2026-12-14/memoryManager-wake.md` 与本机 0.2.2-rc.3 asar 源码：
 *   · `startActivation` 没有 initiator 要求，但 `parent` 必须是 `agents.get(boundId)` 那个 exact live
 *     agent；主agent离线就跳过、保留计数（压缩落卡时她必然在线，不在线就等下一次触发）。
 *   · `delivery:'caller'`：结果只回插件（`activation.result`），不往主agent会话写完成通知。
 *   · 每次唤醒新建 child（`name` 省略 = 自动 agent-N；不要固定叫 memoryManager，名字在主agent子级目录里
 *     历史唯一，第二次会 DUPLICATE_AGENT_NAME）。
 *   · 不新增硬 inject：`subagents` / `agents` / `agentPresets` 都用 `ctx.get(...)` 现查，缺了就记 diag
 *     跳过；缺一个服务不该让桌宠整个起不来。
 *
 * 冒烟（纯逻辑 + 假 ctx）：`scripts/smoke-memoryManager-wake.mjs`。真机整条链路未验，见交接。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_MEMORY_DIR } from './memory-cards.js'
import { createMemoryCardTools } from './memory-card-tools.js'
import { PET_PERSONA } from './persona-fallback.js'

export const MEMORY_MANAGER_PRESET_ID = 'memory-manager'
export const MEMORY_MANAGER_STATE_FILE = 'memory-manager-state.json'
export const MEMORY_MANAGER_WAKE_THRESHOLD = 5
export const MEMORY_MANAGER_RETRY_MS = 60 * 1000
export const MEMORY_MANAGER_TICK_MS = 60 * 1000
/** 唤醒时给记忆管理agent的第一条（也是唯一一条）文字；任务规则在系统提示 `memory-manager.md` 里。 */
export const MEMORY_MANAGER_WAKE_PROMPT = '整理记忆卡'
export const MEMORY_MANAGER_WAKE_LABEL = '整理记忆卡'

/** 夜间 22:30–23:59（本地时间）每天一次；过点不补。 */
const MEMORY_MANAGER_NIGHT_START_MINUTE = 22 * 60 + 30
const MEMORY_MANAGER_NIGHT_END_MINUTE = 23 * 60 + 59
/** 夜间唤醒的 prompt / label（和常规区分，任务单按自己的夜跑状态出对）。 */
export const MEMORY_MANAGER_NIGHT_PROMPT = '夜间核验记忆信号'
export const MEMORY_MANAGER_NIGHT_LABEL = '夜间核验记忆信号'

/** 20w 真实 token 上限：`pressureTokens >= 200000` 视为到上限（provider 上报，不是字数估算）。 */
export const MEMORY_MANAGER_CONTEXT_LIMIT_TOKENS = 200000

/** 插件根目录（`lib/memory-manager.js` 的上一级）；`persona.md` / `memory-manager.md` 在这里。 */
const PLUGIN_DIR = fileURLToPath(new URL('..', import.meta.url))

const finiteOrNull = (value) => {
  if (value === undefined || value === null) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * 20w 真实 token 判定（纯函数）：读 DSH `tokenMeter.contextPressure(session)` 的 `pressureTokens`
 * （provider 上报的 prompt 侧真实用量，不是 tokenMeter 的 4 字/token 估算）；`>= limitTokens` 视为到上限。
 *
 * 拿不到（没 session / 没 tokenMeter / contextPressure 不可用 / 抛错 / 没数字）时
 * `checked:false, over:false`，绝不拿估算冒充；调用方自行把结果记进 diag。
 * `session` 也接受 agent（自动取 `.session`）。`meter` 直接给 tokenMeter；不给就用 `ctx.get('tokenMeter')`。
 *
 * @param {object|null} session - 会话对象（或带 `.session` 的 agent）
 * @param {{ ctx?: object|null, meter?: object|null, limitTokens?: number }} [opts]
 * @returns {{ checked: boolean, over: boolean, pressureTokens: number|null, contextWindow: number|null, limitTokens: number, reason: string, error?: string }}
 */
export function readContextPressure(session, { ctx = null, meter = null, limitTokens = MEMORY_MANAGER_CONTEXT_LIMIT_TOKENS } = {}) {
  const limit = Number.isFinite(Number(limitTokens)) && Number(limitTokens) > 0
    ? Number(limitTokens)
    : MEMORY_MANAGER_CONTEXT_LIMIT_TOKENS
  const base = { checked: false, over: false, pressureTokens: null, contextWindow: null, limitTokens: limit, reason: '' }
  const sess = session && typeof session === 'object' && session.session && typeof session.session === 'object'
    ? session.session
    : session
  if (!sess || typeof sess !== 'object') return { ...base, reason: 'no-session' }
  let m = meter
  if (!m && ctx && typeof ctx === 'object') {
    try { m = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : ctx.tokenMeter } catch { m = null }
  }
  if (!m || typeof m.contextPressure !== 'function') {
    return { ...base, reason: m ? 'no-context-pressure' : 'no-token-meter' }
  }
  try {
    const pressure = m.contextPressure(sess)
    const pressureTokens = finiteOrNull(pressure?.pressureTokens)
    const contextWindow = finiteOrNull(pressure?.contextWindow)
    if (pressureTokens === null) return { ...base, contextWindow, reason: 'no-pressure' }
    const over = pressureTokens >= limit
    return {
      checked: true,
      over,
      pressureTokens,
      contextWindow,
      limitTokens: limit,
      reason: over ? 'over-limit' : 'ok',
    }
  } catch (err) {
    return { ...base, reason: 'error', error: String(err?.message ?? err) }
  }
}

/**
 * 公开副本的演示规则：`memory-manager.md` 不存在时使用，保证记忆管理员仍可被唤醒。
 * 真实使用时可以在插件目录放自己的 `memory-manager.md` 覆盖。
 */
const PUBLIC_MEMORY_MANAGER_RULES = [
  '你是记忆管理agent：只在需要时被唤醒，负责把“新卡”与已有记忆卡核对、补关系、标出冲突。',
  '',
  '可用工具（记不清参数就按工具当前返回的说明执行）：',
  '- 整理：memory_cards_list、memory_cards_search、memory_card_get、memory_card_update、memory_card_relate、memory_card_add、memory_verdicts_list、memory_cards_check、memory_card_repair。',
  '- 核验：memory_worklist_get、memory_verify_submit、memory_signal_get。',
  '',
  '规则：',
  '- 你只能看到记忆卡全文、片段和判决，看不到原始聊天；不要假装看过聊天。',
  '- 一次醒来先整理记忆库（复核判决 → 去重/合并/分裂 → 改状态 → 体检），再按核验任务单逐对判断关系；干完就交活。',
  '- 只改记忆卡和关系，不做文件管理、不跑命令、不调用通用工具；不直接改卡文件或索引。',
  '- 关系类型只用卡片格式里定义的那几种；每条判断都给出依据（对方卡片 ID 或原文短句）。',
  '- 不确定就留“待验证”或判“存疑”，不要编造关系或事实，不替用户做决定。',
  '- 处理完输出简短结论：改动清单、核验清单、体检结果、还剩什么。',
].join('\n')

/**
 * 记忆管理员的系统提示：`persona.md` 全文 + `memory-manager.md` 全文。
 * 两份都按文件原文读；读不到时回退到本文件的公开演示默认值，避免公开副本启动失败。
 * `persona.md` 读不到回 `lib/persona-fallback.js` 的兜底；`memory-manager.md` 读不到/为空用公开规则。
 *
 * @param {{ pluginDir?: string }} [opts]
 * @returns {string}
 */
export function memoryManagerPromptText({ pluginDir = PLUGIN_DIR } = {}) {
  let persona = ''
  try { persona = readFileSync(join(pluginDir, 'persona.md'), 'utf8').trim() } catch { persona = '' }
  if (!persona) persona = PET_PERSONA
  let rules = ''
  try {
    rules = readFileSync(join(pluginDir, 'memory-manager.md'), 'utf8').trim()
  } catch { rules = '' }
  if (!rules) rules = PUBLIC_MEMORY_MANAGER_RULES
  return `${persona}\n\n${rules}`
}

/**
 * 记忆管理agent preset 定义（照 `PET_PRESET` 先例；persona 行用 `@deepseek-ai/dsh-persona`）。
 * 工具不在这里声明：`agent/created` 里用 agent 作用域注册（preset 行的 `@local/*` 解析未验）。
 *
 * @param {{ prompt?: string }} [opts]
 */
export function memoryManagerPreset({ prompt } = {}) {
  return {
    id: MEMORY_MANAGER_PRESET_ID,
    name: '记忆管理agent（记忆整理）',
    order: 6,
    description: '记忆管理agent专用：记忆卡整理子代理。系统提示 = persona.md + memory-manager.md；不给通用文件/开发工具，只给记忆卡工具。',
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: { prefix: prompt ?? memoryManagerPromptText(), complete: true, includeRuntimeContext: false },
      },
    ],
  }
}

/** 这个 agent 的 preset id（新建时在 session.header；换过/重建时读 projection 兜底）。 */
const presetIdOf = (agent) => {
  const id = agent?.session?.header?.agentPreset ?? agent?.session?.projections?.values?.agentPreset
  return typeof id === 'string' ? id : null
}

const emptyState = () => ({
  pendingCards: 0,
  pendingCardIds: [],
  legacyPending: 0,
  lastTidyAt: 0,
  lastWakeAt: 0,
  lastWakeChildId: '',
  lastWakeStopReason: '',
  lastWakeSummary: '',
  lastAttemptAt: 0,
  lastWakeError: '',
  wakeCount: 0,
  wakeErrorCount: 0,
  lastNightDay: '',
  lastNightAttemptAt: 0,
  lastNightAt: 0,
  lastNightChildId: '',
  lastNightStopReason: '',
  lastNightSummary: '',
  lastNightError: '',
  nightCount: 0,
  nightErrorCount: 0,
})

const count = (value) => {
  const n = Math.trunc(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 卡 ID 队列归一：去空、去重、保持顺序。 */
const normalizeIds = (value) => {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    const id = typeof item === 'string' ? item.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * 读状态文件；没有就按空状态起算，坏文件只记错误、按空状态起算，不抛。
 * 兼容旧 state 文件（只有 `pendingCards`、没有 `pendingCardIds`）：旧计数进 `legacyPending`、仍参与阈值，
 * 等一次 completed 唤醒按旧口径清掉。新格式里 `pendingCards = pendingCardIds.length + legacyPending`。
 */
const loadState = (file) => {
  const base = emptyState()
  if (!existsSync(file)) return { state: base, error: '', loaded: false }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: base, error: 'state-not-object', loaded: true }
    const pendingCardIds = normalizeIds(raw.pendingCardIds)
    const hasLegacyField = raw.legacyPending !== undefined && raw.legacyPending !== null
    const legacyPending = hasLegacyField
      ? count(raw.legacyPending)
      : (Array.isArray(raw.pendingCardIds) ? Math.max(0, count(raw.pendingCards) - pendingCardIds.length) : count(raw.pendingCards))
    return {
      state: {
        pendingCards: pendingCardIds.length + legacyPending,
        pendingCardIds,
        legacyPending,
        lastTidyAt: count(raw.lastTidyAt),
        lastWakeAt: count(raw.lastWakeAt),
        lastWakeChildId: String(raw.lastWakeChildId ?? ''),
        lastWakeStopReason: String(raw.lastWakeStopReason ?? ''),
        lastWakeSummary: String(raw.lastWakeSummary ?? ''),
        lastAttemptAt: count(raw.lastAttemptAt),
        lastWakeError: String(raw.lastWakeError ?? ''),
        wakeCount: count(raw.wakeCount),
        wakeErrorCount: count(raw.wakeErrorCount),
        lastNightDay: String(raw.lastNightDay ?? ''),
        lastNightAttemptAt: count(raw.lastNightAttemptAt),
        lastNightAt: count(raw.lastNightAt),
        lastNightChildId: String(raw.lastNightChildId ?? ''),
        lastNightStopReason: String(raw.lastNightStopReason ?? ''),
        lastNightSummary: String(raw.lastNightSummary ?? ''),
        lastNightError: String(raw.lastNightError ?? ''),
        nightCount: count(raw.nightCount),
        nightErrorCount: count(raw.nightErrorCount),
      },
      error: '',
      loaded: true,
    }
  } catch (err) {
    return { state: base, error: String(err?.message ?? err), loaded: true }
  }
}

/** 子代理最后一条话（`activation.result.output` 是 ContentBlock[]）；失败没输出时给空串。 */
const outputText = (output) => {
  if (!Array.isArray(output)) return ''
  return output.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
}

/**
 * 记忆管理agent模块控制器。
 *
 * @param {object} deps
 * @param {object} deps.ctx - 插件上下文（`on` / `get`）
 * @param {object} [deps.diag] - `/pets/diag` 那个诊断对象（没有 adminStats 时用它挂 memoryManager 统计）
 * @param {() => string|null} [deps.getBoundSessionId] - 主agent绑的会话 id（也是 parent agent 的 id）
 * @param {string} [deps.dir] - 记忆库目录（记忆管理agent工作区；默认 `DEFAULT_MEMORY_DIR`）
 * @param {number} [deps.threshold] - 唤醒阈值（默认 5 张）
 * @param {number} [deps.retryMs] - 失败/夜间重试最小间隔（默认 60s）
 * @param {number} [deps.tickMs] - 巡检节拍（默认 60s；0 = 不装定时器，冒烟用）
 * @param {string} [deps.pluginDir] - 读 persona.md / memory-manager.md 的目录（默认插件根）
 * @param {object|null} [deps.adminStats] - memory-admin 的 `stats`；传了就挂 `stats.memoryManager` 与 `stats.probe.memoryManager`
 * @param {() => number} [deps.now] - 现在（测试钉死用；夜间窗口按它的本地时间算）
 * @param {object|null} [deps.graph] - 信号图实例（host 的 createSignalGraph；原样传给记忆卡工具）
 * @param {object|null} [deps.worklist] - 任务单状态机实例（B 的 createWorklist；原样传给新工具）
 * @param {((info: {at: number, trigger: string, day: string}) => any)|null} [deps.onNightWake] - 夜间叫醒前调
 *   （一般是 `worklist.beginNight({at})`）；返回 `{active:false, done:true}` 表示当天夜跑已结束/无可跑
 *   → 记 lastNightDay、不叫醒；返回 `{active:true}` 或空就正常叫醒
 * @param {Function} [deps.readPressure] - 20w 判定函数（默认本文件导出的 readContextPressure；传给工具）
 * @param {() => object|null} [deps.getTokenMeter] - 取 tokenMeter（默认 `ctx?.get?.('tokenMeter')`；传给工具）
 * @param {string} [deps.nightPrompt] - 夜间唤醒 prompt（默认 `MEMORY_MANAGER_NIGHT_PROMPT`）
 * @param {string} [deps.nightLabel] - 夜间唤醒 label（默认 `MEMORY_MANAGER_NIGHT_LABEL`）
 * @param {number} [deps.tokenLimitTokens] - 20w 上限（默认 200000）
 * @param {object|null} [deps.toolDeps] - 额外原样传给 createMemoryCardTools 的字段（可选）
 */
export function createMemoryManager({
  ctx,
  diag = {},
  getBoundSessionId = () => null,
  dir = DEFAULT_MEMORY_DIR,
  threshold = MEMORY_MANAGER_WAKE_THRESHOLD,
  retryMs = MEMORY_MANAGER_RETRY_MS,
  tickMs = MEMORY_MANAGER_TICK_MS,
  pluginDir = PLUGIN_DIR,
  adminStats = null,
  now = () => Date.now(),
  graph = null,
  worklist = null,
  onNightWake = null,
  readPressure = readContextPressure,
  getTokenMeter = () => ctx?.get?.('tokenMeter'),
  nightPrompt = MEMORY_MANAGER_NIGHT_PROMPT,
  nightLabel = MEMORY_MANAGER_NIGHT_LABEL,
  tokenLimitTokens = MEMORY_MANAGER_CONTEXT_LIMIT_TOKENS,
  toolDeps = null,
} = {}) {
  const workDir = String(dir || DEFAULT_MEMORY_DIR)
  const stateFile = join(workDir, MEMORY_MANAGER_STATE_FILE)
  const minPending = Math.max(1, Math.trunc(Number(threshold)) || MEMORY_MANAGER_WAKE_THRESHOLD)
  const retryGap = Math.max(0, Math.trunc(Number(retryMs)) || 0)
  const tickEvery = Math.max(0, Math.trunc(Number(tickMs)) || 0)
  const contextLimit = Number.isFinite(Number(tokenLimitTokens)) && Number(tokenLimitTokens) > 0
    ? Number(tokenLimitTokens)
    : MEMORY_MANAGER_CONTEXT_LIMIT_TOKENS
  const nowMs = () => {
    const value = Number(now())
    return Number.isFinite(value) && value > 0 ? value : Date.now()
  }
  const bound = () => {
    const id = typeof getBoundSessionId === 'function' ? getBoundSessionId() : null
    return typeof id === 'string' && id.length > 0 ? id : null
  }

  const pad2 = (n) => String(n).padStart(2, '0')
  /** 本地时间：当天第几分钟（0–1439）。 */
  const minuteOfDay = (at) => {
    const d = new Date(at)
    return d.getHours() * 60 + d.getMinutes()
  }
  /** 本地日期键 YYYY-MM-DD（`lastNightDay` 用）。 */
  const dayKeyOf = (at) => {
    const d = new Date(at)
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  }
  const inNightWindow = (at) => {
    const minute = minuteOfDay(at)
    return minute >= MEMORY_MANAGER_NIGHT_START_MINUTE && minute <= MEMORY_MANAGER_NIGHT_END_MINUTE
  }

  const loaded = loadState(stateFile)
  const state = loaded.state

  const stats = {
    dir: workDir,
    stateFile,
    threshold: minPending,
    retryMs: retryGap,
    tickMs: tickEvery,
    pendingCards: state.pendingCards,
    pendingCardIds: state.pendingCardIds.length,
    legacyPending: state.legacyPending,
    inFlight: false,
    disposed: false,
    attempts: 0,
    wakeFires: 0,
    wakeCompleted: 0,
    wakeFailed: 0,
    wakeErrors: 0,
    wakeSkips: { inFlight: 0, belowThreshold: 0, throttled: 0, noAgent: 0, noSubagents: 0, noSpawn: 0, noPreset: 0, disposed: 0 },
    lastAttemptAt: state.lastAttemptAt,
    lastWakeAt: state.lastWakeAt,
    lastWakeChildId: state.lastWakeChildId,
    lastWakeStopReason: state.lastWakeStopReason,
    lastWakeSummary: state.lastWakeSummary,
    lastWakeError: state.lastWakeError,
    lastWakeErrorCode: '',
    lastAttemptTrigger: '',
    lastNightDay: state.lastNightDay,
    lastNightAttemptAt: state.lastNightAttemptAt,
    lastNightAt: state.lastNightAt,
    lastNightChildId: state.lastNightChildId,
    lastNightStopReason: state.lastNightStopReason,
    lastNightSummary: state.lastNightSummary,
    lastNightError: state.lastNightError,
    lastNightErrorCode: '',
    lastNightTrigger: '',
    nightAttempts: 0,
    nightFires: 0,
    nightCompleted: 0,
    nightFailed: 0,
    nightErrors: 0,
    nightSkips: { inFlight: 0, outOfWindow: 0, doneToday: 0, throttled: 0, noAgent: 0, noSubagents: 0, noSpawn: 0, noPreset: 0, disposed: 0, hookError: 0, nightDone: 0 },
    contextLimitTokens: contextLimit,
    /** 唤醒层只记 diag 的 20w 读数（live 的记忆管理agent孩子；不拿它当叫醒条件，真机口径以工具层 done 为准）。 */
    liveUsage: [],
    presetId: MEMORY_MANAGER_PRESET_ID,
    presetState: 'pending',
    presetError: '',
    presetAt: 0,
    promptChars: 0,
    installed: null,
    installErrors: [],
    installError: '',
    restrictError: '',
    lastPersist: null,
    stateError: loaded.error,
    stateLoaded: loaded.loaded,
  }

  /* diag 挂点：host 把 memory-admin 的 stats 传进来 → `diag.memoryAdmin.memoryManager` 与
     `diag.memoryAdmin.probe.memoryManager`；单独用（冒烟）时退回 `diag.memoryManager`。 */
  const memoryManagerProbe = {}
  if (adminStats && typeof adminStats === 'object') {
    adminStats.memoryManager = stats
    if (!adminStats.probe || typeof adminStats.probe !== 'object') adminStats.probe = {}
    adminStats.probe.memoryManager = memoryManagerProbe
  } else if (diag && typeof diag === 'object') {
    diag.memoryManager = stats
  }

  let installed = false
  let disposed = false
  let inFlight = false
  let activeActivation = null
  let controller = null
  let timerHandle = null
  let presetDispose = null
  let presetReady = Promise.resolve(false)
  let triggerError = ''
  const offs = []
  const installedAgents = new Set()
  const seenCompactions = new Set()

  const sync = () => {
    stats.pendingCards = state.pendingCards
    stats.pendingCardIds = state.pendingCardIds.length
    stats.legacyPending = state.legacyPending
    stats.inFlight = inFlight
    stats.lastAttemptAt = state.lastAttemptAt
    stats.lastWakeAt = state.lastWakeAt
    stats.lastWakeChildId = state.lastWakeChildId
    stats.lastWakeStopReason = state.lastWakeStopReason
    stats.lastWakeSummary = state.lastWakeSummary
    stats.lastWakeError = state.lastWakeError
    stats.lastNightDay = state.lastNightDay
    stats.lastNightAttemptAt = state.lastNightAttemptAt
    stats.lastNightAt = state.lastNightAt
    stats.lastNightChildId = state.lastNightChildId
    stats.lastNightStopReason = state.lastNightStopReason
    stats.lastNightSummary = state.lastNightSummary
    stats.lastNightError = state.lastNightError
    memoryManagerProbe.pendingCards = state.pendingCards
    memoryManagerProbe.pendingCardIds = state.pendingCardIds.length
    memoryManagerProbe.legacyPending = state.legacyPending
    memoryManagerProbe.inFlight = inFlight
  }

  /** 读磁盘上的 state 原始对象；没有/坏文件返回 null（不抛）。 */
  const readDiskState = () => {
    try {
      if (!existsSync(stateFile)) return null
      const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
    } catch {
      return null
    }
  }

  /**
   * 任务单兜底路径可能直接改 `memory-manager-state.json` 的 `pendingCardIds`（没注入 pending 适配器时）；
   * 每次写盘/读队列都先看磁盘，避免用内存旧值把它盖掉。磁盘没有这个字段（旧 state）时返回 null。
   * 只认 `pendingCardIds`；`legacyPending` 只有本文件改（旧格式/无 ID 卡的计数），以内存为准。
   */
  const diskPending = () => {
    const raw = readDiskState()
    if (!raw || !Array.isArray(raw.pendingCardIds)) return null
    return { ids: normalizeIds(raw.pendingCardIds) }
  }

  /** 把队列状态同时落到内存与 stats/probe（不写盘）。 */
  const adoptPending = (ids, legacy) => {
    state.pendingCardIds = normalizeIds(ids)
    state.legacyPending = count(legacy)
    state.pendingCards = state.pendingCardIds.length + state.legacyPending
    stats.pendingCards = state.pendingCards
    stats.pendingCardIds = state.pendingCardIds.length
    stats.legacyPending = state.legacyPending
    memoryManagerProbe.pendingCards = state.pendingCards
    memoryManagerProbe.pendingCardIds = state.pendingCardIds.length
    memoryManagerProbe.legacyPending = state.legacyPending
  }

  /** 从磁盘刷新队列到内存（任务单兜底改了 pendingCardIds 时，阈值/诊断按磁盘算）。 */
  const refreshPending = () => {
    const disk = diskPending()
    if (disk) adoptPending(disk.ids, state.legacyPending)
  }

  const writeStatePayload = (payload) => {
    mkdirSync(workDir, { recursive: true })
    const tmp = `${stateFile}.tmp-${process.pid}-${Date.now().toString(36)}`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmp, stateFile)
  }

  /** 只改磁盘 state 的队列字段（其它字段沿用磁盘现值），用于入队/出队的写穿。 */
  const writePendingToDisk = (ids, legacy) => {
    try {
      const base = readDiskState() ?? { ...state }
      base.pendingCardIds = normalizeIds(ids)
      base.legacyPending = count(legacy)
      base.pendingCards = base.pendingCardIds.length + base.legacyPending
      writeStatePayload(base)
      stats.stateError = ''
      stats.stateLoaded = true
      return true
    } catch (err) {
      stats.stateError = String(err?.message ?? err)
      return false
    }
  }

  const saveState = () => {
    try {
      /* 读改写：磁盘上的 pendingCardIds 以磁盘为准（任务单兜底会直接改它），别用内存旧值盖掉；
         legacyPending 只有本文件改（内存为准）；其它字段以内存为准。 */
      const disk = diskPending()
      if (disk) adoptPending(disk.ids, state.legacyPending)
      state.pendingCards = state.pendingCardIds.length + state.legacyPending
      writeStatePayload(state)
      stats.stateError = ''
      stats.stateLoaded = true
      return true
    } catch (err) {
      stats.stateError = String(err?.message ?? err)
      return false
    }
  }

  /** 当前待验新卡队列（有序，返回副本）；磁盘有 `pendingCardIds` 时以磁盘为准。 */
  const getPendingCardIds = () => {
    try {
      const disk = diskPending()
      if (disk) adoptPending(disk.ids, state.legacyPending)
      return state.pendingCardIds.slice()
    } catch {
      return state.pendingCardIds.slice()
    }
  }

  /**
   * 一张新卡的整个队列全部验完时由任务单调：把它从 `pendingCardIds` 出队并落盘。
   * 不在队列里就原样返回（不报错）；返回 `{removed, pendingCardIds, pendingCards}`。
   *
   * @param {string} id
   * @returns {{ removed: boolean, pendingCardIds: string[], pendingCards: number }}
   */
  const dequeuePendingCard = (id) => {
    const want = typeof id === 'string' ? id.trim() : ''
    const disk = diskPending()
    const ids = (disk?.ids ?? state.pendingCardIds).slice()
    const legacy = state.legacyPending
    const at = ids.indexOf(want)
    if (!want || at < 0) {
      adoptPending(ids, legacy)
      return { removed: false, pendingCardIds: ids, pendingCards: state.pendingCards }
    }
    ids.splice(at, 1)
    adoptPending(ids, legacy)
    writePendingToDisk(ids, legacy)
    saveState()
    return { removed: true, pendingCardIds: ids, pendingCards: state.pendingCards }
  }

  /** 启动自检：把 memoryManager 依赖的外部事实写进 `probe.memoryManager`（只读，不调模型、不发消息）。 */
  const runProbe = (parentAgent = null) => {
    try {
      const id = bound()
      const live = parentAgent ?? (id ? ctx?.get?.('agents')?.get?.(id) : undefined)
      const sub = ctx?.get?.('subagents')
      let spawnProvider = false
      try { spawnProvider = !!sub?.getProvider?.('spawn') } catch { spawnProvider = false }
      const at = nowMs()
      /* 20w 读数只进 diag：看当前 live 的记忆管理agent孩子（拿不到就 checked:false，不拿估算冒充）。 */
      const liveUsage = []
      try {
        const agents = ctx?.get?.('agents')
        const list = typeof agents?.list === 'function' ? agents.list() : []
        const meter = typeof getTokenMeter === 'function' ? getTokenMeter() : null
        for (const agent of Array.isArray(list) ? list : []) {
          if (presetIdOf(agent) !== MEMORY_MANAGER_PRESET_ID) continue
          liveUsage.push({ id: String(agent?.id ?? ''), ...readContextPressure(agent?.session, { meter, limitTokens: contextLimit }) })
        }
      } catch (err) {
        liveUsage.push({ error: String(err?.message ?? err) })
      }
      stats.liveUsage = liveUsage
      Object.assign(memoryManagerProbe, {
        at,
        id: MEMORY_MANAGER_PRESET_ID,
        bound: id,
        agentLive: !!live,
        subagents: !!sub,
        spawnProvider,
        agentPresets: !!ctx?.get?.('agentPresets'),
        presetState: stats.presetState,
        presetError: stats.presetError || '',
        cardsDir: workDir,
        cardsDirExists: existsSync(workDir),
        stateFile,
        stateFileExists: existsSync(stateFile),
        pendingCards: state.pendingCards,
        pendingCardIds: state.pendingCardIds.length,
        legacyPending: state.legacyPending,
        inFlight,
        inNightWindow: inNightWindow(at),
        nightDay: dayKeyOf(at),
        lastNightDay: state.lastNightDay,
        nightDoneToday: state.lastNightDay === dayKeyOf(at),
        nightHook: typeof onNightWake === 'function',
        contextLimitTokens: contextLimit,
        liveUsage,
        stateError: stats.stateError || '',
        installErrors: stats.installErrors.length,
        triggerError: triggerError || '',
      })
    } catch (err) {
      memoryManagerProbe.error = String(err?.message ?? err)
    }
    return memoryManagerProbe
  }

  /** 失败/跳过时记一笔；`mark` 表示这次也算「尝试过」（会落 lastAttemptAt，节流下一次）。 */
  const skip = (reason, mark = false) => {
    if (reason in stats.wakeSkips) stats.wakeSkips[reason] += 1
    if (mark) {
      const at = nowMs()
      state.lastAttemptAt = at
      stats.lastAttemptAt = at
      sync()
      saveState()
    }
    return { fired: false, reason, pending: state.pendingCards }
  }

  /** 夜间跳过时记一笔；`mark` 表示算一次尝试（落 lastNightAttemptAt，60s 后再试）。 */
  const nightSkip = (reason, mark = false) => {
    if (reason in stats.nightSkips) stats.nightSkips[reason] += 1
    if (mark) {
      const at = nowMs()
      state.lastNightAttemptAt = at
      stats.lastNightAttemptAt = at
      sync()
      saveState()
    }
    return { fired: false, reason, night: true, pending: state.pendingCards }
  }

  /** 今晚该不该试一次夜间唤醒（窗口内、今天没跑过、过了重试间隔）。 */
  const nightDue = (at) => inNightWindow(at) && state.lastNightDay !== dayKeyOf(at) && at - state.lastNightAttemptAt >= retryGap

  /** 注册 preset。失败只写 diag，不抛；`presetState` 决定能不能叫醒（pending 时跳过、等下轮）。 */
  const registerPreset = async () => {
    const presets = ctx?.get?.('agentPresets')
    if (!presets || typeof presets.register !== 'function') {
      stats.presetState = 'unsupported'
      stats.presetError = 'no-agent-presets'
      runProbe()
      return false
    }
    try {
      const prompt = memoryManagerPromptText({ pluginDir })
      const def = memoryManagerPreset({ prompt })
      stats.promptChars = prompt.length
      const disposer = await presets.register(def)
      presetDispose = typeof disposer === 'function' ? disposer : null
      stats.presetState = 'ok'
      stats.presetError = ''
      stats.presetAt = nowMs()
      runProbe()
      return true
    } catch (err) {
      stats.presetState = 'error'
      stats.presetError = String(err?.message ?? err)
      runProbe()
      return false
    }
  }

  /**
   * 给 memoryManager 孩子装工具（`agent/created` 里调；只认 preset 是 memoryManager 的 agent）。
   * 记忆卡工具注册在 agent 作用域；再 restrict 掉「全局视图」里的工具（usage_report 等）。
   * 工具工厂注入：信号图 `graph`、任务单 `worklist`、20w 判定 `readPressure`/`getTokenMeter`（不反向 import 本文件，防环）。
   * 任何异常都吞掉（`agent/created` 是 serial 事件，抛错会让子代理创建失败）。
   * @returns {boolean} 装没装
   */
  const installAgent = (agent) => {
    if (presetIdOf(agent) !== MEMORY_MANAGER_PRESET_ID) return false
    const agentId = String(agent?.id ?? '')
    if (agentId && installedAgents.has(agentId)) return true
    try {
      const atools = agent?.ctx?.get?.('tools') ?? agent?.ctx?.tools
      if (!atools || typeof atools.register !== 'function') {
        stats.installErrors.push(`agent/created ${agentId || '?'}: tools 服务不可用`)
        stats.installError = stats.installErrors[stats.installErrors.length - 1]
        return false
      }
      const toolOptions = {
        dir: workDir,
        now: () => new Date(nowMs()),
        graph,
        worklist,
        readPressure,
        getTokenMeter,
        limitTokens: contextLimit,
        ...(toolDeps && typeof toolDeps === 'object' ? toolDeps : {}),
      }
      const registered = []
      for (const def of createMemoryCardTools(toolOptions)) {
        try {
          atools.register(def)
          registered.push(def.name)
        } catch (err) {
          stats.installErrors.push(`register ${def.name}: ${String(err?.message ?? err)}`)
          stats.installError = stats.installErrors[stats.installErrors.length - 1]
        }
      }
      /* 挡全局工具：`definitions()` 不带 scope 读的是全局视图；`restrict` 的 deny 只认全局名，
         写进作用域内自己的工具名（或保留名 run_code）会直接抛错，所以过滤掉 run_code。 */
      let denied = []
      try {
        const list = typeof atools.definitions === 'function' ? atools.definitions() : []
        denied = [...new Set((Array.isArray(list) ? list : []).map((d) => d?.name).filter((n) => typeof n === 'string' && n.length > 0 && n !== 'run_code'))]
        if (denied.length) {
          if (typeof atools.restrict === 'function') atools.restrict({ deny: denied })
          else stats.restrictError = 'tools.restrict 不可用'
        }
      } catch (err) {
        stats.restrictError = String(err?.message ?? err)
      }
      if (agentId) installedAgents.add(agentId)
      stats.installed = { at: nowMs(), agentId, tools: registered, denied }
      runProbe()
      return true
    } catch (err) {
      stats.installError = String(err?.message ?? err)
      return false
    }
  }

  const onAgentCreated = (payload = {}) => {
    try { installAgent(payload?.agent) } catch (err) {
      stats.installError = String(err?.message ?? err)
    }
  }

  const onAgentDisposed = (payload = {}) => {
    const id = payload?.agent?.id
    if (id) installedAgents.delete(String(id))
  }

  /* 压缩落盘后的触发源：`compaction/summary`（落盘兜底路径）与 `compaction/end`（正常流路径的收尾）。
     同一个 compactionId 只触发一次；真正的叫醒还有 onCardsPersisted 那条（落卡成功就触发）。 */
  const onSessionEvent = (session, event) => {
    try {
      if (disposed) return
      const id = bound()
      if (id === null || session?.id !== id) return
      const type = event?.type
      if (type !== 'compaction/summary' && type !== 'compaction/end') return
      const cid = event?.data?.compactionId
      if (typeof cid === 'string' && cid.length > 0) {
        if (seenCompactions.has(cid)) return
        seenCompactions.add(cid)
        if (seenCompactions.size > 200) seenCompactions.delete(seenCompactions.values().next().value)
      }
      void maybeWake(type === 'compaction/end' ? 'compaction-end' : 'compaction').catch(() => {})
    } catch (err) {
      triggerError = String(err?.message ?? err)
    }
  }

  /* 她下一轮第一步：低频重试（上次失败/离线/名额满时保留的计数；夜里也顺带重试夜间唤醒）。只 kick 不 await，别卡 her pre-step。 */
  const onPreStep = (payload, next) => {
    try {
      if (!disposed && !inFlight) {
        const id = bound()
        if (id !== null && payload?.agent?.id === id && payload?.step === 1) {
          if (nightDue(nowMs())) void maybeWakeNight('prestep').catch(() => {})
          else if (state.pendingCards >= minPending) void maybeWake('prestep').catch(() => {})
        }
      }
    } catch (err) {
      triggerError = String(err?.message ?? err)
    }
    return typeof next === 'function' ? next() : undefined
  }

  /**
   * 检查程序本体：条件全过就叫醒一个 memoryManager 子代理，等它跑完再结算计数。
   * 永不 reject（返回 `{ fired, reason, ... }`）；失败保留 pendingCards。
   *
   * @param {string} [trigger] - 'cards' / 'compaction' / 'compaction-end' / 'prestep' / 'tick' / 'manual'
   * @returns {Promise<{fired: boolean, reason?: string, childId?: string, stopReason?: string, deducted?: number, pending: number}>}
   */
  const maybeWake = async (trigger = 'manual') => {
    try {
      runProbe()
      refreshPending()
      if (disposed || stats.disposed) return skip('disposed')
      if (inFlight) return skip('inFlight')
      if (state.pendingCards < minPending) return skip('belowThreshold')
      const at = nowMs()
      if (at - state.lastAttemptAt < retryGap) return skip('throttled')

      const id = bound()
      const parent = id ? ctx?.get?.('agents')?.get?.(id) : undefined
      if (!parent) return skip('noAgent', true)
      runProbe(parent)

      const sub = ctx?.get?.('subagents')
      if (!sub || typeof sub.startActivation !== 'function') return skip('noSubagents', true)
      let spawn = false
      try { spawn = !!sub.getProvider?.('spawn') } catch { spawn = false }
      if (!spawn) return skip('noSpawn', true)
      if (stats.presetState !== 'ok') return skip('noPreset', true)

      const legacyAtStart = state.legacyPending
      inFlight = true
      stats.attempts += 1
      stats.lastAttemptTrigger = trigger
      state.lastAttemptAt = at
      stats.lastAttemptAt = at
      sync()
      saveState()
      runProbe(parent)

      let receipt = null
      try {
        receipt = await sub.startActivation({
          provider: 'spawn',
          parent,
          agentPreset: MEMORY_MANAGER_PRESET_ID,
          delivery: 'caller',
          cwd: workDir,
          label: MEMORY_MANAGER_WAKE_LABEL,
          prompt: [{ type: 'text', text: MEMORY_MANAGER_WAKE_PROMPT }],
          signal: controller?.signal,
        })
      } catch (err) {
        inFlight = false
        activeActivation = null
        stats.wakeErrors += 1
        state.wakeErrorCount += 1
        state.lastWakeError = String(err?.message ?? err)
        stats.lastWakeError = state.lastWakeError
        stats.lastWakeErrorCode = typeof err?.code === 'string' ? err.code : ''
        sync()
        saveState()
        runProbe(parent)
        return { fired: false, reason: 'startError', error: stats.lastWakeError, code: stats.lastWakeErrorCode, pending: state.pendingCards }
      }

      activeActivation = receipt
      stats.wakeFires += 1
      const childId = String(receipt?.childId ?? '')
      const startedAt = nowMs()
      state.lastWakeChildId = childId
      state.lastWakeAt = startedAt
      stats.lastWakeChildId = childId
      stats.lastWakeAt = startedAt
      state.lastWakeError = ''
      stats.lastWakeError = ''
      stats.lastWakeErrorCode = ''
      sync()
      saveState()
      runProbe(parent)

      let result = null
      let resultError = ''
      try {
        result = await receipt?.result
      } catch (err) {
        resultError = String(err?.message ?? err)
      }
      const stopReason = result?.stopReason ? String(result.stopReason) : 'error'
      const summary = outputText(result?.output).slice(0, 200)
      inFlight = false
      activeActivation = null
      state.lastWakeStopReason = stopReason
      state.lastWakeSummary = summary
      stats.lastWakeStopReason = stopReason
      stats.lastWakeSummary = summary
      let deducted = 0
      if (!resultError && stopReason === 'completed') {
        /* 有 ID 的新卡队列由任务单在「这张卡的整个队列验完」时调 dequeuePendingCard 逐张出队，这里不批量扣；
           completed 只清旧格式（无 ID）留下的 legacyPending 启动快照——叫醒期间新落盘的无 ID 卡留着。 */
        const clearLegacy = Math.min(state.legacyPending, legacyAtStart)
        state.legacyPending -= clearLegacy
        state.pendingCards = state.pendingCardIds.length + state.legacyPending
        deducted = clearLegacy
        state.wakeCount += 1
        state.lastWakeError = ''
        stats.wakeCompleted += 1
        stats.lastWakeError = ''
      } else {
        /* 任何非 completed（error/aborted/max-tokens/refusal）或 result reject：计数全留着，等重试。 */
        state.wakeErrorCount += 1
        state.lastWakeError = resultError || `唤醒结束但不是 completed：${stopReason}`
        stats.wakeFailed += 1
        if (resultError) stats.wakeErrors += 1
        stats.lastWakeError = state.lastWakeError
      }
      sync()
      saveState()
      runProbe(parent)
      return { fired: true, reason: '', trigger, childId, stopReason, summary, deducted, pending: state.pendingCards }
    } catch (err) {
      inFlight = false
      activeActivation = null
      stats.wakeErrors += 1
      state.wakeErrorCount += 1
      state.lastWakeError = String(err?.message ?? err)
      stats.lastWakeError = state.lastWakeError
      stats.wakeFailed += 1
      sync()
      saveState()
      runProbe()
      return { fired: false, reason: 'error', error: state.lastWakeError, pending: state.pendingCards }
    }
  }

  /**
   * 压缩器落卡成功后由 host 调（`memory-admin.js` 的 `onCardsPersisted`）：
   * 把 `meta.cardIds` 按顺序去重追加进 `pendingCardIds`（写穿到 state 文件），再 kick 一次常规检查程序；
   * 返回的 Promise 等这次叫醒有结果（失败/跳过也 resolve）。同时顺带试一次夜间唤醒（窗口内才动）。
   *
   * `meta.indexOk === false`（host 那边 rebuildIndex 失败）只记 diag，**不丢队列**：验证不依赖索引。
   * 没给 `cardIds`（旧调用方）时照旧只累加张数（进 legacyPending），等 completed 按旧口径清。
   *
   * @param {number} writtenCount - 这次落了几张
   * @param {{ indexOk?: boolean, indexError?: string, cardIds?: string[], file?: string, dropped?: number, renamed?: number }} [meta]
   */
  const onCardsPersisted = (writtenCount, meta = {}) => {
    const n = Math.trunc(Number(writtenCount))
    if (!(n > 0)) return Promise.resolve({ fired: false, reason: 'no-cards', pending: state.pendingCards })
    const disk = diskPending()
    const incoming = normalizeIds(meta?.cardIds)
    const ids = (disk?.ids ?? state.pendingCardIds).slice()
    const added = []
    for (const cid of incoming) {
      if (ids.includes(cid)) continue
      ids.push(cid)
      added.push(cid)
    }
    const legacyAdd = Math.max(0, n - added.length)
    const legacy = state.legacyPending + legacyAdd
    adoptPending(ids, legacy)
    writePendingToDisk(ids, legacy)
    state.lastWakeError = ''
    stats.lastPersist = {
      at: nowMs(),
      written: n,
      cardIds: incoming.slice(),
      queued: added,
      legacyAdded: legacyAdd,
      pendingAfter: state.pendingCards,
      indexOk: meta?.indexOk !== false,
      indexError: typeof meta?.indexError === 'string' ? meta.indexError : '',
      file: typeof meta?.file === 'string' ? meta.file : '',
      dropped: Number(meta?.dropped) || 0,
      renamed: Number(meta?.renamed) || 0,
    }
    sync()
    saveState()
    const regular = maybeWake('cards')
    void maybeWakeNight('cards').catch(() => {})
    return regular
  }

  /**
   * 夜间 22:30–23:59 的额外唤醒（每天一次；不占 pendingCards、不看阈值）。
   * 条件：主agent live、无 inFlight、preset ok、spawn provider 在、过了重试间隔；否则 60s 巡检重试。
   * 叫醒前先调 `onNightWake({at, trigger, day})`（一般 `worklist.beginNight({at})`）；
   * 返回 `{active:false, done:true}` → 今晚已跑完/无可跑，记 lastNightDay 不叫醒。
   * 过点不补：窗口外直接跳过；`lastNightDay` 记「真正开始叫醒」的那天。
   *
   * @param {string} [trigger] - 'tick' / 'prestep' / 'cards' / 'manual'
   * @returns {Promise<{fired: boolean, reason?: string, childId?: string, stopReason?: string, summary?: string, night: boolean, pending: number}>}
   */
  const maybeWakeNight = async (trigger = 'tick') => {
    try {
      runProbe()
      refreshPending()
      if (disposed || stats.disposed) return nightSkip('disposed')
      if (inFlight) return nightSkip('inFlight')
      const at = nowMs()
      if (!inNightWindow(at)) return nightSkip('outOfWindow')
      const day = dayKeyOf(at)
      if (state.lastNightDay === day) return nightSkip('doneToday')
      if (at - state.lastNightAttemptAt < retryGap) return nightSkip('throttled')

      const id = bound()
      const parent = id ? ctx?.get?.('agents')?.get?.(id) : undefined
      if (!parent) return nightSkip('noAgent', true)
      runProbe(parent)

      const sub = ctx?.get?.('subagents')
      if (!sub || typeof sub.startActivation !== 'function') return nightSkip('noSubagents', true)
      let spawn = false
      try { spawn = !!sub.getProvider?.('spawn') } catch { spawn = false }
      if (!spawn) return nightSkip('noSpawn', true)
      if (stats.presetState !== 'ok') return nightSkip('noPreset', true)

      inFlight = true
      stats.nightAttempts += 1
      stats.lastNightTrigger = trigger
      state.lastNightAttemptAt = at
      stats.lastNightAttemptAt = at
      sync()
      saveState()
      runProbe(parent)

      /* 先让任务单开夜间会话（幂等：续跑/已跑完/跨天作废都由它判）；hook 抛错就保留重试。 */
      let hookResult = null
      if (typeof onNightWake === 'function') {
        try {
          hookResult = await onNightWake({ at, trigger, day })
        } catch (err) {
          inFlight = false
          stats.nightErrors += 1
          stats.nightSkips.hookError += 1
          state.nightErrorCount += 1
          state.lastNightError = `夜间开场失败：${String(err?.message ?? err)}`
          stats.lastNightError = state.lastNightError
          sync()
          saveState()
          runProbe(parent)
          return { fired: false, reason: 'hookError', error: state.lastNightError, night: true, pending: state.pendingCards }
        }
      }
      if (hookResult && typeof hookResult === 'object' && hookResult.active === false && hookResult.done === true) {
        /* 今晚夜跑已结束（或没有可跑的）：记当天已跑，不叫醒一个空孩子。 */
        inFlight = false
        stats.nightSkips.nightDone += 1
        state.lastNightDay = day
        stats.lastNightDay = day
        sync()
        saveState()
        runProbe(parent)
        return { fired: false, reason: 'nightDone', night: true, pending: state.pendingCards }
      }

      let receipt = null
      try {
        receipt = await sub.startActivation({
          provider: 'spawn',
          parent,
          agentPreset: MEMORY_MANAGER_PRESET_ID,
          delivery: 'caller',
          cwd: workDir,
          label: nightLabel,
          prompt: [{ type: 'text', text: nightPrompt }],
          signal: controller?.signal,
        })
      } catch (err) {
        inFlight = false
        activeActivation = null
        stats.nightErrors += 1
        state.nightErrorCount += 1
        state.lastNightError = String(err?.message ?? err)
        stats.lastNightError = state.lastNightError
        stats.lastNightErrorCode = typeof err?.code === 'string' ? err.code : ''
        sync()
        saveState()
        runProbe(parent)
        /* 没真正开跑 → 不记 lastNightDay；窗口内过 60s 还能重试。 */
        return { fired: false, reason: 'startError', error: state.lastNightError, code: stats.lastNightErrorCode, night: true, pending: state.pendingCards }
      }

      activeActivation = receipt
      stats.nightFires += 1
      const childId = String(receipt?.childId ?? '')
      const startedAt = nowMs()
      state.lastNightDay = day
      state.lastNightAt = startedAt
      state.lastNightChildId = childId
      state.lastNightError = ''
      stats.lastNightDay = day
      stats.lastNightAt = startedAt
      stats.lastNightChildId = childId
      stats.lastNightError = ''
      stats.lastNightErrorCode = ''
      sync()
      saveState()
      runProbe(parent)

      let result = null
      let resultError = ''
      try {
        result = await receipt?.result
      } catch (err) {
        resultError = String(err?.message ?? err)
      }
      const stopReason = result?.stopReason ? String(result.stopReason) : 'error'
      const summary = outputText(result?.output).slice(0, 200)
      inFlight = false
      activeActivation = null
      state.lastNightStopReason = stopReason
      state.lastNightSummary = summary
      stats.lastNightStopReason = stopReason
      stats.lastNightSummary = summary
      if (!resultError && stopReason === 'completed') {
        state.nightCount += 1
        state.lastNightError = ''
        stats.nightCompleted += 1
        stats.lastNightError = ''
      } else {
        /* 已经开跑了：今天这一次算用掉（每天一次、过点不补），失败记 diag、不重开。 */
        state.nightErrorCount += 1
        state.lastNightError = resultError || `夜间唤醒结束但不是 completed：${stopReason}`
        stats.nightFailed += 1
        if (resultError) stats.nightErrors += 1
        stats.lastNightError = state.lastNightError
      }
      sync()
      saveState()
      runProbe(parent)
      return { fired: true, reason: '', trigger, childId, stopReason, summary, night: true, pending: state.pendingCards }
    } catch (err) {
      inFlight = false
      activeActivation = null
      stats.nightErrors += 1
      state.nightErrorCount += 1
      state.lastNightError = String(err?.message ?? err)
      stats.lastNightError = state.lastNightError
      stats.nightFailed += 1
      sync()
      saveState()
      runProbe()
      return { fired: false, reason: 'error', error: state.lastNightError, night: true, pending: state.pendingCards }
    }
  }

  /** 60s 巡检的一拍（也导出给冒烟/调试手调）：夜间优先，其次常规重试；都走同一套 inFlight 串行。 */
  const tick = () => {
    if (disposed || stats.disposed || inFlight) return
    refreshPending()
    const at = nowMs()
    if (nightDue(at)) void maybeWakeNight('tick').catch(() => {})
    if (!inFlight && state.pendingCards >= minPending && at - state.lastAttemptAt >= retryGap) {
      void maybeWake('tick').catch(() => {})
    }
  }

  /** 挂 preset + agent 监听 + 压缩/pre-step 监听 + 60s 巡检。只在 `host.start()` 调一次。 */
  const install = () => {
    if (installed) return presetReady
    installed = true
    disposed = false
    stats.disposed = false
    try { controller = new AbortController() } catch { controller = null }
    presetReady = registerPreset()
    const listen = (name, fn) => {
      try {
        const off = ctx?.on?.(name, fn)
        if (typeof off === 'function') offs.push(off)
      } catch (err) {
        stats.installErrors.push(`on ${name}: ${String(err?.message ?? err)}`)
        stats.installError = stats.installErrors[stats.installErrors.length - 1]
      }
    }
    listen('agent/created', onAgentCreated)
    listen('agent/disposed', onAgentDisposed)
    listen('session/event', onSessionEvent)
    listen('agent/pre-step', onPreStep)
    if (tickEvery > 0) {
      timerHandle = setInterval(tick, tickEvery)
      timerHandle?.unref?.()
    }
    runProbe()
    return presetReady
  }

  /** 卸载：摘监听、停巡检、收回 preset、中止/丢弃在跑的唤醒（计数保留，下次重载后继续）。 */
  const dispose = () => {
    if (disposed) return
    disposed = true
    stats.disposed = true
    for (const off of offs.splice(0)) { try { off?.() } catch { /* 作用域可能已经没了 */ } }
    timerHandle = clearInterval(timerHandle) ?? null
    try { controller?.abort() } catch { /* 已经中止 */ }
    try { activeActivation?.dispose?.() } catch { /* 已经结束 */ }
    activeActivation = null
    try { presetDispose?.() } catch { /* 作用域可能已经没了 */ }
    presetDispose = null
    inFlight = false
    sync()
    saveState()
  }

  return {
    install,
    dispose,
    onCardsPersisted,
    maybeWake,
    /** 夜间 22:30–23:59 的额外唤醒（每天一次；条件不满足由 60s 巡检重试）。 */
    maybeWakeNight,
    /** 60s 巡检的一拍（定时器实际调它；冒烟/调试也可手调）。 */
    tick,
    /** 当前待验新卡队列（有序副本；磁盘为准）。任务单的 pending.list 用。 */
    getPendingCardIds,
    /** 一张新卡的整个队列验完时调：出队并落盘。任务单的 pending.done 用。 */
    dequeuePendingCard,
    state,
    stats,
    probe: memoryManagerProbe,
    refreshProbe: (agent = null) => runProbe(agent),
    get presetReady() { return presetReady },
    get installed() { return installed },
    get disposed() { return disposed },
  }
}
