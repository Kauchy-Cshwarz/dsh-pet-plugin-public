/**
 * 桌宠窗口的 Electron 主进程。
 *
 * 两种"有/没有她"：
 *   · 托盘「收起」= 销毁窗口，进程和托盘还在（重启轻）；
 *   · 托盘「显示」= 窗口没了就新建一个，有就抬到最前；
 *   · 托盘「退出」= 整个窗口进程退出（DSH 插件还在，下次启用/重载才再起来）。
 *
 * 没有"隐藏但还活着"的中间态——那条路在 Windows 上会出现"看得见、小手也有、就是点不动"，
 * 追它的成本远高于每次重建一秒。
 *
 * 鼠标穿透的机制（和 Coopanion 的 host/mouse-lease.cjs 一致）：
 *   窗口默认整窗穿透；主进程每 15ms 自己问一次光标位置推给页面；页面判断指针是否在她身上，
 *   命中就"租"鼠标，租约 1.5 秒过期、每条报告续租。页面卡死/崩了/指针飞走，鼠标 1.5 秒内回到桌面。
 *   Windows 上不能用 forward：那是全局低层鼠标钩子，会拖慢窗口进程。
 */

const { app, BrowserWindow, ipcMain, screen, Tray, Menu, shell, powerMonitor } = require('electron')
const path = require('node:path')
const fs = require('node:fs')

const URL_TO_LOAD = process.env.DSH_PET_URL
const WIDTH = Number(process.env.DSH_PET_W || 260)
const HEIGHT = Number(process.env.DSH_PET_H || 300)
const FULLSCREEN = process.env.DSH_PET_FULLSCREEN === '1'
const POS_X = process.env.DSH_PET_X === undefined || process.env.DSH_PET_X === '' ? null : Number(process.env.DSH_PET_X)
const POS_Y = process.env.DSH_PET_Y === undefined || process.env.DSH_PET_Y === '' ? null : Number(process.env.DSH_PET_Y)

/** 光标轮询间隔：Windows 上这是页面唯一的指针来源。 */
const CURSOR_MS = process.platform === 'win32' ? 15 : 100
/** 启动后多久之内一律不接管鼠标（观察期），避免一上来就把屏幕"咬住"。 */
const ARM_DELAY_MS = 3000
/** Windows 上必须关 forward（见文件头）。 */
const FORWARD_MOVES = process.platform !== 'win32'
/** 置顶重放的节奏：只在"用户正在用电脑"时抬（系统空闲 < 60 秒），关屏/离开时一次都不调。 */
const RAISE_EVERY_MS = 10000
const RAISE_IDLE_S = 60

