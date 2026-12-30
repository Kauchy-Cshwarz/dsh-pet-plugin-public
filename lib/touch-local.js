/**
 * 触觉这一整块（2026-12-09 从 `index.js` 整段挪出来，**行为不变**，只为把宿主文件压回行数预算）。
 *
 * 里面有两代东西：
 *   · 老路（2026-11-17）：`[touch]` 攒串、拎着每 3 秒一条、摔晕扣分；
 *   · 小模型（2026-12-05）：本地 llama-server 现写一句；**2026-12-06 19:1x 已停**
 *     （`touchModel: false`，见交接已定 37），代码留着当存档。
 *
 * 为什么做成工厂：原来这些函数直接闭包在 `index.js` 的插件作用域里，拿得到
 * `send` / `diag` / 好感 / 心情 / 她的会话。挪出来后用 deps 显式传，别在模块里偷状态。
 *
 * `handleTouch(body)` → `{ status, body }`，由宿主那条 `/pets/touch` 路由直接回。
 */
import { buildMessages, parseReply, digestText, SAID_MAX } from './touch-gen.js'
import { THROW_BAND_LABEL } from '../runtime/pet-gates.js'

/**
 * 戳/摸的「说回刚才」提示（2026-12-29 用户 定，12-30 扩到摸并改成单独注入）：
 * 一条 `[touch]` 里带了 N 下时，命中概率 = `1 − miss^N`（每下**不触发**的概率是 miss，
 * 默认 0.8 = 每下 20%）；同一段连续触碰里中过一次就不再中；停手 / 换种类 / 断档（`touchRun` 重建）
 * 后概率清零。只加在戳和摸上，拎/摔等不动。
 * 为什么按条里的 N 算而不是每次碰一下算：他是要「合完一条再按这条里的总戳数算」，
 * 而按条算与「每下独立 20%、中过停」在整段上的总概率完全相等（`∏0.8^Nᵢ = 0.8^ΣNᵢ`）。
 * 措辞 2026-12-30 改了几轮，最后按 用户 15:3x 提的锚点定成一句（戳/摸共用）：
 * 「这一堆连续的 [touch] 之前」——`[touch]` 是她能直接看到的字面，不用猜「摸头/戳」从哪开始，拎/摔/放下那一串也一起跳过；
 * 之前几版「这一段 [touch] 之前」「前一条的事」都被她读成上一条摸头/戳的回应（15:08 连摸真机 3 次全这样）。
 * 2026-12-30：用户 说「目前戳戳附在我消息后面我看着不舒服」，改成**不拼在 `[touch]` 文本里**，
 * 由宿主在投递时另落一条 `[pet.hint]` note，和 `[pet.body]` 一样作为单独注入消息进这一轮。
 */
export const TOUCH_HINT_TEXT = '先短回一句，再说回这一堆连续的 [touch] 之前你正在做/聊的事；要是之前没事，就只说这一句。'

/** 一条 `[touch]` 带 `count` 下戳时的命中概率；`miss` = 每下不触发的概率（0.8 = 每下 20%）。 */
export function pokeHintChance(count, miss = 0.8) {
  const n = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0
  const m = Number.isFinite(Number(miss)) ? Math.min(1, Math.max(0, Number(miss))) : 0.8
  return 1 - m ** n
}

/**
 * 掷一次骰子。`already` = 这一段已经提示过（不再中）。
 * `random` 可注入只给冒烟用；线上默认 `Math.random`。
 */
export function rollPokeHint(count, { miss = 0.8, random = Math.random, already = false } = {}) {
  const chance = already ? 0 : pokeHintChance(count, miss)
  const hit = !already && random() < chance
  return { chance, hit, skipped: already }
}

