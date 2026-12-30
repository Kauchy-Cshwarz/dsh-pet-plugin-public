import { planFor } from './mood-idle.js'
import { ActQueue, faceMsFor, describe } from './act-queue.js'
import { routeOffer, routeFace, closingReady, throwKind, throwBand, STATE_WORDS, touchBody } from './pet-gates.js'

/**
 * 一戳该有多生气（纯函数，好测）：好感分 → 这一戳的档位。 *
 * 用户 2026-11-17 定的表（`bands` 跟宿主一致，默认 [20, 60, 80]）：
 *   [0,20)    身体不做互动——不换脸、不晃、不出声（触觉事件照旧上报，她知道被戳了）
 *   [20,60)   第一下就生气，第二下就跑开
 *   [60,80)   可以多戳几下：3~6 下才生气（好感越高越晚，每 5 分多忍一下），再 4 下开始跑
 *   [80,100]  随便戳：只给好脸色，不跑
 *
 * 档位（台词由 kit 的 reactToPoke 演）：none / warm / mild / annoyed / angry / flee。
 *
 * @param {number} score 好感分 0–100
 * @param {number} n     这一轮的第几下（停手 3 秒算新一轮，由身体数）
 * @param {number[]} [bands] 三档边界，默认 [20, 60, 80]
 */
export function pokeLevelFor(score, n, bands = [20, 60, 80]) {
  const s = Number.isFinite(Number(score)) ? Number(score) : 60
  const k = Math.max(1, Math.floor(Number(n) || 1))
  const [low, mid, high] = Array.isArray(bands) && bands.length === 3 ? bands.map(Number) : [20, 60, 80]
  if (s >= high) return 'warm'
  if (s >= mid) {
    const angryAt = Math.min(6, 3 + Math.floor((s - mid) / 5))   // 60→第 3 下；70→第 5 下；79→第 6 下
    if (k < angryAt) return k === 1 ? 'warm' : k === 2 ? 'mild' : 'annoyed'
    return k < angryAt + 4 ? 'angry' : 'flee'
  }
  if (s >= low) return k === 1 ? 'angry' : 'flee'
  return 'none'
}

/**
 * 动作排队的闸门（纯函数，好测）：一条指令该立刻执行（'run'）还是先等上一个动作演完（'defer'）。
 *
 * 用户 2026-11-18 定的规则：
 *   · 只有**动作**排队；换脸永远立刻执行（她边走边换脸是正常的）。
 *   · 只等**自己指令引起的**动作；她自己溜达、或者被你戳出来的跳，都不算。
 *   · 你按着她 / 拎着她时不等——她得先反应你。
 *   · sit / sleep 是"按住不放"的状态，不等它们：【sit】接【stand】必须立刻能起来。
 *   · 走路/跑步最多等 25 秒（够走到舞台最边），其它动作最多 6 秒；超时就打断（调用方记 `core-motion-cap`）。
 */
export function idleGate(state) {
  const { kind, mode, pulse, pressed, oursActive, oursAt, now, capWalkMs = 25000, capOtherMs = 6000 } = state
  if (kind !== 'motion') return 'run'
  if (pressed) return 'run'
  const moving = (mode && mode !== 'idle' && mode !== 'sit' && mode !== 'sleep' && mode !== 'drag') || !!pulse
  if (!oursActive || !moving) return 'run'
  const cap = mode === 'walk' || mode === 'run' ? capWalkMs : capOtherMs
  return now - oursAt < cap ? 'defer' : 'run'
}

/**
 * 桌宠的"身体运行时"——桌面窗口和 DSH 页面共用这一份。
 *
 * 它管五件事，两个壳都只负责"给我一块容器"：
 *   1. 问宿主要配置，加载渲染内核（kit）和形象包（whale/coo）
 *   2. 建身体，每帧 step，按队列播动作
 *   3. 订阅宿主的小纸条（说话 / 动作 / 状态）
 *   4. 指针转发：down / move / up / cancel / leave → body.pointer(...)
 *      —— 这是"能拎起来、有重力、会落地"的唯一来源
 *   5. 命中判断（包围盒 + 命中圆，和 Coopanion 一致），并通过 lease 回调
 *      告诉壳"现在该不该接管鼠标"
 *
 * 气泡目前不做：say 的文字会交给 onSay 回调，壳现在不画。
 */

/** 把一张图读成 <img>。 */
function defaultLoadImage(url) {
  return new Promise((ok, bad) => {
    const im = new Image()
    im.crossOrigin = 'anonymous'
    im.onload = () => ok(im)
    im.onerror = () => bad(new Error(`image failed: ${url}`))
    im.src = String(url)
  })
}

/**
 * 指针是否落在她身上：先在包围盒里，再落进某个命中圆。
 *
 * ⚠️ 2026-11-21（P0）：没有命中圆时**不接管**。以前这里 `return true`（退回包围盒），
 * 身体初始化/换形象的那几帧 `hit` 是空的，而 `box` 可能正好是整个舞台——于是整块屏幕
 * 都变成热区，窗口把桌面鼠标全吃进去。窗口铺满整个屏幕，所以这里的默认值必须是"不接管"：
 * 宁可这一帧点不到她，也不能误吞。
 */
function onBody(layout, x, y) {
  if (!layout) return false
  const box = layout.box
  if (!box) return false
  if (x < box.x || x > box.x + box.w || y < box.y || y > box.y + box.h) return false
  const hit = Array.isArray(layout.hit) ? layout.hit : []
  if (!hit.length) return false
  return hit.some((c) => Math.hypot(x - c.x, y - c.y) < c.r)
}

/**
 * @param {object} options
 * @param {HTMLElement} options.root     身体往哪里画（会往里塞一个 <svg>）
 * @param {() => {w:number,h:number}} options.size  舞台尺寸，每帧会问一次（窗口缩放后仍然对）
 * @param {number} [options.fill]        身体高度占舞台高度的比例，默认 0.72
 * @param {string} [options.role]        小纸条通道上的身份：page / window（只用于诊断）
 * @param {(hit:boolean)=>void} [options.lease]  要不要接管鼠标（桌面窗口用；页面不用）
 * @param {(text:string)=>void} [options.onSay] 收到"说话"时的回调（气泡以后接这里）
 * @param {(stage:string, extra?:object)=>void} [options.report] 排障上报
 */
