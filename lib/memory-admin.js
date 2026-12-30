/**
 * 记忆管理员（2026-12-10 已定 24：宠物插件里的常开核心功能，不是独立插件、不做开关）。
 *
 * 这一版只做「内容」的第一件：把压缩那次调用的英文摘要指令换成中文，
 * 要求改成「语义事实 + 状态 + 卡片块」三块，不再要那 8 个英文 section。
 *
 * 接法（已定 1 的机制，2026-12-10 在事件契约上复核过）：
 *   · `llm/stream` 是 waterfall，监听器拿到的是**同一次调用**的 `options` 对象，`next()` 不带参数，
 *     所以只能改 `options` 本再 `next()`；不能新建一个 options 传下去。
 *   · loop 建的普通请求是 deep-frozen 的，改不了也不该改；压缩那次是 summarizer 现建的普通对象
 *     （`dsh-compaction-basic/src/summarizer.ts:152-162`），指令是它追加的最后一条 user
 *     （`:145-151`，那一条被 `deepFreeze`）。所以只换数组最后一个**元素**，不动那条消息本身。
 *   · 只换她绑定的那个会话（`options.sessionId`）的压缩请求；别人的压缩一个字都不碰。
 *
 * 2026-12-10 21:2x 他定了 (b)：卡片块在 `agent/pre-step` 里从**她收到的请求**中摘掉，
 * 会话日志里原样留着——这样下次压缩重放历史时，压缩器还能看见旧卡。
 *
 * 2026-12-10 21:4x 接着落地盘：`session/event` 收到 `compaction/summary` 就把卡片块抽出来，
 * 追加进记忆管理agent的工作区（默认按月一卷；存储粒度还是未定 11，只改 `cardsFileName()` 一个函数）。
 *
 * 2026-12-10 23:2x 起接上「保留 5000」的触发器（已定 37）：`agent/pre-step` 里判
 * 「历史 >7000 token 且距上一条消息 ≥该档空档」，自己按「尾巴至少留 5000 token」切范围，
 * 调 `compaction.compactRegion(start, end, agent)`——不走 `compactNow`（它把 retain 硬写成 0）。
 * 2026-12-27 已定 30：空档按上下文字数分档（<7.5w 20 分钟 / 7.5-12w 10 分钟 / 12-18w 与 >18w 2 分钟），
 * 档位跳变时按 `[pet.energy]` 注记注入累了/有精神（见 `energy*` 函数与 `observeEnergy`）。
 * 2026-12-13 23:22 用户 把两个数按 meter 的真实口径重定：「保留 8000 / 触发 12000」
 * 改成「保留 5000 / 触发 7000」——`tokenMeter` 是 4 字/token，原数字实际留得远多于本意；
 * 数字变了，机制没变。
 *
 * 2026-12-12 20:1x 用户 把触发方式改成「一旦条件满足就自动压」：插件起来就每 60 秒
 * 巡检一次（`autoTick`），空档 ≥该档门槛且 surface >7000 token 就塞一条 `[compact8k]`
 * 借一轮、走上面那条 pre-step 的路压——这样还是保 5000 原文。pre-step 那四道门留作兜底。
 *
 * 2026-12-17 下一步 9（用户 14:17「12都同意」）：`lastUserMessageAt` 跳过 `[wake]` /
 * `[SCHEDULE REMINDER BATCH]` 等自动 user 消息（`[touch]` 仍算互动）；压缩传输失败后约 60 秒
 * 退避重试（最多 `COMPACT_MAX_RETRIES` 次、成功清状态；diag 记 `compactRetries` /
 * `compactNextRetryAt`）。真机未验，见交接下一步 9。
 *
 * 2026-12-12 21:5x 起 diag 记上下文溢出恢复次数（交接未定 17 剩的那条）：`agent/request-error`
 * 里只数她绑的会话 + `CONTEXT_WINDOW_EXCEEDED`，原样 `next()` 放行，不改恢复行为。
 *
 * 2026-12-12 21:5x 起压缩时复核「进行中／待验证」旧卡（已定 27 办法一）：月卷里挑出还挂着的卡
 * 附在压缩指令最末尾，要求压缩器只判「兑现／到点没提／还没到」，输出 `<card-updates>`；
 * 响应流里把这个块剪掉、判决追加进 `card-updates-YYYY-MM.md`，检查点里不留。
 *
 * 还没进来：每轮注入（事实/状态块；召回那部分已经在 `lib/core/memory.js`）。
 * 见 `_knowledge\交接\记忆管理员锚记忆管理agent\交接正文.md` 的下一步 1。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'

/** 压缩那次调用的 `purpose`；summarizer.ts:160。 */
export const COMPACTION_PURPOSE = 'compaction'

/**
 * 一次压缩最多产出几张卡。**2026-12-12 21:48 用户 撤掉固定 15 张**：改成按这次压缩
 * 的段落长度算——初始 3 张，每多 3k token 上限 +1 张，**上限未必填满**（不够就不凑，
 * 一张没有就整块省略）。`MAX_CARDS` 保留为绝对天花板；这次用几张由 `cardCapForTokens()` 算。
 */
export const MAX_CARDS = 15

/** 卡上限的初始张数（压缩段落再短，最多也就写这么多）。 */
const CARD_CAP_BASE = 3

/** 压缩段落每多这么多 token，卡上限 +1 张。 */
const CARD_CAP_STEP_TOKENS = 3000

/**
 * 量压缩请求字数时用的 1 token ≈ 1.5 字换算。**这是推断，未实测**；只用来给卡片上限分档。
 * 注意别和 `tokenMeter` 的口径混：meter 是 **4 字/token**（`dsh-token-meter/src/estimate.ts:12-13`），
 * `RETAIN_TOKENS` / `TRIGGER_TOKENS` 按 meter 口径算；真机实测真实 API token ≈ meter 的 1.7–1.9 倍。
 */
const CHARS_PER_TOKEN = 1.5

/**
 * 公开副本的默认记忆库目录：`~/.dsh-pet/memory`（可用配置 `cardsDir` 覆盖）。
 * 存储粒度先按月一卷；换成别的切法只动 `cardsFileName()`。
 */
export const DEFAULT_CARDS_DIR = joinPath(homedir(), '.dsh-pet', 'memory')

/** 英文指令的第一句；用来确认「最后那条确实是压缩指令」，防止误换别的东西。 */
const ENGLISH_PREFIX = 'You are now acting as a compaction engine'

/** 卡片块的标签（中文指令里产出的那两个）。 */
const CARD_OPEN = '<memory-cards>'
const CARD_CLOSE = '</memory-cards>'

/**
 * 压缩时复核旧卡的判决块（2026-12-12 定的「办法一」：压缩器不直接改卡，只出判决，
 * 插件落盘、记忆管理agent复核）。和卡片块一样从响应流里剪掉，检查点里不留。
 */
const UPDATES_OPEN = '<card-updates>'
const UPDATES_CLOSE = '</card-updates>'

/** 检查点消息的标记；用来认「这一段是上一次的检查点」（剥卡不靠它，靠流里剪）。 */
const PRIOR_CHECKPOINT_TAG = '<compacted-summary>'

/**
 * 上下文窗口撞破的错误码。值照抄 `@deepseek-ai/dsh-llm/src/error.ts:81-82` 的
 * `CONTEXT_WINDOW_EXCEEDED_CODE`（插件不依赖 DSH 的包，只认这个字符串）；
 * DSH 升级后按同一处核对。溢出恢复路径见 `dsh-compaction-basic/src/index.ts:213-257`。
 */
const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'

const pad = (n) => String(n).padStart(2, '0')

/** 检查点里给模型的「现在」：卡片 ID 和日期都按这个写。 */
export function stamp(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

/**
 * 量「这次被压掉的段落」有多长：所有消息文本块的字数合计，除以 `CHARS_PER_TOKEN` 粗算 token。
 *
 * 最后一条是压缩指令本身（英文原文，或我们换上的中文），不是被压的内容，不算进去。
 * 换算是推断（见 `CHARS_PER_TOKEN`），只用来定卡片上限的档位，不进任何预算。
 *
 * @param {object[]} messages - 压缩请求的 `options.messages`
 * @returns {number} 估算 token（可能带小数）
 */
export function estimateCompactedTokens(messages) {
  if (!Array.isArray(messages)) return 0
  let chars = 0
  for (let i = 0; i < messages.length - 1; i += 1) {
    const blocks = Array.isArray(messages[i]?.content) ? messages[i].content : []
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') chars += block.text.length
    }
  }
  return chars / CHARS_PER_TOKEN
}

/**
 * 这次压缩的卡片上限：`3 + floor(token / 3000)`，天花板 15（2026-12-12 21:48 他定的口径）。
 * 上限只是「最多」，不够不必凑满；`compactionInstruction()` 里也这么写。
 *
 * @param {number} tokens - `estimateCompactedTokens()` 的结果
 * @returns {number}
 */
export function cardCapForTokens(tokens) {
  const n = Number(tokens)
  if (!Number.isFinite(n) || n <= 0) return CARD_CAP_BASE
  return Math.min(MAX_CARDS, CARD_CAP_BASE + Math.floor(n / CARD_CAP_STEP_TOKENS))
}

/**
 * 中文压缩指令（替换 `summarizer.ts:32-67` 那段英文）。
 *
 * 口径来自已定 15：语义事实 ≤3000 字 / ≤50 条，状态 ≤1000 字，历史会话不写叙述摘要；
 * 卡片字段来自已定 5/32（2026-12-16 改）：每张卡写**一条**带类型
 * `关系`（七型之一），目标只写提示里看得到的有效卡，看不到就写 —；落盘后由 host 对账补反向、记信号。
 *
 * @param {Date} [now]
 * @param {string} [timeline]
 * @param {number} [cap] - 这次压缩的卡片上限；由 `cardCapForTokens()` 按段落长度算，默认天花板
 * @param {string} [pending] - 待复核旧卡的 `<card-updates>` 块（`pendingCardsInstruction()` 生成）
 */
export function compactionInstruction(now = new Date(), timeline = '', cap = MAX_CARDS, pending = '') {
  return [
    '你是主agent记忆层的一部分，负责压缩这段对话。把上面的对话压成一份检查点，让主agent能接着往下聊，关键上下文一点不丢。',
    '',
    '只输出下面的结构，不要输出别的：',
    '',
    '## 语义事实',
    '- 只写一两年内不会变的事实（拿「三个月后还成立吗」来筛），以及主agent知道、但没写进人格的专有名词、人物、约定。今天、最近发生的事别写这节；事情里剩下的规矩、结论、偏好，几个月后还在用的才留成一条，去掉「哪天、哪会儿」的经过。一条一行，最多 50 条，合计不超过 3000 字——别为凑数写。',
    '- 只写主agent**看不到**的：人格里已经写着的、规则文件里写着的、工具说明里写着的（工具名、参数、档位、怎么调用），主agent每轮都看得到，一律不要写进这一节。工作区里的东西，主agent自己用 `pet_folder` 列一下、`read` 读一下也摸得到：一份工作区只留一句地图（根上有什么、哪几摊各管什么），文件清单、字节数/行数、文件正文都不抄；要让主agent知道「有这回事」的，一句话点到是什么、记在哪儿。',
    '- 一条一件事，先说事、再说在哪儿，别拿文件路径打头。写完把每条读一遍：这是主agent会记的，还是文件管理员会记的？文件管理员会记的删掉，或重写成主agent会说的一句话。',
    '- 越稳的越靠上：一两年不动的东西排最前，会变的往后排；这条是让请求前缀尽量不变、提高缓存命中，不是按「最近用得多」排。',
    '- 上一次检查点里仍然成立的条目，原样保留（措辞、标点、相对顺序都不改）；新事实另起一条，变了的那条才改写，过期的删掉。只有超过 50 条或 3000 字时，才按预算删条目：先删较早记下、又不重要的，再删最不重要的，删到装得下为止；不要为了省字数改写、合并或拆分仍成立的条目。写得像文件管理员在盘点文件、或像当天日志的条目不算在内：按上面的写法重写；像当天日志的挪进状态；只是换了个说法、内容没变的也别重改。',
    '- 对话里持续表现出来的新习惯、新偏好、新禁忌（不是一时情绪）可以新增或改写进语义事实；旧条和新表现冲突时按新表现改，不要新旧并存。',
    '- 例（只看写法，别照抄内容）：',
    '  - 文件管理员会写：「工作区根下有：`故事\\`（只有 `白饭小镇.md`，9323 字节）、`Keuchy塞给你的东西\\`（…）、`幻想箱\\`…；根文件有 `约定.md`、`总记录.md`…」「`知识\\` 下 12 个文件，全是叶结点无子目录。」',
    '  - 主agent会写：「主agent的东西都在工作区里：根上有约定和总记录，知识、想法箱、幻想箱、故事、回收站各管一摊；里面具体有什么，翻一下就知道。知识里正文不写日期，查哪天改了啥要看 `知识\\知识修改记录.md` 和总记录。」',
    '  - 文件管理员会写：「`知识\\动作.md` 已补：pet_dance 念不存在的名字只报名字清单；没有只看不演的开关。」',
    '  - 主agent会写：「pet_dance 念不存在的名字只会报名字清单，没有只看不演的开关；这条记在 `知识\\动作.md` 里。」',
    '',
    '## 状态',
    '- 最近心情、最近好感、关系阶段、最近在忙什么；最近几天发生、现在还在起作用的事也写在这一节（发生了什么、眼下影响什么）。只写现在和方向，不写流水账；合计不超过 1000 字。',
    '- 还没结局的事也写在这一节：答应了什么、约了什么时候、做到哪一步、什么时候该有结果。写清「到什么时候为止」，下一次压缩要拿这一节核对。',
    '',
    '<memory-cards>',
    `（现在是 ${stamp(now)}。只放已经完结的事件——有开头也有结果。还没有结局的单件事不要写卡，写进上面的状态。能拆成一系列、后面还会接着发展的事可以写卡，状态标「进行中」。最多 ${cap} 张，不够不必凑满；一件都没有就整块省略。）`,
    '',
    '## C-YYYYMMDD-HHMM｜短标题',
    '- 日期：YYYY-MM-DD HH:MM',
    '- 重要度：1～5 的整数，5 最重要',
    '- 情绪：从你能做的表情里选 1～2 个（就是系统提示里列的那组），逗号分隔；表里没有的情绪写进正文，不要自造',
    '- 表情：（可选）同一个列表里的一个词',
    '- 关键词：3～5 个，必须是对话里出现过的词',
    '- 关系：只写一条带类型的关系，写成 `类型 → 卡片ID`，类型只能是 导致／源于／取代／被取代／印证／冲突／相关 之一；目标只写本提示里看得到的有效卡 ID（例如 `<card-updates>` 里列出的待判卡），留档卡和被取代的卡不算；提示里看不到就写 —，不要凭记忆编 ID。只写你这一张卡的这一边，反向由程序补。',
    '- 状态：已结清／进行中／待验证（「进行中」只给能拆成一系列的事件用）',
    '- 来源：用户／主agent／文件，三选一',
    '- 概括：一句话',
    '- 正文：两三句，关键的原话照抄',
    '</memory-cards>',
    '',
    ...(timeline ? [timeline, ''] : []),
    '规则：',
    '- 卡片块必须原样保留 `<memory-cards>` 和 `</memory-cards>` 两个标签（复核判决块同理保留 `<card-updates>` 和 `</card-updates>`）。程序按标签收卡和判决；漏写、写错或没闭合只能走按行兜底，可能少收或收错，别赌它。',
    '- 不要写故事线，不要按「主要意图 / 技术概念 / 文件 / 报错」这类分类重排；上面那两节就是全部。',
    '- 事情本身用到的文件路径、命令、报错原文、标识符、数字、函数名要原样保留；用不到的别硬写。',
    '- 你是主agent的一部分，请尽量保持好主agent的口吻。整份检查点都用第一人称或第三人称叙述，不用第二人称：主agent自己的事写「我」或写「主agent」，用户 写「用户」；全篇不许出现「你」，也不许用「他／她」指代——检查点和卡片都要脱离上下文也能读懂。',
    '- 用户和主agent的明确要求、纠正、承诺要尽量逐字保留，特别是「以后别…」「记住…」这类。',
    `- 不要把这次压缩本身写进去，也不要提上下文被压缩。`,
    '- 只输出检查点文本：不要调用任何工具，不要做别的动作。',
    `- 写之前，把上一次检查点（${PRIOR_CHECKPOINT_TAG} 块）里的每条语义事实和每条状态都和新对话逐条对一遍：新对话没提到的算仍然成立，原样保留；只有新对话里明确说了变化、或和旧条冲突，才改写或删掉，并且要能指出是对话里的哪句话。`,
    '- 上一次的检查点块里出现过的事，不要再写卡；卡只写这段新对话里发生的事。',
    // 待复核旧卡的动态块放最末尾：不把这次才有的内容插进前面的静态前缀里。
    ...(pending ? ['', pending] : []),
  ].join('\n')
}

