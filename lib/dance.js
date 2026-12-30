/**
 * 编舞（2026-12-07 用户 定）：她写一整段「拍」，宿主校验后一次性排进动作队列。
 *
 * 为什么不做成词表里的标记：标记的时间尺度由词表钉死（招手 1.6 秒、走一段 6 秒），
 * 而且「同一标记里的手势和姿态」在 2026-12-07 之前是两层各排各的，连写一串就前后不一。
 * 编舞要的是**能写时间、能校验、能存名字**，所以单独一个工具，输出走同一个队列（不是新渠道）。
 *
 * 这个文件只管"校验 + 编译成拍"，不碰 DSH、不碰渲染，方便单测。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 一段舞最多几拍、最长多久（毫秒）。超过就整段拒绝——编排一长，出问题就没人说得清是哪一拍的锅。 */
export const MAX_BEATS = 40
export const MAX_TOTAL_MS = 120000
/** 单拍默认时长、允许范围、拍后空档上限。 */
export const DUR_DEFAULT_MS = { sit: 6000, sleep: 8000, idle: 1500, fallback: 3000, entry: 6000 }
export const DUR_MIN_MS = 200
export const DUR_MAX_MS = 20000
export const GAP_MAX_MS = 5000
/**
 * 一拍里最多几个手势。2026-12-07 用户 问「为什么最多两个」——查下来那两个不是身体限制：
 * 身体同一时刻只有一个 `pulse`，几个手势都只能**依次**演，数量只影响这一拍有多长。
 * 所以放到 4，和正文标记「一条最多 4 个词」对齐（`pose + face` 之后正文只剩 2 个位置，
 * 工具没有这个约束，就没理由比正文更紧）。
 */
export const MAX_GESTURES = 4

/**
 * 按住不放的姿态（坐下 1 小时 / 睡觉 8 小时）后面，只能接这些姿态，否则整段拒绝。
 * 2026-12-07 用户：「坐下和睡觉可以用某些姿态打断，比如坐姿可以被睡觉和站起取代」——
 * 顺着他这句话取最小集：坐姿后面只能站起 / 睡觉，睡着后面只能站起。
 * 想要更多组合，先看身体那边真能不能演（`jump` 从坐姿起跳没人验过），别在表里想当然加。
 */
export const HOLD_NEXT = { sit: ['stand', 'sleep'], sleep: ['stand'] }
/** 按住不放的词：没给 dur 时用 DUR_DEFAULT_MS 里的那档，别继承词表里的 1 小时。 */
export const HOLD_WORDS = new Set(['sit', 'sleep'])

/**
 * **起跳、晕倒、跳舞时不许配手势**（2026-12-07 用户 定）。
 *
 * 身体那边 `jump`/`hop` 进的是 `crouch`（真的离地），`dizzy` 是倒下，`dance` 是全身蹦跳；
 * 而手势只是个叠加量（`pulse` 改 tilt/lean），它不知道身体在做别的——所以「跳起来点头」
 * 是真的会演出来，不是数据错。这里把这一类组合拦在门口：工具整段拒绝，正文标记那边
 * 静默丢掉手势。坐下/睡觉/走跑/张望/站起 都允许（睡和坐是 用户 手测过的「手势兼容」）。
 */
export const NO_GESTURE_POSES = new Set(['crouch', 'dizzy', 'dance'])

/**
 * **走/跑途中不许配这几下手势**（2026-12-12 用户 定）。
 *
 * 这几下在身体里第一行就 `setMode`：转身/转圈/鞠躬 → `setMode('idle')`，扑腾 → `setMode('crouch')`
 * （`packs/web/kit/body.js` 的 `doWord`）。走/跑本身是**姿态**，被换掉就当场停住；编排那一拍是
 * `timed`（到点才收），所以剩下的时间她站在原地，「边走边鞠躬」根本演不出来。
 * 「走到中间」也算走：它靠走路到站，鞠躬会把走路当场取消，变成原地鞠躬。
 */