export async function createPetCore(options) {
  const {
    root,
    size,
    role = 'window',
    lease,
    onSay,
    /** 思维链：`onThink(text)` 或 `onThink('', true)`（重置） */
    onThink,
    /** 气泡现在念到第几个字（窗口提供；没有就当"不限"，节拍立刻生效） */
    speechProgress,
    /** 气泡是否把这一轮的话念完了 */
    speechIdle,
    report = () => {},
    loadImage = defaultLoadImage,
    /** 额外的"要接管鼠标"的区域（菜单 / 气泡 / 按钮 / 输入框），由壳提供。 */
    extraHit,
    /** 覆盖配置里的身体高度（预览页要放大看）。 */
    petHeight: petHeightOverride,
    /** 是否订阅宿主的小纸条（预览页只要身体，不要被 DSH 事件打扰）。 */
    subscribe = true,
  } = options

  const cfg = await (await fetch('/pets/config')).json()
  report('core-config', { pack: cfg.pack, scheme: cfg.scheme })

  /* ---------------- 好感缓存（戳的反应要用） ----------------
     身体要在"戳下去的那一帧"就知道该不该炸，等不了网络往返，所以这里缓存一份好感分：
     启动问一次、每次 /pets/touch 的回包顺手更新、再每 15 秒问一次兜底
     （用调试接口改了分、或者别人替她摸了两把，都能跟上）。 */
  let affinityScore = Number(cfg.affinityStart) || 60
  let affinityBands = [20, 60, 80]
  /** 心情（0–100）：跟好感一起从 `/pets/affinity` 的回包里读；自选行动的权重表由它算（见 mood-idle.js）。 */
  let moodScore = 50
  let body = null
  /** 上一次送进身体的心情值：没变就不重复送。 */
  let planMood = null
  const setAffinity = (v) => {
    const n = Number(v)
    if (Number.isFinite(n)) affinityScore = Math.max(0, Math.min(100, n))
  }
  /**
   * 心情变了就重新算一张自选行动方案交给身体（`body.set({ idlePlan })`）。
   * 身体没有方案时用老权重，所以这里失败也只是"退回老行为"，不会报错给用户。
   */
  const applyIdlePlan = () => {
    const m = Math.round(moodScore * 10) / 10
    if (planMood === m) return
    planMood = m
    if (!body) return
    const plan = planFor(m)
    try { body.set?.({ idlePlan: plan }) } catch (err) { report('core-idle-plan-error', { error: String(err) }); return }
    report('core-idle-plan', {
      mood: m, canStand: plan.canStand,
      positive: Math.round(plan.shares.positive * 1000) / 10,
      neutral: Math.round(plan.shares.neutral * 1000) / 10,
      negative: Math.round(plan.shares.negative * 1000) / 10,
    })
  }
  const readAffinity = async () => {
    try {
      const r = await fetch('/pets/affinity', { cache: 'no-store' })
      if (!r.ok) return
      const d = await r.json()
      setAffinity(d?.score)
      const b = Array.isArray(d?.bands) ? d.bands.map(Number) : null
      if (b && b.length === 3 && b.every(Number.isFinite)) affinityBands = b
      if (Number.isFinite(Number(d?.mood))) {
        moodScore = Math.max(0, Math.min(100, Number(d.mood)))
        applyIdlePlan()
      }
    } catch {}
  }
  await readAffinity()

  /**
   * 把"被戳 / 被摸 / 被拎起来 / 被放下"原样告诉宿主（宿主那边合并成一条消息给模型）。
   * 只是上报，不阻塞、不等待；页面壳没有这个接口就当没发生。
   * 回包里带着当前好感分，顺手更新缓存（戳一下 −0.2 也要算进下一戳的判断）。
   */
  const forwardTouch = (payload) => {
    if (!payload || typeof payload.kind !== 'string') return
    try {
      const w = stageSize().W
      fetch('/pets/touch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(touchBody(payload, w)),
        keepalive: true,
      })
        .then((r) => (r && r.ok ? r.json() : null))
        .then((d) => { if (d && d.score !== undefined) setAffinity(d.score) })
        .catch(() => {})
    } catch {}
  }
  /** 每 5 秒兜底问一次好感（调试接口改分、或者被摸的加分，都能跟上）。 */
  const affPoll = setInterval(readAffinity, 5000)

  /** 声音：Coopanion 的合成音效引擎（WebAudio，不需要音频文件）。 */
  const { createSfx } = await import('/pets/web/kit/sound.js')
  const sfx = createSfx({ volume: Math.min(1, Math.max(0, Number(cfg.soundVolume ?? .55))) })
  // 窗口开了 autoplayPolicy: no-user-gesture-required，启动就试着解锁；点了她也会再解一次
  try { sfx.unlock() } catch {}
  let soundCount = 0
  /** 最近播的 8 个音效名字（排障用：`/pets/diag` 的 `core-alive.soundLog`）。 */
  const soundLog = []
  /** 帧率：动的时候用 fps，站着发呆用 idleFps（省 CPU 的主要手段）。 */
  const activeFps = Math.min(60, Math.max(10, Number(cfg.fps) || 30))
  const idleFps = Math.min(activeFps, Math.max(5, Number(cfg.idleFps) || 15))
  /**
   * 她有多大：直接给"身体高度多少像素"，和舞台多大无关。
   * （按舞台高度取比例在 260×300 的小窗里能凑合，放到全屏舞台上会把她放大成 700 多像素。）
   */
  const petHeight = Math.min(900, Math.max(80, Number(petHeightOverride ?? cfg.petHeight) || 216))
  /** 漫步两档：free 自己到处走，calm 大多待着（2026-11-18 去掉 off）。 */
  const roam = cfg.roam === 'calm' ? 'calm' : 'free'
  const base = new URL(`/pets/web/${cfg.pack}/`, location.origin)
  const manifest = await (await fetch(new URL('figure.json', base))).json()
  const kit = await import('/pets/web/kit/body.js')
  const pack = await import(new URL(manifest.entry, base).href)
  const make = pack[manifest.export]
  if (typeof make !== 'function') throw new Error(`形象包没有导出 ${manifest.export}`)
  const model = manifest.model ? await (await fetch(new URL(manifest.model, base))).json() : undefined

  const stageSize = () => {
    const s = size()
    return { W: Math.max(1, s.w), H: Math.max(1, s.h) }
  }
  const bounds = () => {
    const { W, H } = stageSize()
    return { W, H, floorY: H, S: petHeight / 256 }
  }

  const actLog = []           // 最近真正下发的动作词（诊断，见 core-alive.at.acts）
  const cueLog = []           // 最近收到的动作指令（诊断，见 core-alive.at.cues）
  const pickLog = []          // 最近自选抽到的（诊断，见 core-alive.at.picks / core-pick）
  const queue = []            // 待播的动作
  const beats = []            // 台词节拍：等气泡念到 at 这个字符才演（按到达顺序）
  const deferred = []         // 因为"上一个动作还没演完"而先压着的项（见 idleGate）
  const pendingGestures = []  // 吸附在姿态上、还没到点放出来的手势 { word, at, owner }
  // 这些元素期间不放手势：起跳（真的离地）/晕倒（倒下）/跳舞（全身蹦跳），手势会叠成变形
  const NO_GESTURE_ELEMENTS = new Set(['crouch', 'dizzy', 'dance'])
  let closingWords = []       // 收尾动作（点头）：等话念完、节拍演完才播
  let lastDoBatch = ''        // 上一次指令的批次号：换批次 = 新的表演，旧的没演完就丢掉
  let mutedUntil = 0          // 静音到什么时候（忽略事件驱动的自动反应）
  let nextAt = 0
  // 2026-11-27 新骨架：两个队列（姿态/手势）。cfg.actQueue 打开才走它，旧 idleGate 留作 A/B 开关。
  const actq = new ActQueue()
  let actqSeq = 0              // 每条进队的 cue 一个号：手势附件靠它追owner
  const actQueueOn = cfg.actQueue !== false   // 2026-11-27 测试期默认打开；cfg.actQueue=false 可退回旧 idleGate
  const alarmOn = () => { try { return !!body?.layout?.()?.alarm } catch { return false } }
  /** 她睡着了没（自选睡、命令式睡都是 mode=sleep）。2026-11-29：睡着时模型的表情直接丢。 */
  const isAsleep = () => { try { return body?.layout?.()?.mode === 'sleep' } catch { return false } }
  const actqBusy = () => actQueueOn && actq.busy()
  // 已定 4：脸是动作的属性。这四个动作期间，裸表情可以立刻换；其余动作期间要等它演完。
  const FACE_FREE = new Set(['walk', 'run', 'dance', 'sit'])
  // 走/跑是长动作，脸要跟着走到底（走到舞台边约二十秒），到站由 tick 里撤掉
  const isMoveWord = (w) => /^(walk|run)/.test(String(w ?? ''))
  const faceQueue = []            // 排队等当前动作演完的裸表情 { word, ms }
  const applyFace = (word, ms) => { try { body?.face?.(String(word), ms ? ms / 1000 : undefined) } catch (err) { report('core-face-error', { error: String(err) }) } }
  const faceBlocked = () => {
    const cur = actQueueOn ? actq.layers.pose.current : null
    return !!(cur && !FACE_FREE.has(cur.element))
  }
  const offerFace = (word, ms) => {
    const route = routeFace({ alarm: alarmOn(), sleeping: isAsleep() })
    if (route === 'alarm-face-drop') { report('core-alarm-face-drop', { word: String(word) }); return 'alarm' }
    // 2026-11-29 用户：睡着时模型的表情**一律丢**，不进 faceQueue —— 以前它排进队列，
    // 睡着的整段时间攒脸，醒来 `flushFace` 一次全放出来。动作不归这条门（会叫醒她也行）。
    if (route === 'sleep-face-drop') { report('core-sleep-face-drop', { word: String(word) }); return 'sleep' }
    if (!faceBlocked()) { applyFace(word, ms); return 'now' }
    faceQueue.push({ word: String(word), ms }); return 'queued'
  }
  const flushFace = () => {
    // 睡着的这段时间里，队列里不该留着任何模型表情（她可能是"表情进队之后才睡着的"）：
    // 醒来一起放就是他要修的那个现象，所以睡着时清掉，醒来一条都不补。
    if (isAsleep()) {
      if (faceQueue.length) { report('core-sleep-face-drop', { dropped: faceQueue.length }); faceQueue.length = 0 }
      return
    }
    if (!faceQueue.length || faceBlocked()) return
    const f = faceQueue.shift()
    applyFace(f.word, f.ms)
    report('core-face-deferred', { word: f.word, left: faceQueue.length })
  }
  let deferAt = 0             // 被压着的项，最早什么时候能开始下一个
  let oursActive = false      // 上一个"还在演"的动作是不是我们自己的指令引起的
  let oursAt = 0              // 它是什么时候开始的（算超时用）

  /**
   * 带方向的走/跑：词表里是 `walk-left` / `run-right-edge` 这种标准词，
   * 身体不认识它们（它只有 walk/run 两个入口），所以在这里翻译成"走到哪个 x"。
   *
   *   - 「往右走 / 往左走 / 往右跑 / 往左跑」= 朝那边走/跑一段（约 0.3 个舞台宽）
   *   - 「跑到最右 / 跑到最左」= 一路跑到舞台边缘
   */
  const DIRECTIONAL = {
    'walk-left': { run: false, delta: -0.3 },
    'walk-right': { run: false, delta: 0.3 },
    'run-left': { run: true, delta: -0.3 },
    'run-right': { run: true, delta: 0.3 },
    'run-left-edge': { run: true, edge: 'left' },
    'run-right-edge': { run: true, edge: 'right' },
    // 2026-11-18：走一段（0.3 屏）永远差一点才到边，所以补了"走到最边"（慢，横穿全屏二十来秒）
    'walk-left-edge': { run: false, edge: 'left' },
    'walk-right-edge': { run: false, edge: 'right' },
  }
  /** 把方向词翻译成 { x, run }；不是方向词返回 null。 */
  const resolveDirectional = (word) => {
    const d = DIRECTIONAL[word]
    if (!d) return null
    const { W } = stageSize()
    let here = NaN
    try { here = Number(body?.layout?.()?.x) } catch {}
    const from = Number.isFinite(here) ? here : W / 2
    const x = d.edge === 'left' ? 0 : d.edge === 'right' ? W : from + d.delta * W
    return { x: Math.max(0, Math.min(W, x)), run: d.run }
  }
  /** 播一个词：方向词走 walk 通道，其余交给身体自己的 do()。 */
  const doWord = (word) => {
    // 诊断：真正下发给身体的词（最近 12 条），用来分辨"指令重复"还是"身体重复演"
    try { actLog.push(String(word)); if (actLog.length > 12) actLog.shift() } catch {}
    const dir = resolveDirectional(String(word))
    if (dir) {
      const ok = !!body?.walk?.(dir.x, dir.run)
      let after = {}
      try { const l = body?.layout?.() ?? {}; after = { mode: l.mode, from: Math.round(Number(l.x)), moving: !!l.moving } } catch {}
      report('core-dir', { word: String(word), x: Math.round(dir.x), run: dir.run, ok, ...after })
      return ok
    }
    try { body?.do?.(word) } catch (err) { report('core-do-error', { word, error: String(err) }); return false }
    return true
  }
  /** 播一个"队列项"：先按显式表情、再播词。
   *  两者在同一拍执行，身体据此知道"这张脸是命令给的"，动作不会用自己的默认脸盖掉它
   *  （队列是 900ms 一拍，分开播的话到动作时脸早过期了）。 */
  const runItem = (item) => {
    const obj = typeof item === 'string' ? null : item
    const word = obj ? String(obj.word ?? '') : String(item ?? '')
    const face = obj ? obj.face : null
    const faceMs = obj ? Number(obj.faceMs) || 0 : 0
    if (face) {
      try {
        // 2026-11-27：脸跟着动作一起来（一个标记只发一条 cue），所以这里要用带音效的 face，
        // 不能用 faceSilent —— 否则【开心,跳】就只有跳的声音、没有开心的声音。
        const apply = body?.face ?? body?.faceSilent
        apply?.call(body, String(face), faceMs > 0 ? faceMs / 1000 : undefined)
      } catch (err) { report('core-face-error', { error: String(err) }) }
    }
    // 编排里"只动手势"的一拍用内部占位词 `idle`：它没有姿态可演，只把这一拍的时间撑住
    if (word === 'idle') return false
    return doWord(word)
  }
  /**
   * 手势吸附（2026-12-07）：姿态开演时，把挂在它上面的手势排进 `pendingGestures`。
   * 同一拍写了好几个手势就依次演（身体一次只有一个 pulse，真并行不了），
   * 每个占自己的时长；被顶掉/清空时按 owner 一起撤掉。
   * 起跳（crouch）/晕倒（dizzy）/跳舞（dance）时不排，见下面的 NO_GESTURE_ELEMENTS。
   */
  const scheduleGestures = (entry, owner) => {
    const list = Array.isArray(entry?.gestures) ? entry.gestures : []
    // 起跳（crouch）/晕倒（dizzy）时身体在做别的事，手势只是叠上去的倾斜量：
    // 正文那条路没有回执，只能静默丢（编排那条路在 lib/dance.js 就拒了，见 pose-no-gesture）。
    if (list.length && NO_GESTURE_ELEMENTS.has(String(entry?.element ?? ''))) {
      report('core-actq-gestures-skip', { owner, word: String(entry?.word ?? ''), element: String(entry?.element ?? ''), gestures: list.join(',') })
      return
    }
    let at = Date.now()
    for (const w of list) {
      const d = describe(w)
      if (!d) continue
      const dur = Number(d.durMs) || 1200
      // repeat = 一直做（编排里的事）：放出这一下之后，只要这一拍还挂着，就按它的时长再接一下。
      // 视觉上无缝：body.js 里每个手势的包络两端都是 0（sin(kπ) / (1−k) / envelope），重放不跳。
      pendingGestures.push({ word: String(w), at, owner, dur, repeat: !!entry?.repeat })
      at += dur
    }
    if (list.length) report('core-actq-gestures', { owner, word: String(entry?.word ?? ''), gestures: list.join(','), repeat: !!entry?.repeat })
  }
  const dropGestures = (owner) => {
    if (owner == null) return
    for (let i = pendingGestures.length - 1; i >= 0; i -= 1) if (pendingGestures[i].owner === owner) pendingGestures.splice(i, 1)
  }
  /** 外部下过指令后，暂停自动小动作的时长（默认 15 秒，让表演不被打断）。 */
  const autoIdleMs = Math.min(120000, Math.max(0, Number(cfg.autoIdleDelayMs ?? 15000)))
  const pauseAuto = () => {
    if (!autoIdleMs) return
    try { body?.holdAuto?.(autoIdleMs / 1000) } catch {}
  }
  let hovering = false
  let pressed = false
  /** 最后一次指针事件的时刻：`pressed` 靠它自愈，见 cursor() 里的 3 秒看门狗。 */
  let pressedAt = 0
  let raf = 0
  let disposed = false

  /* ---------------- 动作排队（2026-11-18） ----------------
     规矩在 idleGate() 的注释里。这里只做三件事：判断该不该等、执行、把等着的放出来。
     换脸不排队——她边走边换脸是正常的，被压住的只有"动作"。 */
  const layoutNow = () => { try { return body?.layout?.() ?? null } catch { return null } }
  const gateNow = (item) => {
    const l = layoutNow()
    return idleGate({
      kind: item?.kind, mode: l?.mode, pulse: l?.pulse, pressed,
      oursActive, oursAt, now: Date.now(),
    })
  }
  /** 真的执行一条；如果它把她推进了"还在演"的状态，记下来（只有这种才让后面的等）。 */
  const perform = (item) => {
    try { runItem(item) } catch {}
    // 2026-12-13：自闭/发呆/随便活动是三选一的状态词，宿主是真相；她显式写了就回写状态文件
    {
      const w = String(typeof item === 'string' ? item : item?.word ?? '')
      if (STATE_WORDS.has(w)) report('pet-state', { state: w })
    }
    const l = layoutNow()
    const m = l?.mode
    const moving = (m && m !== 'idle' && m !== 'sit' && m !== 'sleep' && m !== 'drag') || !!l?.pulse
    if (item?.kind === 'motion' && moving) { oursActive = true; oursAt = Date.now() }
  }
  /** 一条指令的入口：动作用闸门，换脸立刻做。 */
  const offer = (item) => {
    // 三道门的顺序在 runtime/pet-gates.js：闹钟最先（响铃期间模型给的一切都不触发，连裸表情也不行），
    // 然后脸 cue、状态词、非动作、动作队列。理由写在那个文件里，别在这里改顺序。
    const route = routeOffer(item, { alarm: alarmOn(), actQueueOn })
    if (route === 'alarm-drop') { report('core-alarm-drop', { word: item?.word, kind: item?.kind ?? null }); return }
    if (route === 'face') { offerFace(item.word, item.faceMs ?? item.ms); return }
    if (route === 'state' || route === 'perform') { perform(item); return }
    if (route === 'actq') {
      const word = typeof item === 'string' ? item : item?.word
      // 手势吸附：同一个标记里的手势跟着这一条姿态走（`gestures`），开演时才放
      const gestures = typeof item === 'object' && Array.isArray(item?.gestures) ? item.gestures : []
      // key 只用来追"这一拍被顶掉时，它还没放的手势"，别拿去当排障字段
      const key = `q${++actqSeq}`
      // 脸随条目一起进队：排着的动作到点由 tick 放出来，这里不带上脸，它就只剩动作没有表情
      const r = actq.push({ word, batch: item?.batch ?? (lastDoBatch || 'manual'), face: item?.face ?? null, faceMs: Number(item?.faceMs) || 0, gestures, gapMs: Number(item?.gapMs) || 0, timed: !!item?.timed, key }, Date.now())
      // 排障：谁在什么时候开始、排队时长多少（`/pets/diag` 的 stages 里能看最后一条）
      if (r.action === 'start' || r.action === 'preempt') report('core-actq-start', { word, action: r.action, dur: r.starts?.durMs ?? null, face: item?.face ?? null, gestures: r.starts?.gestures?.length || 0, at: Date.now() })
      if (r.action === 'start' || r.action === 'preempt') {
        // 顶掉旧动作时，旧动作还没放出来的手势一起作废（否则被戳一下之后还会自己招手）
        for (const gone of r.dropped ?? []) dropGestures(gone.key)
        // 已定 4：脸是动作的属性 —— 这张脸撑到这个动作演完，不是 3.2 秒
        // 2026-11-27 用户：走/跑是长动作（走到边上要二十秒），脸要跟着走完，所以给足时长，等它到站再撤
        // 2026-12-01 用户：命令式 sit 按住 1 小时，脸不能跟着喜欢一小时 → 退回普通表情时长（见 act-queue.js）
        if (item?.face) item.faceMs = faceMsFor(word, r.starts?.durMs, item.faceMs)
        perform(item)
        if (gestures.length) scheduleGestures(r.starts, key)
      }
      else if (r.action === 'drop') report('core-actq-drop', { word, reason: r.reason })
      else if (r.action === 'queue') report('core-actq-queue', { word })
      return
    }
    if (deferred.length || gateNow(item) === 'defer') { deferred.push(item); return }
    perform(item)
  }
  /** 每帧放一条出来；放出来的项彼此至少隔 900ms（和队列原来的节奏一致）。 */
  const drainDeferred = (now) => {
    if (!deferred.length || now < deferAt) return
    if (gateNow(deferred[0]) === 'defer') return
    const item = deferred.shift()
    perform(item)
    deferAt = now + 900
    report('core-defer-run', { word: typeof item === 'string' ? item : item.word, left: deferred.length })
  }

  /** 播一个音效并记账（排障日志 `soundLog`）。身体和"说话吐泡泡"共用这一条。 */
  const playSound = (name, kind, ...args) => {
    soundCount++
    soundLog.push(`${name}(${kind})`)
    if (soundLog.length > 8) soundLog.shift()
    try { sfx.play(name, kind, ...args) } catch {}
  }

  body = await make(base, {
    model,
    scheme: cfg.scheme,
    kit,
    loadImage,
    asset: (p) => new URL(p, base),
    host: {
      root,
      bounds,
      /**
       * 一戳的反应档位：好感越低越容易炸（`pokeLevelFor`）。动作由身体演，这里只说"该多生气"。
       * 同步返回，因为身体在"戳下去的那一帧"就要用。
       */
      poke: ({ n } = {}) => {
        const level = pokeLevelFor(affinityScore, n, affinityBands)
        // 戳会把她自己的动作顶掉（这是对的：她在反应你）。所以"我们自己还在演"作废，
        // 排着的动作不用再等一个已经不存在了的走路（2026-11-18）。
        oursActive = false
        if (actQueueOn) {
          const cleared = actq.clearAll()
          pendingGestures.length = 0
          if (cleared.length) report('core-actq-clear', { by: 'poke', dropped: cleared.map((d) => d.word).join(',') })
        }
        report('core-poke', { n: Number(n) || 1, affinity: Math.round(affinityScore * 10) / 10, level })
        return { level }
      },
      emit: (kind, payload) => {
        // 2026-12-01 用户：自选那一拍到底抽到了什么，别再靠猜——每次抽签记一条。
        // 身体那边 decide / decideSit 抽完就发，这里存最近 12 条，`/pets/diag` 的 core-pick 与 core-alive.at.picks 都能看。
        if (kind === 'pick') {
          const p = payload || {}
          const line = `${p.from === 'sit' ? 'sit' : 'idle'}:${p.what ?? '?'}${p.word ? ':' + p.word : ''}${p.tries && p.tries > 1 ? ' x' + p.tries : ''}`
          pickLog.push(line)
          if (pickLog.length > 12) pickLog.shift()
          report('core-pick', { ...p, last: pickLog.slice() })
          return
        }
        // 触觉反馈照旧上报（她知道被戳了/被摸了）——但**不要在这里塞表情**：
        // 被摸的脸红是身体自己给的（kit 的 rub → love/shy），这里再塞一张会把戳的反应盖掉，
        // 之前"戳了一下也脸红"就是这么来的（2026-11-17 用户实测发现）。
        if (kind === 'touch') {
          // 2026-12-28 用户：报高度数字改成模糊区间，和「抛一下」合成 5 档——不报（没抛）／
          // 抛（不到 1/3 舞台高，降成 toss）／甩三档（1/3–1/2、1/2–2/3、≥2/3 舞台高，band=low/mid/high）。
          if (payload?.kind === 'throw') {
            const stageH = bounds().H
            const told = throwKind({ rise: payload.rise, stageH })
            if (told !== 'throw') {
              report('core-throw-quiet', { rise: Number(payload.rise) || 0, as: told })
              forwardTouch({ ...payload, kind: told })
              return
            }
            const band = throwBand({ rise: payload.rise, stageH })
            forwardTouch(band ? { ...payload, band } : payload)
            return
          }
          forwardTouch(payload)
        }
      },
      sound: playSound,
      start: { x: stageSize().W / 2, facing: -1, enter: 'drop' },
    },
  })
  if (disposed) { clearInterval(affPoll); body.dispose?.(); return null }
  report('core-body', { fps: activeFps, idleFps, petHeight, roam })

  body.set?.({ roam })
  // 2026-12-13：状态三选一以宿主那份文件为准 —— 冷启动/插件重载后按 `/pets/config` 的 state
  // 恢复（自闭 / 发呆 calm / 随便活动 free），不靠页面 localStorage
  try {
    const cj = await (await fetch('/pets/config')).json()
    if (cj?.state === 'shut') body.set?.({ shut: true })
    else if (cj?.state === 'calm' || cj?.state === 'free') body.set?.({ shut: false, roam: cj.state })
  } catch {}
  body.do?.('wave')
  // 身体建好之后补一次心情方案（启动时那次 readAffinity 还没有 body 可送）
  planMood = null
  applyIdlePlan()

  /* ---------------- 小纸条 ---------------- */
  const sse = subscribe ? new EventSource(`/pets/cues?role=${encodeURIComponent(role)}`) : null
  if (sse) sse.onmessage = (ev) => {
    let cue
    try { cue = JSON.parse(ev.data) } catch { return }
    if (cue.t === 'say') {
      if (cue.reset) { try { onSay?.('', { reset: true }) } catch {} }
      else if (typeof cue.text === 'string') onSay?.(cue.text)
      return
    }
    if (cue.t === 'think') {
      if (cue.reset) { try { onThink?.('', true) } catch {} }
      else if (typeof cue.text === 'string') onThink?.(cue.text)
      return
    }
    // now: true = 不走动作队列，立刻做（排障接口补表情/连拍动作 用，队列有 900ms 间隔）
    if (cue.t === 'mute') {
      // 静音：丢掉排队动作、关掉"思考"（它是个会卡住的脸，不关掉就永远像在盯着人），
      // 但**不动表情**——要不要清表情由调用方用 face=neutral 显式决定，按动作区别对待。
      mutedUntil = Date.now() + (Number(cue.ms) || 0)
      queue.length = 0
      deferred.length = 0
      if (actQueueOn) actq.clearAll()
      pendingGestures.length = 0
      faceQueue.length = 0
      try { body?.set?.({ thinking: false, thoughtShown: false }) } catch {}
      return
    }
    // 静音期间忽略事件驱动的自动反应（src:'evt'），显式指令照常执行
    if (cue.src === 'evt' && Date.now() < mutedUntil) return
    if (cue.t === 'do') {
      // 诊断用：最近 8 条动作指令（词@位置/批次），排查"5 个标记演了 10 下"
      try { cueLog.push(`${cue.word}@${cue.at}/${String(cue.batch ?? '').slice(-4)}`); if (cueLog.length > 8) cueLog.shift() } catch {}
      pauseAuto()
      if (cue.now) { try { doWord(cue.word) } catch {} ; return }
      // 新的一批指令 = 覆盖：上一批还没演的（队列里的、等着念到的）全丢掉。
      // `batch` 由宿主给：一段发言 / 一次 pet_act = 一个 batch；事件驱动的（src:'evt'）不覆盖。
      const batch = typeof cue.batch === 'string' ? cue.batch : ''
      if (batch && batch !== lastDoBatch && cue.src !== 'evt') {
        lastDoBatch = batch
        if (queue.length) report('core-do-drop', { dropped: queue.splice(0).map((it) => (typeof it === 'string' ? it : it.word)).join(','), by: batch })
        if (beats.length) { beats.length = 0; report('core-beat-drop', { by: batch }) }
        if (deferred.length) { deferred.length = 0; report('core-defer-drop', { by: batch }) }
        closingWords = []
      }
      // 收尾动作（点头）：不立刻做，等台词念完。
      // 2026-11-27 用户：收尾时队列里还有手势/动作就不点了（点头只当真的收工）
      if (cue.closing) {
        if (beats.length || queue.length || deferred.length || actqBusy()) {
          report('core-closing-skip', { beats: beats.length, queue: queue.length, deferred: deferred.length, actq: actqBusy() })
          return
        }
        closingWords.push(cue.word)
        return
      }
      // 带 at 的等气泡念到那个字再演
      // 2026-11-27：【开心,跳】这种"表情+动作"的标记，宿主会发两条 cue（表情一条、动作一条带 face）。
      // 两条都排队的话，表情先占一拍、动作再占一拍 —— 看起来就是"先期待再小跳"。
      // 所以动作 cue 到达时，把同一批、同一位置、同一个表情的那条待办表情 cue 抽掉，让脸跟着动作一起落地。
      if (cue.kind === 'motion' && cue.face) {
        const same = (q) => q && q.kind === 'face' && q.word === cue.face && q.batch === cue.batch && q.at === cue.at
        for (let i = queue.length - 1; i >= 0; i--) { if (same(queue[i])) { queue.splice(i, 1); report('core-face-merge', { word: cue.face, into: cue.word }); break } }
        for (let i = beats.length - 1; i >= 0; i--) { if (same(beats[i])) { beats.splice(i, 1); break } }
      }
      if (typeof cue.at === 'number' && cue.at > 0) { beats.push({ word: cue.word, at: cue.at, face: cue.face, faceMs: cue.faceMs, kind: cue.kind, batch: cue.batch, gestures: Array.isArray(cue.gestures) ? cue.gestures : [] }); return }
      queue.push({ word: cue.word, face: cue.face, faceMs: cue.faceMs, kind: cue.kind, batch: cue.batch, at: cue.at, gestures: Array.isArray(cue.gestures) ? cue.gestures : [] })
      return
    }
    // 编排（2026-12-07 用户）：一整段拍子一次性排进同一个队列，按时间收。
    // 每拍 = 姿态 + 0–2 个手势 + 表情；`idle` 是"只动手势"那一拍的内部占位词。
    // 同一段共用 batch，所以拍与拍之间不会互顶；被戳/被摸时第 1 档照样整段清空。
    if (cue.t === 'dance') {
      pauseAuto()
      const list = Array.isArray(cue.beats) ? cue.beats : []
      if (!actQueueOn) { report('core-actq-drop', { word: 'dance', reason: 'queue-off' }); return }
      const batch = `dance-${cue.batch || Date.now()}`
      let queued = 0, started = 0, dropped = 0
      for (const b of list) {
        // 登场的第一拍是「走到为止」：不按固定时长收，走到 mode 回 idle 才算完（cap 20 秒兜底）
        const waitArrive = b?.waitArrive === true
        const r = actq.push({
          word: String(b?.word ?? 'idle'),
          gestures: Array.isArray(b?.gestures) ? b.gestures : [],
          face: b?.face ?? null,
          faceMs: Number(b?.faceMs) || 0,
          durMs: waitArrive ? 0 : Math.max(0, Number(b?.durMs) || 0),
          gapMs: Math.max(0, Number(b?.gapMs) || 0),
          timed: !waitArrive,
          capMs: waitArrive ? 20000 : undefined,
          waitArrive,
          repeat: b?.repeat === true,
          key: `d${++actqSeq}`,
          batch,
        }, Date.now())
        if (r.action === 'start' || r.action === 'preempt') {
          started++
          // 顶掉别人时，旧的那拍还没放出来的手势一起作废（和 offer 里同一条规矩）
          for (const gone of r.dropped ?? []) dropGestures(gone.key)
          perform({ word: r.starts.word, face: r.starts.face, faceMs: faceMsFor(r.starts.word, r.starts.durMs) })
          if (r.starts.gestures?.length) scheduleGestures(r.starts, r.starts.key)
        } else if (r.action === 'queue') {
          queued++
        } else {
          dropped++
          report('core-actq-drop', { word: b?.word, reason: r.reason })
        }
      }
      report('core-dance', { name: String(cue.name ?? ''), beats: list.length, started, queued, dropped })
      return
    }
    if (cue.t === 'gaze') { pauseAuto(); applyGaze(cue.x, cue.y, Number(cue.hold) || 0); return }    // 指定表情并保持一段时间（跑步这种"必须带表情"的场景，要撑过整段动作）
    if (cue.t === 'face') {
      pauseAuto()
      const ms = Number(cue.ms) > 0 ? Number(cue.ms) : 0
      if (typeof cue.at === 'number' && cue.at > 0) { beats.push({ word: String(cue.word), at: cue.at, ms }); return }
      offerFace(String(cue.word), ms)
      return
    }
    if (cue.t === 'walk') {
      pauseAuto()
      try { body?.walk?.(Number(cue.x), !!cue.run) } catch (err) { report('core-walk-error', { error: String(err) }) }
      return
    }
    if (cue.t === 'affinity') {
      // 面板上改了好感：立刻更新身体缓存，不用等 5 秒轮询（下一戳就用新档位）
      setAffinity(cue.score)
      if (Array.isArray(cue.bands) && cue.bands.length === 3) affinityBands = cue.bands.map(Number)
      return
    }
    if (cue.t === 'mood') {
      // 面板上改了心情：立刻重算自选行动方案，不用等下一轮 5 秒轮询
      const m = Number(cue.score)
      if (Number.isFinite(m)) { moodScore = Math.max(0, Math.min(100, m)); applyIdlePlan() }
      return
    }
    if (cue.t === 'state') {
      if (cue.state === 'thinking') body?.set?.({ thinking: true })
      else if (cue.state === 'working') body?.set?.({ thinking: false })
      else if (cue.state === 'done') { body?.set?.({ thinking: false }) }   // 收尾的点头由宿主单独发（closing），这里不再补
      else if (cue.state === 'error') queue.push('sad')
      else body?.set?.({ thinking: false })
    }
  }

  /* ---------------- 强制视线（排障/预览用） ---------------- */
  let gazeTimer = 0
  const applyGaze = (x, y, holdMs) => {
    if (gazeTimer) { clearTimeout(gazeTimer); gazeTimer = 0 }
    try { body?.set?.({ gaze: [Number(x) || 0, Number(y) || 0] }) } catch {}
    if (holdMs > 0) {
      gazeTimer = setTimeout(() => {
        gazeTimer = 0
        try { body?.set?.({ gaze: null }) } catch {}
      }, Math.min(20000, holdMs))
    }
  }

  /* ---------------- 每帧 ---------------- */
  let lastStep = performance.now()
  let stepErrors = 0
  let lastSize = { w: 0, h: 0 }
  let frames = 0
  let lastFrameAt = performance.now()
  let lastCursor = null
  let lastMode = null
