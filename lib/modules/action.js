/**
 * 动作模块（2026-12-10 第 5 步，计划书 §5）：动作词表、`/pets/do`、`/pets/walk`、
 * 「工具名 → 动作」映射。
 *
 * 可关模块（`modules.action`，`requires:['body']`）：
 *   · `action:false` 时**不发 do/walk cue**（`body.play()` 拿到 `actionEnabled=false`，
 *     标记照吃、表情照演、prompt 一个字不动）；
 *   · `/pets/do`、`/pets/walk` 照常挂着，但回 409 `{error:'module-disabled'}`（不是 404）；
 *   · `body:false` 时本模块自动关（`requires`），流式工具事件也不再摆姿势。
 *
 * 搬自 `index.js` / `lib/modules/body.js`（2026-12-10 第 5 步）：`MOVES` 原位原文；
 * `TOOL_WORDS` 与 `/pets/do|walk` 从 body 搬来。`doOnce` 的限流**留在 body**
 * （那是桌面执行器的节流，不属于词表），body 通过 `translate` / `isToolWord` 两个端口问这里。
 */

/**
 * 动作表（结构同表情）。`hint` 里注明自带的脸，避免模型以为表情会保留。
 */
export const MOVES = [
  { word: 'stand', label: '站起', hint: '从坐姿起身' },
  { word: 'jump', label: '跳', hint: '原地起跳' },
  { word: 'hop', label: '小跳', hint: '轻蹦一下' },
  { word: 'look', label: '张望', hint: '左右看，不改当前表情' },
  { word: 'turn', label: '转身', hint: '快速翻个身' },
  { word: 'nod', label: '点头', hint: '应和、收工' },
  { word: 'shake', label: '摇头', hint: '否定，小脸会抖' },
  { word: 'spin', label: '转圈', hint: '连转两次身' },
  { word: 'sit', label: '坐下', hint: '坐好，眯眼惬意' },
  { word: 'sleep', label: '睡觉', hint: '闭眼睡觉，自带 uu 脸；只说"困"用【犯困】' },
  { word: 'dizzy', label: '晕', hint: '真晕倒，自带螺旋眼，收尾要一会儿' },
  { word: 'walk', label: '走走', hint: '慢慢走几步' },
  { word: 'run', label: '跑', alias: ['奔跑'], hint: '快跑，必须同时给一个表情' },
  { word: 'walk-left', label: '往左走', hint: '往左走一段（约三分之一屏幕），不改表情；要走到最左边用 walk-left-edge' },
  { word: 'walk-right', label: '往右走', hint: '往右走一段（约三分之一屏幕），不改表情；要走到最右边用 walk-right-edge' },
  { word: 'run-left', label: '往左跑', hint: '往左跑一段，用当前表情' },
  { word: 'run-right', label: '往右跑', hint: '往右跑一段，用当前表情' },
  { word: 'run-left-edge', label: '跑到最左', alias: ['往左跑到底'], hint: '一路跑到舞台最左边，用当前表情' },
  { word: 'run-right-edge', label: '跑到最右', alias: ['往右跑到底'], hint: '一路跑到舞台最右边，用当前表情' },
  { word: 'walk-left-edge', label: '走到最左', alias: ['往左走到底'], hint: '一路走到舞台最左边（慢，横穿全屏要二十来秒），不改表情' },
  { word: 'walk-right-edge', label: '走到最右', alias: ['往右走到底'], hint: '一路走到舞台最右边（慢），不改表情' },
  { word: 'walk-center', label: '走到中间', hint: '走到舞台正中间——跳舞之前先走到位、鞠躬，再开跳' },
  { word: 'wave', label: '招手', hint: '挥手；没指定表情时默认开心脸' },
  { word: 'bow', label: '鞠躬', hint: '低头行礼，不配表情就用慌张脸，1.6 秒' },
  { word: 'shiver', label: '发抖', hint: '发抖' },
  { word: 'flap', label: '扑腾', hint: '扇动；没指定表情时默认开心脸' },
  { word: 'dance', label: '跳舞', hint: '蹦跳；没指定表情时默认开心脸' },
  // 2026-12-13 用户：自闭/发呆/随便活动是三个互斥的**状态词**（写哪个切哪个、都要存盘）。
  // 它们不配专属脸，也不进姿态/手势元素表；宿主 `lib/host.js` 是状态真相。
  { word: 'shut', label: '自闭', hint: '不接受戳和摸（只当没听见）；想拎起来会生气跑掉。想结束就写【发呆】或【随便活动】' },
  { word: 'calm', label: '发呆', hint: '切到安静档：大多待着、少走动；和【自闭】【随便活动】三选一，写哪个切哪个' },
  { word: 'free', label: '随便活动', hint: '切到自由档：自己到处走；坐着或睡着时会先起来；和【自闭】【发呆】三选一，写哪个切哪个' },
  { word: 'alarm', label: '闹钟', hint: '不停扑腾，声音很大；十下一轮，一直循环到你戳它，没人碰 15 分钟就自己停；提醒人用' },
]