export const CANCEL_GESTURES = new Set(['flap', 'bow', 'turn', 'spin'])
export const CANCEL_POSES = new Set(['walk', 'run'])

/**
 * 按住型姿态（坐下/睡觉）不许配的手势：扑腾。身体那边 2026-12-12 起坐着只抖、不弹起来
 * （见 `body.js` 的 `flap`），所以这一拍在编排里等于干抖一下；要扑腾就先单独一拍「站起」。
 */
export const HOLD_NO_GESTURE = { sit: new Set(['flap']), sleep: new Set(['flap']) }

/**
 * 一拍只认这几个字段（2026-12-14 用户 定：不认识的字段整段拒，不许静默吞）。
 * 起因是她把时长字段写成 `ms`（真名是 `dur`），`ms` 被忘掉、那一拍按默认时长走，
 * 回执对不上她才发现——回执对不上说明她看不见"填了但没生效"。
 */
export const BEAT_KEYS = new Set(['pose', 'gestures', 'face', 'dur', 'gap', 'repeat'])

const text = (s) => String(s ?? '').trim()
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)

/**
 * 校验并编译一段编排。
 *
 * @param input - `{ name?, beats: [{ pose?, gestures?, face?, dur?, gap? }] }`
 * @param vocab - 词表接口（由 index.js 传进来，这个文件不自己拼词表）：
 *   `{ canon(w), isWord(w), isExpression(w), layerOf(w), durOf(w), labelOf(w) }`
 * @returns `{ ok, beats?, summary?, totalMs?, error?, message? }`
 */