/**
 * @param {object} deps
 * @param {object} deps.cfg              插件配置
 * @param {object} deps.diag             诊断对象（直接往里写，和原来一样）
 * @param {Function} deps.send           给窗口发 cue
 * @param {Function} deps.sayLine        (text) => bool：把小模型那句塞进气泡（宿主侧的 sayLocal）
 * @param {Function} deps.emitToHer      往她的会话里投一条（不打断）
 * @param {Function} deps.sendInterrupt  打断式投一条
 * @param {Function} deps.addAffinity    (delta, why)
 * @param {Function} deps.nudgeMood      (delta, why)
 * @param {Function} deps.touch          记一次"有互动"（宿主更新 lastInteractionAt）
 * @param {Function} deps.getAffinityScore
 * @param {Function} deps.getAffinityLevel
 * @param {Function} deps.getMood
 * @param {Function} deps.isShut         () => bool（当前状态是不是自闭）
 * @param {Function} deps.saveShut       () => void（40 下以上自动进自闭：把状态写成 shut）
 * @param {Function} deps.liveTurns      () => Promise<Array>：小模型的「刚才」
 */
export function createTouchLocal(deps = {}) {
  const {
    cfg = {}, diag = {},
    send = () => {},
    sayLine = () => false,
    emitToHer = () => {},
    sendInterrupt = () => {},
    addAffinity = () => {},
    nudgeMood = () => {},
    touch = () => {},
    getAffinityScore = () => 0,
    getAffinityLevel = () => 0,
    getMood = () => 50,
    isShut = () => false,
    saveShut = () => {},
    liveTurns = async () => [],
    random = Math.random,
  } = deps

  /* 触觉反馈的节奏（用户 2026-11-17 定，替换掉原来的"2.5 秒合并 + 3 秒冷却"）：
       1. 第一下**立刻**报：戳的那一下模型就知道，不用等合并窗口。
       2. 接着一直戳 = 只计数，**停手 `touchGapMs`（0.5 秒）没新的才报一条累计**（"又戳了你 3 下"）；
       3. 一直戳个不停 = 每 `touchMergeMs`（2.5 秒）报一次累计，省对话轮次。
     换种类（戳→摸）把上一串立刻结算，新的那种从"第一下"重新开始。 */
  const TOUCH_GAP_MS = Math.max(120, Number(cfg.touchGapMs) || 500)
  const TOUCH_TICK_MS = Math.max(TOUCH_GAP_MS, Number(cfg.touchMergeMs) || 2500)
  const HOLD_REPORT_MS = Math.max(500, Number(cfg.holdReportMs) || 3000)
  /** 每戳一下不触发「说回前一条」提示的概率（2026-12-29 用户：0.8 = 每下 20%）。 */
  const TOUCH_HINT_MISS = (() => {
    const v = Number(cfg.touchHintMiss)
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.8
  })()
  let touchRun = null        // 正在计数的这一串：{ kind, count, woke, asleep, lastAt, hinted }
  let touchStopTimer = 0
  let touchTickTimer = 0
  let lastTouchAt = 0
  /**
   * 被拎着的状态：一拎起来就告诉她，之后每 holdReportMs 说一条"你还被拎着（N 秒）"。
   *
   * **拎着不扣好感**（2026-11-29 用户 定）：拎起来 / 半空接住 / 甩出去 / 放下来
   * 都不动好感和心情，只有**摔晕**扣（`crash`，−3 好感）。
   */
  let heldSince = 0
  let holdTimer = 0

  /**
   * 一条都不许吞（2026-12-10 用户：「我什么时候叫你合并某个动作了，什么时候叫你吞掉事件了」）：
   * 松手、接住、拎起来各是各的事件，谁来了就报谁，不挂起、不撤销、不合并。
   * 「放下来」会不会误报，靠**分档**解决（放下 / 轻抛 / 甩），不靠事后撤回。
   */

  /**
   * 一句人话：谁对"你"做了什么（用第二人称写她、用 touchUser 写你）。
   * `again` = 这是"同一串里的累计"（第一下已经单独报过了），加个"又"字。
   */
  const touchLine = (b) => {
    const u = cfg.touchUser || '他'
    switch (b.kind) {
      case 'poke': {
        if (b.woke) return `${u}把睡着的你戳醒了`
        const n = b.count > 1 ? `戳了你 ${b.count} 下` : '戳了你一下'
        return b.again ? `${u}又${n}` : `${u}${n}`
      }
      case 'pet': {
        if (b.asleep) return `${u}摸了摸睡着的你`
        const n = b.count > 1 ? '摸了你好几下' : '摸了摸你的头'
        return b.again ? `${u}又${n}` : `${u}${n}`
      }
      // 放下/摔：只说"放下来""摔晕了"，不写"放到屏幕 59% 处"这种横向坐标（会污染对话）；
      // 甩按三档模糊区间说（2026-12-28 用户：不再报数字；档位见 runtime/pet-gates.js 的 throwBand）
      case 'throw': {
        const how = Object.hasOwn(THROW_BAND_LABEL, b.band) ? THROW_BAND_LABEL[b.band] : ''
        return how ? `${u}把你甩了出去，飞了${how}高` : `${u}把你甩了出去`
      }
      case 'toss': return `${u}把你抛了一下`
      case 'drop': return `${u}把你放下来`
      case 'crash': return '你摔晕了'
      default: return ''
    }
  }

  /* ---------------- 小模型接线（2026-12-05；2026-12-06 19:1x 已停，代码留档） ----------------
     触觉先让本地小模型现写一句（llama-server + Q4_K_M），
     失败 / 超时 / 她正在跑一轮 → 落回老路（`[touch]` 发给她）。 */
  const TOUCH_MODEL_PORT = Math.max(1, Number(cfg.touchModelPort) || 18080)
  const TOUCH_MODEL_TIMEOUT = Math.max(200, Number(cfg.touchModelTimeoutMs) || 1200)
  const TOUCH_SYNC_MS = Math.max(1000, Number(cfg.touchSyncMs) || 10000)
  /** 放下之后等这么久再结算；这期间又碰了就把窗口推后（2026-12-06 16:2x）。
   *  注意 `Number(undefined) ?? 3000` 得到的是 NaN（`??` 不拦 NaN），`setTimeout(fn, NaN)` 等于 1ms。 */
  const TOUCH_SETTLE_MS = (() => {
    const v = Number(cfg.touchSettleMs)
    return Number.isFinite(v) ? Math.max(0, v) : 3000
  })()
  /** 最近 8 次触觉的去向「现况」：气泡说了什么、她收到了什么、走哪条路。 */
  const touchLog = []
  const logTouch = (entry) => {
    touchLog.push({ at: Date.now(), ...entry })
    if (touchLog.length > 8) touchLog.shift()
    diag.touchLog = touchLog
  }
  let touchSrvReady = false
  let touchSrvStarting = null
  const touchSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const touchHealthUrl = () => `http://127.0.0.1:${TOUCH_MODEL_PORT}/health`
  const touchChatUrl = () => `http://127.0.0.1:${TOUCH_MODEL_PORT}/v1/chat/completions`

  /** 小模型没起就拉起来（detached，DSH 关了它也能活着；下次复用）。 */
  const ensureTouchServer = async () => {
    if (touchSrvReady) return true
    if (!cfg.touchModel) return false
    if (touchSrvStarting) return touchSrvStarting
    touchSrvStarting = (async () => {
      const alive = async () => {
        try { return (await fetch(touchHealthUrl(), { signal: AbortSignal.timeout(800) })).ok } catch { return false }
      }
      if (await alive()) { touchSrvReady = true; return true }
      try {
        const { spawn } = await import('node:child_process')
        const child = spawn(cfg.touchModelExe, [
          '-m', cfg.touchModelPath, '-ngl', '99', '-c', '2048',
          '--host', '127.0.0.1', '--port', String(TOUCH_MODEL_PORT), '--jinja',
        ], { detached: true, stdio: 'ignore', windowsHide: true })
        child.unref()
        diag.touchGen = { at: Date.now(), spawn: true, exe: cfg.touchModelExe }
      } catch (err) {
        diag.touchGen = { at: Date.now(), spawnError: String(err?.message ?? err) }
        return false
      }
      for (let i = 0; i < 40; i++) {
        await touchSleep(500)
        if (await alive()) { touchSrvReady = true; return true }
      }
      return false
    })()
    try { return await touchSrvStarting } finally { touchSrvStarting = null }
  }

  /** 她此刻的姿态：air/drag 也报出来（2026-12-06 定；以前只报 sit/stand，拍空中的鱼会写成站着）。 */
  const touchPose = () => {
    const m = diag.stages?.['core-alive']?.at?.mode ?? diag.stages?.['core-mode']?.mode
    if (m === 'sit') return 'sit'
    if (m === 'sleep') return 'sleeping'
    if (m === 'air') return 'air'
    if (m === 'drag') return 'held'
    return 'stand'
  }
  const touchAffTag = () => `a${getAffinityLevel()}`
  const touchMoodBand = () => (getMood() < 30 ? 'lo' : getMood() < 75 ? 'mid' : 'hi')

  const genTouchLine = async (event, meta = {}) => {
    const t0 = Date.now()
    // 冷启动（第一次触觉要拉服务）最多等一个生成超时；拉不起来就落回老路，
    // 服务在后台继续起，下一次触觉就能用上。
    const ready = await Promise.race([
      ensureTouchServer(),
      touchSleep(TOUCH_MODEL_TIMEOUT).then(() => false),
    ])
    if (!ready) {
      diag.touchGen = { at: Date.now(), ms: Date.now() - t0, ok: false, event, why: 'server-not-ready' }
      return ''
    }
    const turns = await liveTurns()
    const messages = buildMessages({
      turns,
      event,
      sec: meta.sec ?? 0,
      n: meta.n ?? 0,
      said: meta.said ?? [],
      aff: touchAffTag(),
      mood: touchMoodBand(),
      pose: touchPose(),
    })
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), TOUCH_MODEL_TIMEOUT)
    try {
      const r = await fetch(touchChatUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages, max_tokens: 24, temperature: 0.8, stream: false }),
        signal: ctl.signal,
      })
      const j = await r.json()
      const line = parseReply(j?.choices?.[0]?.message?.content ?? '')
      diag.touchGen = { at: Date.now(), ms: Date.now() - t0, ok: !!line, event, line }
      return line
    } catch (err) {
      if (err?.name !== 'AbortError') touchSrvReady = false
      diag.touchGen = { at: Date.now(), ms: Date.now() - t0, ok: false, event, error: String(err?.message ?? err) }
      return ''
    } finally {
      clearTimeout(timer)
    }
  }

  /** 这一阵：30 秒不碰就清零，每来一次触觉 +1（2026-12-06 定）。 */
  let burstN = 0
  let burstAt = 0
  /** 这一阵里小模型已经说过的台词（只喂给模型自己看，不进结算）。 */
  let burstSaid = []
  /** 这一阵：记次数和说过的台词，停手 10 秒（或结束事件）结算给她。 */
  let localRun = null
  const flushLocalRun = (why) => {
    if (!localRun) return
    const run = localRun
    localRun = null
    if (run.timer) clearTimeout(run.timer)
    const text = digestText({ counts: run.counts, said: run.said })
    if (!text) return
    diag.localRun = { why, at: Date.now(), text: text.slice(0, 160) }
    logTouch({ by: '结算', toHer: text.slice(0, 120) })
    // 结算不排队（2026-12-06 16:0x）：进 outbox 会跟别的 `[touch]` 按标签合并成一坨，
    // 还会排在后面的事件之后。它本来就是这一阵的最后一句。
    emitToHer(text, { queue: false })
  }
  const noteLocal = (event, said) => {
    localRun = localRun ?? { counts: {}, said: [], timer: 0 }
    localRun.counts[event] = (localRun.counts[event] ?? 0) + 1
    if (said) localRun.said.push(said)
    if (localRun.timer) clearTimeout(localRun.timer)
    localRun.timer = setTimeout(() => flushLocalRun('idle'), TOUCH_SYNC_MS)
  }
  /** 放下之后不马上结算：等 `TOUCH_SETTLE_MS` 静默；这期间有新触碰就作废
   *  （`noteLocal` 会把计时器重排成 10 秒，窗口自然被推后）。 */
  const flushLocalRunSoon = (why, ms) => {
    if (!localRun) return
    if (localRun.timer) clearTimeout(localRun.timer)
    localRun.timer = setTimeout(() => flushLocalRun(why), Math.max(0, ms))
  }
  const localTouch = async (event, meta, fallback) => {
    // 这一阵的第几下：30 秒不碰就清零（2026-12-06 定）；「你说过」跟着一起清
    const now = Date.now()
    if (now - burstAt > 30000) { burstN = 0; burstSaid = [] }
    burstN += 1
    burstAt = now
    // 40 下以上直接进【自闭】，不再让小模型写、也不喊她
    if (burstN >= 40) {
      if (!isShut()) saveShut()
      send({ t: 'do', word: 'shut' })
      noteLocal(event, '')
      diag.touchGen = { at: now, n: burstN, event, skipped: 'auto-shut' }
      logTouch({ by: '自闭', event, n: burstN, bubble: '（不说了）', toHer: '【自闭】' })
      return true
    }
    // 坐着也照常走小模型（2026-12-06 15:3x 他撤掉"坐姿直接喊她"那条）
    // 这一阵里她已经说过的几句一起喂进去，否则模型读不到自己上一句、会重复
    const line = await genTouchLine(event, { ...meta, n: burstN, said: burstSaid.slice(-SAID_MAX) })
    if (line && sayLine(line)) {
      noteLocal(event, line)
      logTouch({ by: '小模型', event, n: burstN, bubble: line, toHer: '（等结算）' })
      burstSaid.push(line)
      if (burstSaid.length > SAID_MAX * 2) burstSaid = burstSaid.slice(-SAID_MAX)
      return true
    }
    // 落回（2026-12-06 16:0x）：只有戳必须立刻打断她；摸/拎/接/拎着/甩 只记账，
    // 由这一阵的结算统一说——两边都发的话，同一件事会在她会话里出现两遍
    if (event === 'poke') {
      logTouch({ by: '落回·戳', event, n: burstN, bubble: '（没说出来）', toHer: '立刻投' })
      fallback?.()
      return false
    }
    logTouch({ by: '落回', event, n: burstN, bubble: '（没说出来）', toHer: '（只记账，等结算）' })
    noteLocal(event, '')
    return true
  }

  /** 一次"被拎着"的完整事件链：拎起来（或半空接住）→ 每 3 秒一条 → 松手。 */
  const startHold = (caught = false) => {
    const u = cfg.touchUser || '他'
    const line = caught ? `${u}在空中接住了你` : `${u}把你拎了起来`
    const already = heldSince > 0
    heldSince = Date.now()
    touch()
    if (holdTimer) clearInterval(holdTimer)
    holdTimer = setInterval(() => {
      if (!heldSince) return
      const sec = Math.round((Date.now() - heldSince) / 1000)
      if (cfg.touchModel) {
        // 小模型没写出来就只记进结算（2026-12-06 16:0x），不再单独发一条 `[touch]`
        void localTouch('hold', { sec })
        return
      }
      diag.touch = { at: Date.now(), text: `[touch] 你还被拎着（${sec} 秒）` }
      sendInterrupt(`[touch] 你还被拎着（${sec} 秒）`)
    }, HOLD_REPORT_MS)
    if (cfg.touchModel) {
      void localTouch(caught ? 'catch' : 'grab', {})
    } else {
      diag.touch = { at: Date.now(), text: `[touch] ${line}` }
      sendInterrupt(`[touch] ${line}`)
    }
    return !already
  }

  /** 松手：结束拎着状态，报一条"甩出去 / 放下来"（甩那条按 `band` 说三档区间，见 touchLine）。 */
  const endHold = (kind, band) => {
    if (holdTimer) { clearInterval(holdTimer); holdTimer = 0 }
    const wasHeld = heldSince > 0
    heldSince = 0
    const line = touchLine({ kind, band })
    if (!line) return
    // 放下 = 互动结束：不再单独发一条「被放下来」（2026-12-06 16:2x），并进这一阵、
    // 等 3 秒静默再一起结算；3 秒内又碰了就把窗口推后——一次连扔只给她一条。
    if (cfg.touchModel && kind === 'throw') {
      void localTouch('throw', {})
      return wasHeld
    }
    if (cfg.touchModel && kind === 'drop') {
      noteLocal('drop', '')
      flushLocalRunSoon('drop', TOUCH_SETTLE_MS)
      logTouch({ by: '并进结算', event: 'drop', toHer: '（等这一阵结束）' })
      return wasHeld
    }
    // 松手这条**立刻发**：不挂起、不撤销、不合并（2026-12-10 用户：
    // 「我什么时候叫你合并某个动作了，什么时候叫你吞掉事件了」）。
    // 松手该说"甩 / 抛 / 放下"由页面按高度分档（`runtime/pet-gates.js` 的 `throwKind` / `throwBand`），
    // 宿主只按 kind / band 拼文案。
    diag.touch = { at: Date.now(), text: `[touch] ${line}` }
    sendInterrupt(`[touch] ${line}`)
    logTouch({ by: '立刻投', event: kind, toHer: `[touch] ${line}` })
    return wasHeld
  }

  /** 把一批触觉反馈送进她的会话：摸 → 攒着不打断；戳 → 立刻发（并告诉她被打断在哪儿）。
   *  提示不走 `[touch]` 文本：命中时把 `hint` 传给 host，由它在**真正投递那一刻**落一条 `[pet.hint]` note
   *  （摸忙时会在 outbox 里等，提示不能提前落，否则会被别的轮次吃掉）。 */
  const sendTouch = (items) => {
    const lines = items.map(touchLine).filter(Boolean)
    if (!lines.length) return
    const text = `[touch] ${lines.join('；')}`
    const allPoke = items.every((b) => b.kind === 'poke')
    const allPet = items.every((b) => b.kind === 'pet')
    // 戳/摸的概率提示（2026-12-29 用户；12-30 扩到摸、改成 [pet.hint] 单独注入）：
    // 合成完这一条后按条里的总数 N 掷骰；一段连续触碰里只中一次（touchRun.hinted），换段清掉。
    let hint = ''
    if ((allPoke || allPet) && touchRun && touchRun.kind === (allPoke ? 'poke' : 'pet')) {
      const n = items.reduce((sum, b) => sum + Math.max(0, Number(b.count) || 0), 0)
      const already = touchRun.hinted === true
      const roll = rollPokeHint(n, { miss: TOUCH_HINT_MISS, random, already })
      if (roll.hit) {
        hint = TOUCH_HINT_TEXT
        touchRun.hinted = true
      }
      diag.touchHint = {
        at: Date.now(), kind: allPoke ? 'poke' : 'pet', count: n, missRate: TOUCH_HINT_MISS,
        chance: Number(roll.chance.toFixed(4)), hit: roll.hit, skipped: roll.skipped,
      }
    }
    lastTouchAt = Date.now()
    touch()
    diag.touch = { at: lastTouchAt, text }
    if (allPet) emitToHer(text, { hint })   // 摸：不打断，提示另走 [pet.hint] 注入
    else sendInterrupt(text, { hint })      // 戳：打断，带"断在哪儿"
  }

  const clearTouchTimers = () => {
    if (touchStopTimer) { clearTimeout(touchStopTimer); touchStopTimer = 0 }
    if (touchTickTimer) { clearTimeout(touchTickTimer); touchTickTimer = 0 }
  }

  /**
   * 把这一串还没报的计数发出去，然后清零。
   * `why` 只进诊断：`stop`（停手结算）/ `tick`（一直戳，每 2.5 秒一次）。
   * 这一串已经发过"第一下"就带"又"字；没发过（摸就是这样）就是普通的一句。
   */
  const flushTouchCount = (why) => {
    const run = touchRun
    if (!run || run.count < 1) return false
    const count = run.count
    run.count = 0
    const again = run.sent === true
    sendTouch([{ kind: run.kind, count, woke: run.woke, asleep: run.asleep, again }])
    run.sent = true
    run.woke = false
    run.asleep = false
    diag.touchRun = { why, kind: run.kind, count, again, at: Date.now() }
    return true
  }

  /** 这一串结束（停手够久 / 换种类）：结算掉，收掉两个计时器。 */
  const endTouchRun = () => {
    clearTouchTimers()
    if (touchRun) flushTouchCount('stop')
    touchRun = null
  }

  /** 一直戳时每 TOUCH_TICK_MS 报一次累计（省对话轮次）；还在一串里就接着排下一次。 */
  const armTouchTick = () => {
    if (touchTickTimer) clearTimeout(touchTickTimer)
    touchTickTimer = setTimeout(() => {
      touchTickTimer = 0
      if (!touchRun) return
      flushTouchCount('tick')
      armTouchTick()
    }, TOUCH_TICK_MS)
  }

  /** 停手 TOUCH_GAP_MS 没有新的触碰 → 这一串算完。 */
  const armTouchStop = () => {
    if (touchStopTimer) clearTimeout(touchStopTimer)
    touchStopTimer = setTimeout(() => {
      touchStopTimer = 0
      endTouchRun()
    }, TOUCH_GAP_MS)
  }

  /**
   * 一次戳/摸：
   *   · 戳：这一串的第一下 → **立刻**报（模型当场知道被戳了，并告诉她上一句断在哪儿）；
   *   · 摸：第一下**不报**，等这一串摸完（停手 0.5 秒）再报一句"摸了摸你的头"——摸不打断任何东西；
   *   · 同一串接着来 → 只计数，等停手或每 2.5 秒再报累计；
   *   · 换了种类 → 上一串先结算，新的那种重新开始。
   */
  const bumpTouch = (kind, extra = {}, { immediate = true } = {}) => {
    const woke = extra.woke === true, asleep = extra.asleep === true
    if (touchRun && touchRun.kind === kind) {
      touchRun.count++
      touchRun.woke = touchRun.woke || woke
      touchRun.asleep = touchRun.asleep || asleep
      touchRun.lastAt = Date.now()
      armTouchStop()
      return
    }
    endTouchRun()
    // immediate：第一下先报一条（woke/asleep 已经写进那条），后面只数"又"了几下
    // 否则（摸）：第一下也先记进计数，连着 woke/asleep 一起，等停手时一次报
    touchRun = {
      kind,
      count: immediate ? 0 : 1,
      sent: immediate,
      woke: immediate ? false : woke,
      asleep: immediate ? false : asleep,
      lastAt: Date.now(),
      hinted: false,   // 这一段戳里是否已经中过「说回前一条」提示（2026-12-29）
    }
    if (immediate) sendTouch([{ kind, count: 1, woke, asleep }])
    armTouchTick()
    armTouchStop()
  }

  /**
   * `/pets/touch` 的全部判定（路由只负责读 body / 写回包）。
   * 返回 `{ status, body }`。
   */
  const handleTouch = async (body) => {
    const kind = typeof body?.kind === 'string' ? body.kind : ''
    if (!cfg.touchFeedback) return { status: 200, body: { ok: true, ignored: 'disabled' } }
    if (!['grab', 'catch', 'poke', 'pet', 'throw', 'toss', 'drop', 'crash'].includes(kind)) {
      return { status: 400, body: { error: 'bad-kind', kind } }
    }
    // 拎起来（含半空里接住）：立刻说一条，然后每 3 秒一条"还被拎着"（她好在半空里喊）
    if (kind === 'grab' || kind === 'catch') {
      startHold(kind === 'catch')
      return { status: 200, body: { ok: true, kind } }
    }
    // 松手（甩出去 / 放下来）：结束拎着状态，报一条；`band` 是页面按 `rise`/舞台高分的三档（low/mid/high）
    if (kind === 'throw' || kind === 'toss' || kind === 'drop') {
      endHold(kind, body?.band)
      return { status: 200, body: { ok: true, kind } }
    }
    // 落地太重：单独报"摔晕了"，并扣分——**这是唯一会动好感和心情的触觉事件**
    // （2026-11-29 用户：拎起来 / 半空接住 / 甩出去 / 放下来都不动，只有摔晕扣）
    if (kind === 'crash') {
      if (holdTimer) { clearInterval(holdTimer); holdTimer = 0 }
      heldSince = 0

      addAffinity(-3, 'crash')
      nudgeMood(-10, 'crash')
      diag.touch = { at: Date.now(), text: '[touch] 你摔晕了' }
      sendInterrupt('[touch] 你摔晕了')
      logTouch({ by: '立刻投', event: 'crash', toHer: '[touch] 你摔晕了' })
      flushLocalRun('end')   // 结束事件：先投"你摔晕了"，再结算这一阵（2026-12-06 16:0x 调序）
      return { status: 200, body: { ok: true, kind } }
    }
    // 戳 / 摸：第一下立刻报，接着只计数（停手 0.5 秒 / 每 2.5 秒各报一次，规则见 bumpTouch）。
    // 回包带上好感分：身体那边戳完就能用最新的分判断下一戳。
    // 摸一次 +0.5（用户 2026-11-17：摸比戳难操作，从 0.1 翻 5 倍），戳一次 −0.2。
    addAffinity(kind === 'poke' ? -0.2 : 0.5, kind)
    const woke = body.woke === true
    const asleep = body.asleep === true
    if (cfg.touchModel && kind === 'poke' && woke) {
      // 睡着被戳醒：先投"被戳醒"，再结算这一阵（2026-12-06 16:0x 调序）
      bumpTouch(kind, { woke, asleep }, { immediate: true })
      logTouch({ by: '立刻投', event: 'sleepPoke', toHer: '[touch]（戳醒了她）' })
      flushLocalRun('end')
    } else if (cfg.touchModel) {
      // 戳 / 摸 / 睡着被摸：小模型现写一句；失败或她正忙就落回老路
      const event = kind === 'pet' && asleep ? 'sleepPet' : kind
      const count = (localRun?.counts[event] ?? 0) + 1
      void localTouch(event, { count }, () => bumpTouch(kind, { woke, asleep }, { immediate: kind !== 'pet' }))
      return { status: 200, body: { ok: true, kind, count, score: getAffinityScore(), level: getAffinityLevel() } }
    } else {
      // 戳：第一下立刻报（打断，并告诉她断在哪儿）；摸：等这一串摸完再报，不打断任何东西
      bumpTouch(kind, { woke, asleep }, { immediate: kind !== 'pet' })
    }
    const inRun = touchRun && touchRun.kind === kind ? touchRun.count + (touchRun.sent ? 1 : 0) : 1
    return { status: 200, body: { ok: true, kind, count: Math.max(1, inRun), score: getAffinityScore(), level: getAffinityLevel() } }
  }

  /** 插件卸载 / 关掉时收工：拎着的心跳、两条串计时器都停掉（原来在 index.js 的清理里直接调 `clearTouchTimers`）。 */
  const dispose = () => {
    if (holdTimer) { clearInterval(holdTimer); holdTimer = 0 }
    heldSince = 0
    clearTouchTimers()
  }

  return { handleTouch, flushLocalRun, endTouchRun, logTouch, dispose }
}