const textOf = (message) => {
  const blocks = Array.isArray(message?.content) ? message.content : []
  const first = blocks.find((b) => b?.type === 'text')
  return String(first?.text ?? '')
}

/**
 * 把压缩请求的最后一条（英文指令）换成中文指令。
 *
 * 只动数组元素，不动 `options` 对象本身：即使 `options` 被冻结，`options.messages` 这个
 * 现建的数组仍然可写；数组也冻住时才退回「换掉 options.messages」。
 *
 * @returns `{ swapped, via?, reason? }`；`reason` 只用于 diag，不抛错。
 */
export function swapCompactionInstruction(options, now = new Date(), timeline = '', cap = MAX_CARDS, pending = '') {
  if (!options || options.purpose !== COMPACTION_PURPOSE) return { swapped: false, reason: 'not-compaction' }
  const messages = options.messages
  if (!Array.isArray(messages) || messages.length === 0) return { swapped: false, reason: 'no-messages' }
  const last = messages[messages.length - 1]
  if (last?.role !== 'user' || !textOf(last).startsWith(ENGLISH_PREFIX)) {
    return { swapped: false, reason: 'unexpected-last' }
  }
  const replacement = { role: 'user', content: [{ type: 'text', text: compactionInstruction(now, timeline, cap, pending) }] }
  if (!Object.isFrozen(messages)) {
    messages[messages.length - 1] = replacement
    return { swapped: true, via: 'element' }
  }
  if (!Object.isFrozen(options)) {
    options.messages = [...messages.slice(0, -1), replacement]
    return { swapped: true, via: 'messages' }
  }
  return { swapped: false, reason: 'frozen' }
}

/**
 * 给压缩指令附「对话时间线」：把这次被压掉的消息按对象同一性对回会话事件，取 `event.time`。
 *
 * DSH 的请求消息本身不带时间戳（`deriveEventMessage` 把 `event.data` 原样返回），
 * 但会话日志里每个事件都有 `time`；压缩请求里的消息就是这些事件派生出来的同一批对象，
 * 所以能凭对象同一性反查到精确时间（同一套做法见 `bgx666/dsh-memory-tree` 的 README）。
 *
 * 只列 用户 的消息（卡片日期主要靠它）；时间读数、检查点、注入块都跳过。
 * 最多 120 条，超出只列最近的。拿不到 session 时返回空文本，压缩照常进行。
 *
 * `session` 参数是兜底：llm/stream 里 `ctx.get('agents')` 拿不到她时，用 pre-step 见过的
 * 那个 agent 的 session（真机 2026-12-11 01:24 第一次压就踩到了，timelineLines=0）。
 *
 * @returns {{ text: string, debug: { session: boolean, surface: number, derived: number, matched: number, users: number, error: string } }}
 */
export function compactionTimeline(ctx, options, { limit = 120, session: fallback = null } = {}) {
  const debug = { session: false, surface: 0, derived: 0, matched: 0, users: 0, error: '' }
  try {
    const session = fallback ?? ctx?.get?.('agents')?.get?.(options?.sessionId)?.session
    debug.session = !!session
    if (!session || !Array.isArray(options?.messages)) return { text: '', debug }
    const byObject = new Map()
    const byText = new Map()
    for (const seq of session.surface?.nodes ?? []) {
      debug.surface += 1
      const event = session.eventAt?.(seq)
      if (!event) continue
      const message = session.deriveEventMessage?.(event)
      if (!message) continue
      debug.derived += 1
      byObject.set(message, event)
      const text = textOf(message)
      if (text) byText.set(`${message.role}\u0000${text}`, event)
    }
    const lines = []
    for (const message of options.messages) {
      const event = byObject.get(message) ?? byText.get(`${message?.role}\u0000${textOf(message)}`)
      if (!event || event.type !== 'user/message' || !Number.isFinite(event.time)) continue
      debug.matched += 1
      const text = textOf(message).trim().replace(/\s+/g, ' ')
      if (!text || text.includes(PRIOR_CHECKPOINT_TAG) || text.startsWith('Time sampled')) continue
      debug.users += 1
      const snippet = text.length > 30 ? `${text.slice(0, 30)}…` : text
      lines.push(`- ${stamp(new Date(event.time))}：${snippet}`)
    }
    if (!lines.length) return { text: '', debug }
    const kept = lines.length > limit ? lines.slice(-limit) : lines
    const text = [
      `【对话时间线】下面是这段被压掉的对话里 用户 每条消息的真实时间${lines.length > limit ? `（只列最近 ${limit} 条）` : ''}。写卡片时「日期」按它取，不要估计；这段不要抄进输出：`,
      ...kept,
    ].join('\n')
    return { text, debug }
  } catch (err) {
    debug.error = String(err?.message ?? err)
    return { text: '', debug }
  }
}

/**
 * 从一段文本里摘掉某个标签块（连同块后的换行）。卡片块和复核判决块共用。
 *
 * 没闭合的块不动——宁可漏剥一次，也不要把后半段文本连根削掉。
 */
function stripTagBlocks(text, open, close) {
  if (typeof text !== 'string' || !text.includes(open)) return text
  let out = ''
  let from = 0
  for (;;) {
    const start = text.indexOf(open, from)
    if (start < 0) return out + text.slice(from)
    const end = text.indexOf(close, start)
    if (end < 0) return out + text.slice(from)
    out += text.slice(from, start)
    from = end + close.length
    while (text[from] === '\n' || text[from] === '\r') from += 1
  }
}

/**
 * 从一段检查点文本里摘掉 `<memory-cards>` 块（连同块后的换行）。
 *
 * 没闭合的块不动——宁可漏剥一次，也不要把后半段文本连根削掉。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripCardBlocks(text) {
  return stripTagBlocks(text, CARD_OPEN, CARD_CLOSE)
}

/**
 * 卡片标题行（v3：`## C-YYYYMMDD-HHMM｜短标题`；2026-12-15 起也认记忆管理agent卡的 `Q-` 前缀）。
 *
 * 模型偶尔把分隔符写成半角 `-`（旧文件里有 7 张），也认；同一分钟的第 2 张起带 a/b/c 后缀。
 * 宽松版用来切卡和读旧文件，落盘时统一改写成 `｜`。
 */
const CARD_HEAD_LOOSE = /^##\s+([CQ]-\d{8}-\d{4})([a-z]*)\s*[｜|-]\s*(.*?)\s*$/
const CARD_HEADING = CARD_HEAD_LOOSE

/** 把一个事件的摘要块（ContentBlock[]）拼成纯文本。 */
export function blocksText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/**
 * 从检查点文本里抽出卡片块里的卡（一张卡从它的 `## C-…` 标题行到下一张之前）。
 *
 * `closed: false` 表示块开了没关（多半是输出被 max-tokens 截断）——调用方应当不落盘：
 * 只写半张卡比不写更坏。
 *
 * 2026-12-21 起：没有 `<memory-cards>` 标签时也认行首无标签卡块（`## C-…｜标题` + 字段行）；
 * 标签开了没关仍返回 `closed: false`（老规矩不变）。
 *
 * @param {string} text
 * @returns {{ cards: string[], found: boolean, closed: boolean }}
 */
export function parseCardBlock(text) {
  if (typeof text !== 'string') return { cards: [], found: false, closed: false }
  const start = text.indexOf(CARD_OPEN)
  if (start < 0) {
    const untagged = stripUntaggedLeaks(text)
    return { cards: untagged.cards, found: untagged.cards.length > 0, closed: untagged.cards.length > 0 }
  }
  const end = text.indexOf(CARD_CLOSE, start)
  if (end < 0) return { cards: [], found: true, closed: false }
  const body = text.slice(start + CARD_OPEN.length, end)
  const cards = []
  let current = null
  for (const line of body.split(/\r?\n/)) {
    if (CARD_HEADING.test(line)) {
      if (current !== null) cards.push(current.trim())
      current = line
    } else if (current !== null) current += `\n${line}`
  }
  if (current !== null) cards.push(current.trim())
  const kept = cards.filter(Boolean)
  // 模型偶尔会漏标题行；正文还在就别丢，整块当一张卡收下。
  if (!kept.length && body.trim()) kept.push(body.trim())
  return { cards: kept, found: true, closed: true }
}

/* ---------------- 无标签泄漏兜底（2026-12-21） ----------------
 * 实测（163 个旧压缩摘要，证据在 _scratch\verify\2026-12-21\leak\）：压缩器有时不写
 * <memory-cards>/<card-updates> 标签，直接把卡片块和判决行写进检查点尾部：
 *   · 卡片块：行首 `## C-YYYYMMDD-HHMM｜标题` + 若干 `- 字段：值` 行（含只有 `- 状态：`/`- 依据：` 的畸形卡）
 *   · 判决行：行首 `C-…｜状态｜依据…`（可带 `- ` 前缀，可省「依据」）
 *   · 模型自己写的引导行：`卡ID｜状态｜依据`、`卡状态判定：`、`待判卡：`
 *   · 没闭合的孤立标签行：`<memory-cards>` / `<card-updates>`
 * 这些都不能留在摘要/检查点里。做法：行首一认出泄漏块（卡标题/判决行/引导行/标签），
 * 后面直到下一个 `## ` 合法小节（`## 语义事实`/`## 状态` 等）或流结束都按「可疑尾部」剥掉；
 * 剥下来的文本里再用既有 parseCardBlock/parseCardUpdates 路径取卡和判决。
 * 正常摘要（没有这些行）逐字不变；`## 语义事实`/`## 状态` 不会被当成泄漏。
 */
const UNTAGGED_TAG_LINE = /^\s*<\/?(memory-cards|card-updates)>\s*$/
const UNTAGGED_TAG_CLOSE = /^\s*<\//
const UNTAGGED_VERDICT_LINE = /^\s*[-*]?\s*[CQ]-\d{8}-\d{4}[a-z]*\s*[｜|]\s*(已结清|进行中|待验证)\s*[｜|]/
const UNTAGGED_LEAD_LINE = /^\s*(?:[-*]\s*)?(?:卡\s*ID\s*[｜|]\s*状态\s*[｜|]\s*依据|卡状态判定|待判卡|待判的卡|判决(?:结果|行)?|复核判决)\s*[:：]?\s*$/i

/**
 * 无标签泄漏过滤器：按行喂文本，返回该保留的行；泄漏行收进内部缓冲，`result()` 给解析结果。
 * 流式（`stripUntaggedLeaksFromStream`）和整段文本（`stripUntaggedLeaks`）共用这一套逻辑。
 */
