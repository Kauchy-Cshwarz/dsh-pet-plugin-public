/**
 * 模块注册表（2026-12-10 第 6 步，计划书 §3 / §5）。
 *
 * 四件事：
 *   1. `MODULES`：模块清单，每项 `{ id, defaultEnabled, requires, words, routes, tools, activate }`；
 *   2. `resolveModules(config)`：算 enabled / active / disabled / requiresMissing
 *      （`body:false` 自动关 expression/action/choreo；`danceTool:false` 是 `choreo:false` 的兼容别名）；
 *   3. 词表视图：`WORD_SET` / `MODIFIER_SET` / `canon` / `EXPRESSION_SET` / `EXPRESSION_WORDS` /
 *      `DANCE_VOCAB`。表本体仍归各模块（`expression.js` / `action.js`），这里只做派生；
 *      标记白名单**无条件**包含所有模块的词——关掉模块标记也要照吃，不漏字（计划 §3）；
 *   4. `DEFAULT_MODULES`：配置里没写时各模块的默认开关。
 *
 * 加一个新模块只要三步（计划 §5）：新建 `lib/modules/<id>.js` 导出描述符 → 这里 `MODULES` 加一行 →
 * `index.js` 的 `DEFAULTS.modules` 加默认值。`diag.modules` 由 host 直接放 `resolveModules()` 的结果。
 */

import { bodyModule } from './body.js'
import { expressionModule, EXPRESSIONS, MODIFIERS, brief } from './expression.js'
import { actionModule, MOVES } from './action.js'
import { choreoModule, buildDanceVocab } from './choreo.js'

/** 模块清单：顺序 = 依赖顺序（body 最先，choreo 最后）。 */
export const MODULES = [bodyModule, expressionModule, actionModule, choreoModule]

/** 配置里没写 `modules.<id>` 时的默认值。 */
export const DEFAULT_MODULES = Object.fromEntries(MODULES.map((m) => [m.id, m.defaultEnabled !== false]))

/* ---------------- 词表派生（表本体不在这里） ---------------- */

const ALL_WORDS = [...EXPRESSIONS, ...MOVES, ...MODIFIERS]

/** 认标记用的白名单（英文名、中文名、别名都收）。关掉模块也不缩小：标记照吃。 */
export const WORD_SET = new Set(ALL_WORDS.flatMap((item) => [item.word, item.label, ...(item.alias ?? [])]))

/** 程度词（`very` / `特别`）：只能和表情一起出现，不交给身体。 */
export const MODIFIER_SET = new Set(MODIFIERS.flatMap((item) => [item.word, item.label]))

/**
 * 别名：口语里常用的说法 → 词表里的标准词。写别名和写标准词完全等价。
 * 只收"模型/人很自然会写、但不是表里的中文名"的说法；能加中文名就别加别名。
 */
const ALIAS_MAP = new Map(
  [...EXPRESSIONS, ...MOVES].flatMap((item) => (item.alias ?? []).map((name) => [name, item.word])),
)
/**
 * 中文名 → 标准词。身体只认英文 key：标记里写「生气」也要先变成 angry，
 * 否则白名单放行了、身体却静默不动（这个坑踩过一次）。
 */
const LABEL_MAP = new Map([...EXPRESSIONS, ...MOVES].map((item) => [item.label, item.word]))
/** 别名 / 中文名 → 标准词；本来就是标准词的原样返回。 */
export const canon = (word) => ALIAS_MAP.get(word) ?? LABEL_MAP.get(word) ?? word
/** 只含表情的英文词（跑动要配的那一类、`/pets/face` 用）。 */
export const EXPRESSION_SET = new Set(EXPRESSIONS.map((item) => item.word))
/** 表情中文名（`/pets/face` 的 400 回执用）。 */
export const EXPRESSION_WORDS = EXPRESSIONS.map(brief)
/** 英文词 → 中文名（编舞回执里要说人话，不然她收到的是一串英文 key）。 */
const WORD_LABEL = new Map([...EXPRESSIONS, ...MOVES].map((item) => [item.word, item.label]))
export const labelOf = (w) => WORD_LABEL.get(String(w)) ?? String(w)

/**
 * 编舞工具的词表接口（2026-12-07；2026-12-10 第 6 步从 `index.js` 移入 choreo 的构造函数）。
 * 层/时长来自 `lib/act-words.js`，这里只把各表拼成 choreo 要的那几个方法。
 */
export const DANCE_VOCAB = buildDanceVocab({ canon, WORD_SET, EXPRESSION_SET, labelOf })

/* ---------------- 开关 ---------------- */

/**
 * 算模块开关。
 *
 * @param {object} config 插件**原始**配置（不是合并后的 cfg——要能分辨"用户写没写 modules.choreo"，
 *                        `danceTool:false` 的兼容别名只看原始配置）
 * @returns {{ enabled: object, active: object, disabled: string[], requiresMissing: object }}
 *   enabled  = 配置里显式/默认的开关；
 *   active   = enabled 且 `requires` 都在 active（body:false 会这样把三个子模块一起关掉）；
 *   disabled = 显式关掉的 id；
 *   requiresMissing = 想要但被依赖卡住的模块 → 缺的依赖 id。
 */
export function resolveModules(config = {}) {
  const asked = { ...DEFAULT_MODULES }
  for (const [id, on] of Object.entries(config.modules ?? {})) {
    if (on !== undefined) asked[id] = on !== false
  }
  // 兼容别名一轮（已定 2/13）：`danceTool:false` 等价于 `choreo:false`；显式写 modules.choreo 时以它为准。
  if (config.modules?.choreo === undefined && config.danceTool === false) asked.choreo = false

  const enabled = {}
  const active = {}
  const disabled = []
  const requiresMissing = {}
  for (const m of MODULES) {
    enabled[m.id] = asked[m.id] !== false
    if (!enabled[m.id]) disabled.push(m.id)
  }
  for (const m of MODULES) {
    const missing = (m.requires ?? []).filter((id) => !active[id])
    requiresMissing[m.id] = enabled[m.id] ? missing : []
    active[m.id] = enabled[m.id] && missing.length === 0
  }
  return { enabled, active, disabled, requiresMissing }
}