export function compileDance(input, vocab = {}) {
  const {
    canon = (w) => w,
    isWord = () => false,
    isExpression = () => false,
    layerOf = () => null,
    elementOf = () => null,
    durOf = () => 0,
    labelOf = (w) => String(w),
  } = vocab
  const raw = Array.isArray(input?.beats) ? input.beats : []
  if (!raw.length) {
    return {
      ok: false,
      error: 'no-beats',
      message: '要编舞就把拍子写在 beats 里：一拍是 {pose, gestures, face, dur} 里的一个组合，例如 beats:[{"pose":"往右走","gestures":["招手"]}]。',
    }
  }
  if (raw.length > MAX_BEATS) {
    return { ok: false, error: 'too-many-beats', message: `最多 ${MAX_BEATS} 拍，你写了 ${raw.length} 拍。` }
  }

  const beats = []
  for (let i = 0; i < raw.length; i += 1) {
    const b = raw[i] && typeof raw[i] === 'object' ? raw[i] : {}
    const at = `第 ${i + 1} 拍`
    const unknown = Object.keys(b).filter((k) => !BEAT_KEYS.has(k))
    if (unknown.length) {
      return {
        ok: false,
        error: 'unknown-key',
        message: `${at}有不认识的字段「${unknown.join('」「')}」：一拍只认 pose、gestures、face、dur、gap、repeat；这一拍演多久写在 dur（毫秒）里。`,
      }
    }
    const poseIn = text(b.pose)
    const gesturesIn = Array.isArray(b.gestures) ? b.gestures.map(text).filter(Boolean) : []
    const faceIn = text(b.face)

    // ---- 姿态 ----
    let pose = ''
    if (poseIn) {
      if (!isWord(poseIn)) return { ok: false, error: 'unknown-word', message: `${at}：词表里没有「${poseIn}」。` }
      const w = canon(poseIn)
      const layer = layerOf(w)
      if (layer === 'gesture') {
        return { ok: false, error: 'pose-is-gesture', message: `${at}：「${poseIn}」是手势，不能写在 pose 里；想和姿态一起演就放进 gestures，想单独演就自己占一拍、pose 留空。` }
      }
      if (layer !== 'pose') {
        return { ok: false, error: 'not-danceable', message: `${at}：「${poseIn}」是开关/特殊动作（自闭、发呆、随便活动、闹钟这类），不能写进编排。` }
      }
      pose = w
    }

    // ---- 手势 ----
    if (gesturesIn.length > MAX_GESTURES) {
      return { ok: false, error: 'too-many-gestures', message: `${at}：一拍最多 ${MAX_GESTURES} 个手势（身体一次只能演一个脉冲），你写了 ${gesturesIn.length} 个。` }
    }
    const gestures = []
    for (const g of gesturesIn) {
      if (!isWord(g)) return { ok: false, error: 'unknown-word', message: `${at}：词表里没有「${g}」。` }
      const w = canon(g)
      const layer = layerOf(w)
      if (layer !== 'gesture') {
        return { ok: false, error: 'gesture-is-pose', message: `${at}：「${g}」不是手势；姿态（走、跳、坐…）写在 pose 里，一拍只能有一个。` }
      }
      if (w === 'alarm') return { ok: false, error: 'not-danceable', message: `${at}：闹钟会把整段盖掉，不能排进编排。` }
      if (gestures.includes(w)) return { ok: false, error: 'dup-gesture', message: `${at}：「${g}」在同一拍里写了两次。` }
      gestures.push(w)
    }
    if (!pose && !gestures.length && !faceIn) {
      return { ok: false, error: 'empty-beat', message: `${at} 是空的：至少要有一个姿态、一个手势或一张表情。` }
    }
    // 起跳（跳/小跳）和晕倒时身体在做别的事（`crouch` 真的离地、`dizzy` 倒下），
    // 手势只是叠加上去的倾斜量——「跳起来点头」会真的演出来，所以这一类直接拒。
    if (pose && gestures.length && NO_GESTURE_POSES.has(elementOf(pose) ?? '')) {
      return { ok: false, error: 'pose-no-gesture', message: `${at}：「${labelOf(pose)}」的时候身体在${elementOf(pose) === 'dizzy' ? '倒下' : '半空'}，手势会叠在上面变形（跳起来点头就是这样出来的）。这一拍只写姿态，或者把手势放到落地后的下一拍。` }
    }
    // 走/跑途中配「会先把姿态换掉」的手势：走路当场被取消，这一拍剩下的时间是站着（2026-12-12 用户 定）。
    if (pose && gestures.length && CANCEL_POSES.has(elementOf(pose) ?? '')) {
      const cancels = gestures.filter((g) => CANCEL_GESTURES.has(elementOf(g) ?? ''))
      if (cancels.length) {
        return {
          ok: false,
          error: 'gesture-cancels-pose',
          message: `${at}：「${labelOf(pose)}」的时候做「${cancels.map(labelOf).join('、')}」，${elementOf(pose) === 'run' ? '跑' : '走'}会当场停住（这几下都会先把姿态换掉），这一拍剩下的时间她站在原地，不会真的边走边做。把手势拆到下一拍，或者这一拍只写姿态。`,
        }
      }
    }
    // 按住型（坐下/睡觉）配扑腾：身体那边有意不再弹起来（只抖一下），编排里直接拒。
    if (pose && HOLD_NO_GESTURE[pose]) {
      const bad = gestures.find((g) => HOLD_NO_GESTURE[pose].has(g))
      if (bad) {
        return {
          ok: false,
          error: 'hold-no-gesture',
          message: `${at}：「${labelOf(pose)}」的时候「${labelOf(bad)}」不会跳，只会抖一下（身体有意不把她弹起来）。想扑腾就单独一拍：先「站起」，再写扑腾。`,
        }
      }
    }

    // ---- 表情 ----
    let face = ''
    if (faceIn) {
      if (!isWord(faceIn) || !isExpression(canon(faceIn))) {
        return { ok: false, error: 'bad-face', message: `${at}：表情里没有「${faceIn}」。` }
      }
      face = canon(faceIn)
    }
    if (/^run/.test(pose) && !face) {
      return { ok: false, error: 'run-needs-face', message: `${at}：跑必须带表情——这一拍加上 face（例如「开心」）。` }
    }

    // ---- 时长 / 空档 ----
    // 一拍演多久：显式 dur > 姿态默认；**手势超过这一拍就拒绝**，不替她取 max
    // （2026-12-07 用户：既然她知道每个词多长，长度不匹配就该弹回来让她改，
    //   而不是我悄悄把拍拉长——那样她永远学不会自己算时间）。
    const gestureMs = gestures.reduce((s, g) => s + (Number(durOf(g)) || 1200), 0)
    let durMs = num(b.dur)
    if (durMs != null && (durMs < DUR_MIN_MS || durMs > DUR_MAX_MS)) {
      return { ok: false, error: 'bad-dur', message: `${at}：dur 要在 ${DUR_MIN_MS}–${DUR_MAX_MS} 毫秒之间（现在 ${durMs}）。` }
    }
    if (durMs != null && gestureMs > durMs) {
      return {
        ok: false,
        error: 'gesture-overflow',
        message: `${at}：dur 给了 ${(durMs / 1000).toFixed(2)} 秒，但手势加起来要 ${(gestureMs / 1000).toFixed(1)} 秒，后面那几下会被切断。把 dur 改成 ≥ ${gestureMs}，或者把手势拆到下一拍。`,
      }
    }
    if (durMs == null) {
      const base = HOLD_WORDS.has(pose)
        ? DUR_DEFAULT_MS[pose]
        : pose
          ? Number(durOf(pose)) || DUR_DEFAULT_MS.fallback
          : gestureMs
      if (pose && gestureMs > base) {
        return {
          ok: false,
          error: 'gesture-overflow',
          message: `${at}：「${labelOf(pose)}」本身只有 ${(base / 1000).toFixed(2)} 秒，手势加起来要 ${(gestureMs / 1000).toFixed(1)} 秒，演不完。给这一拍加 dur ≥ ${gestureMs}，或者把手势拆到下一拍。`,
        }
      }
      durMs = base
    }
    const gapMs = num(b.gap) ?? 0
    if (gapMs < 0 || gapMs > GAP_MAX_MS) {
      return { ok: false, error: 'bad-gap', message: `${at}：gap 要在 0–${GAP_MAX_MS} 毫秒之间（现在 ${gapMs}）。` }
    }

    // ---- 一直做（repeat）----
    // 2026-12-07 用户 问「一直招手这事可行吗」：可行，而且接缝是看不见的——身体里每个手势的
    // 包络在起止两端都是 0（`body.js` 的 sin(kπ) / (1−k) / envelope），重放一次不会跳。
    // 只允许**单手势**循环：多个手势循环会互相抢同一个 pulse，看起来就是抽筋。
    const repeat = b.repeat === true
    if (repeat && gestures.length !== 1) {
      return { ok: false, error: 'repeat-needs-one-gesture', message: `${at}：repeat（一直做）只能配一个手势，你写了 ${gestures.length} 个；想连着做两个就拆成两拍。` }
    }

    beats.push({ word: pose || 'idle', gestures, face, faceMs: 0, durMs, gapMs, repeat })
  }

  // ---- 按住不放的姿态：后面只能接能把它换掉的姿态 ----
  for (let i = 0; i < beats.length; i += 1) {
    const w = beats[i].word
    if (!HOLD_WORDS.has(w)) continue
    const next = beats[i + 1]
    const at = `第 ${i + 1} 拍`
    if (!next) continue   // 停在坐下/睡着收尾，可以
    const allow = HOLD_NEXT[w] ?? []
    const nextWord = next.word === 'idle' ? '' : next.word
    if (!nextWord) {
      return { ok: false, error: 'hold-needs-exit', message: `${at}「${labelOf(w)}」后面跟着的是一拍只有手势的，换不了姿态，她会一直${w === 'sleep' ? '睡着' : '坐着'}。下一拍必须写 ${allow.map(labelOf).join(' 或 ')}。` }
    }
    if (!allow.includes(nextWord)) {
      return { ok: false, error: 'bad-hold-exit', message: `${at}「${labelOf(w)}」按住不放，下一拍只能是 ${allow.map(labelOf).join(' 或 ')}；你写的是「${labelOf(nextWord)}」，她起不来，后面几拍会全堵住。` }
    }
  }

  // ---- 整段编舞自动登场（2026-12-07 用户：跳舞是"一整段活动"，开场先「走到中间」+「鞠躬」）----
  // 注意歧义：词表里的【跳舞】只是 3.2 秒那个动作，跟"编一段舞"是两回事。
  // 这条只管**整段**：每段最前面补一拍登场，不管里面有没有【跳舞】。
  // 她自己写了（第一拍就是走到中间+鞠躬）就不重复插。
  // 登场拆成两拍（2026-12-07）：先走到中间（`waitArrive`：走到为止，不按固定秒数切），
  // 站定之后再鞠躬——走路和鞠躬搁在同一拍就成了"边鞠躬边走"，正是他之前报过的毛病。
  const ENTRY_BEATS = [
    {
      word: 'walk-center', gestures: [], face: '', faceMs: 0,
      durMs: Number(durOf('walk-center')) || DUR_DEFAULT_MS.entry, gapMs: 0, auto: true, waitArrive: true,
    },
    {
      word: 'idle', gestures: ['bow'], face: '', faceMs: 0,
      durMs: Number(durOf('bow')) || 1600, gapMs: 0, auto: true,
    },
  ]
  const firstBeat = beats[0]
  const hasEntry = !!firstBeat && firstBeat.word === 'walk-center'
  const withEntry = hasEntry ? beats : [...ENTRY_BEATS, ...beats]

  const totalMs = withEntry.reduce((s, b) => s + b.durMs + b.gapMs, 0)
  if (totalMs > MAX_TOTAL_MS) {
    return { ok: false, error: 'too-long', message: `整段 ${(totalMs / 1000).toFixed(1)} 秒，超过上限 ${MAX_TOTAL_MS / 1000} 秒；拆成两段。` }
  }
  return { ok: true, beats: withEntry, totalMs, summary: summarize(withEntry, labelOf), error: null }
}