function createUntaggedLeakFilter() {
  let mode = 'normal' // normal → leak（判决/标签/引导行后）| card（卡块里）
  let buf = ''
  let pendingBlank = ''
  let found = false
  let lines = 0
  let tagLines = 0
  let leadLines = 0
  const leakLines = []
  let cardLines = []
  const cards = []

  const closeCard = () => {
    const text = cardLines.join('\n').trim()
    if (text) cards.push(text)
    cardLines = []
  }
  const strip = (content, kind) => {
    found = true
    lines += 1
    if (kind === 'tag') tagLines += 1
    if (kind === 'lead') leadLines += 1
    leakLines.push(content)
  }
  const classify = (content) => {
    if (UNTAGGED_TAG_LINE.test(content)) return 'tag'
    if (CARD_HEAD_LOOSE.test(content)) return 'card-head'
    if (UNTAGGED_VERDICT_LINE.test(content)) return 'verdict'
    if (UNTAGGED_LEAD_LINE.test(content)) return 'lead'
    if (/^##\s+/.test(content)) return 'section'
    if (content.trim() === '') return 'blank'
    return 'other'
  }
  const processLine = (raw) => {
    const content = raw.replace(/\r?\n$/, '')
    const kind = classify(content)
    if (mode === 'normal') {
      if (kind === 'blank') { pendingBlank += raw; return '' }
      if (kind === 'tag' && UNTAGGED_TAG_CLOSE.test(content)) {
        // 孤立的闭合标签：只剥标签，后面还是正常正文。
        pendingBlank = ''
        strip(content, 'tag')
        return ''
      }
      if (kind === 'card-head') {
        pendingBlank = ''
        mode = 'card'
        strip(content, 'card-head')
        cardLines.push(content)
        return ''
      }
      if (kind === 'verdict' || kind === 'tag' || kind === 'lead') {
        pendingBlank = ''
        mode = 'leak'
        strip(content, kind)
        return ''
      }
      const out = pendingBlank + raw
      pendingBlank = ''
      return out
    }
    // leak / card 模式：可疑尾部整段剥；合法小节和闭合标签结束剥离。
    if (kind === 'section') {
      if (mode === 'card') closeCard()
      mode = 'normal'
      return raw
    }
    if (kind === 'tag' && UNTAGGED_TAG_CLOSE.test(content)) {
      if (mode === 'card') closeCard()
      mode = 'normal'
      strip(content, 'tag')
      return ''
    }
    if (kind === 'card-head') {
      if (mode === 'card') closeCard()
      mode = 'card'
      strip(content, 'card-head')
      cardLines.push(content)
      return ''
    }
    if (kind === 'verdict' || kind === 'tag' || kind === 'lead') {
      if (mode === 'card') closeCard()
      mode = 'leak'
      strip(content, kind)
      return ''
    }
    if (mode === 'card') {
      strip(content, 'card-body')
      if (content.trim() !== '') cardLines.push(content)
    } else {
      strip(content, 'leak-body')
    }
    return ''
  }
  return {
    push(text) {
      buf += String(text ?? '')
      let out = ''
      for (;;) {
        const i = buf.indexOf('\n')
        if (i < 0) break
        const raw = buf.slice(0, i + 1)
        buf = buf.slice(i + 1)
        out += processLine(raw)
      }
      return out
    },
    finish() {
      let out = ''
      if (buf) { out += processLine(buf); buf = '' }
      if (mode === 'card') closeCard()
      out += pendingBlank
      pendingBlank = ''
      return out
    },
    result() {
      return {
        cards: cards.slice(),
        updates: parseCardUpdates(leakLines.join('\n')),
        found,
        lines,
        tagLines,
        leadLines,
      }
    },
  }
}

/**
 * 从一段文本里剥掉无标签泄漏（行首卡块 / 判决行 / 引导行 / 孤立标签），并把剥下来的卡和判决解析出来。
 *
 * 只从第一个泄漏行剥到下一个 `## ` 合法小节或结尾；没有泄漏行的文本原样返回（逐字不变）。
 *
 * @param {string} text
 * @returns {{ text: string, cards: string[], updates: { id: string, status: string, basis: string }[], found: boolean, lines: number, tagLines: number, leadLines: number }}
 */
export function stripUntaggedLeaks(text) {
  const filter = createUntaggedLeakFilter()
  const kept = filter.push(typeof text === 'string' ? text : '')
  const tail = filter.finish()
  return { text: kept + tail, ...filter.result() }
}

/** 卡片文件：默认按月一卷；换存储粒度只改这一处。 */
export function cardsFileName(dir = DEFAULT_CARDS_DIR, now = new Date()) {
  return joinPath(dir, `cards-${now.getFullYear()}-${pad(now.getMonth() + 1)}.md`)
}

/** v3 卡的 `- 字段：值` 行（和 `lib/recall-cards.js` 的 `FIELD` 同口径）。 */
const CARD_FIELD = /^[-*]?\s*([^：:]{1,8})[：:]\s*(.*)$/

/* ---- 卡片字段口径（2026-12-15：记忆管理agent新卡型 / 带类型关系 / 日期范围） ----
   `lib/recall-cards.js` 从本文件 import 同一套解析，别再各写一份。 */

/** 关系字段里的一条：`类型 → 目标ID`（七型：导致/源于/取代/被取代/印证/冲突/相关；同题/前提已删）。 */
const RELATION_PART = /^(导致|源于|取代|被取代|印证|冲突|相关)\s*(?:→|->)\s*([CQ]-\d{8}-\d{4}[a-z]*)\s*$/

/**
 * 关系字段 → `[{ type, target }]`。
 *
 * 规范写法 `关系：导致 → C-20261214-1319；印证 → Q-20261215-0037`；解析时容忍半角分号、
 * 无空格、`->`；认不出的片段跳过（体检那边单独报）。
 *
 * @param {string} text
 * @returns {{ type: string, target: string }[]}
 */
export function parseRelations(text) {
  const out = []
  for (const part of String(text ?? '').split(/[；;]/)) {
    const m = part.trim().match(RELATION_PART)
    if (m) out.push({ type: m[1], target: m[2] })
  }
  return out
}

/** 日期开头：`YYYY-MM-DD HH:MM`（容忍 `T`；时间可省，按 00:00）。 */
const DATE_HEAD = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/
/** 开放范围尾：`… 至今` / `… 今后`（`…` / `...` 可省；memory-cards 的规范写法带 `…`）。 */
const DATE_OPEN_TAIL = /^\s*(?:…|\.{3})?\s*(至今|今后)\s*$/
/** 闭区间尾：`起 至 止`（`…`、`起`、`止` 都可省；`起` 只在 `至` 前）。 */
const DATE_RANGE_TAIL = /^\s*(?:…|\.{3})?\s*(?:起\s*)?(?:至|到|~|～|—|–)\s*(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?\s*(?:…|\.{3})?\s*(?:止)?\s*$/

const dateMs = (m) => {
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const h = m[4] === undefined ? 0 : Number(m[4])
  const mi = m[5] === undefined ? 0 : Number(m[5])
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null
  return new Date(y, mo - 1, d, h, mi).getTime()
}

/**
 * 日期字段 → `{ kind, start, end, open, raw }`。口径跟 `lib/memory-cards.js` 的 `parseDateRange` 对齐：
 *
 *   · 点：`YYYY-MM-DD HH:MM`（`kind: 'point'`，`end = start`）
 *   · 开放范围：`… 至今`（`kind: 'open'`）/ `… 今后`（`kind: 'future'`），`…` 可省；
 *     `open: true`、`end: null`
 *   · 闭区间：`A 起 至 B 止`（`起`/`止`/`…` 可省），`kind: 'range'`
 *
 * **时间过滤只用 `start`**（`…至今/今后` 只要开始时间不晚于现在就算有效）；`end` 留给
 * 出报告 / 体检用。解析不了给 `kind: 'invalid'`、`start: null`。
 *
 * @param {string} text
 * @returns {{ kind: 'point'|'range'|'open'|'future'|'invalid', start: number|null, end: number|null, open: boolean, raw: string }}
 */
export function parseCardDate(text) {
  const raw = String(text ?? '').trim()
  const invalid = { kind: 'invalid', start: null, end: null, open: false, raw }
  const head = raw.match(DATE_HEAD)
  if (!head) return invalid
  const start = dateMs(head)
  if (start === null) return invalid
  const rest = raw.slice(head[0].length)
  const open = rest.match(DATE_OPEN_TAIL)
  if (open) return { kind: open[1] === '至今' ? 'open' : 'future', start, end: null, open: true, raw }
  const tail = rest.match(DATE_RANGE_TAIL)
  if (tail) return { kind: 'range', start, end: dateMs(tail), open: false, raw }
  return { kind: 'point', start, end: start, open: false, raw }
}

/**
 * 从一组卡里算「已被取代」的 ID 集合：自己带 `被取代 → …`，或是别的卡 `取代 →` 的目标。
 *
 * 有效卡 = 活跃卷 && 不在这个集合里（2026-12-15 口径）。活跃卷里理论上不该有这些卡
 * （工具会把它们搬去 `archive/` 归档卷）；这里防旧数据 / 半截写入。
 *
 * @param {{ id: string, relations?: { type: string, target: string }[] }[]} cards
 * @returns {Set<string>}
 */
export function supersededIds(cards) {
  const ids = new Set()
  for (const card of cards ?? []) {
    for (const rel of card?.relations ?? []) {
      if (rel?.type === '被取代') ids.add(card.id)
      else if (rel?.type === '取代' && rel.target) ids.add(rel.target)
    }
  }
  return ids
}

/**
 * 从卡文件文本里读出每张卡的字段。只复刻 `lib/recall-cards.js` 的 v3 解析，不 import 它：
 * `recall-cards.js` 已经 import 本文件的 `DEFAULT_CARDS_DIR`，反过来 import 会成环，
 * 结构检查会报环。字段口径要跟那边保持一致（2026-12-15：C-/Q-、关系、作者、来源、日期范围也读）。
 *
 * @param {string} text
 * @returns {{ id: string, title: string, date: string, dateStart: number|null, dateEnd: number|null, dateOpen: boolean, dateKind: string, status: string, summary: string, author: string, source: string, relations: { type: string, target: string }[] }[]}
 */
export function parseStoredCards(text) {
  return String(text ?? '')
    .split(/(?=^##\s+[CQ]-\d{8}-\d{4})/m)
    .map((block) => {
      const lines = String(block).split(/\r?\n/)
      const head = lines[0]?.match(CARD_HEAD_LOOSE)
      if (!head) return null
      const fields = {}
      for (const line of lines.slice(1)) {
        const m = line.match(CARD_FIELD)
        if (m) fields[m[1].trim()] = m[2].trim()
      }
      const date = parseCardDate(fields['日期'] ?? '')
      return {
        id: `${head[1]}${head[2]}`,
        title: head[3],
        date: fields['日期'] ?? '',
        dateStart: date.start,
        dateEnd: date.end,
        dateOpen: date.open,
        dateKind: date.kind,
        status: fields['状态'] ?? '',
        summary: fields['概括'] ?? '',
        author: fields['作者'] ?? '',
        source: fields['来源'] ?? '',
        relations: parseRelations(fields['关系'] ?? ''),
      }
    })
    .filter(Boolean)
}

/** 一次压缩最多附多少张待复核的旧卡（保守默认：超过就按日期留最近的）。 */
export const CARD_UPDATES_LIMIT = 20

/**
 * 生成附在压缩指令最末尾的 `<card-updates>` 块（2026-12-12 定的「办法一」：
 * 压缩器不直接改卡，只出判决，插件落盘、记忆管理agent复核）。
 *
 * 挑 `状态：进行中／待验证` 的**有效卡**（2026-12-15：跳过被取代的旧数据——自己带
 * `被取代`，或成了别的卡 `取代` 的目标；归档卷本来就不在活跃卷文本里，这里靠关系兜底），
 * 给 ID＋标题＋一句概括；没卡就返回空文本、整块不出现。
 *
 * @param {string} cardsText - 活跃卷原文
 * @param {number} [limit]
 * @returns {{ text: string, count: number, cards: object[] }}
 */
export function pendingCardsInstruction(cardsText, limit = CARD_UPDATES_LIMIT) {
  const parsed = parseStoredCards(cardsText)
  const superseded = supersededIds(parsed)
  const cards = parsed
    .filter((card) => card.status === '进行中' || card.status === '待验证')
    .filter((card) => !superseded.has(card.id))
    .sort((a, b) => (b.dateStart ?? 0) - (a.dateStart ?? 0))
    .slice(0, Math.max(0, limit))
  if (!cards.length) return { text: '', count: 0, cards: [] }
  const text = [
    UPDATES_OPEN,
    '下面是旧卡里还没结论的（状态：进行中／待验证）。只对着上面的对话判三件事，不要补别的：',
    '- 兑现了：这段对话里已经有了结果 → 状态改「已结清」。',
    '- 到点了但没提：卡上写的「到什么时候为止」已经过了，这段对话里没交代 → 状态改「待验证」。',
    '- 还没到：时间没到，也没有结果 → 状态保持原值（进行中／待验证）。',
    '每张卡输出一行，格式 `卡ID｜状态｜依据：哪一句`（卡 ID 照上面列的抄，C- 或 Q- 开头）；依据能引对话原句就引，引不到写「到点没提」或「还没到」。状态只能是 已结清／进行中／待验证。不要在这里写新卡，也不要动卡的其他字段。整块必须原样保留 <card-updates> 和 </card-updates> 标签；漏写只能按行兜底，可能漏判决。',
    '待判的卡：',
    ...cards.map((card) => `- ${card.id}｜${card.title}｜${card.summary}`),
    UPDATES_CLOSE,
  ].join('\n')
  return { text, count: cards.length, cards }
}

/** 判决文件：默认按月一卷，和卡文件分开（卡是模型产出的原文，判决只是待复核的清单）。 */
export function cardUpdatesFileName(dir = DEFAULT_CARDS_DIR, now = new Date()) {
  return joinPath(dir, `card-updates-${now.getFullYear()}-${pad(now.getMonth() + 1)}.md`)
}

/**
 * 解析 `<card-updates>` 块里的判决行：`卡ID｜状态｜依据：…`（半角 `|` 也认；2026-12-15 起
 * 记忆管理agent卡的 `Q-` ID 也认，待判卡里可能有它）。
 *
 * @param {string} body
 * @returns {{ id: string, status: string, basis: string }[]}
 */
export function parseCardUpdates(body) {
  const out = []
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]?\s*([CQ]-\d{8}-\d{4}[a-z]*)\s*[｜|]\s*([^｜|]+?)\s*[｜|]\s*(.*)$/)
    if (!m) continue
    out.push({
      id: m[1],
      status: m[2].trim(),
      basis: m[3].replace(/^依据\s*[:：]\s*/, '').trim(),
    })
  }
  return out
}

/**
 * 判决追加进 `card-updates-YYYY-MM.md`（不动卡文件）。第一次写补文件头，每批带时间注记。
 *
 * @param {object} opts
 * @param {{ id: string, status: string, basis: string }[]} opts.updates
 * @param {string} [opts.dir]
 * @param {Date} [opts.now]
 * @returns {Promise<{ file: string | null, written: number }>}
 */
export async function persistCardUpdates({ updates, dir = DEFAULT_CARDS_DIR, now = new Date() }) {
  const list = Array.isArray(updates) ? updates.filter((u) => u && typeof u.id === 'string' && u.id) : []
  if (!list.length) return { file: null, written: 0 }
  const file = cardUpdatesFileName(dir, now)
  await mkdir(dir, { recursive: true })
  let exists = true
  try { await stat(file) } catch { exists = false }
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  const head = exists ? '' : [
    `# 卡片复核 ${now.getFullYear()}-${pad(now.getMonth() + 1)}`,
    '',
    '> 压缩器按当时那段对话出的判决，插件自动落盘；卡文件不在这里改，记忆管理agent复核后自己改。',
    '',
  ].join('\n')
  const rows = list.map((u) => `- ${u.id}｜${u.status || '待验证'}｜依据：${u.basis || '—'}`)
  await appendFile(file, `${head}<!-- 批次 ${stamp} -->\n\n${rows.join('\n')}\n\n`, 'utf8')
  return { file, written: rows.length }
}

/**
 * 标题行规范化：`-` 分隔符改回 `｜`，卡内容不动。
 *
 * 模型偶尔把 `## C-20261207-1650｜标题` 写成 `## C-20261207-1650-标题`；落盘时统一改写，
 * 免得按标题行切卡、按 ID 反查时对不上。
 *
 * @param {string} card
 * @returns {string}
 */
export function normalizeCardHeading(card) {
  const text = String(card)
  const nl = text.indexOf('\n')
  const first = nl < 0 ? text : text.slice(0, nl)
  const rest = nl < 0 ? '' : text.slice(nl)
  const m = first.match(CARD_HEAD_LOOSE)
  if (!m) return text
  return `## ${m[1]}${m[2]}｜${m[3]}${rest}`
}

/**
 * 同一分钟的字母后缀：1→a、26→z、27→aa（Excel 列名那种）。
 *
 * @param {number} n
 * @returns {string}
 */
export function letterSuffix(n) {
  let s = ''
  let v = Math.floor(n)
  while (v > 0) {
    v -= 1
    s = String.fromCharCode(97 + (v % 26)) + s
    v = Math.floor(v / 26)
  }
  return s
}

/** 从一段卡片文件文本里收集已经用掉的 ID（含后缀）。 */
function collectedIds(text) {
  const ids = new Set()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(CARD_HEAD_LOOSE)
    if (m) ids.add(`${m[1]}${m[2]}`)
  }
  return ids
}

