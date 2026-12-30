/**
 * 表情模块（2026-12-10 第 4 步，计划书 §5）：词表、程度词、脸时长边界、`/pets/face`。
 *
 * 可关模块（`modules.expression`，`requires:['body']`）：
 *   · `expression:false` 时**不发表情 cue**（`body.play()` 拿到 `expressionEnabled=false`，
 *     标记照吃、动作照演、prompt 一个字不动）；
 *   · `/pets/face` 照常挂着，但回 409 `{error:'module-disabled'}`（不是 404）；
 *   · `body:false` 时本模块自动关（由 `lib/modules/index.js` 的 `requires` 判定，第 6 步起）。
 *
 * 搬自 `index.js`（2026-12-10 第 4 步）：`EXPRESSIONS` / `MODIFIERS` / `VERY_MS` /
 * `brief` / `verbose` 原位原文；`/pets/face` 从 `lib/host.js` 搬来。
 * 词表搬走后 `lib/facts.js` 的 `ENTITIES`、`scripts/facts.mjs`、`scripts/gen-docs.mjs`、
 * `scripts/docs-lint.mjs` 的提取源一起指到本文件（已定 7）。
 */

/**
 * 表情表 —— 词表的**唯一来源**。
 *
 * 每项 `{ word, label, hint }`：
 *   word  英文名（标记、工具、调试接口都用它）
 *   label 中文名（也认，等价）
 *   hint  一句话：看起来什么样 + 什么时候用。同时出现在工具说明、`/pets/words`、
 *         以及她能读的 `主agent只准看\规则\动作与表情.md` 里 —— 三处都从这里生成，改一处三处同步。
 *
 * 加词/删词只改这里；`hint` 写短句，别写成分段说明（这段每轮都在模型上下文里）。
 */
export const EXPRESSIONS = [
  { word: 'neutral', label: '平静', hint: '默认脸，说完话收场' },
  { word: 'happy', label: '开心', hint: '眯眯笑眼＋开口笑，轻松、打招呼' },
  { word: 'wink', label: '眨眼', hint: '单眼眨一下，俏皮，冷却较长' },
  { word: 'love', label: '喜欢', hint: '眼里和头顶冒爱心，亲近' },
  { word: 'shy', label: '害羞', hint: '脸红，被夸被逗时' },
  { word: 'surprised', label: '惊讶', hint: '圆眼＋O 嘴＋感叹号' },
  { word: 'angry', label: '生气', hint: '皱眉＋生气符号＋持续抖动' },
  { word: 'sad', label: '难过', hint: '垂眼落泪' },
  { word: 'sleepy', label: '犯困', hint: '困了但没睡的样子，眼睛快合上又睁开；真要睡就是【睡觉】' },
  { word: 'thinking', label: '思考', hint: '额头冒气泡' },
  { word: 'worried', label: '担心', hint: '额头冒汗' },
  { word: 'determined', label: '认真', hint: '凝视＋微皱眉' },
  { word: 'flustered', label: '慌张', hint: '> < 眼，手忙脚乱' },
  { word: 'scared', label: '害怕', hint: '圆瞪眼＋冒汗＋剧烈抖动' },
  { word: 'excited', label: '期待', hint: '亮眼＋开口笑' },
  { word: 'cry', label: '大哭', hint: '难过的脸＋两道泪一直流' },
  { word: 'confused', label: '疑惑', hint: '圆眼＋问号' },
  { word: 'sulk', label: '生气嘟嘴', hint: '嘟嘴＋皱眉＋生气符号，开场轻抖 0.55 秒' },
]

/**
 * 程度词：不单独成动作，只修饰**同一条标记 / 同一次调用**里的表情。
 *
 *   【特别,开心】 → 开心保持 10 秒（默认 3.2 秒）
 *
 * 词表里单列一段，模型看到 hint 就知道它能干什么、不能干什么（不写"特别眨眼"这种）。
 */
export const MODIFIERS = [
  { word: 'very', label: '特别', hint: '让同一条标记里的表情保持 10 秒（默认 3.2 秒）；必须跟一个表情一起写' },
]
/** 程度词本身占位多久（毫秒）。 */
export const VERY_MS = 10000

/** 只给中文名的紧凑写法（错误提示、白名单回传用，不带 hint）。2026-11-27 起词表只发中文名。 */
export const brief = (item) => item.label
/** "犯困：困了但没睡…" 这种带一句说明的写法（`/pets/words?format=md`、她读的词表文件用）。 */
export const verbose = (item) => `${item.label}：${item.hint}`
  + (item.alias?.length ? `；也可写 ${item.alias.join('、')}` : '')

/**
 * @param {object} options
 * @param {object} options.ctx         插件 ctx
 * @param {Function} options.route     传输层的 route（已包 guard）
 * @param {Function} options.send      传输层的广播
 * @param {Map} options.clients        连接表（回执里报 `clients` 数）
 * @param {boolean} options.enabled    `modules.expression` 开没开
 * @param {Function} options.canon     别名/中文名 → 标准词
 * @param {Set} options.EXPRESSION_SET 表情英文词
 * @param {string[]} options.EXPRESSION_WORDS 表情中文名（错误提示用）
 */
export function createExpression({
  ctx, route, send, clients,
  enabled = true, canon = (w) => w,
  EXPRESSION_SET = new Set(), EXPRESSION_WORDS = [],
}) {
  /* ---------------- 排障：让某个表情保持指定时长 ----------------
     GET /pets/face?word=angry&ms=10000   → 生气保持 10 秒（表情默认只有 3.2 秒）
     只认表情词，动作词会被拒绝。`expression:false` 时回 409 module-disabled。 */
  const faceRoute = (req, res) => {
    const json = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify(value))
    }
    const url = new URL(req.url ?? '/', 'http://x')
    const word = (url.searchParams.get('word') ?? '').trim()
    if (!EXPRESSION_SET.has(canon(word))) return json(400, { error: 'not-an-expression', word, faces: EXPRESSION_WORDS })
    const ms = Math.min(600000, Math.max(100, Number(url.searchParams.get('ms')) || 3200))
    send({ t: 'face', word: canon(word), ms })
    return json(200, { ok: true, word: canon(word), ms, clients: clients.size })
  }

  const gate = (handler) => (req, res) => {
    if (enabled) return handler(req, res)
    res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(JSON.stringify({ error: 'module-disabled' }))
    return undefined
  }

  /** 挂 `/pets/face`（未启用只挂 409 门）。只在 `host.start()` 里叫一次。 */
  const install = () => {
    ctx.effect(() => route({ kind: 'exact', path: '/pets/face', handler: gate(faceRoute) }))
  }

  const dispose = () => {}

  /** 程度词把同一条标记里的表情保持多久（0 = 身体默认 3.2 秒）。 */
  const faceMsFor = (word, very) => (very ? VERY_MS : 0)

  return { install, dispose, faceMsFor, get enabled() { return enabled } }
}

/**
 * 模块描述符（计划书 §3）：`lib/modules/index.js` 的 `MODULES` 里用这一份。
 * `activate` 由 host 对每个模块调一次；`host.enabled=false` 时它只把路由挂成 409 门。
 */
export const expressionModule = {
  id: 'expression',
  defaultEnabled: true,
  requires: ['body'],
  words: [...EXPRESSIONS, ...MODIFIERS],
  routes: ['/pets/face'],
  /** 这个模块没有工具（表情走 cue，不是工具面）。 */
  tools: () => [],
  activate: createExpression,
}
