/**
 * 桌面窗口里的页面——壳。
 *
 * 身体的加载、指针转发、命中判断、动作队列在 /pets/runtime/pet-core.js（和页内那只共用）。
 * 这里负责窗口特有的东西：
 *   · 光标报告 → 租鼠标（命中范围 = 她 + 气泡 + 菜单 + 悬停按钮 + 输入框）
 *   · 右键菜单、悬停按钮、聊天输入框（window/ui.js）
 *   · 小纸条里的"说话" → 气泡
 */

const stage = document.getElementById('stage')
const shell = window.petShell ?? null

/** 排障上报：GET /pets/diag 可查。 */
function report(stageName, extra) {
  try {
    const body = JSON.stringify({ stage: stageName, href: location.href, ...extra })
    if (navigator.sendBeacon) navigator.sendBeacon('/pets/report', new Blob([body], { type: 'application/json' }))
    else fetch('/pets/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body }).catch(() => {})
  } catch { /* 上报失败不影响窗口 */ }
}

addEventListener('error', (e) => report('window-error', { error: `${e.message} @ ${e.filename}:${e.lineno}` }))
addEventListener('unhandledrejection', (e) => report('window-rejection', { error: String(e.reason) }))
report('window-mount', { w: innerWidth, h: innerHeight, dpr: devicePixelRatio, preload: !!shell })

const size = () => ({ w: stage.clientWidth || innerWidth, h: stage.clientHeight || innerHeight })
for (let i = 0; i < 120 && !(size().w > 8 && size().h > 8); i++) {
  await new Promise((r) => requestAnimationFrame(r))
}

/* ---------------- 界面层 ---------------- */

/** 漫步两档（2026-11-18：去掉「不走了」，「不动」交给心情/命令，不再是一个手选档位）。 */
const ROAM = ['free', 'calm']
const ROAM_LABEL = { free: '到处走走', calm: '安静一点' }
let roamIndex = 0

const { createUi } = await import('/pets/window/ui.js')
const { createPetCore } = await import('/pets/runtime/pet-core.js')

const ui = createUi({
  petName: '主agent',
  onFocus: (on) => shell?.focus?.(on),
  onTyped: (n, len) => report('window-typed', { n, len }),
  onAction(action) {
    report('ui-action', { action })
    if (action === 'chat') ui.openChat(core.layout())
    else if (action === 'roam') {
      roamIndex = (roamIndex + 1) % ROAM.length
      core.setRoam(ROAM[roamIndex])
      ui.bubble(`漫步：${ROAM_LABEL[ROAM[roamIndex]]}`)
    } else if (action === 'hide') shell?.hideWindow?.()
    else if (action === 'panel') shell?.openPanel?.(`${location.origin}/pets/panel`)
    else if (action === 'quit') shell?.quit?.()
  },
})

let core = null
core = await createPetCore({
  root: stage,
  size,
  role: 'window',
  lease: (on) => shell?.lease?.(on),
  onSay: (text, cue) => { if (cue?.reset) ui.bubbleReset(); else ui.bubble(text) },
  onThink: (text, reset) => { if (reset) ui.thinkReset(); else ui.think(text) },
  // 节拍照着气泡念到第几个字来执行；收尾动作等她念完
  speechProgress: () => ui.progress(),
  speechIdle: () => ui.speechIdle(),
  extraHit: (x, y) => ui.hit(x, y),
  report,
})
ui.onSpeechIdle(() => report('window-speech', { idle: true }))
// 念到哪儿了：宿主用它算"上一句说到哪几个字被打断"（她说话时才会收到这条）
ui.onSpeechProgress((shown, total) => report('window-speech', { idle: false, shown, total }))
// 排障用：控制文件里写 poke / 也可在 devtools 里直接拿它（窗口是透明的，不用它做正事）
globalThis.__pet = core

/* 说话声（2026-12-10）：照 Coopanion 默认的「说话」类音效——气泡每念出一个字响一声 babble，
   同一个字每次一个音高，嘴同时动一下；标点、空白、括号引号不出声。
   抄的是它的 `web/pet-app.js` `typeText()` 里那句 `else if (!SILENT.test(ch)) { sfx.babble(ch); body?.talk(); }`，
   `SILENT` 也照抄（在 `window/speech.js`）。 */
const { SILENT } = await import('/pets/window/speech.js')
ui.onChar((ch) => { if (!SILENT.test(ch)) core.babble(ch) })

// 皮的顺序和主进程里的"漫步"档位从配置读一次
const cfg = await fetch('/pets/config').then((r) => r.json()).catch(() => ({}))
if (cfg.roam && ROAM.includes(cfg.roam)) { roamIndex = ROAM.indexOf(cfg.roam) }
// 说话节奏（每秒几个字 / 标点停多久）从配置来
ui.configure({ cps: cfg.speechCps, sentencePauseMs: cfg.sentencePauseMs, clausePauseMs: cfg.clausePauseMs })

report('window-body', { size: size(), dpr: devicePixelRatio, pack: cfg.pack, scheme: cfg.scheme })

/* ---------------- 光标：命中她或界面区域才接管鼠标 ---------------- */

let cursorN = 0
let lastInside = false
/** 最近一次光标报告的时刻（排障：只到 up 时看页面还收不收得到光标报告）。 */
let lastCursorAt = 0
shell?.onCursor?.((p) => {
  cursorN++
  lastCursorAt = Date.now()
  const at = p ? { x: p.x, y: p.y } : { x: -1, y: -1 }
  const layoutNow = core.layout()
  const inside = core.cursor(at.x, at.y)
  // 排障（2026-11-21）：命中状态一变就写一行进 shell.log；"点不动"时先看这里，
  // 到底是页面没算到指针，还是算到了但租约没生效。
  // 补上 box 和"是身体还是界面"（P0 排查）：窗口铺满屏幕，一次误命中就是整机被吞，
  // 所以日志必须能回答"这一下凭什么算命中"。
  if (inside !== lastInside) {
    lastInside = inside
    const b = layoutNow?.box
    const box = b ? `${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.w)}x${Math.round(b.h)}` : '?'
    const why = inside ? (core.hit(at.x, at.y) ? 'body' : 'ui') : '-'
    const where = p ? `${Math.round(p.x)},${Math.round(p.y)}` : 'null'
    shell?.probe?.(`hit ${inside ? 'in' : 'out'} ${why} box=${box} @${where}`)
  }
  // 悬停按钮：在她身上、或者靠近她/已经在按钮上时才冒出来
  ui.setHover(layoutNow, at.x, at.y, core.hit(at.x, at.y))
  if (cursorN % 50 === 0) report('window-cursor', { n: cursorN, inside })
})

shell?.onShown?.((shown) => {
  core.setVisible(shown)
  // 收起时 rAF 停掉、气泡也不再往前念：告诉宿主"这会儿不算她还在说话"，
  // 否则它攒着的消息会一直等到超时（见 index.js 的 outbox）
  report('window-shown', { shown })
})

/* ---------------- 键盘：只有输入框开着的时候窗口才可聚焦 ---------------- */

addEventListener('focus', () => {
  report('window-focus', { on: true, chat: ui.chatOpen() })
  // 窗口刚被激活时输入框可能丢了焦点，补一次
  if (ui.chatOpen()) document.getElementById('chatInput')?.focus()
})
// 注意：不要用页面的 blur 来关输入框。窗口没真正拿到系统焦点时，Chromium 也会先给一次
// focus 再收回去，输入框会"一闪就没了"。真正的失焦由主进程的 win.on('blur') 通知。
shell?.onShellBlur?.(() => {
  report('window-blur', { chat: ui.chatOpen() })
  if (ui.chatOpen()) ui.closeChat()
})
// control.txt 里写 chat：不用鼠标也能把输入框叫出来（排障/仪式感）
shell?.onOpenChat?.(() => ui.openChat(core.layout()))

/* ---------------- 指针 ---------------- */

let uiConsumed = false
/* 2026-12-09（他报的）：不正常时「拎不起来 + 旁边两个小按钮失效 + 右键鱼鱼变成戳」。
   这三件同源——按下去的时候，页面既没命中身体、也没命中界面：
     · 点命不中身体 → 身体不认这一下 → 拎不起来；
     · 连右键都不进 openMenu 那条（它要求 core.hit）→ 落到 core.pointer('down') 变成戳；
     · 悬停按钮 / 菜单都在 ui 那边，同样命不中。
   窗口铺满屏幕，正常情况下点空处根本到不了页面（租约不在），所以能收到这种 down
   就说明"以为在她身上、其实什么都命不中"。根因还没坐实（不是置顶：他说坏的时候鱼还看得见、
   全屏游戏也盖不住），先留现场；连着三次就重载页面自愈（约 1 秒，比挂着坏状态强）。 */
const missAt = []
function noteMiss(x, y) {
  const now = Date.now()
  missAt.push(now)
  while (missAt.length && now - missAt[0] > 6000) missAt.shift()
  const b = core.layout()?.box
  const boxText = b ? `${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.w)}x${Math.round(b.h)}` : '?'
  shell?.probe?.(`miss @${Math.round(x)},${Math.round(y)} box=${boxText}`)
  report('window-miss', {
    n: missAt.length,
    x: Math.round(x), y: Math.round(y),
    box: b ? [Math.round(b.x), Math.round(b.y), Math.round(b.w), Math.round(b.h)] : null,
    dpr: devicePixelRatio, size: [innerWidth, innerHeight],
  })
  if (missAt.length >= 3) {
    // 坏状态里界面几何是最值钱的一条：她到底在哪、按钮/菜单/输入框是不是还在 DOM 里占着大小
    try {
      const els = ['bubble', 'hover', 'menu', 'chat', 'chatInput'].map((id) => {
        const n = document.getElementById(id)
        if (!n) return [id, null]
        const b = n.getBoundingClientRect()
        const s = getComputedStyle(n)
        return [id, s.display, s.opacity, Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]
      })
      report('window-miss-state', { els, menuOpen: ui.menuOpen(), chatOpen: ui.chatOpen(), size: [innerWidth, innerHeight] })
    } catch (err) { report('window-miss-state-error', { error: String(err) }) }
    shell?.probe?.('miss x3 → reload')
    report('window-miss-reload', {})
    setTimeout(() => location.reload(), 50)
  }
}
/* 2026-11-21 第二次"点不动"：真机日志里抓到 5 次「页面收到 pointerup、一次 down 都没有」
   （服务端计数 down 4 / up 8，刷新页面后 8 次点击全中）。系统把按下的那一半丢了，
   松开的一半照样送到页面——所以这里记住这一轮到底有没有真的按下。

   2026-12-10 17:21 他报「这几个小时都是拎不起来的状态」。翻 `window/shell.log`：
   03:54:18 之后 14 小时，页面一条 `pointerdown` 都没有、`pointerup` 却一直有——
   所以戳/摸还能用（走下面「只到 up」的兜底），拎、悬停按钮、右键菜单全废。
   现场量到：窗口对 WM_MOUSEACTIVATE 回 4（MA_NOACTIVATEANDEAT，系统会丢掉这次按下），
   把窗口弄到前台再点，`pointerdown b0 bs1` 就正常到；但重载页面之后，同一个后台状态下
   按下又正常了——确切触发条件还没坐实，别把它写成事实（见 `他报的问题.md` 12-10 17:21）。
   能确定的只有：坏状态里页面只收 up，重载页面能恢复（和 12-09 的 miss 自愈同一条路）。
   修法两层：
     · 只到 up：按松开的 button/坐标补一次完整按下（戳、气泡、悬停按钮、右键菜单都能走）；
       按着拖：move 仍带按键位（WM_MOUSEMOVE 的 MK_LBUTTON），第一个带按键位的 move 补按下，
       后面就是拖拽、松手照常落地。
     · 连续 8 次「只到 up」（中间没有一次真按下）就排队重载页面自愈——那说明按下这条线整段断了；
       但要等他 15 秒不碰鱼才真的重载（12-12 他说「一直戳之后会突然重启」，就是旧版 4 次立刻重载）。
   真的 pointerdown 到了，这两条都不掺和。 */
let downSeen = false
/* 只到 up 的连击计数：这类点击以前只补出一个戳。连着 4 次说明「按下」整条线断了，重载自愈；
   只在真按下到达时清零（`press()` 里），不按时间窗，坏状态里点得慢也照样能触发。 */
const upOnlyAt = []
/** 最后一次指针事件（含 move）：自愈只在他不碰鱼的时候重载，免得正在戳的时候窗口突然闪一下。 */
let lastPtrAt = 0
let healTimer = 0
function noteUpOnly(x, y, button) {
  upOnlyAt.push(Date.now())
  if (upOnlyAt.length > 8) upOnlyAt.shift()
  /* 2026-12-10 排了几轮，窗口那一层全排除了：新窗（普通/ toolbar / 全屏 / 每 500ms 重放 setIgnoreMouseEvents(false)）
     在非前台都收得到 pointerdown；`hookWindowMessage` 从没收到 WM_MOUSEACTIVATE（系统对不可激活窗口不发这条，
     之前量的「回 4」是手动 SendMessage 问出来的假现场）；按下后中途变穿透再松开，up 也照样到（Windows 隐式捕获）。
     所以坏状态在页面/渲染进程这边。这条快照就是下次复现时最值钱的那一屏：指针下面到底是什么、
     stage 还在不在、页面自己觉得有没有焦点/可见。 */
  let under = '?'
  try {
    const node = document.elementFromPoint(x, y)
    under = node ? `${node.tagName}${node.id ? '#' + node.id : ''}` : 'none'
  } catch {}
  report('window-up-only', {
    n: upOnlyAt.length, x: Math.round(x), y: Math.round(y), button,
    under,
    stageOk: !!document.getElementById('stage')?.isConnected,
    focus: document.hasFocus(),
    vis: document.visibilityState,
    atCursor: lastCursorAt ? Date.now() - lastCursorAt : null,
  })
  if (upOnlyAt.length >= 8) scheduleHeal()
}
/* 2026-12-12 03:27 他报「窗口现在在我一直戳之后会突然重启」——那就是这条自愈在连戳时立刻
   `location.reload()`。重载确实能恢复，但在他手里闪一下就等于「窗口自己重启」。改成两步：
   只到 up 连到 8 次才排队，并且等他 15 秒不碰鱼才重载；中间只要来了一次真按下，排队作废。
   「按下」这条线为什么断还没坐实，下次现场用 9223 连进去看（交接正文 下一步 12）。 */
function scheduleHeal() {
  if (healTimer) return
  shell?.probe?.('up-only x8 → 排队自愈，等他松手 15 秒')
  healTimer = setInterval(() => {
    if (upOnlyAt.length < 8) { clearInterval(healTimer); healTimer = 0; return }   // 真按下回来了
    if (Date.now() - lastPtrAt < 15000) return                                     // 他还在碰鱼
    clearInterval(healTimer); healTimer = 0
    shell?.probe?.('up-only 自愈 → reload')
    report('window-up-only-reload', {})
    location.reload()
  }, 5000)
}
/** 按键位 → DOM button（1=左 2=右 4=中）。 */
const buttonOf = (buttons) => (buttons & 2 ? 2 : buttons & 1 ? 0 : 1)
/** 真实 down 和补出来的 down 走同一条路，免得两套逻辑漂移。 */
function press(x, y, button, pointerId, how = '', capture = false) {
  if (!how) upOnlyAt.length = 0   // 真的按下到了，计数清零
  downSeen = true
  // 浏览器要求一次用户手势才能出声：第一次点她就解锁 WebAudio
  core.unlockSound()
  const hitBody = core.hit(x, y)
  const hitUi = ui.hit(x, y)
  shell?.probe?.(`down b${button} @${Math.round(x)},${Math.round(y)} body=${hitBody ? 1 : 0} ui=${hitUi ? 1 : 0}${how ? ' ' + how : ''}`)
  // 补出来的 down 只在命中她/界面时才会被调用，不算"以为在、其实不在"，不记 miss
  if (!hitBody && !hitUi) noteMiss(x, y)
  uiConsumed = ui.pointerDown(x, y, button)
  if (uiConsumed) return
  if (button === 2 && core.hit(x, y)) { ui.openMenu(x, y); return }
  core.pointer('down', x, y)
  if (capture) { try { stage.setPointerCapture(pointerId) } catch {} }
}
/** 补点击时按钮的 DOM click 不会自己来（没有真 mousedown），替它点一下。 */
function clickUnder(x, y) {
  const node = document.elementFromPoint(x, y)
  const btn = node && node.closest ? node.closest('button') : null
  if (btn) { try { btn.click() } catch {} }
}
stage.addEventListener('pointerdown', (e) => {
  lastPtrAt = Date.now()
  press(e.clientX, e.clientY, e.button, e.pointerId, '', true)
})
stage.addEventListener('pointermove', (e) => {
  lastPtrAt = Date.now()
  if (uiConsumed) return
  if (!downSeen && e.buttons) {
    const x = e.clientX, y = e.clientY
    if (core.hit(x, y) || ui.hit(x, y)) {
      press(x, y, buttonOf(e.buttons), e.pointerId, 'moved', true)
      if (uiConsumed) return
    }
  }
  core.pointer('move', e.clientX, e.clientY)
})
stage.addEventListener('pointerup', (e) => {
  lastPtrAt = Date.now()
  const x = e.clientX, y = e.clientY
  if (uiConsumed) { uiConsumed = false; downSeen = false; return }
  // 只到了 up、没到 down：把这一下补成完整点击，她照样会被戳到；在界面上就替 DOM 补 click
  if (!downSeen && (core.hit(x, y) || ui.hit(x, y))) {
    noteUpOnly(x, y, e.button)
    press(x, y, e.button, e.pointerId, 'up-only')
    if (uiConsumed) { uiConsumed = false; clickUnder(x, y); downSeen = false; return }
  }
  downSeen = false
  core.pointer('up', x, y)
  try { stage.releasePointerCapture(e.pointerId) } catch {}
})
stage.addEventListener('pointercancel', (e) => {
  lastPtrAt = Date.now()
  uiConsumed = false
  downSeen = false
  core.pointer('cancel', e.clientX, e.clientY)
})
stage.addEventListener('pointerleave', () => { downSeen = false; core.pointer('leave', 0, 0) })
addEventListener('contextmenu', (e) => e.preventDefault())

/* 排障（2026-11-21 第二次"点不动"）：日志里只有 up、没有 down 时，要分清
   是系统根本没把 down 递进窗口，还是页面里被别的元素吃了。捕获阶段记每一层，
   把最后 8 条随 /pets/report 送出去（diag 的 stages['window-ptr']）；
   按下/松开这两条同时写进 shell.log，隔很久再回看也能和外面的探针对齐。 */
const ptrLog = []
for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
  addEventListener(type, (e) => {
    const t = e.target
    const name = t?.id ? `#${t.id}` : (t?.className ? `.${t.className}` : t?.tagName ?? '?')
    const over = document.elementFromPoint(e.clientX, e.clientY)
    const line = `${type} b${e.button} bs${e.buttons} @${Math.round(e.clientX)},${Math.round(e.clientY)} on ${name} over #${over?.id || over?.tagName || '?'}`
    ptrLog.push(line)
    if (ptrLog.length > 8) ptrLog.shift()
    report('window-ptr', { last: ptrLog.slice(), focus: document.hasFocus() })
    if (type === 'pointerdown' || type === 'pointerup') shell?.probe?.(`ptr ${line}`)
  }, true)
}

/* ---------------- 每帧：界面跟着身体走 ---------------- */

let lastCursor = null
const loop = () => {
  const now = performance.now()
  const layout = core.layout()
  ui.tick(now, layout)
  const cursor = layout?.cursor || ''
  if (cursor !== lastCursor) {
    lastCursor = cursor
    try { stage.style.cursor = cursor } catch {}
  }
  requestAnimationFrame(loop)
}
requestAnimationFrame(loop)

addEventListener('beforeunload', () => core.dispose())
