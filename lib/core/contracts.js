/**
 * 核心模块之间的共享契约（2026-12-10 第 1 步起）。
 *
 * 只有 JSDoc 类型和常量，**没有运行时依赖**（这个文件不 import 任何东西）：
 *   · 常量：路由命名空间 `PREFIX`、人格段名 `PERSONA_SECTION`；
 *   · 类型：小纸条 `Cue`、连接角色 `ClientRole`、会话端口 `SessionPort`。
 *
 * 计划书 §3 的边界从这里取名字，别在各模块里另抄一份字符串。
 */

/** 本插件所有 HTTP 路由的命名空间（硬规则：不占别人的路径前缀）。 */
export const PREFIX = '/pets'

/** 系统提示里那一段（`complete: true` 的那一段）的唯一名字；安装和 `/pets/prompt` 都认它。 */
export const PERSONA_SECTION = 'deployment:persona-prefix'

/**
 * SSE 连接是谁：`page` = 面板/预览页，`window` = 桌面窗口壳。
 * 两者收的是同一批小纸条；角色只用来排障（`/pets/diag` 的 `roles`）。
 * @typedef {'page'|'window'} ClientRole
 */

/**
 * 一条小纸条（`/pets/cues` 推给页面的 SSE `data`）。
 * `t` 只有这 12 种，不加新类型（计划 §3 硬规则 6）。
 *
 * @typedef {Object} Cue
 * @property {'hello'|'say'|'think'|'mute'|'do'|'dance'|'gaze'|'face'|'walk'|'affinity'|'mood'|'state'} [t]
 * @property {string} [word]        do/face/dance：词表里的标准词（英文 key）
 * @property {string} [face]        do：同一条标记里的脸（跟着动作走）
 * @property {number} [faceMs]      do：脸保持多久（程度词 = 10 秒）
 * @property {string[]} [gestures]  do：挂在第一个姿态上的手势
 * @property {number} [at]          这个词落在"要显示的文字"里的第几个字符
 * @property {string} [batch]       这一次发言的批次号（窗口据此丢掉上一段没演完的节拍）
 * @property {number} [ms]          face/mute 的时长
 * @property {string} [text]        say/think 的文本
 * @property {'working'|'idle'|'thinking'|'done'} [state]
 * @property {number} [x]           walk/gaze：目标位置 / 方向向量
 * @property {number} [y]           gaze：方向向量
 * @property {number} [hold]        gaze：保持多久
 * @property {boolean} [run]        walk：跑还是走
 * @property {number} [score]       affinity/mood：读数
 * @property {number[]} [bands]     affinity：档位分界
 * @property {boolean} [reset]      say/think：先清空
 */

/**
 * 别的模块问她是谁时只问这两样；绑定 id 只有 `lib/core/session.js` 持有。
 *
 * @typedef {Object} SessionPort
 * @property {() => (string|null)} boundId
 * @property {(agent: {id?: string}|null|undefined) => boolean} isHer
 * @property {() => Promise<string|null>} pick
 * @property {(text: string) => Promise<string|null>} deliver
 */