let lastShut = null   // body.layout().shut：变了才上报一次（宿主写盘 + 注入提示）
  let lastFace = null
  let lastPanX = -1e9

  /** 她现在"在动"吗：被按着、在走/跳/做动作、或者动作队列里有东西。 */
  const isBusy = (layout) => {
    if (pressed || queue.length || deferred.length) return true
    return !!(layout && (layout.moving || layout.mode !== 'idle'))
  }

  const tick = (now) => {
    if (disposed) return
    raf = requestAnimationFrame(tick)
    frames++
    lastFrameAt = now

    // 每帧先问一次她的状态：命中和指针样式都用它
    let layout = null
    try { layout = body.layout?.() } catch {}

    // 状态一变就上报一次（mode + 当前脸）：排障时能精确看到"跑步时到底哪张脸"
    const nowMode = layout?.mode ?? null, nowFace = layout?.face ?? null
    if (nowMode !== lastMode || nowFace !== lastFace) {
      lastMode = nowMode
      lastFace = nowFace
      report('core-mode', { mode: nowMode, face: nowFace })
    }

    // 声音跟着她左右移动：每移动 30px 才改一次声像，免得频繁动音频图
    if (layout && Math.abs(layout.x - lastPanX) > 30) {
      lastPanX = layout.x
      try { sfx.setPan((layout.x / Math.max(1, stageSize().W)) * 2 - 1) } catch {}
    }

    // 指针样式（照 body-host.js 的 readLayout：只有 grab / grabbing 两种要用）
    const cursor = layout && (layout.cursor === 'grab' || layout.cursor === 'grabbing') ? layout.cursor : ''
    if (cursor !== lastCursor) {
      lastCursor = cursor
      try { root.style.cursor = cursor } catch {}
      report('core-cursor', { cursor: cursor || '(default)', pressed })
    }

    // 限帧：没到这一帧的目标间隔就什么都不做（不 step、不重绘）
    const busy = isBusy(layout)
    const targetMs = 1000 / (busy ? activeFps : idleFps)
    if (now - lastStep < targetMs - 1.5) return

    const dt = Math.min(0.1, (now - lastStep) / 1000)
    lastStep = now

    try { body.step(dt) } catch (err) {
      if (stepErrors++ < 3) report('core-step-error', { error: String(err) })
    }
    if (queue.length && now >= nextAt) {
      const item = queue.shift()
      offer(item)
      nextAt = now + 900
    }
    if (actQueueOn) {
      // 时钟必须和 push 时一致（push 用 Date.now()，rAF 的 now 是 performance.now()，直接混用会让动作永远到不了点）
      // 2026-11-27 用户：出队看身体报"演完了"（mode 回 idle / pulse 结束），不再靠固定的节奏间隔
      const settled = actq.tick(Date.now(), { mode: layout?.mode ?? null, pulse: layout?.pulse ?? null })
      if (settled.finished.length) for (const f of settled.finished) {
        if (f.why === 'cap') report('core-actq-cap', { word: f.word, element: f.element, dur: f.durMs ?? null })
        // 这一拍演完了：它还没放出来的手势一起作废（不然下一拍开始了它还在招手）
        dropGestures(f.key)
        // 走/跑演完了：它带着的那张脸跟着收（中途被别的表情换掉过就不动它）
        if (isMoveWord(f.word) && f.face && layout?.face === f.face) { try { body?.clearFace?.() } catch {} }
      }
      flushFace()
      // 排队到的动作也要带自己的脸：原来这里只 doWord，所以连写 5 个【期待,小跳】只有第一下落了脸
      for (const s of settled.started) {
        report('core-actq-tick', { word: s.word, dur: s.durMs ?? null, face: s.face ?? null, at: Date.now() })
        // 走/跑：脸跟着走完（20 秒上下），到站时由上面的 finished 分支撤掉
        try { runItem({ word: s.word, face: s.face, faceMs: faceMsFor(s.word, s.durMs) }) } catch (err) { report('core-actq-error', { word: s.word, error: String(err) }) }
        if (s.gestures?.length) scheduleGestures(s, s.key)
      }
      // 吸附的手势到点就放（和姿态并行；身体一次只有一个 pulse，多个就依次）
      if (pendingGestures.length) {
        const t = Date.now()
        for (let i = 0; i < pendingGestures.length;) {
          const g = pendingGestures[i]
          if (g.at <= t) {
            pendingGestures.splice(i, 1)
            try { runItem({ word: g.word }) } catch (err) { report('core-actq-error', { word: g.word, error: String(err) }) }
            // 一直做：这一拍还在台上就再排一下（owner 对不上 = 已经被顶掉/演完了，不再补）
            if (g.repeat) {
              const cur = actq.layers.pose.current
              if (cur && cur.key === g.owner) pendingGestures.push({ ...g, at: t + (g.dur || 1200) })
            }
          } else i += 1
        }
      }
    } else drainDeferred(now)
    // 台词节拍：气泡念到第几个字，就演到哪儿（同一位置有多个就一起演）
    if (beats.length) {
      const shown = typeof speechProgress === 'function' ? Number(speechProgress()) : Infinity
      while (beats.length && beats[0].at <= shown) {
        const b = beats.shift()
        try { if (b.ms) offerFace(b.word, b.ms); else offer(b) } catch (err) { report('core-beat-error', { word: b.word, error: String(err) }) }
      }
    }
    // 收尾：话念完、节拍演完、排着的动作也放完，才点那个头
    if (closingWords.length && closingReady({ beats: beats.length, queue: queue.length, deferred: deferred.length, actq: actqBusy() })) {
      const idle = typeof speechIdle === 'function' ? !!speechIdle() : true
      if (idle) {
        const words = closingWords
        closingWords = []
        for (const word of words) { try { runItem(word) } catch {} }
      }
    }
    // 尺寸变了才重新量（窗口拉伸、DPI 变化）；每帧都调 resize 太费
    const s = stageSize()
    if (s.W !== lastSize.w || s.H !== lastSize.h) {
      lastSize = { w: s.W, h: s.H }
      try { body.resize?.() } catch {}
    }
  }
  raf = requestAnimationFrame(tick)

  /**
   * 看门狗：窗口被收起再显示后，浏览器不一定会把 rAF 还回来，动画就停在那儿了。
   * 每 500ms 检查一次：页面明明可见、却超过 600ms 没出帧，就重新启动循环。
   */
  const watchdog = setInterval(() => {
    if (disposed || document.visibilityState !== 'visible') return
    if (performance.now() - lastFrameAt < 600) return
    report('core-raf-restart', { frames })
    cancelAnimationFrame(raf)
    lastStep = performance.now() // 别把停住的那段时间当成一帧
    raf = requestAnimationFrame(tick)
  }, 500)

  /** 心跳：每秒把"还在不在动 / 她在哪"报到 /pets/diag，排障时能直接拿坐标（5 秒太慢，坐标会过时）。 */
  const pulse = setInterval(() => {
    if (disposed) return
    let at = null
    try {
      const l = body?.layout?.()
      if (l) at = { x: Math.round(l.x), stageW: Math.round(stageSize().W), mode: l.mode, roam: l.roam ?? null, face: l.face ?? null, shut: !!l.shut, alarm: !!l.alarm, pulse: l.pulse ?? null, cues: cueLog.slice(-8), acts: actLog.slice(-12), picks: pickLog.slice(-12), box: l.box ? { x: Math.round(l.box.x), y: Math.round(l.box.y), w: Math.round(l.box.w), h: Math.round(l.box.h) } : null }
    } catch {}
    report('core-alive', { frames, visible: document.visibilityState, inside: hovering, pressed, at, sfx: sfx.state(), sounds: soundCount, soundLog: soundLog.slice(-4) })
  }, 1000)

  /**
   * 当前该不该接管鼠标：在她身上，或者正按着她。
   * 2026-11-21：离开她之后只再多接管 150ms（原来是 900）——窗口铺满整个屏幕，接管期间
   * 整块桌面的点击都归它，所以这段"保险"必须短：够接下这一下点击就行。
   */
  const LEASE_GRACE_MS = 150
  let insideAt = 0
  const wantMouse = () => hovering || pressed || Date.now() - insideAt < LEASE_GRACE_MS

  return {
    /** 指针是不是落在她身上（不含壳自己的界面区域）。 */
    hit(x, y) {
      let layout = null
      try { layout = body.layout?.() } catch {}
      return onBody(layout, x, y)
    },
    /** 最近一帧的身体布局（气泡/按钮要按它定位）。 */
    layout() {
      try { return body.layout?.() } catch { return null }
    },
    /** 漫步两档：free / calm（2026-11-18 去掉 off，传别的都按 free 算）。 */
    setRoam(mode) {
      const next = mode === 'calm' ? 'calm' : 'free'
      try { body.set?.({ roam: next }) } catch {}
    },
    /** 光标报告（桌面窗口用；页面不需要）。返回是否落在她或界面区域上。 */
    cursor(x, y) {
      // 看门狗（2026-11-21，P0）：`pressed` 只能由指针事件维持。系统偶尔会把 up 那一半丢掉，
      // 一旦丢了，pressed 永远为真 → 每条光标报告都续租 → 整块桌面被永久吃进窗口，只能重启。
      // 拖拽时每 15ms 都有 move 进来，所以 3 秒一条事件都没有 = 那个 up 确实丢了。
      if (pressed && Date.now() - pressedAt > 3000) {
        pressed = false
        report('core-pressed-stale', {})
      }
      let layout = null
      try { layout = body.layout?.() } catch {}
      const inside = onBody(layout, x, y) || !!extraHit?.(x, y)
      if (inside) insideAt = Date.now()
      hovering = inside
      lease?.(wantMouse()) // 每次报告都续租，页面卡住时租约会到期
      return inside
    },
    /** 指针事件：原样交给身体，拾取/投掷/重力都在身体里。 */
    pointer(type, x, y) {
      pressedAt = Date.now()
      if (type === 'down') pressed = true
      report('core-pointer', { type, x: Math.round(x), y: Math.round(y) })
      try { body.pointer?.(type, { x, y }) } catch (err) { report('core-pointer-error', { error: String(err) }) }
      if (type === 'up' || type === 'cancel' || type === 'leave') pressed = false
      lease?.(wantMouse())
    },
    /** 让宿主的小纸条文字有地方去（气泡以后接这里）。 */
    say(text) { onSay?.(text) },
    /**
     * 气泡念出一个字（`window/pet.js` 的 onChar 用）：一声 `babble`，嘴同时动一下。
     * 照 Coopanion 的 `web/pet-app.js` `typeText()`：`sfx.babble(ch); body?.talk()`，
     * 音色在 `packs/web/kit/sound.js` 的 `babble(ch)`（同一个字每次同一个音高）。
     */
    babble(ch) {
      playSound('babble', 'talk', ch)
      try { body?.talk?.() } catch {}
    },
    /** 直接播一个表情/动作词（预览页、调试用）：不排队、立刻做。 */
    do(word) {
      if (!word) return false
      return doWord(word)
    },
    /** 身体认识的每一个词（表情 + 动作）。 */
    words() {
      try { return Array.isArray(body?.words) ? body.words.slice() : [] } catch { return [] }
    },
    /** 强制视线方向（预览/排障）：[x, y]，x 正为右、y 正为下；holdMs 后自动交还鼠标。 */
    gaze(x, y, holdMs = 0) { applyGaze(x, y, holdMs) },
    /** 走到舞台上的某个横坐标；run = 跑着去。 */
    walkTo(x, run = false) {
      try { return !!body?.walk?.(Number(x), !!run) } catch (err) { report('core-walk-error', { error: String(err) }); return false }
    },
    /**
     * 窗口被收起/显示。收起时把悬停和"按下"状态清掉——否则一次没收到 mouseup 的拖拽
     * 会让租约永远为真。显示时交给下一条光标报告重新判定。
     */
    setVisible(shown) {
      if (!shown) { hovering = false; pressed = false }
      try { sfx.setShown(!!shown) } catch {}
      lease?.(wantMouse())
    },
    /** 解锁 WebAudio（浏览器要求一次用户手势；页面上第一次按下时调）。 */
    unlockSound() { try { sfx.unlock() } catch {} },
    dispose() {
      disposed = true
      cancelAnimationFrame(raf)
      clearInterval(watchdog)
      clearInterval(pulse)
      clearInterval(affPoll)
      try { sse.close() } catch {}
      lease?.(false)
      try { body.dispose?.() } catch {}
      body = null
    },
  }
}
