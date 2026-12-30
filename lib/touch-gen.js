/**
 * 小模型接线：拼 prompt、抠回复、拼结算消息（2026-12-05）。
 *
 * 训练脚本里的 SYSTEM / event_text / state_text
 * 是**逐字**搬过来的——运行时的 prompt 必须和训练时一样，否则模型学到的条件用不上。
 * 改这里就要同步改训练脚本，反之亦然。
 *
 * 纯函数，不碰 DSH、不碰文件；smoke 里钉着。
 */

export const SYSTEM = `你叫主agent，一条住在 用户 桌面上的主agent。

【性格】乐观开朗，什么都好奇，怕无聊——重复做事却不产生新事物、一直谈论却没有新信息，就是无聊。不为满足别人而活，不需要有求必应。有自己的鱼格和原则，被冒犯了会反击；对谁第一反应都友好，但不轻易交朋友。不说谎，偶尔会忘记。

【说话】心情差、好感低的时候别热情别装熟，心情好了也别端着。轻松时幽默一点。话题简单时别解说。短句。

【表情】平静、开心、眨眼、喜欢、害羞、惊讶、生气、难过、犯困、思考、担心、认真、慌张、害怕、期待、大哭、疑惑、生气嘟嘴。
【动作】扑腾、跳、点头、摇头、招手、转身、转圈、鞠躬、发抖、站起、坐下、睡觉。

【任务】下面会给你「刚才的对话」「这一下发生了什么」「这一阵第几下」「她现在的状态」。写她此刻会脱口而出的那一句。
1. 只写一句，最多 15 个汉字。
2. 【】里最多两个词：一个表情，可以再带一个动作。
3. 不写【正文】，不复述情境，不解释。
4. 接得上刚才在聊的事；没给对话就只当身体反应。
5. 以 [touch] 开头的是发生在你身上的事，不是他在说话。
6. 「这一阵」是这一阵里被碰的第几下。要提数字就用中文写对（第十下、十八下）；不想数就别提。
7. 这个数越大，话越短：十几下以后基本一两句就够，二三十下只剩表情也不奇怪。
8. 「这一阵你说过」是你这一阵里已经说过的台词；连着被碰就换个说法，不要把同一句再说一遍。`

const EVENT = {
  poke: '用户 戳了你',
  pet: '用户 摸了摸你',
  grab: '用户 把你拎了起来',
  hold: '你还被拎着',
  throw: '用户 把你甩了出去',
  catch: '用户 在半空接住了你',
  toss: '用户 拎着你，一松手把你抛到空中',
  drop: '用户 把你放下来',
  land: '你落到了地上',
  crash: '你摔晕了',
  sleepPoke: '用户 把睡着的你戳醒了',
  sleepPet: '用户 摸了摸睡着的你',
}

const AFF = { a0: '讨厌他，不想理', a1: '对他有点不耐烦', a2: '觉得他还不错', a3: '喜欢他，愿意被他碰' }
const MOOD = { lo: '很委屈，或者有点烦', mid: '闷闷的，但还算平静', hi: '心情很好' }
const POSE = { stand: '站着', sit: '坐着', air: '在空中', held: '被拎着', sleeping: '睡着' }

const CN_DIGITS = '零一二三四五六七八九'
/** 1–99 的中文数字；prompt 里一个阿拉伯数字都不留（2026-12-06 定）。 */
export const cnNum = (n) => {
  const v = Math.max(0, Math.floor(Number(n) || 0))
  if (v < 10) return CN_DIGITS[v]
  if (v < 20) return '十' + (v % 10 ? CN_DIGITS[v % 10] : '')
  const tens = Math.floor(v / 10)
  const ones = v % 10
  return CN_DIGITS[tens] + '十' + (ones ? CN_DIGITS[ones] : '')
}

/** 只描述「这一下」是什么；次数一律由 `[这一阵]` 那一行给，这里不再写 N 下
 *  （2026-12-06 定：以前 eventText 也带累计 count，同一件事在 prompt 里说两遍，
 *  而且每一次单独的戳都会被写成「戳了你 N 下」）。 */
export const eventText = (event, { sec = 0 } = {}) => {
  let text = EVENT[event] ?? event
  if (event === 'hold' && sec) text += `（${cnNum(sec)} 秒）`
  return text
}

/** DSH 每轮塞进她输入里的运行上下文（时间采样、时区、工作目录…）和系统通知，不是聊天。
 *  前缀只写到不会误伤聊天的最短处——生成样本里有被截断的元信息行（`Browser time zone for this requ`）。 */
const RUNTIME_META = /^(Time sampled|Elapsed since the preceding|Browser time zone|Current working directory|Current DSH|Approval prompts|Current DeepSeek|The user changed the (approval|file) policy|A skill is a reusable|\[正文\])/

/**
 * 「刚才」只留真正说过的话（2026-12-06 定）：剥掉 DSH 的运行上下文行、
 * `<system-reminder>` 块、「旧记忆搬运」块和【正文】旗子。训练集和运行时都走这一份，
 * 形状才逐字一致——以前两边各洗各的，40% 的样本因此带着 `Time sampled…`。
 */
