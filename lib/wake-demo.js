/**
 * 「自己醒一次」的 demo（2026-12-13 用户 要的第一版；同日 22:3x 改成随机间隔 + 「N分钟过去了」；
 * 2026-12-14 00:22 按 用户 要求把 `[wake]` 标签加回来）。
 *
 * 做什么：插件每 5 秒看一眼表；距上次醒够当前间隔（分钟）、她这一轮不在跑、开关还开着，
 * 就往她会话里送一条「[wake] N分钟过去了。」——等于"她自己醒了一下"，会真的跑一轮。
 * 本地 22:30–次日 06:00 还会多一行「看一眼屏幕，用户在做什么」（2026-12-28 用户 要的）。
 * N = 距会话里上一条用户消息的分钟数（四舍五入、最小 1）；读不到就退回当前间隔。
 * 她睡着（页面心跳的 mode = `sleep`，即她自己下过【睡觉】或正打盹）时**不自动醒**
 * （2026-12-14 用户 要的）；手动 `/pets/wake?once=1` 不受这条限制，调试用。
 *
 * 间隔按 DeepSeek 峰谷价时段抽（依据 https://api-docs.deepseek.com/zh-cn/quick_start/pricing ）：
 *   · 高峰 = 北京时间周一至周五 09:00–12:00、14:00–18:00 → 抽 40–60 分钟（均值 50）；
 *   · 其余 = 空闲（含周末全天）→ 抽 20–40 分钟（均值 30）。
 *   ⚠️ 假定本机时区是北京时间（这台机器是 Asia/Shanghai）；法定节假日不识别，节假日照高峰算。
 *   每次醒完重新抽一次；`/pets/wake?minutes=N` 进 fixed 模式（不再随机），`?random=1` 回 random。
 *
 * 这一版是 demo，刻意做小：
 *   · 间隔只在内存里，不落盘；重启后重新抽，而且重载/重启后先等一个完整间隔才醒（不会一装上就醒）。
 *   · 醒的内容是「[wake] N分钟过去了。」这一句（本地 22:30–次日 06:00 多一行夜间提醒），不读记忆、不看心情（那是后面记忆管理agent/状态机的事）；
 *     心情/身体状态由宿主在送之前 force 注入（`prepare`），醒时还会抽一条 `[pet.motivation]`
 *     用 `note` 攒进去，下一轮她把这几个并进同一条消息。
 *   · 提供 `/pets/wake` 调试口：`?once=1` 立刻醒一次、`?minutes=1` 固定成 1 分钟试跑。
 *
 * 为什么用 `session.deliver` 而不是 `agent.followup`：deliver 走的是
 * `sessionController.prompt`（等于他在 DSH 里亲手打一句），她那一轮该有的东西（人格、
 * 历史、压缩后的检查点）都在；followup 是"借一轮"给压缩用的暗号，不适合当"醒"。
 *
 * 醒的那句用 `[wake] ` 开头：用户 2026-12-14 00:22 要的（日志/排查认标签用）。
 * 不影响状态注入：`lib/core/memory.js` 的 merge 只跳过首块以 `[touch]` / `[pet.` 开头的消息，
 * `[wake]` 不在其中，所以攒着的 `[pet.mood]` / `[pet.body]` / `[pet.motivation]`
 * 照样并成第二个 text 块。
 */

import { lastUserMessageAt } from './memory-admin.js'

/** 巡检节拍：5 秒看一次表，够用又不吵。 */
export const WAKE_TICK_MS = 5 * 1000

/** 允许把间隔调到的最小值（分钟）；demo 试跑用 1。 */
export const WAKE_MIN_MINUTES = 1

/** 允许调到的最大值：一天一次，再多就没意义了。 */
export const WAKE_MAX_MINUTES = 24 * 60

/** 一次醒之后算「她真跑起来了」的时间窗：3 分钟内看到她 running 就记一笔。 */
export const WAKE_TURN_WINDOW_MS = 3 * 60 * 1000

/** 空闲 / 高峰各抽多久（分钟，闭区间；均值分别是 30 / 50）。 */
export const WAKE_OFFPEAK_MINUTES = [20, 40]
export const WAKE_PEAK_MINUTES = [40, 60]