/**
 * 给一批卡分配唯一 ID（同一分钟的第 2 张起加 a/b/c…），顺手把分隔符规范成 `｜`。
 *
 * @param {string[]} cards
 * @param {Set<string>} [taken] 文件里已经用掉的 ID
 * @returns {{ cards: string[], renamed: number }}
 */
export function assignCardIds(cards, taken = new Set()) {
  const used = new Set(taken)
  const out = []
  let renamed = 0
  for (const card of cards) {
    const text = normalizeCardHeading(card)
    const nl = text.indexOf('\n')
    const first = nl < 0 ? text : text.slice(0, nl)
    const rest = nl < 0 ? '' : text.slice(nl)
    const m = first.match(CARD_HEAD_LOOSE)
    if (!m) { out.push(text); continue }
    let id = `${m[1]}${m[2]}`
    if (used.has(id)) {
      for (let i = 1; ; i += 1) {
        const candidate = `${m[1]}${letterSuffix(i)}`
        if (!used.has(candidate)) { id = candidate; renamed += 1; break }
      }
    }
    used.add(id)
    out.push(`## ${id}｜${m[3]}${rest}`)
  }
  return { cards: out, renamed }
}

/** 从落盘后的卡片文本里取最终 ID（标题行 `## C-…｜…`，撞 ID 补字母后的）；没有标题行的不算。 */
function cardIdsIn(cards) {
  const out = []
  for (const card of cards ?? []) {
    const first = String(card).split('\n', 1)[0]
    const m = first.match(CARD_HEAD_LOOSE)
    if (m) out.push(`${m[1]}${m[2]}`)
  }
  return out
}

/**
 * 把一批卡追加进记忆管理agent的工作区（同一月同一文件；第一次写时补文件头）。
 *
 * 写之前读一遍已有文件：撞 ID 的卡按 `assignCardIds` 补字母，标题行的 `-` 规范成 `｜`。
 *
 * `cardIds`（2026-12-16 新增）＝这次真正写进文件的卡的**最终 ID**（撞 ID 补字母之后、按落盘顺序），
 * 关系对账 / `pendingCardIds` 靠它；旧字段 `file/written/dropped/renamed` 不变，旧调用方不用改。
 * 没有标题行、分不到 ID 的卡不进 `cardIds`（`written` 仍照算）。
 *
 * @param {object} opts
 * @param {string[]} opts.cards
 * @param {string} [opts.dir]
 * @param {Date} [opts.now]
 * @param {number} [opts.limit]
 * @returns {Promise<{ file: string | null, written: number, dropped: number, renamed: number, cardIds: string[] }>}
 */
export async function persistCards({ cards, dir = DEFAULT_CARDS_DIR, now = new Date(), limit = MAX_CARDS }) {
  const list = Array.isArray(cards) ? cards.filter((c) => typeof c === 'string' && c.trim()) : []
  if (!list.length) return { file: null, written: 0, dropped: 0, renamed: 0, cardIds: [] }
  const kept = list.slice(0, limit)
  const dropped = list.length - kept.length
  const file = cardsFileName(dir, now)
  await mkdir(dir, { recursive: true })
  let exists = true
  try { await stat(file) } catch { exists = false }
  const existing = exists ? await readFile(file, 'utf8') : ''
  const assigned = assignCardIds(kept, collectedIds(existing))
  const cardIds = cardIdsIn(assigned.cards)
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  const head = exists ? '' : [
    `# 记忆卡 ${now.getFullYear()}-${pad(now.getMonth() + 1)}`,
    '',
    '> 压缩器自动产出、插件落盘。卡片格式 v3；整理归记忆管理agent。',
    '',
  ].join('\n')
  const batch = [
    `<!-- 批次 ${stamp}${dropped ? `，超上限丢了 ${dropped} 张` : ''} -->`,
    '',
    assigned.cards.join('\n\n'),
    '',
  ].join('\n')
  await appendFile(file, `${head}${batch}`, 'utf8')
  return { file, written: assigned.cards.length, dropped, renamed: assigned.renamed, cardIds }
}

/**
 * 从压缩**响应流**里把某个标签块剪掉，块内容交给 `onBody(body, closed)`（卡片块 / 复核判决块共用）。
 *
 * 标签可能被拆到多个 delta 里，所以每个 `index` 各留一截 hold；有的装配器还会把整段文本
 * 再放进 `block-end`，那个分支也要改，并用 `captured` 防止同一次收两遍。
 */
function stripTagBlockFromStream(upstream, open, close, hooks = {}) {
  return (async function* filtered() {
    const states = new Map()
    let body = ''
    let closed = false
    // 2026-12-21：text-delta 路径里块开了没关时，流末尾要把块内已捕获的内容回吐给后面的无标签兜底层
    // （block-end 路径的 stripTagBlocks 本来就原样留着未闭合块，这里对齐它；闭合路径行为不变）。
    let openFrom = 0
    const blockEndOpen = new Set()
    for await (const chunk of upstream) {
      if (chunk?.type === 'text-delta') {
        const st = states.get(chunk.index) ?? { hold: '', inBlock: false, captured: false }
        let buf = st.hold + String(chunk.text ?? '')
        st.hold = ''
        let out = ''
        for (;;) {
          if (!st.inBlock) {
            const i = buf.indexOf(open)
            if (i >= 0) {
              out += buf.slice(0, i)
              buf = buf.slice(i + open.length)
              st.inBlock = true
              openFrom = body.length
              continue
            }
            const keep = Math.min(buf.length, open.length - 1)
            out += buf.slice(0, buf.length - keep)
            st.hold = buf.slice(buf.length - keep)
            break
          }
          const i = buf.indexOf(close)
          if (i >= 0) {
            body += buf.slice(0, i)
            st.captured = true
            closed = true
            buf = buf.slice(i + close.length)
            st.inBlock = false
            continue
          }
          const keep = Math.min(buf.length, close.length - 1)
          body += buf.slice(0, buf.length - keep)
          st.hold = buf.slice(buf.length - keep)
          break
        }
        states.set(chunk.index, st)
        if (out) yield { ...chunk, text: out }
        continue
      }
      if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && String(chunk.block.text ?? '').includes(open)) {
        const raw = String(chunk.block.text)
        const start = raw.indexOf(open)
        const end = raw.indexOf(close, start)
        const stEnd = states.get(chunk.index)
        // 流里已经剪过一遍的就别再收一次（有的装配器两处都看）
        if (!stEnd?.captured) {
          if (end >= 0) { body += raw.slice(start + open.length, end); closed = true }
          else { body += raw.slice(start + open.length); blockEndOpen.add(chunk.index) }
        }
        // block-end 里闭合了、delta 里却还挂着 inBlock：以闭合为准（不然末尾会把这段内容重复回吐）。
        if (end >= 0 && stEnd) { stEnd.inBlock = false; stEnd.hold = '' }
        yield { ...chunk, block: { ...chunk.block, text: stripTagBlocks(raw, open, close) } }
        continue
      }
      yield chunk
    }
    for (const [index, st] of states) {
      if (!st.inBlock && st.hold) yield { type: 'text-delta', index, text: st.hold }
    }
    // 纯 text-delta 流里块开了没关：把块内已捕获的内容回吐（closed=false 照旧不落盘，由无标签兜底层剥掉并收卡）。
    // 已有 block-end 带着未闭合块原文的，不重复回吐（那段原文由 block-end 分支原样带下去）。
    const openStates = [...states.entries()].filter(([, st]) => st.inBlock)
    // 同一条流里已经有闭合块（closed=true）就别回吐：那段的卡/判决已按标签路径收过，回吐会重复落盘。
    if (!closed && openStates.length && !openStates.every(([index]) => blockEndOpen.has(index))) {
      const pending = body.slice(openFrom) + openStates.map(([, st]) => st.hold).join('')
      if (pending) yield { type: 'text-delta', index: openStates[0][0], text: pending }
    }
    if (hooks.onBody) hooks.onBody(body, closed)
  })()
}

/**
 * 从压缩**响应流**里把 `<memory-cards>` 块剪掉，卡片顺手交出去落盘（2026-12-10 22:2x 改的口子）。
 *
 * 为什么不在 `agent/pre-step` 剥：那个事件的 `payload.messages` / `decision.messages` 只是
 * **这一步要进去的 user 消息**，历史里的检查点不在里面，剥不到；普通请求的 `options` 又是
 * deep-frozen 的（`llm/stream` 契约写明 mutation throws），改不了。唯一能改的是压缩那次**输出**：
 * 在它落成检查点之前剪掉，卡片从流里收下来写文件。
 *
 * @param {AsyncIterable<object>} upstream
 * @param {{ onBody?: (body: string, closed: boolean) => void }} [hooks] - 也认旧的 `onCards`，见下
 */
export function stripCardsFromStream(upstream, hooks = {}) {
  const onBody = hooks.onBody ?? hooks.onCards
  return stripTagBlockFromStream(upstream, CARD_OPEN, CARD_CLOSE, { onBody })
}

/**
 * 从压缩响应流里把 `<card-updates>` 判决块剪掉（2026-12-12 定的「办法一」：判决落独立文件，
 * 检查点里不留）。标签拆到多个 delta 也认。
 *
 * @param {AsyncIterable<object>} upstream
 * @param {{ onBody?: (body: string, closed: boolean) => void }} [hooks]
 */
export function stripCardUpdatesFromStream(upstream, hooks = {}) {
  return stripTagBlockFromStream(upstream, UPDATES_OPEN, UPDATES_CLOSE, hooks)
}

/**
 * 从压缩响应流里剥掉**无标签**泄漏（2026-12-21 加；实测压缩器有时漏写标签，见上面兜底注释）。
 *
 * 按行识别无标签卡块/判决行/引导行/孤立标签（和 `stripUntaggedLeaks` 同一套状态机），
 * 剥下来的卡和判决在流结束时一次性交给 `onLeaks`。它串在标签剥离后面：闭合标签的内容
 * 已被前两层剪走，不会重复落盘；标签没闭合时前两层不落盘，内容（block-end 里原样带着的，
 * 或 delta 流在末尾回吐的）交给这一层剥掉并收卡。
 * 同一个 block 既有 text-delta 又有 block-end 时只从一处收集（优先 text-delta），免得落两遍。
 *
 * @param {AsyncIterable<object>} upstream
 * @param {{ onLeaks?: (leaks: { cards: string[], updates: { id: string, status: string, basis: string }[], found: boolean, lines: number, tagLines: number, leadLines: number }) => void }} [hooks]
 */
export function stripUntaggedLeaksFromStream(upstream, hooks = {}) {
  return (async function* filtered() {
    const filters = new Map()
    const blocks = new Map()
    const filterOf = (index) => {
      let f = filters.get(index)
      if (!f) { f = createUntaggedLeakFilter(); filters.set(index, f) }
      return f
    }
    const all = { cards: [], updates: [], found: false, lines: 0, tagLines: 0, leadLines: 0 }
    const add = (res) => {
      if (!res?.found) return
      all.found = true
      all.cards.push(...res.cards)
      all.updates.push(...res.updates)
      all.lines += res.lines
      all.tagLines += res.tagLines
      all.leadLines += res.leadLines
    }
    for await (const chunk of upstream) {
      if (chunk?.type === 'text-delta') {
        const f = filterOf(chunk.index)
        const out = f.push(chunk.text)
        if (out) yield { ...chunk, text: out }
        continue
      }
      if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
        const res = stripUntaggedLeaks(chunk.block.text)
        blocks.set(chunk.index, res)
        yield res.text === chunk.block.text ? chunk : { ...chunk, block: { ...chunk.block, text: res.text } }
        continue
      }
      yield chunk
    }
    const tails = []
    for (const [index, f] of filters) {
      const tail = f.finish()
      if (tail) tails.push({ type: 'text-delta', index, text: tail })
      const res = f.result()
      const block = blocks.get(index)
      // 一个 block 两处都有：delta 剥到东西就以 delta 为准，否则用 block-end 的（block-end 通常是整段重放）。
      add(!res.found && block?.found ? block : res)
    }
    for (const [index, res] of blocks) {
      if (filters.has(index)) continue
      add(res)
    }
    for (const t of tails) yield t
    if (all.found && hooks.onLeaks) hooks.onLeaks(all)
  })()
}

/* ---------------- 保留 5000：自己算范围，调 `compactRegion`（2026-12-10 已定 37） ----------------

   `/compact`（`compactNow`）把 retain 硬写成 0（`dsh-compaction-basic/src/index.ts:418-422`），
   `PET_PRESET` 里配的 `retainTokens: 5000` 只有自动压力路径会读（`:354`），所以那条路保不住 5000。
   这里改成插件自己算：每轮第一步判门，然后在 surface 上切「尾巴 ≥5000」的范围，
   调 `compaction.compactRegion(start, end, agent)`。

   为什么要 pre-step：`compactRegion` 用 `owner: 'current-turn'`（`index.ts:382-397`），要有开着的
   turn；idle 时调不了。为什么只在 `step === 1` 判：一轮可能跑很久，光看「距上一条消息」会越跑越久，
   在轮中压一次会把当轮的对话切碎。 */

/**
 * 触发门槛：历史会话（surface 节点合计）超过这么多 token 才压。
 *
 * 2026-12-13 23:22 用户 定 7000（原 12000）。**单位是 `tokenMeter` 的估算 token**：
 * 它按 4 字/token 算（`dsh-token-meter/src/estimate.ts:12-13`），真机实测真实 API token
 * ≈ meter 的 1.7–1.9 倍。7000 meter ≈ 2.8 万汉字 ≈ 12.7k 真实 token，约等于当初
 * 「12k 触发」的本意（已定 18 那个数是按 1 token ≈ 1.5 字估的）。
 */