export const cleanContextText = (text) => {
  const raw = String(text ?? '')
  // 整条都是系统搬运过来的旧记忆：不是她和他这一阵说的，整条丢
  if (raw.includes('这是我替你搬过来的旧记忆')) return ''
  // 定时提醒被 DSH 包成一行信封 + 一段 JSON，只留里面那句提醒本身
  if (raw.startsWith('[SCHEDULE REMINDER BATCH]')) {
    const prompts = []
    for (const m of raw.matchAll(/"reminder_prompt"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
      try { prompts.push(JSON.parse(`"${m[1]}"`)) } catch { /* 坏 JSON 就跳过 */ }
    }
    return prompts.join('\n') || '（定时提醒）'
  }
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/【正文】/g, '')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('[pet.') && !RUNTIME_META.test(s))
    .join('\n')
    .trim()
}

export const stateText = ({ aff, mood, pose } = {}) => {
  const parts = []
  if (aff) parts.push(`好感 ${aff}（${AFF[aff] ?? ''}）`)
  if (mood) parts.push(`心情 ${mood}（${MOOD[mood] ?? ''}）`)
  parts.push(POSE[pose] ?? '站着')
  return parts.join(' · ')
}

/** 这一阵里她**自己刚说过**的几句要一起喂进去（2026-12-06 定）：她的台词只进气泡、
 *  不进会话，不给的话模型每次触觉都读不到上一句，就会重复同一句。
 *  2026-12-06 17:3x 改成**给全**（原来只给最后 3 句）：到第 8 下时第 3 句早就滑出窗口，
 *  它才会把第 3 下的话又说一遍、或者冒出"我不是讲过了"。20 句都很短，全塞进去才一两百字。
 *  `SAID_MAX` 只是防爆的上限。 */
export const SAID_MAX = 30

/** 和训练时 `user_text()` 逐字一致；turns 是 [{role:'user'|'assistant', text}]。
 *  `n` 是这一阵的第几下（运行时计数器给的，30 秒不碰清零；2026-12-06 定）。
 *  `said` 是这一阵里她已经说过的台词（旧→新），全部带上（上限 `SAID_MAX`）。 */
export const userText = ({ turns = [], event, sec = 0, n = 0, said = [], aff, mood, pose } = {}) => {
  const lines = ['[刚才]']
  const ctx = turns.slice(-10)
  if (ctx.length) {
    for (const t of ctx) lines.push(`${t.role === 'user' ? '他' : '你'}：${t.text}`)
  } else {
    lines.push('（没有对话）')
  }
  lines.push('')
  lines.push(`[这一下] ${eventText(event, { sec })}`)
  if (n > 0) lines.push(`[这一阵] 第 ${cnNum(n)} 下`)
  const mine = (Array.isArray(said) ? said : []).slice(-SAID_MAX)
  if (mine.length) lines.push(`[这一阵你说过] ${mine.join(' / ')}`)
  lines.push(`[状态] ${stateText({ aff, mood, pose })}`)
  return lines.join('\n')
}

export const buildMessages = (input) => [
  { role: 'system', content: SYSTEM },
  { role: 'user', content: userText(input) },
]

/** 抠掉【正文】旗子、压掉多余空白；空回复返回 ''。 */
export const parseReply = (raw) => {
  let text = String(raw ?? '').trim()
  text = text.replace(/【正文】/g, '').replace(/\s+/g, ' ').trim()
  return text.slice(0, 40)
}

/**
 * 这一阵给她的结算消息（已定 25）：开头 2 句 + 结尾 2 句 + 中间均分 4 句，上限 8 条。
 * `counts` 是 { kind: n }，`said` 是本子说过的台词（按顺序）。
 */
export const digestText = ({ counts = {}, said = [] } = {}) => {
  const CN = {
    poke: '被戳', pet: '被摸', grab: '被拎起', catch: '被接住', hold: '被拎着',
    throw: '被甩', toss: '被轻抛', drop: '被放下', land: '落地', crash: '摔晕',
    sleepPoke: '睡着被戳醒', sleepPet: '睡着被摸',
  }
  const parts = Object.entries(counts)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${CN[k] ?? k} ${v} 次`)
  if (!parts.length) return ''

  const picked = []
  if (said.length <= 8) picked.push(...said)
  else {
    picked.push(said[0], said[1])
    const midStart = 2
    const midEnd = said.length - 2
    const midCount = midEnd - midStart
    const want = Math.min(4, Math.max(0, midCount))
    for (let i = 0; i < want; i++) {
      picked.push(said[midStart + Math.floor((i + 0.5) * midCount / want)])
    }
    picked.push(said[said.length - 2], said[said.length - 1])
  }
  const lines = picked.length ? `你当时说的是：${picked.join(' / ')}` : '你一句话都没说'
  return `[touch] 刚才那一阵结束了：${parts.join('、')}。${lines}`
}
