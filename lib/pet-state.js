/**
 * 她的状态：三选一 —— `shut`（自闭）/ `calm`（发呆）/ `free`（随便活动）。
 *
 * 2026-12-13 用户：原来只有「自闭 / 恢复」两个开关；现在收成一个三选一状态，
 * 写哪个就切到哪个（**自闭靠写【发呆】或【随便活动】退出**）。三个状态互斥、都持久化——
 * 她原来靠 `~/.dsh-pet/shut.json` 跨页面重载 / 插件重载活着，新状态不存盘会漂回默认。
 *
 * 文件路径沿用 `cfg.shutFile`，内容 `{ state: 'shut'|'calm'|'free' }`。
 * 旧文件 `{ on: true }` 读作自闭（2026-12-13 之前只有自闭这一个状态）；`{ on: false }`、
 * 坏内容、文件不存在都退回 `fallback`（= 配置里 `roam` 那一档，默认 free）。
 *
 * 读写放这个小文件里：宿主和冒烟各用一份。冒烟要验「旧格式读成自闭」，不该为它点起整个 host。
 */
import { readFileSync, writeFileSync } from 'node:fs'

/** 三个状态词的标准词（calm / free 同时也是漫步档 `roam` 的名字）。 */
export const PET_STATES = ['shut', 'calm', 'free']

/** 是不是三个状态之一。 */
export const isPetState = (state) => PET_STATES.includes(state)

/** 文件内容（字符串）→ 状态。 */
export function parsePetState(text, fallback = 'free') {
  let j = null
  try { j = JSON.parse(String(text ?? '')) } catch { return fallback }
  if (isPetState(j?.state)) return j.state
  if (j?.on === true) return 'shut'   // 旧格式 {on:true} = 自闭
  return fallback
}

/** 读状态文件；读不到 / 坏了都退回 `fallback`。 */
export function readPetState(file, fallback = 'free') {
  try { return parsePetState(readFileSync(file, 'utf8'), fallback) } catch { return fallback }
}

/** 写状态文件（写失败也不报，和原来 `saveShut` 一样静默）；返回真正落到盘上的状态。 */
export function writePetState(file, state) {
  const next = isPetState(state) ? state : 'free'
  try { writeFileSync(file, JSON.stringify({ state: next }), 'utf8') } catch {}
  return next
}