/**
 * 一句话回执：她看不到身体，只能靠这段字确认自己编的是什么。
 *
 * **每拍都报实际时长**（2026-12-07 用户 问「她知道每个动作多长吗」——她不知道，
 * 词表里只有零星几个数。所以不给 `dur` 的时候，回执就是她唯一能看到的"这一拍到底多长"，
 * 她照着改 `dur` / 删拍子）。
 */
export function summarize(beats = [], labelOf = (w) => String(w)) {
  const secs = (ms) => (Number(ms) || 0) / 1000
  const parts = beats.map((b) => {
    const bits = []
    if (b.word && b.word !== 'idle') bits.push(labelOf(b.word))
    for (const g of b.gestures ?? []) bits.push(labelOf(g))
    if (b.face) bits.push(`（${labelOf(b.face)}脸）`)
    // 走到为止的拍（登场）没有固定秒数，别给她一个假的数
    if (b.waitArrive) return `${bits.join('+') || '走到中间'}（走到为止）`
    const hold = secs(b.durMs) + secs(b.gapMs)
    return `${bits.join('+') || '停一拍'}${b.repeat ? '（一直）' : ''} ${hold.toFixed(1)}s`
  })
  const total = beats.reduce((s, b) => s + (Number(b.durMs) || 0) + (Number(b.gapMs) || 0), 0) / 1000
  return `${beats.length} 拍、${total.toFixed(1)} 秒：${parts.join(' → ')}`
}

