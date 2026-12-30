/**
 * 桌宠窗口的界面层：气泡、悬停按钮、右键菜单、聊天输入框。
 *
 * 形状与行为照 Coopanion 的 web/pet-app.js + web/pet.css 抄（它也是页面内画菜单，
 * 不是系统菜单），只保留我们能兑现的几项：聊天、漫步、收起、退出。
 *
 * 这一层只做 DOM 和状态，不碰身体，也不碰鼠标租约——外部通过 hit() 问"指针在不在这些
 * 界面元素上"，据此把"接管鼠标"的范围从她身上扩展到菜单/按钮/输入框。
 *
 * 气泡怎么说话（切段、打字、停顿）在 `speech.js` 里，那是纯逻辑，smoke 能直接测；
 * 这里只负责把 `speech.view()` 画出来。
 */

import { createSpeech } from './speech.js'

const ICONS = {
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 5h16v11H8l-4 3z"/></svg>',
  walk: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="13" cy="4.5" r="1.8"/><path d="M11 9l3 2 1 5M11 9l-2 4-2 6M14 11l3 3M9 13l-3 2"/></svg>',
  hide: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><path d="M4 20L20 4"/></svg>',
  panel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 7h14M5 12h14M5 17h14"/><circle cx="9" cy="7" r="1.6" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="8" cy="17" r="1.6" fill="currentColor" stroke="none"/></svg>',
}

/** 鼠标停在哪些元素上也算"在她这儿"——这些区域都要接管鼠标，否则点不到。 */
const REGIONS = ['bubble', 'hover', 'menu', 'chat']