/**
 * 醒的时候给她一个动机（2026-12-13 22:46 用户 从候选里删改定的最终 10 条，一条不改）。
 * 和 `[pet.mood]` / `[pet.body]` 一样走 `memory.note` 攒着，并进同一条 user 消息。
 */
export const MOTIVATIONS = [
  '想找他说话',
  '想翻翻想法箱，挑一条推进',
  '随便幻想点东西',
  '想自己发会儿呆，什么都不干',
  '想跟他分享一个刚想到的点子',
  '想活动活动身体',
  '想整理整理自己的记忆',
  '想睡一会儿',
  '想验证下幻想有没有可行性',
  '想做一件喜欢的事情',
]

/**
 * 抽一条动机；有「上一条」时避开它（不会连着两次同一个动机）。
 * 注入固定 `random` 时结果确定（冒烟用）。
 *
 * @param {object} [input]
 * @param {() => number} [input.random] - 抽签源
 * @param {string} [input.last] - 上一次抽到的那条
 * @returns {string}
 */
export function pickMotivation({ random = Math.random, last } = {}) {
  const pool = MOTIVATIONS.length > 1 && last ? MOTIVATIONS.filter((m) => m !== last) : MOTIVATIONS
  const r = Number(random())
  const t = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0
  return pool[Math.floor(t * pool.length)] ?? MOTIVATIONS[0]
}

/**
 * 这一刻是不是「空闲时段」（DeepSeek 峰谷价的谷）。
 *
 * 高峰 = 北京时间周一至周五 09:00–12:00、14:00–18:00；其余全部空闲（周末全天）。
 * ⚠️ 假定本机时区是北京时间；法定节假日不识别（照高峰算）。
 * 旧的「每日 00:30–08:30 优惠」2025-09-06 已取消，别再按那个写。
 *
 * @param {Date} [date] - 要判的时刻（默认现在）
 * @returns {boolean}
 */
export function offPeakAt(date = new Date()) {
  const day = date.getDay()   // 0 = 周日、6 = 周六
  if (day === 0 || day === 6) return true
  const minutes = date.getHours() * 60 + date.getMinutes()
  const peak = (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60)
  return !peak
}

/**
 * 抽一个间隔（分钟）：空闲 20–40、高峰 40–60。
 *
 * @param {object} input
 * @param {boolean} input.offPeak - 这一刻是不是空闲时段
 * @param {() => number} [input.random] - 抽签源（冒烟注入固定值）
 * @returns {number} 整数分钟
 */
export function pickIntervalMinutes({ offPeak, random = Math.random }) {
  const [lo, hi] = offPeak ? WAKE_OFFPEAK_MINUTES : WAKE_PEAK_MINUTES
  const r = Number(random())
  // Math.random() 取不到 1，但注入源可能给 1，夹一下免得多出一分钟。
  const t = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0
  return lo + Math.floor(t * (hi - lo + 1))
}

/**
 * 夜间（本地 22:30–次日 06:00）在 wake 提醒里追加的一句。
 * 2026-12-28 22:2x 用户 要的；他确认「指的是一直到早上6点」。
 */
export const NIGHT_LOOK_START_MINUTES = 22 * 60 + 30
export const NIGHT_LOOK_END_MINUTES = 6 * 60
export const NIGHT_LOOK_LINE = '看一眼屏幕，用户在做什么'

/**
 * 现在是不是夜间提醒时段：本地时间 22:30 起、次日 06:00 前（22:30 和 00:00 算，06:00 不算）。
 * 和 `offPeakAt` 一样假定本机时区是北京时间。
 *
 * @param {Date | number} [at] - 要判的时刻（默认现在；可传 Date 或毫秒时间戳）
 * @returns {boolean}
 */
export function nightLookAt(at = new Date()) {
  const date = at instanceof Date ? at : new Date(at)
  const minutes = date.getHours() * 60 + date.getMinutes()
  return minutes >= NIGHT_LOOK_START_MINUTES || minutes < NIGHT_LOOK_END_MINUTES
}