/* ---------------- 存档（她起的名字 → 拍子） ---------------- */

const MAX_NAME = 12

/** 读存档；文件坏了/没有都当空表，不抛错。 */
export const readRoutines = (file) => {
  try {
    const raw = readFileSync(file, 'utf8')
    const obj = JSON.parse(raw)
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch { return {} }
}

/** 写存档：建目录 + 整份写回（一段舞最多几十拍，不值得做增量）。 */
export const writeRoutine = (file, name, beats) => {
  const all = readRoutines(file)
  all[name] = { beats, at: Date.now() }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(all, null, 2), 'utf8')
  return all
}

/** 这个名字是不是已经有舞了（存档不覆盖同名，见 `name-exists`）。 */
export const hasRoutine = (file, name) => Object.prototype.hasOwnProperty.call(readRoutines(file), name)

/**
 * 删一支舞（2026-12-08 用户：能删掉某支舞）。
 * 名字不在就返回 `ok:false` + 现在存着的名字——她看不到文件，得靠回执知道能删哪些。
 */
export const deleteRoutine = (file, name) => {
  const all = readRoutines(file)
  if (!Object.prototype.hasOwnProperty.call(all, name)) return { ok: false, names: Object.keys(all) }
  delete all[name]
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(all, null, 2), 'utf8')
  return { ok: true, names: Object.keys(all) }
}