export const TRIGGER_TOKENS = 7000
/** 压完保留的原文：尾巴至少留这么多 token。2026-12-13 23:22 定 5000（原 8000）：5000 meter ≈ 2 万汉字 ≈ 9k 真实 token，约等于原意「8k 留」。 */
export const RETAIN_TOKENS = 5000
/** 范围里有上一次的检查点时，新聊的内容至少要这么多 token 才值得压（否则检查点占大头，压了也不会更小）。 */
export const MIN_NEW_TOKEN = 300
/** 距上一条消息至少这么久，才算「轮间空档」。已定 18。 */
export const IDLE_MS = 20 * 60 * 1000
/** 上下文分档（已定 30）：按**字数**（surface 可见字符数，不是 token）；按 用户 12-28 的等比口径，5%/8%/12% 对应 7.5w/12w/18w 字。 */
export const ENERGY_LOW_CHARS = 75_000
export const ENERGY_MID_CHARS = 120_000
export const ENERGY_HIGH_CHARS = 180_000
/** 各档空档：<7.5w 20 分钟、7.5-12w 10 分钟、12-18w 与 >18w 2 分钟；`[pet.energy]` 句子（下标 = tier）。 */
export const ENERGY_IDLE_MS = [IDLE_MS, 10 * 60 * 1000, 2 * 60 * 1000, 2 * 60 * 1000]
export const ENERGY_LINES = ['你现在很有精神', '你有点累了，还能硬撑一会', '你现在很累了', '你必须休息了']
/** 空闲自动压缩的巡检间隔：60 秒一跳。 */
export const AUTO_TICK_MS = 60 * 1000
/** 上下文字符数落在哪一档（按 12w≈8% 等比换算的 5/8/12%）：0=<7.5w，1=7.5-12w，2=12-18w，3=>=18w。 */
export function energyTier(surfaceCharsOfContext) {
  const chars = Number(surfaceCharsOfContext) || 0
  if (chars < ENERGY_LOW_CHARS) return 0
  if (chars < ENERGY_MID_CHARS) return 1
  if (chars < ENERGY_HIGH_CHARS) return 2
  return 3
}
/** 这一档没有消息多久后自动压缩（毫秒）。 */
export function energyIdleMs(surfaceCharsOfContext) {
  return ENERGY_IDLE_MS[energyTier(surfaceCharsOfContext)]
}
/** 注入给她的 `[pet.energy]` 文本；字数按估值写（1 位小数、整万不写 .0）。 */
export function energyNoteText(surfaceCharsOfContext) {
  const chars = Math.max(0, Math.round(Number(surfaceCharsOfContext) || 0))
  const tier = energyTier(chars)
  const amount = chars >= 10_000 ? `${Number((chars / 10_000).toFixed(1))}万` : String(chars)
  return `[pet.energy] 当前上下文约${amount}字，${ENERGY_LINES[tier]}。`
}
/** 一条消息的可见字符数：和 tokenMeter 取字数一致（text/reasoning 取正文，tool-call 取 name+arguments，其它 JSON）；不算结构开销。 */
export function messageCharCount(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  let chars = 0
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') chars += block.text.length
    else if (block.type === 'tool-call') chars += String(block.name ?? '').length + String(block.arguments ?? '').length
    else if (block.type === 'image') { const { offloaded: _offloaded, ...reference } = block; chars += JSON.stringify(reference).length }
    else chars += JSON.stringify(block).length
  }
  return chars
}
/** 当前上下文字数：surface 节点可见字符之和（含系统提示/历史/检查点/reasoning/工具结果，不含工具 schema 与结构开销）。 */
export function surfaceCharsOf(session, nodes = session?.surface?.nodes ?? []) {
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') return 0
  let chars = 0
  for (const seq of nodes) {
    let event
    try { event = session.eventAt(seq) } catch { continue }
    if (!event || !['system/message', 'user/message', 'assistant/message', 'tool/result'].includes(event.type)) continue
    chars += messageCharCount(event.data?.message ?? event.data)
  }
  return chars
}

/**
 * 压缩失败后的退避重试（2026-12-17 下一步 9，用户 14:17「12都同意」）。
 *
 * 只对传输类失败（至少 `DeepSeek Messages transport failed`；12-17 13:31 真机那次）重试；
 * 间隔约 60 秒；同一次失败（同一条「他上一条消息」）最多重试 `COMPACT_MAX_RETRIES` 次，
 * 超过就停，等他发新消息或下次空档。成功后清状态。
 */
export const COMPACT_RETRY_MS = 60 * 1000
export const COMPACT_MAX_RETRIES = 3

/**
 * 哪些压缩失败值得退避重试：至少 `DeepSeek Messages transport failed`，同类传输错误也认。
 * 收缩护栏（not smaller than...）、参数错、超时等不重试。
 */
export function isRetryableCompactionError(message) {
  return /transport failed|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String(message ?? ''))
}

/**
 * 空闲时该不该压（纯函数，冒烟直接测）。
 *
 * 2026-12-12 20:1x 用户 定的触发方式：条件一满足就自动压，不等他下一句。
 * 「他每发一句就重置」用 `lastUserAt`（**他真发的**上一条消息时间）现算，不另记状态，
 * 所以 DSH 重启后第一跳也能从会话日志里接着算。
 * `lastAttempt` 是上一次巡检试过的那条消息——同一条消息只试一次，免得压完还超 7000 时
 * 每 60 秒重开一轮。**失败重试**不靠它放行：`autoTick` 另记一份退避状态，到点重试时
 * 传 `lastAttempt = 0`，最多 `COMPACT_MAX_RETRIES` 次（2026-12-17 下一步 9）。
 *
 * @param {object} input
 * @param {number} input.now
 * @param {number} input.lastUserAt - 他上一条消息的时间；0 表示还没有
 * @param {number} input.surfaceTokens - surface 上的估算 token 数（只用于 >7000 触发门槛）
 * @param {number} input.surfaceChars - 当前上下文字数（空档分档按它算）
 * @param {number} [input.lastAttempt] - 上一次巡检试到的那条消息时间
 * @param {number} [input.idleMs]
 * @param {number} [input.triggerTokens]
 * @returns {{ go: boolean, reason: string }} reason: '' / 'no-user' / 'seen' / 'gap' / 'tokens'
 */
export function autoCompactDecision({
  now, lastUserAt, surfaceTokens, surfaceChars = 0, lastAttempt = 0,
  idleMs = null, triggerTokens = TRIGGER_TOKENS,
}) {
  if (!lastUserAt) return { go: false, reason: 'no-user' }
  if (lastUserAt <= lastAttempt) return { go: false, reason: 'seen' }
  // 已定 30：空档门槛按上下文字数分档（<7.5w 20 分钟 / 7.5-12w 10 分钟 / 12-18w 与 >18w 2 分钟）。
  const gapMs = idleMs == null ? energyIdleMs(surfaceChars) : idleMs
  if (now - lastUserAt < gapMs) return { go: false, reason: 'gap' }
  if (surfaceTokens < triggerTokens) return { go: false, reason: 'tokens' }
  return { go: true, reason: '' }
}

/**
 * `/compact8k` 借 turn 用的暗号。
 *
 * `compactRegion` 要有开着的 turn，手动压缩时 agent 是 idle 的，调不了；所以命令先往她的
 * 收件箱塞一条只带这个暗号的消息，让她开一轮，`agent/pre-step` 里认出来、压完就**把整条消息
 * 丢掉**（返回空消息列表）——那一轮不会调用模型，这条消息也不会进会话日志、不会进请求。
 */
export const MANUAL_MARK = '[compact8k]'

/** 这一批要进 step 的消息里有没有那条借 turn 的暗号消息。 */
export function hasManualMark(messages) {
  if (!Array.isArray(messages)) return false
  return messages.some((message) => {
    if (message?.role !== 'user' || !Array.isArray(message.content)) return false
    return message.content.some((block) => block?.type === 'text' && String(block.text ?? '').startsWith(MANUAL_MARK))
  })
}

/**
 * 自动 user 消息的前缀：插件/宿主塞进去的，不算「他说的」，不重置 20 分钟空档。
 *
 * 2026-12-17 下一步 9（用户 14:17「12都同意」）：`[wake]`（`source.kind` 也是 `user`）、
 * 自动提醒（`[SCHEDULE REMINDER BATCH]`）、正文被吞时的 `[正文]` 催话，以及旧格式的
 * 注入/召回块都跳过。**`[touch]` 不在这里**：摸/戳仍算互动（照旧会重置空档）。
 * `MANUAL_MARK`（`/compact8k` 暗号）也不跳：它正常不进日志，万一进了照旧按他的消息算。
 */
const AUTO_USER_SKIP_PREFIXES = [
  '[wake]', '[SCHEDULE REMINDER BATCH]', '[正文]', '[pet.', '[记忆]', 'Time sampled', '你想起了几件事',
]

/** 一条 user/message 事件的第一个非空文本块；读不到就是空串。 */
const eventFirstText = (event) => {
  const blocks = event?.data?.message?.content ?? event?.data?.content ?? event?.content ?? []
  if (!Array.isArray(blocks)) return ''
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const text = block.text.trimStart()
    if (text) return text
  }
  return ''
}

/**
 * 他上一条消息的时间（`user/message` 且 `source.kind === 'user'`，跳过自动 user 消息）。
 *
 * 查**整条会话日志**，不是 surface：压缩会把旧消息从 surface 上换掉，可他确实在那个时刻说过话，
 * 「20 分钟空档」不该因为一次压缩就重新计时。检查点（`compact-checkpoint`）、runtime-context、
 * time-context 都不是他说的，跳过。`[wake]` / 自动提醒这些 `source.kind` 也是 `user` 的消息
 * 同样跳过（见 `AUTO_USER_SKIP_PREFIXES`）；`[touch]` 仍算互动。
 *
 * 只看**第一个非空文本块**的前缀，不能看任意块：旧的注记是并进他这条消息、追加在后面的，
 * 看后面的块会把「他说了话 + 带了 `[pet.mood]` 注记」整条误判成自动消息。
 *
 * @param {object} session
 * @returns {number} 毫秒时间戳；没有就是 0
 */
export function lastUserMessageAt(session) {
  const events = typeof session?.ownEvents === 'function' ? session.ownEvents() : null
  if (!Array.isArray(events)) return 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const kind = event.data?.source?.kind ?? event.data?.message?.source?.kind
    if (kind !== 'user') continue
    const text = eventFirstText(event)
    if (text && AUTO_USER_SKIP_PREFIXES.some((prefix) => text.startsWith(prefix))) continue
    return Number(event.time) || 0
  }
  return 0
}

/**
 * surface 上每个「切点」是不是工具配对平衡的：`cuts[i]` = 第 i 个节点之前能不能切。
 *
 * 和 `dsh-compaction/src/tool-pairing.ts` 同一套折法：assistant 的一条消息带几个
 * `tool-call` 就加几，`tool/result` 减一；开着的调用跨过切点就不许切。
 *
 * @param {object} session
 * @param {number[]} [nodes]
 * @returns {boolean[]} 长度 = nodes.length + 1
 */
export function surfaceCuts(session, nodes = session?.surface?.nodes ?? []) {
  const cuts = new Array(nodes.length + 1).fill(true)
  let open = 0
  for (let index = 0; index < nodes.length; index += 1) {
    const event = session?.eventAt?.(nodes[index])
    if (event?.type === 'assistant/message') {
      const blocks = event.data?.message?.content
      if (Array.isArray(blocks)) {
        for (const block of blocks) if (block?.type === 'tool-call') open += 1
      }
    } else if (event?.type === 'tool/result') {
      open -= 1
    }
    cuts[index + 1] = open === 0
  }
  return cuts
}

/**
 * 选要压的范围：从尾往前把节点 token 累加到 `retainTokens`，再往前挪到工具配对平衡的切点。
 *
 * 这就是 `dsh-compaction-basic/src/region.ts:117-155` 的 `selectCompactableRange`，
 * 只是 retain 由调用方给（`compactNow` 那边是硬写的 0）。surface 节点 0 如果是系统消息，
 * 不选进范围。
 *
 * @param {object} session
 * @param {{ nodes: { seq: number, tokens: number }[] }} measurement - `ctx.tokenMeter.measure(session)`
 * @param {number} [retainTokens]
 * @returns {{ start: number, end: number, keepFrom: number, retainedTokens: number } | null}
 *
 * `retainedTokens` 报的是**切点对齐之后**实际留下的尾巴（`priced[keepFrom..]` 的和），
 * 不是第一次累加到 ≥ `retainTokens` 那一刻的值——后者会少报工具配对挪出来的节点
 * （2026-12-13 真机那次报 15,842、实际 15,881，少报 39；用户 23:3x 点头按实际值报）。
 */
export function selectRetainedRange(session, measurement, retainTokens = RETAIN_TOKENS) {
  const priced = measurement?.nodes
  const nodes = session?.surface?.nodes
  if (!Array.isArray(priced) || !Array.isArray(nodes) || priced.length === 0) return null
  if (priced.length !== nodes.length) return null
  for (let index = 0; index < nodes.length; index += 1) {
    if (priced[index]?.seq !== nodes[index]) return null
  }
  const firstIdx = session?.eventAt?.(nodes[0])?.type === 'system/message' ? 1 : 0
  let accumulated = 0
  let keepFrom = priced.length
  for (let index = priced.length - 1; index >= 0; index -= 1) {
    accumulated += Number(priced[index]?.tokens) || 0
    keepFrom = index
    if (accumulated >= retainTokens) break
  }
  if (keepFrom <= firstIdx) return null
  const cuts = surfaceCuts(session, nodes)
  while (keepFrom > firstIdx && !cuts[keepFrom]) keepFrom -= 1
  if (keepFrom <= firstIdx) return null
  // 按最终切点重算上报的保留量：上面 `accumulated` 只用来判「够不够 retainTokens」，
  // 切点被 cut 对齐往前挪过之后，实际留下的尾巴更长，报那个旧值会偏小。
  let retainedTokens = 0
  for (let index = keepFrom; index < priced.length; index += 1) {
    retainedTokens += Number(priced[index]?.tokens) || 0
  }
  return {
    start: nodes[firstIdx],
    end: nodes[keepFrom - 1],
    keepFrom,
    retainedTokens,
  }
}

/**
 * 把一次 `selectRetainedRange()` 的结果拆开，给 `/pets/diag` 复盘用。
 *
 * 为什么要这个：`retainedTokens` 现在是「切点对齐之后实际留下的尾巴」（`priced[keepFrom..]` 的和），
 * 但它仍可能远大于目标——只要跨过去的那一个节点本身就很大。2026-12-13 22:15 真机那次
 * （用户 22:46 问「是不是把语义事实/状态这些固定 token 也算进去了」）就是这样：
 * 跨节点是一条 10,632 token 的 `schedule_list` 工具结果（42,495 字），尾巴剩下的 41 个节点
 * 只有 5,210 token，于是 15,842 是「10,632 + 5,210」，不是固定前缀。只留一个
 * `lastRetainedTokens` 分不清这两种情况，所以把**跨节点、它后面还剩多少、cut 挪没挪**记下来。
 *
 * 只读纯函数：不改切法，只重算一遍 `measurement.nodes` 的和。`retainedSumAfterCut`
 * 应该和 `selectRetainedRange()` 报的 `retainedTokens` 相等（冒烟有断言钉住）。
 *
 * @param {object} session
 * @param {{ surfaceTokens?: number, nodes: { seq: number, tokens: number }[] }} measurement
 * @param {{ keepFrom: number, retainedTokens: number }} range - `selectRetainedRange()` 的返回
 * @param {number} [retainTokens]
 * @returns {{
 *   surfaceTokens: number, nodes: number, keepFrom: number, rawKeepFrom: number,
 *   cutMoved: number, crossSeq: number | null, crossTokens: number,
 *   tailAfterCrossingTokens: number, retainedSumAfterCut: number, reportedTokens: number,
 *   systemTokens: number, compactedTokens: number,
 * } | null}
 */