const LOG = path.join(__dirname, 'shell.log')
function log(...parts) {
  try { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${parts.join(' ')}\n`) } catch { /* 日志写不了也不影响 */ }
}
try { fs.writeFileSync(LOG, '') } catch {}

/**
 * 鼠标租约：页面说"我要鼠标"，但只租 0.3 秒，靠每条光标报告续期。
 * 每 0.5 秒重放一次判定——窗口重新映射后系统可能记住旧形状。
 *
 * ⚠️ 2026-11-21（P0，参照 `桌宠鼠标接管问题_需求与依据.md`）：窗口铺满整个屏幕，
 * "接管"的代价是整块桌面的点击都归它，所以租约必须短：页面一停报告，0.3 秒内就还回去。
 * 原来 1.5 秒 + 2 秒重放，页面卡一下就是好几秒的"整机点不动"。
 */
function createMouseLease({ getWindow, leaseMs = 300, reassertMs = 500, armDelayMs = 0 }) {
  const armedAt = Date.now() + armDelayMs
  let wanted = false, askedAt = 0
  let held = null, appliedAt = 0, heldAt = 0
  /** 托盘「暂停接管鼠标」：强制永远穿透，点她也没反应，但桌面保证能用。 */
  let paused = false
  const apply = () => {
    const win = getWindow()
    if (!win || win.isDestroyed()) return
    const now = Date.now()
    const armed = now >= armedAt
    const hold = !paused && armed && wanted && now - askedAt < leaseMs && win.isVisible()
    if (hold === held && now - appliedAt < reassertMs) return
    held = hold
    appliedAt = now
    win.setIgnoreMouseEvents(!hold, { forward: FORWARD_MOVES })
    // 记时长：验收标准是"30 分钟里累计接管 < 5 秒、单段 < 0.5 秒"，这行就是量它的。
    const tail = armed ? '' : '(arming)'
    if (hold) {
      heldAt = now
      log('mouse', 'held', tail)
    } else {
      log('mouse', 'through', heldAt ? `after ${now - heldAt}ms` : '', tail)
      heldAt = 0
    }
  }
  return {
    ask(on) { wanted = !!on; askedAt = Date.now(); apply() },
    tick: apply,
    release() { wanted = false; apply() },
    forget() { held = null },
    pause(on) { paused = !!on; askedAt = Date.now(); apply(); log('mouse', paused ? 'paused' : 'resumed') },
  }
}

let win = null
const mouse = createMouseLease({ getWindow: () => win, armDelayMs: ARM_DELAY_MS })

/**
 * 键盘焦点。
 *
 * 窗口平时是 focusable: false —— 这样点她、拎她都不会把 DSH 的键盘焦点抢走。
 * 但无焦点窗口收不到键盘事件，所以输入框永远打不进字。折中：
 *   · 打开聊天输入框 → setFocusable(true) + focus()，这时能打字；
 *   · 关掉输入框 / 窗口失焦 → 还原 focusable(false)，焦点还给原来的窗口。
 */
let focusable = false
function setFocusable(on) {
  if (!win || win.isDestroyed()) return
  if (focusable === on) { if (on) { try { win.focus(); win.webContents.focus() } catch {} } return }
  focusable = on
  log('focusable', String(on))
  try {
    if (on) {
      win.setFocusable(true)
      // Windows 的前台锁：不是前台进程时 focus() 只会闪任务栏。steal 是 Electron 给的绕法
      try { app.focus({ steal: true }) } catch {}
      win.focus()
      win.webContents.focus()
    } else {
      win.blur()               // 先把激活让出去（回到之前的窗口）
      win.setFocusable(false)
    }
  } catch (err) { log('focusable-failed', String(err)) }
}

/** 摆在哪、多大：全屏舞台铺满工作区，小窗模式按配置坐标。 */
function placeAt() {
  const area = screen.getPrimaryDisplay().workArea
  if (FULLSCREEN) return { x: area.x, y: area.y, width: area.width, height: area.height }
  const margin = 8
  return {
    x: POS_X ?? (area.x + area.width - WIDTH - margin),
    y: POS_Y ?? (area.y + area.height - HEIGHT),
    width: WIDTH,
    height: HEIGHT,
  }
}

/** 新建窗口并接线；已经有一个就把它抬到最前。 */
function showPet() {
  if (win && !win.isDestroyed()) {
    win.showInactive()
    win.setAlwaysOnTop(true, 'screen-saver')
    try { win.moveTop() } catch {}
    mouse.release()
    return win
  }

  const bounds = placeAt()
  win = new BrowserWindow({
    ...bounds,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    resizable: false,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    // Windows 上必须带 WS_EX_TOOLWINDOW：否则置顶窗口会被 Chromium 系浏览器（Edge/B 站）当成
    // "页面被盖住了"，它们会停止出画——表现就是点她一下，视频画面卡死、声音还在。
    ...(process.platform === 'win32' ? { type: 'toolbar' } : {}),
    show: true,          // 隐藏的窗口里页面拿到的尺寸是 0，身体会被算成 0 像素
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // 桌面宠物没有"用户手势解锁音频"的常规入口；允许直接出声，页面里第一次按下时也会再 unlock 一次
      autoplayPolicy: 'no-user-gesture-required',
    },
  })

  win.setAlwaysOnTop(true, 'screen-saver')
  win.setSkipTaskbar(true)
  win.setIgnoreMouseEvents(true, { forward: FORWARD_MOVES })
  mouse.forget()

  win.once('ready-to-show', () => {
    log('ready-to-show', JSON.stringify(win.getBounds()))
    mouse.forget()
    mouse.tick()
  })
  win.on('closed', () => {
    log('closed')
    win = null
    focusable = false
    mouse.release()
  })
  // 真的失去系统焦点（用户点到别处了）→ 告诉页面收起输入框，把可聚焦还回去
  win.on('blur', () => {
    if (!focusable) return
    log('window-blur')
    try { win.webContents.send('pet:shellblur') } catch {}
  })
  win.webContents.on('did-finish-load', () => {
    // 缩放必须保持 1：光标按 DIP 报、页面按 CSS 像素命中，一旦缩放就全错位
    win.webContents.setZoomLevel(0)
    log('did-finish-load', win.webContents.getURL())
  })
  win.webContents.on('did-fail-load', (_e, code, desc, url) => log('did-fail-load', code, desc, url))
  win.webContents.on('render-process-gone', (_e, details) => {
    // 页面进程没了，窗口就是一块会挡鼠标的透明板：立刻退出，不留祸根
    log('render-process-gone', JSON.stringify(details))
    app.quit()
  })
  win.webContents.on('before-input-event', (event, input) => {
    if ((input.control || input.meta) && (['-', '_', '=', '+', '0'].includes(input.key) || ['NumpadAdd', 'NumpadSubtract', 'Numpad0'].includes(input.code))) event.preventDefault()
  })

  win.loadURL(URL_TO_LOAD)
  log('load', URL_TO_LOAD, 'fullscreen', FULLSCREEN, 'bounds', JSON.stringify(bounds))

  // 排障用：2.5 秒后把页面自己截一张图（透明窗口用系统截屏看不见，这张能看见）
  setTimeout(() => {
    if (!win || win.isDestroyed()) return
    win.webContents.capturePage()
      .then((image) => { fs.writeFileSync(path.join(__dirname, 'capture.png'), image.toPNG()); log('capture', JSON.stringify(image.getSize())) })
      .catch((err) => log('capture-failed', String(err)))
  }, 2500)

  return win
}

/** 收起 = 销毁窗口（托盘和进程都还在）。 */
function hidePet() {
  if (!win || win.isDestroyed()) { log('hide-noop'); return }
  log('destroy')
  win.destroy()
  win = null
}

app.commandLine.appendSwitch('enable-transparent-visuals')

/* 排障端口（2026-12-10）：「拎不起来」的坏状态在页面/渲染进程侧（窗口层四条都实测排除了），
   `shell.log` 只能说明「没发生什么」，倒推不出页面当时是什么状态。开一个只绑本机的调试口，
   下次坏的时候能直接连进去看：GET http://127.0.0.1:9223/json 拿 webSocketDebuggerUrl，
   再用 CDP 的 Runtime.evaluate 读页面状态、补监听。平时不影响使用；不想留就删这两行。 */
app.commandLine.appendSwitch('remote-debugging-port', '9223')
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')

if (!URL_TO_LOAD) {
  log('没有 DSH_PET_URL，退出')
  app.quit()
}

app.whenReady().then(() => {
  /* ---------------- IPC：页面 → 主进程 ---------------- */
  ipcMain.on('pet:lease', (_event, on) => mouse.ask(on))
  /* 页面侧的命中状态（排障）：只在变化时打，别刷屏。 */
  ipcMain.on('pet:probe', (_event, text) => log('page', String(text).slice(0, 200)))
  ipcMain.on('pet:focus', (_event, on) => setFocusable(!!on))
  ipcMain.on('pet:quit', () => app.quit())
  ipcMain.on('pet:hide', () => { log('ipc hide'); hidePet() })
  ipcMain.on('pet:move', (_event, point) => {
    if (!win || win.isDestroyed() || !point) return
    const x = Number(point.x), y = Number(point.y)
    if (Number.isFinite(x) && Number.isFinite(y)) win.setPosition(Math.round(x), Math.round(y))
  })
  ipcMain.handle('pet:bounds', () => (win && !win.isDestroyed() ? win.getBounds() : null))
  /* 菜单里的「面板」：用默认浏览器打开 /pets/panel（本机地址，页面自己拼 origin）。 */
  ipcMain.on('pet:openpanel', (_event, url) => {
    const text = String(url ?? '')
    if (!/^https?:\/\//.test(text)) return
    log('ipc openpanel', text)
    shell.openExternal(text).catch((err) => log('openpanel-failed', String(err)))
  })

  /* ---------------- 光标轮询：窗口穿透时也照样知道指针在哪 ---------------- */
  let lastVisible = null
  setInterval(() => {
    if (!win || win.isDestroyed()) return
    const visible = win.isVisible()
    if (visible !== lastVisible) { lastVisible = visible; mouse.forget(); log('visible', String(visible)) }
    if (!visible) { mouse.tick(); return }
    const point = screen.getCursorScreenPoint()
    const b = win.getBounds()
    const inside = point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height
    win.webContents.send('pet:cursor', inside ? { x: point.x - b.x, y: point.y - b.y } : null)
    mouse.tick()
  }, CURSOR_MS)

  /* 置顶重放（2026-12-08 重做）：把窗口重新压到最上层。
     为什么不能只靠 `isAlwaysOnTop()`：它报的是 Electron 自己记的"我设过置顶"，不是真实 z 序。
     2026-12-08 查 `shell.log`：窗口 16:22 建好，之后两小时每 10 秒的 probe 全是 `top:true`，
     可他还是看见鱼被盖住——守卫一次都没触发，丢的是**实际层级**（别的 topmost 窗口，或者全屏应用 /
     DWM 全屏优化把这块窗口挤了下去），而标志一直是 true。
     为什么不能每 5 秒无条件抬：2026-11-21 踩过——`moveTop` = SetWindowPos(HWND_TOPMOST)，关屏以后照样把
     显示器叫醒。所以改成**只在用户有活动时**抬：系统空闲 < 60 秒才动手，关屏/离开时一次都不调。
     2026-12-08 18:1x 他定：不挂鼠标移动（原来 1 秒抬一次太勤），就「事件 + 10 秒一次」。 */
  let lastTop = null, lastRaise = 0, activeRaises = 0
  const raise = (why) => {
    if (!win || win.isDestroyed() || !win.isVisible()) return
    lastRaise = Date.now()
    try { win.setAlwaysOnTop(true, 'screen-saver'); win.moveTop() } catch {}
    // 「有活动」这条 10 秒一次，日志别刷满：一分钟只记一行
    if (why === 'active') { activeRaises += 1; if (activeRaises % 6 !== 0) return }
    log('raise', why)
  }
  const userActive = () => {
    try { return powerMonitor.getSystemIdleTime() < RAISE_IDLE_S } catch { return false }
  }
  setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible()) return
    const top = win.isAlwaysOnTop()
    if (top !== lastTop) { lastTop = top; log('top', String(top)) }
    if (!top) { raise('flag-lost'); return }
    if (!userActive()) return
    if (Date.now() - lastRaise < RAISE_EVERY_MS) return
    raise('active')
  }, RAISE_EVERY_MS)
  // 分辨率/缩放变了、从睡眠或锁屏回来，置顶最常在这几个点丢
  screen.on('display-metrics-changed', () => raise('display'))
  screen.on('display-added', () => raise('display'))
  screen.on('display-removed', () => raise('display'))
  powerMonitor.on('resume', () => raise('resume'))
  powerMonitor.on('unlock-screen', () => raise('unlock'))

  /* 排障心跳（2026-11-21）：每 10 秒记一次指针 / 窗口 / 显示器几何。
     "点不动"复现时，对照同一个文件的 `page` 行就能看出是坐标错了还是窗口状态错了。 */
  setInterval(() => {
    if (!win || win.isDestroyed()) return
    const p = screen.getCursorScreenPoint()
    const b = win.getBounds()
    const d = screen.getPrimaryDisplay()
    log('probe', JSON.stringify({
      p: [p.x, p.y],
      bounds: [b.x, b.y, b.width, b.height],
      workArea: [d.workArea.x, d.workArea.y, d.workArea.width, d.workArea.height],
      scale: d.scaleFactor,
      visible: win.isVisible(),
      top: win.isAlwaysOnTop(),
    }))
  }, 10000)

  /* ---------------- 托盘：显示 / 收起 / 退出 ---------------- */
  try {
    const tray = new Tray(path.join(__dirname, 'tray.png'))
    tray.setToolTip('主agent桌宠')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示', click: () => { log('tray show'); showPet() } },
      { label: '收起', click: () => { log('tray hide'); hidePet() } },
      { type: 'separator' },
      // 自救开关：桌宠哪天又把鼠标咬住，勾这个立刻恢复整机可用（点她没反应，但别的程序正常）
      { label: '暂停接管鼠标（点她无效）', type: 'checkbox', checked: false, click: (item) => mouse.pause(item.checked) },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]))
    tray.on('click', () => {
      if (win && !win.isDestroyed()) hidePet()
      else showPet()
    })
    log('tray ready')
  } catch (err) {
    log('tray-failed', String(err))
  }

  /* 应急/测试通道：window/control.txt 写 hide / show / quit / reload / shot …，300ms 内执行并清空。 */
  const CONTROL = path.join(__dirname, 'control.txt')
  setInterval(() => {
    let text = ''
    try { text = fs.readFileSync(CONTROL, 'utf8').trim() } catch { return }
    if (!text) return
    try { fs.writeFileSync(CONTROL, '') } catch {}
    log('control', text)
    if (text === 'hide') hidePet()
    else if (text === 'show') showPet()
    else if (text === 'quit') app.quit()
    else if (text === 'reload') {
      // 排障/开发用：改完 runtime/pet-core.js 或 kit/body.js 直接重开页面，
      // 不用重载插件（重载会连窗口一起重建，人格也得重新装）。
      if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache()
    }
    else if (/^poke\d*$/.test(text)) {
      // 排障用：在页面里合成 N 次"戳"（默认 1 次，间隔 160ms），验证报告节奏和好感档位，不动真实鼠标。
      // down/up 必须在同一个任务里发完：中间一旦有空档，真实鼠标的移动会插进来变成"拎起来再甩出去"。
      const times = Math.min(20, Math.max(1, Number(text.slice(4)) || 1))
      const target = win
      if (target && !target.isDestroyed()) {
        target.webContents.executeJavaScript(`(async () => {
          const core = globalThis.__pet
          if (!core) return 'no-core'
          const stage = document.getElementById('stage')
          const ev = (type, x, y) => new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 7, isPrimary: true, bubbles: true })
          const tilts = []
          for (let i = 0; i < ${times}; i++) {
            const b = core.layout()?.box
            if (!b) return 'no-box'
            const x = b.x + b.w / 2, y = b.y + b.h * 0.55
            stage.dispatchEvent(ev('pointerdown', x, y))
            stage.dispatchEvent(ev('pointerup', x, y))
            await new Promise((r) => setTimeout(r, 160))
            tilts.push(core.layout()?.tilt ?? 0)   // 戳完这一下身体往哪边倾（排障：戳不该让它摆）
          }
          const peak = Math.max(...tilts.map((v) => Math.abs(v)))
          return JSON.stringify({ pokes: ${times}, mode: core.layout()?.mode, face: core.layout()?.face, tiltPeak: Math.round(peak * 10) / 10, tilts })
        })()`).then((v) => log('poke', v)).catch((err) => log('poke-failed', String(err)))
      }
    }
    else if (text === 'chat') {
      // 排障/召唤用：没有窗口先建，页面就绪后让它把输入框打开
      const target = showPet()
      const fire = () => { if (target && !target.isDestroyed()) target.webContents.send('pet:openchat') }
      if (target.webContents.isLoading()) target.webContents.once('did-finish-load', () => setTimeout(fire, 600))
      else setTimeout(fire, 120)
    }
    else if (text === 'shot') {
      // 排障用：现在截一张窗口内容到 window/capture.png（透明窗口系统截屏看不见）
      const target = win
      if (target && !target.isDestroyed()) {
        target.webContents.capturePage()
          .then((image) => { fs.writeFileSync(path.join(__dirname, 'capture.png'), image.toPNG()); log('shot', JSON.stringify(image.getSize())) })
          .catch((err) => log('shot-failed', String(err)))
      }
    }
    else if (text === 'rects') {
      // 排障用：把界面元素的实际位置写进 window/rects.json（点不到东西时看这个）
      const target = win
      if (target && !target.isDestroyed()) {
        target.webContents.executeJavaScript(`JSON.stringify({ view: [innerWidth, innerHeight], chatFocus: document.hasFocus(), value: document.getElementById('chatInput')?.value ?? null, says: document.getElementById('bubble')?.textContent ?? '', els: ['bubble','hover','menu','chat','chatInput'].map((id) => { const n = document.getElementById(id); if (!n) return [id, null]; const b = n.getBoundingClientRect(); const s = getComputedStyle(n); return [id, s.display, s.opacity, Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)] }) })`)
          .then((value) => {
            const win2 = win
            const extra = win2 && !win2.isDestroyed() ? { windowFocused: win2.isFocused() } : {}
            fs.writeFileSync(path.join(__dirname, 'rects.json'), JSON.stringify({ ...JSON.parse(value), ...extra }))
            log('rects', value, JSON.stringify(extra))
          })
          .catch((err) => log('rects-failed', String(err)))
      }
    }
    else if (text === 'type') {
      // 排障用：往输入框里打两个字符（不动真实鼠标键盘）
      const target = win
      if (target && !target.isDestroyed()) {
        target.webContents.sendInputEvent({ type: 'char', keyCode: 'a' })
        target.webContents.sendInputEvent({ type: 'char', keyCode: 'b' })
      }
    }
  }, 300)

  showPet()
})

// 窗口被销毁后进程和托盘都要留着（这样「显示」还能把它建回来）
app.on('window-all-closed', () => { log('window-all-closed (keep tray)') })