/**
 * 工具定义：`pet_dance`。
 *
 * 用法（也是她看到的说明）：给 beats = 编一段并演；再加 name = 顺手存下来（同名不覆盖，
 * 整段退回让她换名——2026-12-08 用户 定）；只给 name = 重放存的；只给 remove = 删掉那一支；
 * 都不给 = 列出存了哪些。
 */
export const danceToolDefinition = ({ vocab = {}, send, routinesFile, diag = {} } = {}) => {
  const labelOf = vocab.labelOf ?? ((w) => String(w))
  const play = (compiled, name) => {
    send?.({ t: 'dance', beats: compiled.beats, name: name || '', batch: `${Date.now().toString(36)}` })
    diag.dance = { at: Date.now(), name: name || '', beats: compiled.beats.length, totalMs: compiled.totalMs, summary: compiled.summary }
  }
  return {
    name: 'pet_dance',
    description: '编一段舞（不占正文、不跟气泡节拍走）：按「拍」写，每拍 = 一个姿态 + 最多四个手势 + 一张脸，'
      + '拍与拍按顺序接上，每拍可以给时长 dur（毫秒）和拍后空档 gap。'
      + '不给 dur 就用这个动作本来的长度（各个词多长看她那份规则里「动作与表情.md」的时长表；'
      + '实在不知道就随便写，回执会报**每一拍实际多长**，照着改 dur 或删拍子就行）。'
      + '给了 name 会存下来，以后只写 name 就能重放；**名字不能重**——已经有一支同名的舞就整段退回，'
      + '换个名字，或者先用 remove 把旧的删掉。只写 remove 就是删掉那一支。'
      + '只有手势、没有姿态的一拍把 pose 留空。'
      + '想「一直招手」就给那一拍加 repeat:true（只能配一个手势），它会循环到这一拍结束。'
      + '坐下/睡觉后面只能接站起（坐姿还能接睡觉），跑步必须带表情——写错会整段拒绝并告诉你哪一拍为什么。'
      + '**每段编舞都会自动开场**：工具在整段最前面补一拍「走到中间 + 鞠躬」，回执里能看到，你不用自己写。'
      + '日常说话时想在句子里带个表情动作，仍然用正文【开心,招手】，不用这个工具。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: `这段舞的名字（中文，最多 ${MAX_NAME} 字）。给了 beats 就存下来；只给名字就重放。同名的舞已经存在会整段退回。` },
        remove: { type: 'string', description: `要删掉的那支舞的名字（最多 ${MAX_NAME} 字）。只写 remove，不要同时给 name / beats。` },
        beats: {
          type: 'array',
          maxItems: MAX_BEATS,
          description: '拍子，按顺序演。一拍里姿态和手势同时开始；两个手势按写的顺序先后演。',
          items: {
            type: 'object',
            properties: {
              pose: { type: 'string', description: '一个姿态词（走、跑、跳、转圈、坐下、睡觉…），一拍只能一个；只动手势时留空。' },
              gestures: { type: 'array', items: { type: 'string' }, maxItems: MAX_GESTURES, description: '最多两个手势（招手、鞠躬、点头、摇头、转身、发抖、扑腾）。' },
              face: { type: 'string', description: '这一拍开始时的表情词。' },
              dur: { type: 'number', description: `这一拍演多久（毫秒，${DUR_MIN_MS}–${DUR_MAX_MS}）；不给就按动作本来的长度。` },
              gap: { type: 'number', description: `这一拍之后空多久（毫秒，0–${GAP_MAX_MS}）。` },
              repeat: { type: 'boolean', description: '一直做：这一拍里把**一个**手势循环到这一拍结束（只能配一个手势，接缝看不出重来）。' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, message: { type: 'string' }, summary: { type: 'string' }, names: { type: 'array', items: { type: 'string' } } },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.message ?? (value?.ok ? '排上了' : '没排上')) }],
    },
    async execute(args) {
      const name = typeof args?.name === 'string' ? args.name.trim() : ''
      const remove = typeof args?.remove === 'string' ? args.remove.trim() : ''
      const list = Array.isArray(args?.beats) ? args.beats : []
      if (name.length > MAX_NAME || remove.length > MAX_NAME) return { ok: false, error: 'bad-name', message: `名字最多 ${MAX_NAME} 个字。` }
      // 0) 删一支（2026-12-08 用户）。只认 remove：和 beats / name 混着给就分不清她想删还是想编
      if (remove) {
        if (list.length || name) {
          return {
            ok: false,
            error: 'delete-ambiguous',
            message: `删一支舞就只写 remove:"名字"，别同时给 ${list.length ? 'beats' : 'name'}——分不清你是要删还是要编。`,
          }
        }
        const r = deleteRoutine(routinesFile, remove)
        diag.danceRemove = { at: Date.now(), name: remove, ok: r.ok }
        if (!r.ok) {
          return { ok: false, error: 'no-routine', message: `没有叫「${remove}」的舞，没删。存着的：${r.names.join('、') || '（空）'}` }
        }
        return { ok: true, removed: remove, names: r.names, message: `删掉「${remove}」了。还存着：${r.names.join('、') || '（空）'}` }
      }
      // 1) 编一段（存不存看有没有名字）
      if (list.length) {
        const r = compileDance({ beats: list }, vocab)
        if (!r.ok) return { ok: false, error: r.error, message: r.message }
        // 同名不覆盖（2026-12-08 用户）：整段退回让她换名；要同名就先 remove 删旧的。
        // 旧行为是悄悄盖掉——她 12-07 修「来回一支」靠的就是覆盖，现在那条路改成先删再存。
        if (name && hasRoutine(routinesFile, name)) {
          return {
            ok: false,
            error: 'name-exists',
            message: `已经有一支叫「${name}」的舞了，换一个名字再存；想用这个名字就先 remove 把它删掉。存着的：${Object.keys(readRoutines(routinesFile)).join('、')}`,
          }
        }
        if (name) writeRoutine(routinesFile, name, list)
        play(r, name)
        return {
          ok: true,
          summary: r.summary,
          name,
          message: `排上了：${r.summary}${name ? `。名字存成「${name}」，下次只写 name 就能重放。` : '。'}`,
        }
      }
      // 2) 只给名字：重放
      if (name) {
        const all = readRoutines(routinesFile)
        const saved = all[name]
        if (!saved || !Array.isArray(saved.beats)) {
          return { ok: false, error: 'no-routine', message: `没有叫「${name}」的编排。存着的：${Object.keys(all).join('、') || '（空）'}` }
        }
        const r = compileDance({ beats: saved.beats }, vocab)
        if (!r.ok) return { ok: false, error: r.error, message: `存的「${name}」现在编不过了：${r.message}` }
        play(r, name)
        return { ok: true, summary: r.summary, name, message: `重放「${name}」：${r.summary}` }
      }
      // 3) 都没有：列出来
      const names = Object.keys(readRoutines(routinesFile))
      return { ok: true, names, message: names.length ? `存着的编排：${names.join('、')}` : '还没有存过编排。给 beats 编一段，再加 name 就存下了。' }
    },
  }
}