/**
 * 工具名 → 宠物动作。模型调什么工具，宠物就摆什么姿势，这是"活着"的一半来源。
 * 想加新动作，只改这张表。
 */
export const TOOL_WORDS = {
  bash: 'determined', pwsh: 'determined', terminal_open: 'determined',
  read: 'look', glob: 'look', grep: 'look',
  write: 'nod', edit: 'nod', apply_patch: 'nod', todo_write: 'nod',
  web_search: 'thinking', web_fetch: 'thinking',
  subagent: 'excited', subagent_fork: 'excited', workflow: 'excited',
  present: 'happy', ask_user_question: 'confused',
}

/** 事件 → 姿势：认得的工具摆对应姿势，不认得的默认认真脸（流式工具名走这条）。 */
export const translate = (name) => TOOL_WORDS[name] ?? 'determined'
/** 这张表认不认得这个工具（`tools/pre-execute` 只给认得的摆姿势）。 */
export const isToolWord = (name) => Object.prototype.hasOwnProperty.call(TOOL_WORDS, name)

/**
 * @param {object} options
 * @param {object} options.ctx         插件 ctx
 * @param {Function} options.route     传输层的 route（已包 guard）
 * @param {Function} options.send      传输层的广播
 * @param {Map} options.clients        连接表（回执里报 `clients` 数）
 * @param {boolean} options.enabled    `modules.action` 开没开
 * @param {Function} options.canon     别名/中文名 → 标准词
 * @param {Set} options.WORD_SET       词表白名单（`/pets/do|walk` 校验）
 * @param {Set} options.MODIFIER_SET   程度词（不能单独播）
 * @param {boolean} options.faceEnabled `modules.expression` 开没开
 *                                    （`?face=` 补脸只在表情模块开着时下发）
 */