export function describeRetainedRange(session, measurement, range, retainTokens = RETAIN_TOKENS) {
  const priced = measurement?.nodes
  const nodes = session?.surface?.nodes
  if (!Array.isArray(priced) || !Array.isArray(nodes) || !range) return null
  if (priced.length !== nodes.length || priced.length === 0) return null
  if (!Number.isInteger(range.keepFrom) || range.keepFrom <= 0 || range.keepFrom >= priced.length) return null
  const sum = (from, to) => {
    let total = 0
    for (let index = from; index < to; index += 1) total += Number(priced[index]?.tokens) || 0
    return total
  }
  const firstIdx = session?.eventAt?.(nodes[0])?.type === 'system/message' ? 1 : 0
  // 复算「没被 cut 对齐改过」的原始切点：range.keepFrom 是 surfaceCuts 往前挪过之后的。
  let rawKeepFrom = priced.length
  let accumulated = 0
  for (let index = priced.length - 1; index >= 0; index -= 1) {
    accumulated += Number(priced[index]?.tokens) || 0
    rawKeepFrom = index
    if (accumulated >= retainTokens) break
  }
  return {
    surfaceTokens: Number(measurement.surfaceTokens) || 0,
    nodes: priced.length,
    keepFrom: range.keepFrom,
    rawKeepFrom,
    cutMoved: Math.max(0, rawKeepFrom - range.keepFrom),
    crossSeq: priced[rawKeepFrom]?.seq ?? null,
    crossTokens: Number(priced[rawKeepFrom]?.tokens) || 0,
    tailAfterCrossingTokens: sum(rawKeepFrom + 1, priced.length),
    retainedSumAfterCut: sum(range.keepFrom, priced.length),
    reportedTokens: Number(range.retainedTokens) || 0,
    systemTokens: firstIdx === 1 ? Number(priced[0]?.tokens) || 0 : 0,
    compactedTokens: sum(firstIdx, range.keepFrom),
  }
}

/**
 * 量一下这段范围里「上一次的检查点」占多少、真正新聊的内容占多少。
 *
 * 真机上 2026-12-11 01:29 踩到：范围 = 上一次的检查点 + 他一句「感觉怎么样」（加时间读数和她一句回复），
 * 总计 608 token，新内容只有一百来 token；再压一次产出 632 token 的检查点，DSH 的收缩护栏直接报
 * `summary is not smaller than the shadowed content (632 >= 608)`。检查点本身占了大头时，压了也不会更小。
 *
 * @param {object} session
 * @param {{ start: number, end: number }} range
 * @param {{ nodes: { seq: number, tokens: number }[] }} measurement
 * @returns {{ checkpointTokens: number, otherTokens: number, allCheckpoint: boolean } | null}
 */
export function checkpointSpanInfo(session, range, measurement) {
  const nodes = session?.surface?.nodes
  const priced = measurement?.nodes
  if (!Array.isArray(nodes) || !Array.isArray(priced) || priced.length !== nodes.length || !range) return null
  const from = nodes.indexOf(range.start)
  const to = nodes.indexOf(range.end)
  if (from < 0 || to < from) return null
  let checkpointTokens = 0
  let otherTokens = 0
  let allCheckpoint = true
  for (let index = from; index <= to; index += 1) {
    const event = session.eventAt?.(nodes[index])
    const isCheckpoint = event?.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint'
    const tokens = Number(priced[index]?.tokens) || 0
    if (isCheckpoint) checkpointTokens += tokens
    else {
      otherTokens += tokens
      allCheckpoint = false
    }
  }
  return { checkpointTokens, otherTokens, allCheckpoint }
}

/**
 * 挂到宿主上。
 *
 * @param {object} deps
 * @param {object} deps.ctx - 插件上下文（要有 `on`）
 * @param {object} [deps.diag] - `/pets/diag` 里能看到的诊断对象
 * @param {() => string | null} [deps.getBoundSessionId] - 她绑的会话；返回空就不碰任何请求
 * @param {() => number} [deps.now] - 现在（毫秒；冒烟钉死时钟用，退避重试按它算）
 * @param {string} [deps.cardsDir] - 卡片落盘目录（默认 `DEFAULT_CARDS_DIR`）
 * @param {(writtenCount: number, meta?: { cardIds: string[], file: string, dropped: number, renamed: number }) => void | Promise<void>} [deps.onCardsPersisted] - 卡片真正落盘成功
 *   后调一次（报这次写了几张 + 新卡最终 ID/元数据）；两条落盘路径都调，关系对账/重建索引/唤醒由 host 侧接。
 *   回调抛错只记 diag，不影响落盘计数；返回 Promise 的话不 await（唤醒别卡住压缩流）。
 */