export function createUi({ onAction, onChat, onFocus, onTyped, petName = '主agent' }) {
  const el = (id) => document.getElementById(id)
  const bubbleEl = el('bubble')
  const thinkEl = el('think')
  const hoverEl = el('hover')
  const menuEl = el('menu')
  const chatEl = el('chat')
  const inputEl = el('chatInput')
  const sendEl = el('chatSend')

  /** 气泡的说话机：切段、打字、停顿都在 speech.js 里（这里只画）。 */
  const talk = createSpeech({ onChar: (ch, i) => { for (const fn of charHooks) { try { fn(ch, i) } catch { /* 声音不影响气泡 */ } } } })
  /** 思维链（小字，只在上面显示，不进台词、不参与节拍） */
  const think = { text: '', at: 0 }
  const idleHooks = []
  let idleNotified = true
  const progHooks = []      // 念到第几个字（每 250ms 一次，宿主拿它算"被打断在哪儿"）
  const charHooks = []      // 每念出一个字（2026-12-10：说话声用它，一个字一声 babble）
  let progAt = 0
  let menuAt = null

  /* ---------------- 气泡 ---------------- */

  /** 宿主推来的正文（同一条发言的累积全文；空行分段由 speech 负责）。 */
  function bubble(text) {
    talk.push(text)
  }

  /**
   * 宿主说"新的一条发言开始了"（{t:'say',reset:true}）。
   *
   * 这里**不清空**气泡：上一句常常还没念完，清空就是"话说到一半消失"。
   * speech 会把它念到当前这一段结束，再换上新的一条。
   */
  function bubbleReset() {
    talk.begin()
  }

  /** 气泡现在念到第几个字（节拍用它对齐台词）。 */
  function progress() { return talk.progress() }
  /** 这一轮的话念完了吗（收尾动作等它）。 */
  function speechIdle() { return talk.idle() }
  /** 念完时通知一次（窗口/预览页可以接）。 */
  function onSpeechIdle(fn) { if (typeof fn === 'function') idleHooks.push(fn) }
  /** 念到第几个字：说话期间每 250ms 回调 (shown, total)。 */
  function onSpeechProgress(fn) { if (typeof fn === 'function') progHooks.push(fn) }
  /** 每念出一个字：`(ch, 全文下标)`。 */
  function onChar(fn) { if (typeof fn === 'function') charHooks.push(fn) }

  function thinkShow(text) {
    think.text = String(text ?? '')
    think.at = performance.now()
    if (thinkEl) thinkEl.style.opacity = think.text ? '1' : '0'
  }
  function thinkReset() {
    think.text = ''
    if (thinkEl) { thinkEl.textContent = ''; thinkEl.style.opacity = '0' }
  }

  function paintBubble(now, layout) {
    const text = talk.view()
    if (!text) { bubbleEl.style.opacity = '0'; return }
    bubbleEl.textContent = text
    bubbleEl.style.opacity = talk.faded(now) ? '0' : '1'
    if (layout?.box) {
      // 贴边时把气泡往里推，否则会被屏幕边缘挤窄
      const half = (bubbleEl.offsetWidth || 0) / 2
      const min = half + 8
      const max = Math.max(min, innerWidth - half - 8)
      bubbleEl.style.left = `${Math.round(Math.min(Math.max(min, layout.box.x + layout.box.w / 2), max))}px`
      bubbleEl.style.top = `${Math.max(2, Math.round(layout.box.y - 12))}px`
    }
  }

  /** 思维小字：贴在台词气泡上面；话说完一会儿自己淡掉。 */
  function paintThink(now, layout) {
    if (!thinkEl) return
    if (!think.text) { thinkEl.style.opacity = '0'; return }
    thinkEl.textContent = think.text
    const faded = now - think.at > 12000
    thinkEl.style.opacity = faded ? '0' : '1'
    if (layout?.box && !faded) {
      const half = (thinkEl.offsetWidth || 0) / 2
      const min = half + 8
      const max = Math.max(min, innerWidth - half - 8)
      thinkEl.style.left = `${Math.round(Math.min(Math.max(min, layout.box.x + layout.box.w / 2), max))}px`
      const bubbleH = bubbleEl.textContent ? (bubbleEl.offsetHeight || 0) + 6 : 0
      thinkEl.style.top = `${Math.max(2, Math.round(layout.box.y - 12 - bubbleH))}px`
    }
  }

  /* ---------------- 悬停按钮 ---------------- */

  let hoverButtons = []
  function buildHover() {
    hoverEl.innerHTML = ''
    hoverButtons = [
      { id: 'chat', icon: ICONS.chat, title: '跟她说话' },
      { id: 'roam', icon: ICONS.walk, title: '换个漫步方式' },
    ].map((b) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.title = b.title
      button.dataset.action = b.id
      button.innerHTML = b.icon
      button.addEventListener('click', () => { onAction(b.id) })
      hoverEl.appendChild(button)
      return button
    })
  }
  buildHover()

  /**
   * 把她旁边的按钮摆到她右侧、竖着两枚。
   *
   * 显示条件不能只看"指针在她身上"：按钮在身体外面，指针一离开她的命中圈按钮就没了，
   * 根本没机会点。所以只要指针在她身体附近、或者已经在按钮上，就保持显示。
   */
  function setHover(layout, px = -1, py = -1, overBody = false) {
    if (!layout?.box || menuAt || chatEl.classList.contains('open')) {
      hoverEl.classList.remove('show')
      return
    }
    const box = layout.box
    const pad = 14
    const near = px >= box.x - pad && px <= box.x + box.w + pad && py >= box.y - pad && py <= box.y + box.h + pad
    const onButtons = hoverEl.classList.contains('show') && inRect(hoverEl, px, py)
    if (!overBody && !near && !onButtons) {
      hoverEl.classList.remove('show')
      return
    }
    const width = 32
    const height = 32 * 2 + 6 // 两枚按钮 + 间距
    // 贴着身体右侧（略微压住她的边缘），竖直方向以身体中线为准
    const left = Math.min(Math.max(4, Math.round(box.x + box.w - 6)), Math.max(4, innerWidth - width - 4))
    const top = Math.min(Math.max(4, Math.round(box.y + box.h * 0.45 - height / 2)), Math.max(4, innerHeight - height - 4))
    hoverEl.style.left = `${left}px`
    hoverEl.style.top = `${top}px`
    hoverEl.classList.add('show')
  }

  /* ---------------- 右键菜单 ---------------- */

  function closeMenu() {
    menuEl.classList.remove('open')
    menuAt = null
  }
  function menuOpen() { return !!menuAt }

  function openMenu(x, y, name = petName) {
    menuEl.innerHTML = ''
    const head = document.createElement('div')
    head.className = 'head'
    head.innerHTML = `<span class="name">${name}</span>`
    const quit = document.createElement('button')
    quit.type = 'button'
    quit.className = 'quit'
    quit.textContent = '退出'
    quit.addEventListener('click', () => { closeMenu(); onAction('quit') })
    head.appendChild(quit)
    menuEl.appendChild(head)

    const grid = document.createElement('div')
    grid.className = 'grid'
    for (const item of [
      { id: 'chat', label: '说话', icon: ICONS.chat },
      { id: 'roam', label: '漫步', icon: ICONS.walk },
      { id: 'panel', label: '面板', icon: ICONS.panel },
      { id: 'hide', label: '收起', icon: ICONS.hide },
    ]) {
      const tile = document.createElement('button')
      tile.type = 'button'
      tile.className = 'tile'
      tile.dataset.action = item.id
      tile.innerHTML = `${item.icon}<span>${item.label}</span>`
      tile.addEventListener('click', () => {
        const action = item.id
        closeMenu()
        onAction(action)
      })
      grid.appendChild(tile)
    }
    menuEl.appendChild(grid)

    // 先显示再量尺寸，避免贴边时算错
    menuEl.classList.add('open')
    const rect = menuEl.getBoundingClientRect()
    const left = Math.min(Math.max(4, x), Math.max(4, innerWidth - rect.width - 4))
    const top = Math.min(Math.max(4, y), Math.max(4, innerHeight - rect.height - 4))
    menuEl.style.left = `${left}px`
    menuEl.style.top = `${top}px`
    menuAt = { x, y }
    hoverEl.classList.remove('show')
  }

  /* ---------------- 聊天输入框 ---------------- */

  function openChat(layout) {
    closeMenu()
    chatEl.classList.add('open')
    hoverEl.classList.remove('show')
    if (layout?.box) {
      // 贴边时把输入框往里推，别让屏幕边缘切掉一截
      const half = (chatEl.offsetWidth || 0) / 2
      const min = half + 8
      const max = Math.max(min, innerWidth - half - 8)
      chatEl.style.left = `${Math.round(Math.min(Math.max(min, layout.box.x + layout.box.w / 2), max))}px`
      chatEl.style.top = `${Math.round(Math.max(8, layout.box.y - 48))}px`
    }
    inputEl.value = ''
    // 先让窗口变成可聚焦（否则键盘事件永远进不来），再把焦点给输入框
    onFocus?.(true)
    inputEl.focus()
  }
  function closeChat() {
    chatEl.classList.remove('open')
    inputEl.blur()
    onFocus?.(false)
  }
  function chatOpen() { return chatEl.classList.contains('open') }

  async function submitChat() {
    const text = inputEl.value.trim()
    if (!text) return
    sendEl.disabled = true
    try {
      const res = await fetch('/pets/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        bubble(`发送失败（${res.status}）${detail ? '：' + detail.slice(0, 80) : ''}`)
      } else {
        closeChat()
      }
    } catch (err) {
      bubble(`发送失败：${err}`)
    } finally {
      sendEl.disabled = false
    }
  }
  sendEl.addEventListener('click', submitChat)
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitChat() }
    else if (e.key === 'Escape') { e.preventDefault(); closeChat() }
  })
  // 排障：确认真收到键盘（输入框打不进字时，先看这条有没有）
  let typed = 0
  inputEl.addEventListener('input', () => { typed++; if (typed <= 5) onTyped?.(typed, inputEl.value.length) })

  /* ---------------- 命中与事件 ---------------- */

  /** 指针是否落在某块界面元素上（这些区域要一起接管鼠标）。 */
  function hit(x, y) {
    for (const id of REGIONS) {
      const node = el(id)
      if (!node) continue
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.opacity === '0') continue
      const r = node.getBoundingClientRect()
      if (r.width && r.height && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true
    }
    return false
  }

  /** 先给界面一次处理机会；返回 true 表示这次按下被界面吃掉了，不要再喂给身体。 */
  function pointerDown(x, y, button) {
    if (hit(x, y)) {
      // 点在菜单/输入框/按钮上：交给 DOM 自己处理
      if (menuAt && !inRect(menuEl, x, y)) closeMenu()
      // 点气泡 = 想说话（气泡本身 pointer-events: none，收不到 click，所以在这里接）
      if (button === 0 && !chatOpen() && inRect(bubbleEl, x, y)) onAction('chat')
      return true
    }
    if (menuAt) closeMenu()
    return false
  }

  function inRect(node, x, y) {
    const r = node.getBoundingClientRect()
    return r.width > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
  }

  /** 每帧：推进说话机（speech.js 负责打字/停顿/换段）+ 摆位置。 */
  function tick(now, layout) {
    talk.step(now)
    if (!talk.idle()) idleNotified = false
    if (talk.idle() && !idleNotified) {
      idleNotified = true
      for (const fn of idleHooks) { try { fn() } catch {} }
    }
    // 念到哪儿了：每 250ms 报一次（宿主用它算"上一句在哪里被打断"）
    if (!talk.idle() && now - progAt > 250) {
      progAt = now
      const at = talk.progress(), total = talk.textLength()
      for (const fn of progHooks) { try { fn(at, total) } catch {} }
    }
    paintBubble(now, layout)
    paintThink(now, layout)
  }

  /** 说话节奏可由配置覆盖（speechCps / sentencePauseMs / clausePauseMs）。 */
  function configure(opts = {}) {
    talk.configure(opts)
  }

  return {
    bubble,
    bubbleReset,
    think: thinkShow,
    thinkReset,
    progress,
    speechIdle,
    onSpeechIdle,
    onSpeechProgress,
    onChar,
    configure,
    setHover,
    openMenu,
    closeMenu,
    menuOpen,
    openChat,
    closeChat,
    chatOpen,
    hit,
    pointerDown,
    tick,
  }
}