export function createAction({
  ctx, route, send, clients,
  enabled = true, canon = (w) => w,
  WORD_SET = new Set(), MODIFIER_SET = new Set(), faceEnabled = true,
}) {
  /* ---------------- 排障路由：动作 / 走 ----------------
     `action:false` 时仍挂着（不 404），但一律 409 module-disabled，排障时一眼看出是"关了"。 */
  const gate = (handler) => (req, res) => {
    if (enabled) return handler(req, res)
    res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(JSON.stringify({ error: 'module-disabled' }))
    return undefined
  }

  /* ---------------- 排障：直接让她做一个动作 ----------------
     GET /pets/do?word=neutral           → 立刻做一个
     GET /pets/do?word=neutral&times=5&gap=1200 → 循环做几次（间隔毫秒）
     GET /pets/do?word=look&times=5&gap=1000&face=surprised
                                         → 每次动作前先补一次表情（表情只保持 3.2 秒，
                                           想"睁大眼张望 5 秒"就靠它续着）
     只认词表里的词，避免打错字时身体静默失败。 */
  const doRoute = (req, res) => {
    const json = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify(value))
    }
    const url = new URL(req.url ?? '/', 'http://x')
    const word = (url.searchParams.get('word') ?? '').trim()
    if (!WORD_SET.has(word)) return json(400, { error: 'unknown-word', word })
    // 程度词不能单独播：它只修饰表情（调试接口用 ?face= 或 /pets/face 保持时长）
    if (MODIFIER_SET.has(word) || MODIFIER_SET.has(canon(word))) return json(400, { error: 'modifier-alone', word })
    const faceRaw = (url.searchParams.get('face') ?? '').trim()
    const face = WORD_SET.has(faceRaw) ? canon(faceRaw) : ''
    const times = Math.min(50, Math.max(1, Number(url.searchParams.get('times')) || 1))
    const gap = Math.max(300, Number(url.searchParams.get('gap')) || 1200)
    // queue=1：走真正的动作队列（不设 now），排障时用来测"两个动作之间到底隔多久"
    const viaQueue = url.searchParams.get('queue') === '1'
    for (let i = 0; i < times; i++) {
      setTimeout(() => {
        // now: true = 不进动作队列，立刻执行（队列有 900ms 间隔，补表情会被拖后）
        // queue=1 时脸跟着动作走（和正文【表情,动作】同一条 cue），否则单独发一条表情
        if (face && faceEnabled && !viaQueue) send({ t: 'face', word: face, ms: 10000 })
        send({ t: 'do', word: canon(word), ...(viaQueue ? { batch: `do-${Date.now().toString(36)}`, kind: 'motion', ...(face && faceEnabled ? { face, faceMs: 0 } : {}) } : { now: true }) })
      }, i * gap)
    }
    return json(200, { ok: true, word, face: face || null, times, gap, viaQueue, clients: clients.size })
  }

  /* ---------------- 排障：让她走到舞台上的某个位置 ----------------
     GET /pets/walk?x=1500&run=1   → 跑到 x=1500（CSS 像素；run=0 是走过去） */
  const walkRoute = (req, res) => {
    const json = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(JSON.stringify(value))
    }
    const url = new URL(req.url ?? '/', 'http://x')
    const x = Number(url.searchParams.get('x'))
    if (!Number.isFinite(x)) return json(400, { error: 'bad-x' })
    const run = url.searchParams.get('run') === '1' || url.searchParams.get('run') === 'true'
    const faceRaw = (url.searchParams.get('face') ?? '').trim()
    const face = WORD_SET.has(faceRaw) ? canon(faceRaw) : ''
    if (face && faceEnabled) send({ t: 'face', word: face, ms: 15000 })
    send({ t: 'walk', x, run })
    return json(200, { ok: true, x, run, face: face || null, clients: clients.size })
  }

  /** 挂路由（未启用只挂 409 门）。只在 `host.start()` 里叫一次。 */
  const install = () => {
    ctx.effect(() => route({ kind: 'exact', path: '/pets/do', handler: gate(doRoute) }))
    ctx.effect(() => route({ kind: 'exact', path: '/pets/walk', handler: gate(walkRoute) }))
  }

  const dispose = () => {}

  return { install, dispose, get enabled() { return enabled } }
}

/**
 * 模块描述符（计划书 §3）：`lib/modules/index.js` 的 `MODULES` 里用这一份。
 * `activate` 由 host 对每个模块调一次；`host.enabled=false` 时它只把路由挂成 409 门。
 */
export const actionModule = {
  id: 'action',
  defaultEnabled: true,
  requires: ['body'],
  words: MOVES,
  routes: ['/pets/do', '/pets/walk'],
  /** 这个模块没有工具（动作走 cue，不是工具面）。 */
  tools: () => [],
  activate: createAction,
}