/**
 * 醒来说的那句话：`[wake] N分钟过去了。`；夜间再追加一行「看一眼屏幕，用户在做什么」。
 *
 * 标签是 用户 2026-12-14 00:22 要加回来的（原话「没有加上[wake]这个标签」），日志/排查认标签用。
 * `[wake]` 不在 `lib/core/memory.js` merge 的跳过前缀里（只跳 `[touch]` / `[pet.`），
 * 所以心情/身体/动机照样并进同一条 user 消息的第二块——加标签不影响注入。
 *
 * @param {number} minutes - 距上一条用户消息多少分钟
 * @param {Date | number} [at] - 醒来的时刻（默认现在；决定要不要加夜间那句）
 */
export function wakeText(minutes, at = new Date()) {
  const n = Math.max(1, Math.round(Number(minutes) || 0))
  const base = `[wake] ${n}分钟过去了。`
  return nightLookAt(at) ? `${base}\n${NIGHT_LOOK_LINE}` : base
}

/**
 * 距上一条用户消息的分钟数（四舍五入、最小 1）；读不到（0）退回当前间隔。
 *
 * @param {number} lastUserAt - `lastUserMessageAt(session)` 的结果（毫秒时间戳）
 * @param {number} fallbackMinutes - 读不到时用的分钟数（当前这拍的间隔）
 * @param {number} [at] - 现在（ms）
 * @returns {number}
 */
export function gapMinutes(lastUserAt, fallbackMinutes, at = Date.now()) {
  const last = Number(lastUserAt)
  if (!Number.isFinite(last) || last <= 0) return Math.max(1, Math.round(Number(fallbackMinutes) || 0))
  return Math.max(1, Math.round((at - last) / (60 * 1000)))
}

/**
 * 判断这一拍醒不醒（纯函数，冒烟直接测）。
 *
 * @param {object} input
 * @param {number} input.now - 现在（ms）
 * @param {number} [input.lastFireAt] - 上次醒的时刻（0 = 还没醒过）
 * @param {number} input.intervalMs - 间隔
 * @param {boolean} [input.enabled] - 开关
 * @param {string} [input.agentStatus] - 她的 agent 状态（`idle` / `running` / …）
 * @param {boolean} [input.busy] - 宿主眼里的"她忙"（这一轮在跑或气泡在念）
 * @param {boolean} [input.sleeping] - 她是不是睡着（页面心跳的 `mode = sleep`）
 * @returns {{ go: boolean, reason?: string }}
 */
export function wakeDecision({ now, lastFireAt = 0, intervalMs, enabled = true, agentStatus, busy = false, sleeping = false }) {
  if (!enabled) return { go: false, reason: 'off' }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return { go: false, reason: 'bad-interval' }
  if (lastFireAt > 0 && now - lastFireAt < intervalMs) return { go: false, reason: 'interval' }
  if (busy) return { go: false, reason: 'busy' }
  if (agentStatus !== undefined && agentStatus !== 'idle') return { go: false, reason: 'running' }
  if (sleeping) return { go: false, reason: 'asleep' }
  return { go: true }
}

/**
 * @param {object} deps
 * @param {(text: string) => Promise<unknown>} deps.deliver - 往她会话里送一句（`session.deliver`）
 * @param {() => object | undefined} [deps.getAgent] - 她的 agent（取 `agent.session` 算上一条用户消息）
 * @param {() => Promise<unknown> | unknown} [deps.prepare] - 送之前调（宿主用来强制注入心情/身体状态）
 * @param {(tag: string, text: string) => void} [deps.note] - 攒一条状态（`memory.note`）；给了才注动机
 * @param {() => boolean} [deps.hasBoundSession] - 有没有绑会话；没有就不醒
 * @param {() => string | undefined} [deps.getAgentStatus] - 她那轮的状态
 * @param {() => boolean} [deps.isBusy] - 宿主眼里的忙
 * @param {() => boolean} [deps.isAsleep] - 她睡着没（页面心跳的 mode = sleep）；睡着不自动醒
 * @param {boolean} [deps.enabled] - 开关
 * @param {number|string} [deps.minutes] - 给了就是 fixed 模式；不给就 random
 * @param {() => boolean} [deps.isOffPeak] - 现在是不是空闲时段（默认按本机时间算）
 * @param {() => number} [deps.random] - 抽签源（冒烟注入）
 * @param {object} [deps.diag] - `/pets/diag` 的诊断对象，挂成 `diag.wake`
 * @param {() => number} [deps.now] - 时钟（冒烟可注入）
 */
