/**
 * 桌宠窗口的预加载脚本：只给页面这几个能力。
 * 页面是 DSH 本地服务托管的外部内容，所以用 contextBridge 明确暴露，不开 nodeIntegration。
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('petShell', {
  /** true = 让窗口接管鼠标；false = 整窗穿透。页面每条光标报告都会重新调用一次（租约续期）。 */
  lease: (on) => ipcRenderer.send('pet:lease', !!on),
  /** 主进程每 15ms 推来一次窗口内光标坐标；指针不在窗口范围内时是 null。 */
  onCursor: (cb) => { ipcRenderer.on('pet:cursor', (_event, point) => cb(point)) },
  /** 窗口被显示/收起时通知一次（true = 显示了）。 */
  onShown: (cb) => { ipcRenderer.on('pet:shown', (_event, shown) => cb(!!shown)) },
  /** 让窗口临时能接键盘（输入框打开时真；关掉就还回去，平时不抢 DSH 的焦点）。 */
  focus: (on) => ipcRenderer.send('pet:focus', !!on),
  /** 外部命令（control.txt 的 chat）要求打开输入框。 */
  onOpenChat: (cb) => { ipcRenderer.on('pet:openchat', () => cb()) },
  /** 窗口真的失去系统焦点（用户点了别处）——这时该收起输入框、把可聚焦还回去。 */
  onShellBlur: (cb) => { ipcRenderer.on('pet:shellblur', () => cb()) },
  /** 挪窗口（留给以后的全屏舞台/拖动用，目前没有调用）。 */
  move: (x, y) => ipcRenderer.send('pet:move', { x, y }),
  /** 收起窗口（等同于托盘的"收起"：销毁，托盘可再建）。 */
  hideWindow: () => ipcRenderer.send('pet:hide'),
  bounds: () => ipcRenderer.invoke('pet:bounds'),
  /** 用默认浏览器打开面板页（端口由页面按 location.origin 拼，不写死）。 */
  openPanel: (url) => ipcRenderer.send('pet:openpanel', String(url)),
  /** 排障：把页面侧看到的命中状态写进主进程的 shell.log（点不动那种问题要靠它抓现场）。 */
  probe: (text) => ipcRenderer.send('pet:probe', String(text)),
  quit: () => ipcRenderer.send('pet:quit'),
})
