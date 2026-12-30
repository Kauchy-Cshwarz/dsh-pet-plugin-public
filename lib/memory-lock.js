/**
 * 记忆库目录锁：进程内按目录串行。
 *
 * 从 `lib/memory-cards.js` 原有的 `withLock` 抽出来（2026-12-16，计划《记忆信号》§2.3），
 * 卡、信号图、任务单三处共用同一把锁：同一个记忆管理agent工作区的读改写排成一队，不同目录互不阻塞。
 *
 * 两条约定：
 *   · 键按 `resolve(key)` 归一：`dir`、`./dir`、`dir\` 指同一个目录 → 同一把锁。
 *   · **可重入（直接执行）**：同一条异步调用链里已经握着某目录的锁，再调 `withDirLock(同一目录, fn)`
 *     就直接执行 `fn`，不再排队——否则三层嵌套（如 worklist 持锁 → verifyPair 再取锁 →
 *     graph.recordSame 第三次取锁）会等自己而自锁。顶层调用与原 `withLock` 行为一致
 *     （fn 抛错原样抛给调用方并释放锁）。
 *
 * 代价（知道再用）：同一条调用链里**并行**的重入调用（锁内 `Promise.all`）不会互相排队、会并发跑；
 * 锁里要串行就按顺序 `await`，别用 `Promise.all` 并发调会读改写同一目录的函数。另外
 * `AsyncLocalStorage` 会把这层「已持锁」身份传给锁回调里创建的定时器/异步资源：在锁里
 * `setTimeout` 后再调 `withDirLock(同目录)` 也会被当重入直接执行，不会等锁释放。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { resolve } from 'node:path'

/** 全局队列：key → 队尾的 Promise（等它前面所有任务都跑完）。 */
const LOCKS = new Map()

/** 当前异步调用链已经握着的目录锁键（同一调用链里再取同键 → 直接执行）。 */
const HELD = new AsyncLocalStorage()

/**
 * 进程内按目录串行执行 `fn`。同目录的调用排队；fn 抛错会原样抛给调用方，并释放锁。
 *
 * @template T
 * @param {string} key - 目录（或任何会被 `resolve` 成同一路径的键）
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export async function withDirLock(key, fn) {
  const k = resolve(String(key ?? '.'))
  const held = HELD.getStore()

  // 可重入：这条调用链已经持有该目录锁 → 直接执行，不排队（排队会等自己；三层以上会自锁）。
  if (held?.has(k)) return await fn()

  const prev = LOCKS.get(k) ?? Promise.resolve()
  let release
  const gate = new Promise((resolveGate) => { release = resolveGate })
  const tail = prev.then(() => gate)
  LOCKS.set(k, tail)
  await prev
  try {
    const nextHeld = new Set(held ?? [])
    nextHeld.add(k)
    return await HELD.run(nextHeld, fn)
  } finally {
    release()
    if (LOCKS.get(k) === tail) LOCKS.delete(k)
  }
}