export function createWakeDemo({
  deliver,
  getAgent = () => undefined,
  prepare = () => {},
  note,
  hasBoundSession = () => true,
  getAgentStatus = () => undefined,
  isBusy = () => false,
  isAsleep = () => false,
  enabled = true,
  minutes,
  now = () => Date.now(),
  isOffPeak = () => offPeakAt(new Date(now())),
  random = Math.random,
  diag,
}) {
  const clampMinutes = (v) => Math.min(WAKE_MAX_MINUTES, Math.max(WAKE_MIN_MINUTES, Math.round(v)))
  const fixedMinutes = Number(minutes)
  const fixed = Number.isFinite(fixedMinutes) && fixedMinutes > 0

  const stats = {
    /* 当前设置与计数：看 `/pets/diag` 的 `wake`。
       2026-12-13 22:3x 加 `mode` / `offPeak` / `nextIntervalMinutes` / `lastGapMinutes`；
       22:46 加 `lastMotivation`。 */
    enabled: enabled !== false,
    mode: fixed ? 'fixed' : 'random',
    minutes: fixed ? clampMinutes(fixedMinutes) : 0,
    offPeak: false,
    asleep: false,   // 她睡着时每拍都更新；睡着就不叫醒（2026-12-14 加）
    nextIntervalMinutes: 0,
    lastGapMinutes: 0,
    lastMotivation: '',
    ticks: 0,
    fires: 0,
    skips: 0,
    lastSkip: '',
    lastFireAt: 0,
    lastFireAtISO: '',
    armedAt: 0,   // install() 的时刻（没真醒过时当等待起点；22:46 加）
    lastWake: '',
    turnsSeen: 0,
    errors: 0,
    lastError: '',
  }
  if (diag) diag.wake = stats

  let timer = null
  let firing = false

  const intervalMs = () => stats.minutes * 60 * 1000

  /** 重新看时段；random 模式重新抽一次间隔。fixed 模式只更新 offPeak。 */
  const roll = () => {
    stats.offPeak = !!isOffPeak()
    if (stats.mode === 'random') stats.minutes = pickIntervalMinutes({ offPeak: stats.offPeak, random })
    stats.nextIntervalMinutes = stats.minutes
    return stats.minutes
  }

  /** 改间隔（分钟）→ 进 fixed 模式；越界直接夹到合法范围。 */
  const setMinutes = (n) => {
    const v = Number(n)
    if (!Number.isFinite(v)) return stats.minutes
    stats.mode = 'fixed'
    stats.minutes = clampMinutes(v)
    stats.nextIntervalMinutes = stats.minutes
    return stats.minutes
  }

  /** 回 random 模式，并立刻按当前时段抽一次。 */
  const setRandom = () => {
    stats.mode = 'random'
    roll()
    return stats.mode
  }

  const setEnabled = (on) => {
    stats.enabled = !!on
    return stats.enabled
  }

  /** 她上一条用户消息的时刻；拿不到 agent/session 就是 0。 */
  const lastUserAt = () => {
    try {
      const agent = getAgent()
      return agent?.session ? lastUserMessageAt(agent.session) : 0
    } catch {
      return 0
    }
  }

  /**
   * 立刻醒一次（`?once=1` 和到点巡检都走这里）。
   * 失败只记进 stats，不抛：醒不来不该把她或宿主弄挂。
   */
  const fire = async (why = 'timer') => {
    if (firing) return { ok: false, reason: 'already-firing' }
    if (!hasBoundSession()) {
      stats.skips += 1
      stats.lastSkip = 'no-session'
      return { ok: false, reason: 'no-session' }
    }
    firing = true
    const at = now()
    // 先记上时刻：她可能就在 deliver 里开始跑了（`agent/status: running` 会在 await 期间到），
    // 等 deliver 返回再记就会把那一下漏掉（2026-12-13 21:21 真踩过，turnsSeen 一直 0）。
    stats.lastFireAt = at
    try {
      // N = 距她上一条用户消息的分钟数；读不到就退回当前这拍的间隔（2026-12-13 22:3x）。
      stats.offPeak = !!isOffPeak()
      stats.lastGapMinutes = gapMinutes(lastUserAt(), stats.minutes, at)
      const text = wakeText(stats.lastGapMinutes, new Date(at))
      // 顺序：心情/身体（prepare）→ 动机（note）→ 送。`lib/core/memory.js` 的 merge 按攒进来的
      // 先后把这三条并成这条 user 消息的第二个 text 块（动机排在 mood/body 后面）。
      await prepare()
      const motivation = pickMotivation({ random, last: stats.lastMotivation })
      stats.lastMotivation = motivation
      note?.('motivation', `[pet.motivation] 你现在${motivation}。`)
      await deliver(text)
      stats.fires += 1
      stats.lastFireAtISO = new Date(stats.lastFireAt).toISOString()
      stats.lastWake = text
      // 醒完重新抽下一次的间隔（random 模式；fixed 模式只更新 offPeak）。
      roll()
      return { ok: true, via: why, text }
    } catch (err) {
      stats.lastFireAt = 0
      stats.errors += 1
      stats.lastError = String(err?.message ?? err)
      return { ok: false, reason: 'deliver-failed', error: stats.lastError }
    } finally {
      firing = false
    }
  }

  const tick = async () => {
    stats.ticks += 1
    stats.offPeak = !!isOffPeak()
    const asleep = !!isAsleep()
    stats.asleep = asleep
    const decision = wakeDecision({
      now: now(),
      // 还没真醒过时用 install() 的时刻当起点：重载/重启后先等一个完整间隔，不会一装上就醒。
      // 不拿假的 lastFireAt 充数：那个字段只代表真醒过（diag 里看的是真事）。
      lastFireAt: stats.lastFireAt || stats.armedAt,
      intervalMs: intervalMs(),
      enabled: stats.enabled,
      agentStatus: getAgentStatus(),
      busy: isBusy(),
      sleeping: asleep,
    })
    if (!decision.go) {
      // 睡着不算"跳过一次"：她自己下的【睡觉】能睡到醒来，5 秒记一次会把 skips 冲成几千。
      // 只留 lastSkip / asleep 两个可见的值，够在 `/pets/diag` 里看出"没醒是因为在睡"。
      if (decision.reason === 'asleep') {
        stats.lastSkip = 'asleep'
        return
      }
      // `interval` 是最常见的"还没到点"，不累加 skips，免得 diag 里全是它。
      if (decision.reason !== 'interval') {
        stats.skips += 1
        stats.lastSkip = decision.reason ?? ''
      }
      return
    }
    await fire('timer')
  }

  /**
   * 她那一轮真跑起来了就记一笔（3 分钟窗口里算「醒成功」）。
   * 一次醒只记一次：`agent/status: running` 一步可能来好几回，不去重会把「几轮」记成几十。
   */
  let lastTurnCountedAt = 0
  const noteTurn = () => {
    if (!stats.lastFireAt) return
    if (lastTurnCountedAt >= stats.lastFireAt) return
    if (now() - stats.lastFireAt > WAKE_TURN_WINDOW_MS) return
    lastTurnCountedAt = now()
    stats.turnsSeen += 1
  }

  // 装上之前 diag 就该有值（也可以不装定时器直接 `tick()` 测，冒烟就这么测）。
  roll()

  const install = () => {
    // 重载/重启后的第一拍不再立刻醒：先等一个完整间隔（用户 2026-12-13 22:46 同意）。
    // 只记 install 的时刻，`lastFireAt` 留给真醒。
    if (!stats.lastFireAt) stats.armedAt = now()
    // 装上时再抽一次，写进 stats.minutes（2026-12-13 22:3x 定）。
    roll()
    timer = setInterval(() => { void tick() }, WAKE_TICK_MS)
    // 冒烟里进程要能退出；宿主一直活着不受影响。
    timer?.unref?.()
  }

  const dispose = () => {
    timer = clearInterval(timer) ?? null
    firing = false
  }

  return { install, dispose, stats, fire, tick, setMinutes, setRandom, setEnabled, noteTurn, intervalMs }
}
