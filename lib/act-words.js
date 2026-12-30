/**
 * 宿主侧的词表入口（2026-12-07 修）。
 *
 * 表本体在 `runtime/act-words.js`：窗口（`pets/runtime/*`）也要 import 它，而窗口只有
 * `/pets/web`、`/pets/window`、`/pets/runtime` 三条静态路由。表放 `lib/` 时，窗口那边
 * `../lib/act-words.js` 直接 404，整个渲染页加载失败——鱼白屏（2026-12-07 14:15 真发生了一次）。
 *
 * 这里只做转发，宿主 `index.js` 继续 import 这个文件，不直接 import `runtime/`（结构检查不允许）。
 * **别再把这批表挪回 `lib/`。**
 */
export { POSES, GESTURES, WORDS, WORD_MS, DURATION_MS, capFor, MOVE_FACE_MS, faceMsFor, describe } from '../runtime/act-words.js'
