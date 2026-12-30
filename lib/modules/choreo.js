/**
 * 编舞模块（2026-12-10 第 6 步，计划书 §5）：`pet_dance` 工具、编舞词表接口、存档路径。
 *
 * 可关模块（`modules.choreo`，`requires:['body']`）：
 *   · `choreo:false` 时**不把 `pet_dance` 交给 `surface`**（工具不存在，不进请求、不进工具列表）；
 *   · `MARKER_RULES` 里那句 `pet_dance` 提示也一起消失（`memory.markerRules(hasChoreo)`）；
 *   · persona / 身体 / 词表 / 标记规则一个字不动（已定 3）；
 *   · `danceTool:false` 保留为 `modules.choreo:false` 的兼容别名一轮（已定 2/13）。
 *
 * 搬自 `index.js` / `lib/core/surface.js`（2026-12-10 第 6 步）：`DANCE_VOCAB` 从 `index.js` 移入
 * （`buildDanceVocab()`，词表本体仍归 `expression` / `action`，`lib/modules/index.js` 负责拼）；
 * `routinesFile` 从 surface 移入；`pet_dance` 工具描述符仍由 `lib/dance.js` 的
 * `danceToolDefinition` 生成，本模块只负责「启用才交出去」。
 * `compileDance` / 校验 / 存档读写留在 `lib/dance.js`（纯逻辑，不在宿主侧）。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { danceToolDefinition, compileDance } from '../dance.js'
import { WORDS as ACT_WORDS, describe as describeAct } from '../act-words.js'

/** `compileDance` 的归属经由本模块（调用方可以从这里拿，不必知道 `lib/dance.js`）。 */
export { compileDance }

/**
 * 编舞存档：她起的名字 → 拍子（和 session/shut 放同一个目录）。
 * 留空 = `~/.dsh-pet/routines.json`（和原来 surface 里的算法逐字相同）。
 */
export const routinesFileOf = (cfg = {}) => (cfg.routinesFile
  ? String(cfg.routinesFile)
  : join(homedir() || '.', '.dsh-pet', 'routines.json'))

/**
 * 编舞工具的词表接口（2026-12-07）：`lib/dance.js` 不自己拼词表，全从这里问。
 * 层（姿态/手势）来自 `lib/act-words.js` 的 WORDS——那是调度器的唯一真相，
 * 别在这里另抄一张：抄了以后加词忘记同步，工具就会放行一个队列不认识的词。
 *
 * @param {object} views `{ canon, WORD_SET, EXPRESSION_SET, labelOf }`（由 `lib/modules/index.js` 拼）
 */
export function buildDanceVocab({ canon = (w) => w, WORD_SET = new Set(), EXPRESSION_SET = new Set(), labelOf = (w) => String(w) } = {}) {
  return {
    canon,
    isWord: (w) => WORD_SET.has(w),
    isExpression: (w) => EXPRESSION_SET.has(canon(w)),
    layerOf: (w) => ACT_WORDS[String(w)]?.layer ?? null,
    elementOf: (w) => ACT_WORDS[String(w)]?.element ?? null,
    durOf: (w) => describeAct(String(w))?.durMs ?? 0,
    labelOf,
  }
}

/** 模块工具：只在启用时生成 `pet_dance` 描述符（`surface` 原样注册，骨架 schema 由 dsh-toolbox 管）。 */
export const choreoTools = ({ enabled = true, cfg = {}, diag = {}, send, vocab } = {}) => (enabled
  ? [danceToolDefinition({ vocab, send, routinesFile: routinesFileOf(cfg), diag })]
  : [])

/**
 * 装配（host 对每个模块调一次；`enabled=false` 时只拿到空工具表）。
 * 编舞没有自己的路由 / 事件，全部走工具描述符。
 */
export function createChoreo(host = {}) {
  return {
    install() {},
    dispose() {},
    routinesFile: routinesFileOf(host.cfg),
    tools: choreoTools(host),
  }
}

/**
 * 模块描述符（计划书 §3）：`lib/modules/index.js` 的 `MODULES` 里用这一份。
 * `activate` 由 host 对每个模块调一次；`tools` 是同一份生成函数，启用时放进实例的 `tools`。
 *
 * `requires` 只写 `body`（不是计划概述里写的 `body+action`）：动作表按 §3 是**无条件登记**的，
 * 编舞只借它校验词、`t:'dance'` 直接发，不经过 action 的 do/walk 执行开关；
 * 若把 action 写进 requires，`action:false` 会连带关掉编舞、prompt 少掉 `pet_dance` 那句，
 * 违背「关掉 action 只停 do/walk cue、提示词完全不变」。`body:false` 仍会把它一起关掉。
 */
export const choreoModule = {
  id: 'choreo',
  defaultEnabled: true,
  requires: ['body'],
  words: [],
  routes: [],
  tools: choreoTools,
  activate: createChoreo,
}