export function createMemoryAdmin({ ctx, diag, getBoundSessionId, cardsDir = DEFAULT_CARDS_DIR, onCardsPersisted = null, note = null, now = () => Date.now() }) {
  const stats = {
    swaps: 0, blocked: 0, unexpected: 0, lastAt: 0, lastVia: '', timelineLines: 0, timelineDebug: null,
    stripped: 0, stripTurns: 0, lastStripAt: 0,
    streamStrips: 0,
    /* 无标签泄漏兜底（2026-12-21）：漏写标签的卡片块/判决行被剥掉的流次数、行数、解析出的卡和判决数；
       事件兜底（compaction/summary）里用无标签解析补落盘的次数单独记 untaggedRecoveries。 */
    untaggedStrips: 0, untaggedLines: 0, untaggedCards: 0, untaggedUpdates: 0, untaggedRecoveries: 0,
    cards: 0, cardBatches: 0, cardErrors: 0, lastCardAt: 0, lastCardFile: '',
    /* 落盘成功后的回调（2026-12-15：host 侧接检查程序/唤醒）：调了几次、抛错几次分开记。 */
    cardPersistNotifies: 0, cardPersistNotifyErrors: 0, lastCardPersistNotifyError: '',
    /* 压缩保留的触发器（已定 37）：每轮第一步看一眼，四道门各自的计数分开记，
       免得「为什么没压」只能靠猜。 */
    preSteps: 0, skipGap: 0, skipTokens: 0, skipRange: 0, skipEngine: 0, skipOnlyCheckpoint: 0, skipTooLittle: 0, skipRetryWait: 0,
    compactions: 0, compactionErrors: 0, lastCompactionAt: 0,
    lastSurfaceTokens: 0, lastRetainedTokens: 0, lastCompactedSeqs: '', lastCompactionError: '',
    lastUserAt: 0, lastGapMs: -1,
    /* `lastSurfaceTokens` 是「最近一次量到的」，不是压缩那一刻的：真机上 22:15:03 那次压完，
       22:19:01 另一轮的 pre-step 又把它改写成压后的值，回头拿它和 lastRetainedTokens 相减会算出
       「只压掉 1,749」。所以补两个来源字段，并把跨 5000 的那个节点拆出来（见 describeRetainedRange）。 */
    lastSurfaceAt: 0, lastSurfaceVia: '', retainDebug: null,
    /* 空闲自动压缩（2026-12-12 20:1x 起的触发方式）：巡检次数、真正开轮的次数、
       最近一次没压的原因、这次是谁压的（timer / command / prestep）。 */
    autoTicks: 0, autoFires: 0, autoSkips: 0, autoLastSkip: '', autoLastAt: 0,
    lastCompactionVia: '',
    /* 上下文分档与 [pet.energy]（已定 30）：当前档、最近字数、跳变次数、已排队注记。 */
    energyTier: null, energyChars: 0, energyAt: 0, energyJumps: 0, energyNotes: 0,
    energyLastText: '', energyLastVia: '', energyErrors: 0, energyLastError: '', lastIdleMs: 0,
    /* 压缩失败退避重试（2026-12-17 下一步 9）：`compactRetries` 是本次失败已发起的重试次数
       （成功/换了一条他的消息后清 0）；`compactNextRetryAt` 是下次重试时刻（0 = 没有）；
       `compactLastRetryAt` 保留最近一次发起重试的时刻，方便事后看「重试过」。 */
    compactRetries: 0, compactNextRetryAt: 0, compactLastRetryAt: 0,
    commandScope: '', commandError: '',
    /* 溢出恢复（交接未定 17 剩的那条）：溢出路径会无视阈值和 retain 硬压一次再重试，
       真出事故时至少能在 diag 里看见撞过几次。 */
    overflowCount: 0, lastOverflowAt: 0,
    /* 卡片上限按压缩段落长度算（2026-12-12 21:48 定的口径）：这次算出来的上限、
       以及拿来做换算的估算 token，能回头核对档位。 */
    cardCap: 0, cardCapTokens: 0,
    /* 压缩时复核旧卡（2026-12-12 定的办法一）：这次附了几张待判卡、收到几条判决、
       落盘成功几条/几批、失败几次。 */
    pendingAttached: 0, cardUpdates: 0, cardUpdatesWritten: 0, cardUpdateBatches: 0, cardUpdateErrors: 0,
    lastCardUpdateAt: 0, lastCardUpdateFile: '', lastCardUpdateError: '',
  }
  if (diag) diag.memoryAdmin = stats

  /** 现在（毫秒）；注入的时钟无效时退回系统时间。退避重试和空档判断都按它算。 */
  const nowMs = () => {
    const value = Number(now())
    return Number.isFinite(value) && value > 0 ? value : Date.now()
  }

  /* 她最近一次真身（pre-step 里见过）；llm/stream 靠它拿 session 附时间线。 */
  let liveSession = null

  const bound = () => {
    const id = typeof getBoundSessionId === 'function' ? getBoundSessionId() : null
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  const mine = (options) => {
    const id = bound()
    return id !== null && options?.sessionId === id
  }

  /* 上下文分档注入（已定 30）：只在档位变化时排队 `[pet.energy]`；首次只记基线不注；状态只在内存。 */
  let energySeen = null
  const observeEnergy = (surfaceCharsCount, via) => {
    const chars = Math.max(0, Number(surfaceCharsCount) || 0)
    const tier = energyTier(chars)
    const at = nowMs()
    stats.energyChars = chars
    stats.energyAt = at
    if (energySeen === null) {
      energySeen = tier
      stats.energyTier = tier
      return
    }
    if (tier === energySeen) return
    energySeen = tier
    stats.energyTier = tier
    stats.energyJumps += 1
    stats.energyLastVia = via
    stats.energyLastText = energyNoteText(chars)
    if (typeof note !== 'function') return
    try {
      note('energy', stats.energyLastText)
      stats.energyNotes += 1
      stats.energyLastError = ''
    } catch (err) {
      stats.energyErrors += 1
      stats.energyLastError = String(err?.message ?? err)
    }
  }

  /**
   * 卡片落盘成功后通知 host 侧（`onCardsPersisted`，2026-12-15；2026-12-16 起带新卡 ID）。
   * 只报「这次写了几张 + 新卡 ID/元数据」、不做唤醒——关系对账/重建索引/唤醒由 host 侧接
   * （用户：能自动扫描完成的别交给记忆管理agent）。
   * 回调抛错或返回被 reject 的 Promise 都只记 diag，不能把落盘计数弄挂、也不能吊住压缩流。
   *
   * 签名 `onCardsPersisted(writtenCount, meta)`：第一参仍是张数（旧的单参回调照常能接）；
   * 第二参 `meta = { cardIds, file, dropped, renamed }`，`cardIds` 是这次落盘后的最终 ID、按落盘顺序。
   */
  const notifyCardsPersisted = (writtenCount, meta = {}) => {
    if (typeof onCardsPersisted !== 'function' || !(Number(writtenCount) > 0)) return
    stats.cardPersistNotifies += 1
    const failed = (err) => {
      stats.cardPersistNotifyErrors += 1
      stats.lastCardPersistNotifyError = String(err?.message ?? err)
    }
    const info = {
      cardIds: Array.isArray(meta?.cardIds) ? meta.cardIds.slice() : [],
      file: typeof meta?.file === 'string' ? meta.file : '',
      dropped: Number(meta?.dropped) || 0,
      renamed: Number(meta?.renamed) || 0,
    }
    try {
      const pending = onCardsPersisted(Number(writtenCount), info)
      if (pending && typeof pending.catch === 'function') pending.catch(failed)
    } catch (err) {
      failed(err)
    }
  }

  /**
   * `agent/request-error` 是 waterfall，签名 `{ agent, failure, signal }`
   * （`dsh-compaction-basic/src/index.ts:213-217`）。这里**只计数**：原样 `next()` 放行，
   * 不改溢出恢复的判定和行为；读不到会话或码不对就当不是她，不打断请求。
   */
  const requestError = function memoryAdminRequestError(payload, next) {
    try {
      if (payload?.failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE
        && payload?.agent?.session?.id === bound()) {
        stats.overflowCount += 1
        stats.lastOverflowAt = Date.now()
      }
    } catch { /* 读不到就当不是她的；计数不该弄挂请求 */ }
    return next()
  }

  const listener = function llmStream(options, next) {
    const compaction = options?.purpose === COMPACTION_PURPOSE && mine(options)
    let cardCap = MAX_CARDS
    if (compaction) {
      const now = new Date()
      // 量这次被压掉的段落有多长，算这次允许几张卡（2026-12-12 21:48 的口径）。
      stats.cardCapTokens = estimateCompactedTokens(options.messages)
      cardCap = cardCapForTokens(stats.cardCapTokens)
      stats.cardCap = cardCap
      // llm/stream 是同步 waterfall，读不了 async；月卷才十几 KB，同步读一次。
      let cardsText = ''
      try { cardsText = readFileSync(cardsFileName(cardsDir, now), 'utf8') } catch { cardsText = '' }
      const pending = pendingCardsInstruction(cardsText)
      stats.pendingAttached = pending.count
      const built = compactionTimeline(ctx, options, { session: liveSession })
      const timeline = built.text
      const result = swapCompactionInstruction(options, now, timeline, cardCap, pending.text)
      if (result.swapped) {
        stats.timelineLines = timeline ? timeline.split('\n').length - 1 : 0
        stats.timelineDebug = built.debug
      }
      if (result.swapped) {
        stats.swaps += 1
        stats.lastAt = Date.now()
        stats.lastVia = result.via
      } else if (result.reason === 'frozen') {
        stats.blocked += 1
      } else if (result.reason !== 'not-compaction') {
        stats.unexpected += 1
      }
    }
    const upstream = next()
    if (!compaction) return upstream
    // 判决块先剪掉落独立文件，再在剩下的流里剪卡片块；两处都按「标签可能被拆到多个 delta」处理。
    const withoutUpdates = stripCardUpdatesFromStream(upstream, {
      onBody: (body, closed) => {
        // 块没闭合多半是 max-tokens 截断；半份判决比没有更坏。
        if (!closed || !String(body).trim()) return
        const updates = parseCardUpdates(body)
        if (!updates.length) return
        stats.cardUpdates += updates.length
        persistCardUpdates({ updates, dir: cardsDir }).then((written) => {
          stats.cardUpdatesWritten += written.written
          stats.cardUpdateBatches += 1
          stats.lastCardUpdateAt = Date.now()
          stats.lastCardUpdateFile = written.file
        }).catch((err) => {
          stats.cardUpdateErrors += 1
          stats.lastCardUpdateError = String(err?.message ?? err)
        })
      },
    })
    const stripped = stripCardsFromStream(withoutUpdates, {
      onBody: (body, closed) => {
        stats.streamStrips += 1
        // 块没闭合多半是 max-tokens 截断；写半张卡比不写更坏。
        if (!closed || !String(body).trim()) return
        const parsed = parseCardBlock(`${CARD_OPEN}${body}${CARD_CLOSE}`)
        if (!parsed.cards.length) return
        persistCards({ cards: parsed.cards, dir: cardsDir, limit: cardCap }).then((written) => {
          stats.cards += written.written
          stats.cardBatches += 1
          stats.lastCardAt = Date.now()
          stats.lastCardFile = written.file
          notifyCardsPersisted(written.written, written)
        }).catch((err) => {
          stats.cardErrors += 1
          stats.lastCardError = String(err?.message ?? err)
        })
      },
    })
    // 2026-12-21：标签路径之后再过一层「无标签泄漏」兜底（漏写标签的卡块/判决行从流里剥掉并落盘）。
    return stripUntaggedLeaksFromStream(stripped, {
      onLeaks: (leaks) => {
        stats.untaggedStrips += 1
        stats.untaggedLines += leaks.lines || 0
        stats.untaggedCards += leaks.cards.length
        stats.untaggedUpdates += leaks.updates.length
        if (leaks.cards.length) {
          persistCards({ cards: leaks.cards, dir: cardsDir, limit: cardCap }).then((written) => {
            stats.cards += written.written
            stats.cardBatches += 1
            stats.lastCardAt = Date.now()
            stats.lastCardFile = written.file
            notifyCardsPersisted(written.written, written)
          }).catch((err) => {
            stats.cardErrors += 1
            stats.lastCardError = String(err?.message ?? err)
          })
        }
        if (leaks.updates.length) {
          stats.cardUpdates += leaks.updates.length
          persistCardUpdates({ updates: leaks.updates, dir: cardsDir }).then((written) => {
            stats.cardUpdatesWritten += written.written
            stats.cardUpdateBatches += 1
            stats.lastCardUpdateAt = Date.now()
            stats.lastCardUpdateFile = written.file
          }).catch((err) => {
            stats.cardUpdateErrors += 1
            stats.lastCardUpdateError = String(err?.message ?? err)
          })
        }
      },
    })
  }

  /* preset 的 compaction 组是 isolate 的（`index.js:208`），服务注册在 preset 自己的
     realm 里，普通 `ctx.get` 看不到。官方口子是
     `agentPresets.serviceFor(agent, 'compaction')`（`dsh-agent-preset-registry/src/index.ts:335`：
     「Read a service supplied inside an Agent's isolated preset group」）。 */
  const engineOf = (agent) => {
    const presets = ctx.get?.('agentPresets')
    return presets?.serviceFor?.(agent, 'compaction')
      ?? agent?.ctx?.get?.('compaction')
      ?? ctx.get?.('compaction')
      ?? null
  }

  /*
   * 启动自检（2026-12-11 用户 定的规矩：依赖外部环境的工作，先把全部环境事实搞清楚）。
   *
   * 这里问的全是「只有真机跑起来才知道」的事：她的 agent 在不在、isolate 后的压缩服务拿不拿得到、
   * `measure().nodes` 和 `surface.nodes` 对不对齐、命令注册表认不认这条命令。答案写进
   * `diag.memoryAdmin.probe`，一次重启就有一条，DHS 升级后也是免费的回归检查。
   * 只读：不改状态、不调模型、不发消息。
   */
  const probe = {}
  stats.probe = probe
  const runProbe = (agent = null) => {
    const out = probe
    out.at = Date.now()
    out.agentLive = false
    try {
      const id = bound()
      out.bound = id
      const live = agent ?? (id ? ctx.get?.('agents')?.get?.(id) : undefined)
      out.agentLive = !!live
      out.tokenMeter = !!ctx.get?.('tokenMeter')
      out.agentPresets = !!ctx.get?.('agentPresets')
      if (live) {
        out.hasSession = !!live.session
        out.engine = typeof engineOf(live)?.compactRegion === 'function'
        const meter = ctx.get?.('tokenMeter')
        if (meter && live.session) {
          const measured = meter.measure(live.session)
          const nodes = live.session.surface?.nodes ?? []
          out.surfaceNodes = nodes.length
          out.measuredNodes = measured?.nodes?.length ?? -1
          out.aligned = out.surfaceNodes === out.measuredNodes
            && (measured?.nodes ?? []).every((node, index) => node.seq === nodes[index])
          out.surfaceTokens = Number(measured?.surfaceTokens) || 0
        }
        try {
          out.commandFound = !!ctx.get?.('commands')?.find?.(live, 'compact8k')
        } catch (err) {
          out.commandFindError = String(err?.message ?? err)
        }
      }
      out.commandScope = stats.commandScope
      out.commandError = stats.commandError
    } catch (err) {
      out.error = String(err?.message ?? err)
    }
  }

  /*
   * `/compact8k`（2026-12-10 23:5x 用户 同意）：手动压一次、但留 5000 原文。
   *
   * idle 时调不了 `compactRegion`（要开着的 turn），`compactNow` 又不带 retain——所以命令不自己压，
   * 而是往她的收件箱塞一条只带 `MANUAL_MARK` 的消息让她开一轮；这一轮的第 1 步在 pre-step 里被
   * 认出来：先压、再把消息丢掉（返回空列表）。循环对「pre-step 把消息清空」有明确支持
   * （`dsh-agent-loop/src/agent.ts:359-365`：空消息的 turn 只占个边界，不花模型调用）。
   * 所以会话日志里只会多一对 turn/start–turn/end，没有假消息、没有请求。
   */
  let manual = null

  const finishManual = (result) => {
    if (!manual) return
    const pending = manual
    manual = null
    try { clearTimeout(pending.timer) } catch { /* 已经触发过 */ }
    pending.resolve(result)
  }

  const runManualCompaction = async (agent, payload, via = 'command') => {
    const session = agent?.session
    if (!session) return { ok: false, text: '拿不到她的会话。' }
    const meter = ctx.get?.('tokenMeter')
    if (!meter) return { ok: false, text: '没有 tokenMeter，压不了。' }
    const measurement = meter.measure(session)
    const surfaceTokens = Number(measurement?.surfaceTokens) || 0
    stats.lastSurfaceTokens = surfaceTokens
    stats.lastSurfaceAt = Date.now()
    stats.lastSurfaceVia = via
    if (surfaceTokens <= RETAIN_TOKENS) {
      return { ok: false, text: `历史只有约 ${surfaceTokens} token，还不到 5000，没有可压的。` }
    }
    const range = selectRetainedRange(session, measurement, RETAIN_TOKENS)
    if (!range) return { ok: false, text: '找不到能留 5000 的安全范围（切点会劈开工具调用）。' }
    stats.retainDebug = { at: Date.now(), via, ...(describeRetainedRange(session, measurement, range) ?? {}) }
    const info = checkpointSpanInfo(session, range, measurement)
    if (info?.allCheckpoint) {
      stats.skipOnlyCheckpoint += 1
      return { ok: false, text: '能压的只有上一次的检查点本身，没有新内容可压。' }
    }
    if (info && info.checkpointTokens > 0 && info.otherTokens < MIN_NEW_TOKEN) {
      stats.skipTooLittle += 1
      return { ok: false, text: `这一段里新聊的还太少（约 ${info.otherTokens} token），压不出更小的检查点；再多聊一点再压。` }
    }
    const engine = engineOf(agent)
    if (!engine || typeof engine.compactRegion !== 'function') return { ok: false, text: '拿不到压缩服务。' }
    try {
      const result = await engine.compactRegion(range.start, range.end, agent, payload.signal)
      stats.compactions += 1
      stats.lastCompactionAt = Date.now()
      stats.lastCompactionVia = via
      stats.lastRetainedTokens = range.retainedTokens
      stats.lastCompactedSeqs = `${range.start}-${range.end}`
      // 压成了：上一次失败排的退避重试作废（2026-12-17 下一步 9）。
      clearCompactRetry()
      const items = Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs.length : 0
      return {
        ok: true,
        text: `压掉 ${items} 个节点（${range.start}-${range.end}），留下约 ${range.retainedTokens} token 原文。`,
      }
    } catch (err) {
      stats.compactionErrors += 1
      stats.lastCompactionError = String(err?.message ?? err)
      // 自动路（timer）的传输失败排退避重试；手动 /compact8k 失败直接报给 用户，不自己重试。
      if (via !== 'command') noteCompactFailure(stats.lastCompactionError, lastUserMessageAt(session), nowMs())
      if (stats.lastCompactionError.includes('not smaller than the shadowed content')) {
        stats.skipNoShrink = (stats.skipNoShrink ?? 0) + 1
        return { ok: false, text: '这段压不出更小的检查点（DSH 的收缩护栏拦了），等历史再长一点再压。' }
      }
      return { ok: false, text: `压缩失败：${stats.lastCompactionError}` }
    }
  }

  /** 命令体：塞暗号消息、等 pre-step 那一轮把结果交回来。 */
  const requestManualCompaction = (agent, timeoutMs = 180000, via = 'command') => new Promise((resolve) => {
    if (manual) { resolve({ ok: false, text: '上一次还没压完，等一下。' }); return }
    if (!agent || typeof agent.followup !== 'function') { resolve({ ok: false, text: '拿不到活着的 agent。' }); return }
    const timer = setTimeout(() => {
      finishManual({ ok: false, text: '压缩没在 3 分钟内结束：看 /pets/diag 的 memoryAdmin.lastCompactionError。' })
    }, timeoutMs)
    manual = { resolve, timer, via }
    try {
      agent.followup({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: MANUAL_MARK }],
      })
    } catch (err) {
      finishManual({ ok: false, text: `起不了这一步：${String(err?.message ?? err)}` })
    }
  })

  /*
   * 压缩失败退避重试（2026-12-17 下一步 9，用户 14:17「12都同意」）。
   *
   * 12-17 13:31 等几次失败是 `DeepSeek Messages transport failed`（Windows 睡醒后第一拍）。
   * 旧代码：`timerLastAttempt` 已经把这条消息记成「试过」，失败后不再试，要等他说下一句才重来；
   * 现在：失败记一条退避状态，约 60 秒后再试（重试定时器 + 60 秒巡检兜底），同一条
   * 「他上一条消息」最多重试 `COMPACT_MAX_RETRIES` 次；成功、换了他的消息、或条件不再满足
   * （surface 掉回 7000 以下 / 切不出范围）就清状态。`[wake]` 不再重置空档后，退避期间来的
   * wake 也不会把状态冲掉。
   */
  let compactRetry = { lastUserAt: 0, failures: 0, nextAt: 0 }
  let retryTimer = null

  const clearRetryTimer = () => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  }
  /** 到点叫一次 autoTick（仍走它那套 agent 空闲 / 空档 / token 检查）；巡检每 60 秒也会兜底。 */
  const armRetryTimer = (delayMs) => {
    clearRetryTimer()
    if (!(Number(delayMs) > 0)) return
    retryTimer = setTimeout(() => { retryTimer = null; void autoTick() }, delayMs)
    retryTimer?.unref?.()
  }
  const clearCompactRetry = () => {
    clearRetryTimer()
    compactRetry = { lastUserAt: 0, failures: 0, nextAt: 0 }
    stats.compactRetries = 0
    stats.compactNextRetryAt = 0
  }
  /** 记一次自动压缩失败：只有可重试的传输失败才排退避；同一条「他上一条消息」最多重试 COMPACT_MAX_RETRIES 次。 */
  const noteCompactFailure = (message, lastUserAt, at) => {
    const text = String(message ?? '')
    if (!lastUserAt) { clearCompactRetry(); return false }
    if (!isRetryableCompactionError(text)) {
      // 换成了不可重试的错误（如收缩护栏）：旧的退避计划作废，别按旧错误继续试。
      if (compactRetry.nextAt || compactRetry.failures) clearCompactRetry()
      return false
    }
    if (compactRetry.lastUserAt !== lastUserAt) {
      // 新的一条「他上一条消息」＝新的一次失败，重试次数从头算。
      clearRetryTimer()
      compactRetry = { lastUserAt, failures: 0, nextAt: 0 }
      stats.compactRetries = 0
    }
    compactRetry.failures += 1
    if (compactRetry.failures <= COMPACT_MAX_RETRIES) {
      compactRetry.nextAt = at + COMPACT_RETRY_MS
      stats.compactNextRetryAt = compactRetry.nextAt
      armRetryTimer(COMPACT_RETRY_MS)
      return true
    }
    compactRetry.nextAt = 0
    stats.compactNextRetryAt = 0
    clearRetryTimer()
    return false
  }

  /*
   * 空闲自动压缩（2026-12-12 20:1x 用户 定的触发方式）。
   *
   * 起来就每 60 秒巡检一次：空档 ≥该档门槛（已定 30：<7.5w 20 分钟 / 7.5-12w 10 分钟 /
   * 12-18w 与 >18w 2 分钟）、surface >7000 token、范围切得开，就塞一条
   * `[compact8k]` 借一轮，走 pre-step 那条已经真机验过的压缩路——**能保 5000 原文**。
   * 为什么不直接调 `compactNow`：它只在空闲时能调，但保留量在源码里硬写 0
   * （`dsh-compaction-basic/src/index.ts:418-422`），压完只剩 surface 上最后一条；
   * 能按 5000 切的 `compactRegion` 又要求「有一轮开着」（`region.ts:197-200` 抛 no open turn）。
   * 借一轮的代价是每压一次多一次小请求（2026-12-11 00:06 实测 84 输出 token）。
   *
   * `timerLastAttempt` 记「上一次巡检试到的那条消息」：同一条消息只试一次，
   * 压完还超、范围切不开时不会每 60 秒重开一轮；**失败重试**由上面的 `compactRetry` 单独放行
   * （到点时 `lastAttempt` 传 0，仍过空档和 token 两道门）。
   */
  let timerLastAttempt = 0
  let timerTicking = false
  const autoTick = async () => {
    if (timerTicking) return
    timerTicking = true
    try {
      stats.autoTicks += 1
      if (manual) return
      const id = bound()
      if (id === null) return
      const agent = ctx.get?.('agents')?.get?.(id)
      if (!agent?.session) return
      if (agent.status && agent.status !== 'idle') return
      const meter = ctx.get?.('tokenMeter')
      if (!meter) {
        stats.autoSkips += 1
        stats.autoLastSkip = 'no-meter'
        return
      }
      const at = nowMs()
      const lastUserAt = lastUserMessageAt(agent.session)
      // 换了他的一条新消息＝新的一次失败：上一次失败的退避状态作废（重试次数重新算）。
      if ((compactRetry.nextAt || compactRetry.failures) && compactRetry.lastUserAt !== lastUserAt) clearCompactRetry()
      // 同一次失败的重试已经用完：定时巡检不再开新一轮（pre-step 撞上的新一轮空档是另一路触发）。
      if (compactRetry.failures > COMPACT_MAX_RETRIES && compactRetry.lastUserAt === lastUserAt) return
      const retryReady = compactRetry.nextAt > 0 && compactRetry.lastUserAt === lastUserAt
      if (retryReady && at < compactRetry.nextAt) return   // 还在退避里：等重试定时器或下一拍
      const retrying = retryReady && at >= compactRetry.nextAt
      const measurement = meter.measure(agent.session)
      const surfaceTokens = Number(measurement?.surfaceTokens) || 0
      const surfaceChars = surfaceCharsOf(agent.session)
      const idleMs = energyIdleMs(surfaceChars)
      stats.lastIdleMs = idleMs
      observeEnergy(surfaceChars, 'tick')
      const decision = autoCompactDecision({
        now: at,
        lastUserAt,
        surfaceTokens,
        surfaceChars,
        idleMs,
        // 到点的失败重试跳过「同一条消息只试一次」，空档 / token 两道门照旧。
        lastAttempt: retrying ? 0 : timerLastAttempt,
      })
      if (!decision.go) {
        if (decision.reason === 'tokens') {
          stats.autoSkips += 1
          stats.autoLastSkip = 'tokens'
          stats.lastSurfaceTokens = surfaceTokens
          stats.lastSurfaceAt = at
          stats.lastSurfaceVia = 'tick'
        }
        if (retrying) clearCompactRetry()   // 条件不再满足（如 surface 已掉回 7000 以下），不用再试
        return
      }
      const range = selectRetainedRange(agent.session, measurement, RETAIN_TOKENS)
      if (!range) {
        stats.autoSkips += 1
        stats.autoLastSkip = 'range'
        if (retrying) clearCompactRetry()
        return
      }
      stats.retainDebug = { at, via: 'timer-check', ...(describeRetainedRange(agent.session, measurement, range) ?? {}) }
      const info = checkpointSpanInfo(agent.session, range, measurement)
      if (info?.allCheckpoint) {
        stats.autoSkips += 1
        stats.autoLastSkip = 'only-checkpoint'
        if (retrying) clearCompactRetry()
        return
      }
      if (info && info.checkpointTokens > 0 && info.otherTokens < MIN_NEW_TOKEN) {
        stats.autoSkips += 1
        stats.autoLastSkip = 'too-little'
        if (retrying) clearCompactRetry()
        return
      }
      timerLastAttempt = at
      stats.autoFires += 1
      stats.autoLastAt = at
      stats.lastSurfaceTokens = surfaceTokens
      if (retrying) {
        stats.compactRetries += 1
        stats.compactLastRetryAt = at
        compactRetry.nextAt = 0
        stats.compactNextRetryAt = 0
        clearRetryTimer()
      }
      const result = await requestManualCompaction(agent, 180000, 'timer')
      stats.autoLastSkip = result.ok ? '' : String(result.text).slice(0, 160)
    } catch (err) {
      stats.autoSkips += 1
      stats.autoLastSkip = String(err?.message ?? err)
    } finally {
      timerTicking = false
    }
  }

  /** 注册给她这个会话的命令；别的 agent 看不到。
      `compact8k` 是历史名（用户 的肌肉记忆，2026-12-13 明确不改），数字看 `RETAIN_TOKENS`（现 5000）。 */
  const compact8kCommand = () => ({
    name: 'compact8k',
    description: '压缩历史，但保留最近约 5000 token 原文（只对主agent这个会话生效）',
    handler: async (invocation) => {
      const agent = invocation?.agent
      if (!agent || agent.id !== bound()) return { kind: 'error', text: '这条命令只对主agent那个会话生效。' }
      if (agent.status && agent.status !== 'idle') return { kind: 'error', text: '她这一轮还在跑，等它说完再压。' }
      const result = await requestManualCompaction(agent)
      return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.text }
    },
  })

  let commandOff = null

  /* 命令注册（2026-12-11 00:38 第三次修，这次是探针直接指出来的）。
     为什么是**全局**命令、不做 per-agent：
       · 真机上 23:55 / 23:57 两次 `/compact8k` 都当普通聊天发给了模型，因为那两版根本没注册上
         （第一版 `actx.commands` 属性访问要注入，抛 "cannot get property … without inject" 被吞了）；
       · per-agent 那条路还卡在一个更硬的前提：重启后她的 agent 要等第一条消息才被 resume，
         `agent/created` 之前根本没有"她的作用域"可以挂——命令在列表里就是不出现，
         而斜杠命令又要在 routing 里先认出来，正好撞在这个空窗上；
       · 第二版用 `ctx.inject(['commands'], cb)` 现挂子上下文，真机探针显示 `commandScope: pending`——
         那个回调压根没跑。所以改成把 `commands` 写进插件级 `inject`（`index.js:22`），
         `ctx.commands` 直接可用（`dsh-command-compact/src/index.ts:12,101` 就是这么写的）。
     handler 里按 agent id 拦，别人的会话敲了也只回一句拒绝。 */
  const registerCommand = () => {
    if (commandOff) return
    // 三态好排查：'' = 没走到这里；'pending' = 注册调用抛了；'global' = 注册上了。
    stats.commandScope = 'pending'
    try {
      commandOff = ctx.commands.register(compact8kCommand())
      stats.commandScope = 'global'
      stats.commandError = ''
    } catch (err) {
      stats.commandError = String(err?.message ?? err)
    }
  }

  /*
   * 压缩触发器（已定 37）。`agent/pre-step` 是 waterfall：压缩要在这一步的请求
   * 组装之前做完，所以在这里卡住、await 完再 `next()`。
   *
   * 2026-12-12 起主力是上面的 `autoTick`（空闲到该档门槛就自己压）；这里四个门留作兜底——
   * DSH 睡眠、后台没跑到、或他刚好在巡检空档里发消息时，走到这里还能补上。
   * 四道门依次是：她的会话 → 这一轮的第一步 → 距上一条消息 ≥该档空档（已定 30）→ 历史 >7000 token。
   * 之后再要「切得出一个 ≥5000 尾巴的安全范围」和「拿得到压缩服务」，缺一个就放过。
   * 任何失败都只记进 diag、不抛：压缩是附加功能，不该把她的这一轮弄挂。
   */
  const preStep = async function memoryAdminPreStep(payload, next) {
    try {
      const agent = payload?.agent
      const id = bound()
      if (id === null || agent?.id !== id) return await next()
      if (agent?.session) liveSession = agent.session
      // 见到她真身了：把自检补一遍（启动时她还没 resume，那一份里 agentLive 是 false）。
      // 判据用 probe.agentLive，不能用「绑定 id 变没变」——开机那次就把 id 记下了，永远不相等。
      if (!probe.agentLive) runProbe(agent)
      // `/compact8k` 借来的那一轮：压完把消息丢掉，不调 next()，这轮就没有模型调用。
      if (hasManualMark(payload?.messages)) {
        stats.preSteps += 1
        const result = await runManualCompaction(agent, payload, manual?.via ?? 'command')
        finishManual(result)
        return { kind: 'enter', messages: [] }
      }
      const session = agent.session
      if (!session) return await next()
      if (payload.step !== 1) return await next()
      stats.preSteps += 1
      const meter = ctx.get?.('tokenMeter')
      if (!meter) {
        stats.skipEngine += 1
        return await next()
      }
      const at = nowMs()
      const measurement = meter.measure(session)
      const surfaceTokens = Number(measurement?.surfaceTokens) || 0
      const surfaceChars = surfaceCharsOf(session)
      const idleMs = energyIdleMs(surfaceChars)
      stats.lastSurfaceTokens = surfaceTokens
      stats.lastSurfaceAt = at
      stats.lastSurfaceVia = 'prestep'
      stats.lastIdleMs = idleMs
      observeEnergy(surfaceChars, 'prestep')
      const last = lastUserMessageAt(session)
      stats.lastUserAt = last
      stats.lastGapMs = last ? at - last : -1
      if (last === 0 || at - last < idleMs) {
        stats.skipGap += 1
        return await next()
      }
      if (surfaceTokens < TRIGGER_TOKENS) {
        stats.skipTokens += 1
        return await next()
      }
      // 上一次自动压缩失败、退避还没到点：这一轮先不压，等 autoTick 到点统一重试
      // （别让 pre-step 兜底绕过 60 秒退避；`[wake]` 不重置空档后，醒来的这一轮也会走到这里）。
      if (compactRetry.nextAt > 0 && compactRetry.lastUserAt === last && at < compactRetry.nextAt) {
        stats.skipRetryWait += 1
        return await next()
      }
      const range = selectRetainedRange(session, measurement, RETAIN_TOKENS)
      if (!range) {
        stats.skipRange += 1
        return await next()
      }
      stats.retainDebug = { at, via: 'prestep', ...(describeRetainedRange(session, measurement, range) ?? {}) }
      const info = checkpointSpanInfo(session, range, measurement)
      if (info?.allCheckpoint) {
        stats.skipOnlyCheckpoint += 1
        return await next()
      }
      if (info && info.checkpointTokens > 0 && info.otherTokens < MIN_NEW_TOKEN) {
        stats.skipTooLittle += 1
        return await next()
      }
      const engine = engineOf(agent)
      if (!engine || typeof engine.compactRegion !== 'function') {
        stats.skipEngine += 1
        return await next()
      }
      // 到点的退避重试如果先被 pre-step 兜底路撞上，也按一次重试记（和 autoTick 那条路一致）。
      if (compactRetry.nextAt > 0 && compactRetry.lastUserAt === last && at >= compactRetry.nextAt) {
        stats.compactRetries += 1
        stats.compactLastRetryAt = at
        compactRetry.nextAt = 0
        stats.compactNextRetryAt = 0
        clearRetryTimer()
      }
      try {
        await engine.compactRegion(range.start, range.end, agent, payload.signal)
        stats.compactions += 1
        stats.lastCompactionAt = Date.now()
        stats.lastCompactionVia = 'prestep'
        stats.lastRetainedTokens = range.retainedTokens
        stats.lastCompactedSeqs = `${range.start}-${range.end}`
        clearCompactRetry()
      } catch (err) {
        stats.compactionErrors += 1
        stats.lastCompactionError = String(err?.message ?? err)
        // 自动压缩兜底路的传输失败同样排退避重试（2026-12-17 下一步 9）。
        noteCompactFailure(stats.lastCompactionError, last, nowMs())
      }
    } catch (err) {
      stats.compactionErrors += 1
      stats.lastCompactionError = String(err?.message ?? err)
    }
    return await next()
  }

  /*
   * 落盘兜底：`compaction/summary` 是压缩已经落盘之后才有的会话事件。
   * 正常路径上卡片已经被响应流剪走（`stripCardsFromStream` 里就写了文件），
   * 这里只在流没走我们那条路时（回放/别的后端）再补一次。
   */
  const seenCompactions = new Set()
  const sessionEvent = async function memoryAdminSessionEvent(session, event) {
    if (event?.type !== 'compaction/summary') return
    const id = bound()
    if (id === null || session?.id !== id) return
    const compactionId = event?.data?.compactionId
    if (typeof compactionId === 'string') {
      if (seenCompactions.has(compactionId)) return
      seenCompactions.add(compactionId)
      if (seenCompactions.size > 200) seenCompactions.delete(seenCompactions.values().next().value)
    }
    const summaryText = blocksText(event?.data?.summary)
    // 标签路径优先（闭合的 <memory-cards>）；没标签 / 标签没闭合（2026-12-21 实测）走无标签兜底。
    const parsed = parseCardBlock(summaryText)
    const untagged = stripUntaggedLeaks(summaryText)
    const taggedCards = summaryText.includes(CARD_OPEN) && parsed.found && parsed.closed ? parsed.cards : []
    const cards = taggedCards.length ? taggedCards : untagged.cards
    const updates = untagged.updates
    if (!taggedCards.length && (cards.length || updates.length)) stats.untaggedRecoveries += 1
    if (cards.length) {
      try {
        const result = await persistCards({ cards, dir: cardsDir, limit: stats.cardCap || MAX_CARDS })
        stats.cards += result.written
        stats.cardBatches += 1
        stats.lastCardAt = Date.now()
        stats.lastCardFile = result.file
        notifyCardsPersisted(result.written, result)
      } catch (err) {
        stats.cardErrors += 1
        stats.lastCardError = String(err?.message ?? err)
      }
    }
    if (updates.length) {
      stats.cardUpdates += updates.length
      try {
        const written = await persistCardUpdates({ updates, dir: cardsDir })
        stats.cardUpdatesWritten += written.written
        stats.cardUpdateBatches += 1
        stats.lastCardUpdateAt = Date.now()
        stats.lastCardUpdateFile = written.file
      } catch (err) {
        stats.cardUpdateErrors += 1
        stats.lastCardUpdateError = String(err?.message ?? err)
      }
    }
  }

  let offStream = null
  let offEvent = null
  let offPreStep = null
  let offRequestError = null
  let timerHandle = null
  const install = () => {
    // prepend：排到其它 llm/stream 监听器前面，让 trace / 抓包这类监听器拿到的是改写后的请求。
    offStream = ctx.on('llm/stream', listener, { prepend: true })
    offEvent = ctx.on('session/event', sessionEvent)
    offPreStep = ctx.on('agent/pre-step', preStep)
    // 只数溢出、不改恢复：不抢顺序，排哪都行。
    offRequestError = ctx.on('agent/request-error', requestError)
    // 空闲巡检：DSH 一起来就每秒…不，每 60 秒看一眼，条件满足自己压（2026-12-12 定的触发方式）。
    // `unref` 只影响 Node 进程能不能自己退出；宿主一直活着，但冒烟里不会把它吊住。
    timerHandle = setInterval(autoTick, AUTO_TICK_MS)
    timerHandle?.unref?.()
    // 命令不依赖她的 agent 活着，装好就注册（重启后她还没被 resume 也能敲）。
    registerCommand()
    // 起来先采一次；她那会儿多半还没 resume，所以 pre-step 里见到她再补一次。
    runProbe()
  }
  const dispose = () => {
    try { commandOff?.() } catch { /* 作用域可能已经没了 */ }
    commandOff = null
    try { offStream?.() } catch { /* 已经卸过 */ }
    try { offEvent?.() } catch { /* 已经卸过 */ }
    try { offPreStep?.() } catch { /* 已经卸过 */ }
    try { offRequestError?.() } catch { /* 已经卸过 */ }
    timerHandle = clearInterval(timerHandle) ?? null
    clearRetryTimer()
    finishManual({ ok: false, text: '记忆管理员被重载了，这次压缩没做完。' })
    offStream = null
    offEvent = null
    offPreStep = null
    offRequestError = null
  }

  return {
    install,
    dispose,
    stats,
    /** 60 秒巡检的一拍（定时器实际调它；冒烟/调试也可手调，2026-12-17 退避重试要测它）。 */
    autoTick,
  }
}
