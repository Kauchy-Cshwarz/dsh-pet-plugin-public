/**
 * 从**源码文本**里抠出表定义块，供两处共用：
 *   · `scripts/facts.mjs`      —— 生成 `docs/事实表.md`
 *   · `scripts/docs-lint.mjs`  —— 核对事实表的摘要和数值
 *
 * 为什么不 import 那些文件：它们一加载就要 DSH 的 ctx 和服务，
 * 校验时不该为了一张表把整个插件点起来。这里只做文本处理。
 *
 * 2026-12-10 第 4 步起词表搬进可关模块：每条 `ENTITIES` 都带 `file`（相对仓库根），
 * 生成物里的出处写成 `文件#块名`，脚本按文件读源码。
 */

/** 一张表 = 一个事实。`file` 是相对仓库根的文件，`block` 是里面 `const <block> = [...]` 的变量名。 */
export const ENTITIES = [
  { id: 'F-表情数', file: 'lib/modules/expression.js', block: 'EXPRESSIONS' },
  { id: 'F-动作数', file: 'lib/modules/action.js', block: 'MOVES' },
  { id: 'F-程度词数', file: 'lib/modules/expression.js', block: 'MODIFIERS' },
]

/**
 * 抠 `const NAME = [ ... ]` 从 `[` 到配平的 `]`（含两端）。找不到返回 null。
 * 只认 `const` / `let` / `var`，别处同名变量不算。
 */
export function extractBlock(source, name) {
  const head = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*\\[`).exec(source)
  if (!head) return null
  const open = source.indexOf('[', head.index)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    const ch = source[i]
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) return source.slice(open, i + 1)
    }
  }
  return null
}

/**
 * 数这个块里有几条。词表每项都写成 `{ word: '...' }`，数 `word:` 就行——
 * 比 eval 安全，也比真写个 JS 解析器省事。格式变了这里会立刻数错，是好事。
 */
export function countEntries(block) {
  return (block.match(/\bword\s*:/g) || []).length
}

/** 抠 `const NAME = { ... }` 从 `{` 到配平的 `}`（含两端）。找不到返回 null。 */
export function extractBraced(source, name) {
  const head = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*\\{`).exec(source)
  if (!head) return null
  const open = source.indexOf('{', head.index)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    const ch = source[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return source.slice(open, i + 1)
    }
  }
  return null
}

/**
 * 把抠出来的字面量求值成真数组/对象。
 *
 * 用 `new Function` 而不是正则逐行解析：表里允许注释、换行、转义，
 * 正则一遇到就错，而这里读的是**我们自己的源码**，没有外部输入。
 * 仍然是"只读一段字面量"，不会执行插件逻辑（那要 DSH 的 ctx）。
 */
export function parseLiteral(text) {
  return new Function(`return (${text})`)()
}

