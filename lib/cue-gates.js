/**
 * 宿主这一侧的两道门（2026-11-27 / 11-29）。
 *
 * 页面那一侧的三条门在 `runtime/pet-gates.js`。分两个文件不是洁癖：层规则里
 * `index.js` 不许 import `runtime/`，而 `runtime/` 会被发到页面、`lib/` 不会。
 * 断言在 `scripts/smoke.mjs` §19（纯函数）和 §20（宿主真发的 cue）。
 */

/** 收尾点头：`saidChars` = 这一轮真正进了气泡的字数，0 = 她一个字都没说出去。 */
export function closingCueAllowed({ saidChars = 0 } = {}) {
  return Number(saidChars) > 0
}

/**
 * 这一轮算不算"正文被吞"（2026-11-29 改成读 `session/event` 的 `assistant/message`）。
 *
 * 为什么不再数气泡的字：她的话可能**压根没进气泡**——11-28 23:01:12 那轮
 * （turn 3281），`assistant/message.content` 里只有一条 `reasoning`，一个 `text` 块都没有，
 * 而气泡那边看到的是"零个字"，两种情况的数一样，分不开。
 *
 *   hasText     ：这一轮有任何 assistant/message 带非空 text 块（哪怕只有【neutral】/【正文】）
 *   hasReasoning：有 message 只带 reasoning、没有 text
 *   sawTool     ：这一轮调过工具（调工具的思考步骤没有正文是正常的）
 *   flagged     ：那条 reasoning 的最后一行立着【正文】旗子（她自己也会写"不想说就写不出来"）
 *
 * 返回 'spoke' | 'lost' | 'silent' | 'tool'。
 */
export function bodyLostKind({ hasText = false, hasReasoning = false, sawTool = false, flagged = false } = {}) {
  if (hasText) return 'spoke'
  if (!hasReasoning) return 'silent'
  if (sawTool) return 'tool'
  return flagged ? 'lost' : 'silent'
}
