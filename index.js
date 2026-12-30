/**
 * DSH 桌宠插件 —— 入口层（2026-12-10 第 1 步起）。
 *
 * 这里只放：
 *   · 词表/标记规则/默认配置（facts、gen-docs、docs-lint 还从这份源码抠块，第 4–6 步再搬）；
 *   · apply(ctx, config)：读配置 → createHost → start。
 *
 * 第 2 步起人格源和提示词拼装在 lib/core/memory.js、agent 安装权在 lib/core/surface.js；
 * `MARKER_RULES` 拆成「基础行 + pet_dance 那一句 + 其余行」三块，交给 memory 按编舞开关拼。
 * 真正拼文本的地方只有 memory，这里只存原文。
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHost } from './lib/host.js'
import { GITHUB_CHAT_DEFAULTS } from './lib/github-chat-tool.js'
import { WEB_TOOLS_DEFAULTS } from './lib/web-tools.js'
import { BILI_TEXT_DEFAULTS } from './lib/bili-text-tool.js'

/* 词表本体 2026-12-10 第 4–6 步全部搬进 `lib/modules/`（expression / action / choreo），
   派生视图和模块开关在 `lib/modules/index.js`；本文件只留标记规则、默认配置和入口。
   `DANCE_VOCAB` 对外保留 re-export 一轮（冒烟还从 index.js import 它）。 */
export { DANCE_VOCAB } from './lib/modules/index.js'

/* `tokenMeter` 故意**不**进 inject（2026-12-10）：它只给记忆管理员的压缩触发器用，
   而 inject 里少一个服务，整个插件就起不来——等于记忆管理员的依赖挂了会把桌宠一起带走。
   改成用的时候现查（`ctx.get('tokenMeter')`），查不到就跳过这一次压缩，桌宠照常。

   `commands` 进 inject（2026-12-11）：`/compact8k` 要注册成全局命令。之前试过
   `ctx.inject(['commands'], cb)` 现挂子上下文，真机上回调一直没跑（`commandScope: pending`）；
   这里按 dsh-command-compact 的写法，声明在插件级 inject 里，`ctx.commands` 直接可用。 */
export const inject = ['webServer', 'tools', 'sessionController', 'llm', 'commands']

/** 本插件自己的目录；配置里的相对路径都以它为基准，跟 DSH 的工作目录无关。 */
const PLUGIN_DIR = fileURLToPath(new URL('./', import.meta.url))
/** 桌面窗口的小 Electron 应用目录。 */
const WINDOW_DIR = join(PLUGIN_DIR, 'window')

/** 插件默认配置；cordis.patch.yml 里写的那份会覆盖它。 */
const DEFAULTS = {
  assetsDir: 'packs/web', // 相对本插件目录；形象包已随插件一起拷贝，不依赖 Coopanion
  pack: 'whale',
  scheme: 'harness',
  /** 桌面窗口（唯一的宠物）：透明、置顶、鼠标可穿透 */
  desktopWindow: true,
  /** 全屏舞台：铺满主屏工作区，她能在整块屏幕上走；false = 只占一个小窗 */
  fullscreenStage: true,
  /** 她有多大（身体高度，像素）；和小窗/全屏无关 */
  petHeight: 135,
  /** 漫步：free 自己走，calm 大多待着，off 不走 */
  roam: 'free',
  /** 用哪个 Electron 去开桌面窗口；留空 = 不拉起窗口（装到 DSH 后按本机路径覆盖）。 */
  electronPath: null,
  windowWidth: 260,
  windowHeight: 300,
  /** 窗口左上角；null = 自动摆在主屏右下角（避开任务栏）。 */
  windowX: null,
  windowY: null,
  /** 帧率：动的时候 fps，站着发呆 idleFps。 */
  fps: 60,
  idleFps: 30,
  /** 外部（模型/工具）下过指令后，暂停"自己走来走去"的时长（毫秒）；0 = 不暂停 */
  autoIdleDelayMs: 15000,
  /** 音量 0~1（合成音效，没有音频文件） */
  soundVolume: 0.55,
  /** 被动反应：看 DSH 的事件自动做表情 */
  react: true,
  /** 可关模块（2026-12-10 第 6 步起四个）：`body` = 桌面执行器，`expression` = 表情 cue，
   *  `action` = 动作 cue / `/pets/do|walk`，`choreo` = `pet_dance` 工具与那句工具提示。
   *  `false` 只停对应执行，窗口仍由 `desktopWindow` 控制、stream 仍剥标记/说话，prompt 基本不变
   *  （唯一例外：`choreo:false` 少 `pet_dance` 那一句）。`body:false` 时另外三个自动关（`requires`）。
   *  开关只读一次；改开关要重载插件。`danceTool` 是 `modules.choreo` 的兼容别名一轮。 */
  modules: { body: true, expression: true, action: true, choreo: true },
  /** GitHub 聊天群工具（公开副本默认不配置）：只读写配置里指定的「聊天群」issue，
   *  走已登录的 gh CLI、仓库和 issue 写死在配置里；不给桌宠 shell。消息格式 / 成员表 / @ 叫醒
   *  见 lib/github-chat-tool.js 与 lib/github-chat-wake.js；read 只回最近 recentHours 小时，更早用
   *  history；wakePollMs:0 可关掉叫醒。 */
  githubChat: { ...GITHUB_CHAT_DEFAULTS },
  /** 联网工具（2026-12-27 用户）：`web_search` + `web_fetch`，走 `surface.addTools` 直挂她的
   *  作用域（和 github_chat 一样，重载即生效、不用新开会话、不动 PET_PRESET）。
   *  web_fetch 用本机 Edge 无头渲染后只取人能看到的信息（正文/按钮/链接/输入框/图片），
   *  默认把最大的 2 张图真的附给她看；attachImages:false 可关。细节见 lib/web-tools.js。 */
  webTools: { ...WEB_TOOLS_DEFAULTS },
  /** B站读字工具（2026-12-27 用户）：`bili_text`，借 dsh-bili-eyes 已登录的凭据只读 AI 字幕全文 +
   *  全部弹幕，不出图；占 eyes 的「每小时看视频」额度。细节见 lib/bili-text-tool.js。 */
  biliText: { ...BILI_TEXT_DEFAULTS },
  /** 正文被吞时"催她再说一次"。2026-11-27 起默认关：判据只数可见字，她只发一个表情（
   *  `【正文】【neutral】`）就会被当成没说话，落到她身上是白烧一轮 + 一条莫名其妙的催话。
   *  判定改到 DSH 会话的 `assistant/message` 之后再打开（见 `docs/04-工单/他报的问题.md` 11-27 两条）。 */
  bodyNudge: false,
  /** 编舞工具 `pet_dance`（2026-12-07 用户）：给她一个能写时间、能存名字的动作入口。
   *  关掉只影响这个工具，正文标记和词表一个字都不动。 */
  danceTool: true,
  /** 提示词模式（2026-12-10 定，已定 12）：`compose` = 不设 complete，只按名字清已知英文
   *  section，别的插件加的留下；`complete` = 旧的“一段吃掉其余所有 section”。回滚用。 */
  promptMode: 'compose',
  /** 编舞存档放哪儿；留空 = `~/.dsh-pet/routines.json` */
  routinesFile: null,
  /** 气泡"说话"的速度：每秒几个字（18 ≈ 比真人语速快一点：短句一两秒就念完，
   *  身体互动打断她时损失小一点；用户 2026-11-17 从 12 提到 18） */
  speechCps: 18,
  /** 一句话说完停多久（。！？） */
  sentencePauseMs: 350,
  /** 半句逗号处停多久（，、；：） */
  clausePauseMs: 150,
  /** 她绑定的会话在哪个工作区（2026-11-18 起**只用来显示/新建时参考**，不再自动挑会话） */
  chatWorkspace: null,
  /** 会话 id。留空 = 不绑定：事件消息一条不发，等面板 `/pets/bind` 手动绑 */
  chatSessionId: null,
  /** 她应该跑的 agent preset。绑定/列表会拿它比对；DSH 在会话跑过第一轮后会锁定，切不了（只能警告） */
  petPreset: 'pet',
  /** 工具面：2026-12-08 起由 dsh-toolbox 接管（档位在她的会话策略里），旧的
   *  dropTools / shadow / 教学整套停用；lib/tool-face.js 留着当回滚。 */
  /** 目录工具的根（2026-11-28）：她只能在这个目录里建/列/改名/删，删是进回收站。 */
  folderRoot: './workspace',
  /** 触觉反馈：被戳/被摸/被拎起来/被放下时，把这件事作为一条消息告诉模型（true = 开） */
  touchFeedback: true,
  /** 反馈里怎么称呼你（写成你希望她怎么称呼自己对面的人） */
  touchUser: '主人',
  /** 一直戳/摸的时候，每这么久报一次累计（毫秒）——省对话轮次；第一下不等它，立刻报 */
  touchMergeMs: 2500,
  /** 停手多久算"这一串结束"，结束时把没报的计数报一条（毫秒） */
  touchGapMs: 500,
  /** 戳的「说回前一条」提示：每戳一下**不触发**的概率。0.8 = 每下 20%；一条 `[touch]` 带 N 下时命中概率 `1−0.8^N`，一段连续戳里中过一次就不再中（2026-12-29 用户 定） */
  touchHintMiss: 0.8,
  /** 小模型接线（2026-12-05）：触觉先让本地小模型现写一句，失败再走老路（发给她） */
  touchModel: false,
  /** llama-server.exe 与 Q4_K_M GGUF 的位置（机器相关；默认关闭，需要时在配置里填） */
  touchModelExe: '',
  touchModelPath: '',
  touchModelPort: 18080,
  /** 单次生成超时；超时就落回老路，别让气泡干等 */
  touchModelTimeoutMs: 1200,
  /** 这一阵停手多久给她结算（已定 25：结束事件当场，其余 10 秒） */
  touchSyncMs: 10000,
  /** 被拎着时每隔多久跟她说一条（毫秒）——她才知道"你被拎着 6 秒了" */
  holdReportMs: 3000,
  /** 好感系统开关 */
  affinity: true,
  /** 初始好感（0-100），实验用；也可以随时用 /pets/affinity 改 */
  affinityStart: 60,
  /** 档位分界（低 → 高）：[0,20) [20,60) [60,80) [80,100] */
  affinityBands: [20, 60, 80],
  /** 好感存哪儿；留空 = DSH 数据目录下的 dsh-pet/affinity.json */
  affinityFile: null,
  /** 「自己醒一次」的 demo（2026-12-13 用户 要）；间隔默认按 DeepSeek 峰谷时段随机抽（见 lib/wake-demo.js）。关掉设 false */
  wakeDemo: true,
  /** 固定间隔（分钟）：null / 不配 = 按峰谷随机抽（默认）；给数字 = fixed 模式、不再随机。
      运行中也能用 `/pets/wake?minutes=` 改，只在内存里，重载复位 */
  wakeEveryMinutes: null,}

/** 静态文件后缀 → Content-Type。.js 必须是 text/javascript，否则浏览器 import() 会拒绝。 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ogg': 'audio/ogg',
  '.svg': 'image/svg+xml',
}

/* 表情表 / 程度词 / 脸时长 2026-12-10 第 4 步搬进 `lib/modules/expression.js`（可关模块）。
   这里只 import 回来拼标记白名单（标记照吃，prompt 不动）。 */
/* 动作表 2026-12-10 第 5 步搬进 `lib/modules/action.js`（可关模块）；同样只 import 回来拼白名单。 */

/* 程度词 / `VERY_MS` / `brief` / `verbose` 2026-12-10 第 4 步跟着表情表搬进
   `lib/modules/expression.js`。 */

/* 词表**不在插件里拼**：`WORDS` / `WORDS_HELP` 2026-11-23 删了（它们只给已撤掉的 `pet_act`
   拼用过）。词名在 `persona.md` 的【身体】，细节在她自己能读的那份词表文件里。 */

/**
 * 写进系统提示的一小段"管规则的规则"（不是词表）。
 *
 * 只写三件事：正文即台词、标记怎么用、去哪查细节。
 * 词表与细节在**她自己能读的文件**里（`主agent只准看\规则\动作与表情.md`），
 * 靠"先查再写"的规则去取，而不是每轮把整份词表灌进人格记忆。
 */
/* 2026-12-10 第 2 步：`MARKER_RULES` 拆成三块交给 `lib/core/memory.js` 拼。
   `markerRules(hasChoreo)` = 基础行 + （编舞开着时）`pet_dance` 那一整句 + 其余行；
   全开时原位原文，拼法与原来 `[...].join('\n')` 逐个字符相同。 */
const MARKER_RULES_BASE = [
  '【说话与动作】',
  '- 和你说话的人只有主人一个。消息里标成 user 的就是他；怎么称呼随你，只有两个不行：「用户」和 user。',
  '- 思考过程用中文写；代码、函数名、变量名可以保留英文，但不写英文句子。',
  '- 只有正文是你说出去的话：会被念出来、算你说过的；思考不算，也不会被念。想说的整段写进正文，正文没有字数上限。',
  '- 换行是换气，空行是喘口气：空行前后是两段话，中间会停一下再说。',
  '- 说话的时候，在正文里夹一个表情或动作：【表情,动作】 或 <表情>，例如 【开心,招手】；标记只做表情动作，不会说出口。**一律用中文名**（英文名身体也认，但别用）。',
  '- 正文里只发【】、不写字，就是只有表情动作；什么都不发，就是不理。\n- 想加强一点就写「特别」，例如 【特别,开心】：同一条标记里的表情会保持 10 秒（平时只有 3.2 秒）。',
  '- 一条正文里可以连着写好几个【】标记：会按顺序一个接一个演完，不会互相顶掉，所以同一个动作不用重复写。跟动作写在一起的表情会一直保持到那段动作演完；单独的标记里的表情 3.2 秒后回到平静。',
]
/** `pet_dance` 那一句：唯一跟编舞开关走的提示词（已定 3）。 */
const MARKER_RULE_DANCE = '- 同一个【】里写的手势和动作是**同时**演的（【开心,招手,往右走】= 边走边招手）；想先后就分开写两个标记。想把好几拍串成一段、算好先后和时长，用 `pet_dance` 工具，别在正文里硬连一长串。'
const MARKER_RULES_REST = [
  '- 身体互动（被戳、被摸、被拎起来、被摔）的时候：先短回一段反应（带【表情,动作】说一句，别展开、别解释，更要短句——你反应慢，常说一半就被下一次戳/拎打断）。',
  '- 词表、每个词的样子和用法、哪些写法不生效：看仓库的 `docs/ACTIONS.md`，查完再写，别自己造词。',
]

/**
 * 2026-11-28（用户 定）：在提示词末尾再加一句"用中文思考"。
 * 历史教训（`docs/02-实现现状/已验证事实.md` §7）：抽象的"你必须用中文思考"不生效，
 * 得写成能照着自查的条件——所以这里保留他的原句，再补"不许出现英文单词"。
 */
const THINKING_ZH = '你需要用中文思考。思考过程只能写中文，不许出现英文单词（代码、函数名、变量名除外）。'


/* ---------------- 桌宠专用 agent preset（2026-11-17 实验） ----------------
   她现在跑的是 DSH 默认那套 preset：身份是"coding agent"、41 个开发工具，
   桌宠规则只占 5.7%。这里注册一个只给她用的 preset：
     · persona 换成"你是主agent"；
     · 去掉所有开发工具，只留读文件（她要按索引去查动作说明）；
     · 去掉 AGENTS.md 注入（2026-12-12：用户全局指令会进她的提示词；她工作区本来就没有 AGENTS.md）；保留时间、压缩。
   ⚠️ preset 只能在会话**第一轮之前**选；已有会话换不了 —— 用 `GET /pets/presets?new=pet`
   新开一个会话并绑上去（旧会话原样留着，随时能绑回去）。
   ⚠️ 这里只写"身份和态度"，标记规则/心情/词表出处都在插件那两段里，**别重复写**。
   ⚠️ 真正的人格文本在插件目录的 `persona.md`（第 2 步起由 `lib/core/memory.js` 每次组装现读，
      读不到才回 `lib/persona-fallback.js` 的兜底；直接改那个文件，下一轮就生效，不用重载）。 */

const PET_PRESET = {
  id: 'pet',
  name: '主agent（桌宠）',
  description: '桌宠专用：人格是鱼，没有开发工具（保留读文件用来查动作说明、定时任务用来定闹钟）',
  order: 5,
  plugins: [
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    // 定时任务（2026-11-21 用户 要的）：DSH 原生那套 schedule_create / list / edit。
    // 注意：preset 的组合按会话锁定，这一行只对**新开的** pet 会话生效。
    { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        // 压完保留的对话量：5000 **消息 token**（不是整条 prompt 的 token 数）。
        // 2026-12-10 用户 定「保留 8k token」；2026-12-13 23:22 按 tokenMeter 的真实口径
        // 改成 5000（meter 是 4 字/token，5000 ≈ 2 万汉字 ≈ 9k 真实 token，约等于原意）。
        // 注意：这条只喂 DSH 的**自动压力/溢出兜底**路径；手动 /compact 把 retain 写死 0，
        // 平时走插件自己的 RETAIN_TOKENS（lib/memory-admin.js）。
        // DSH 默认 retainRatio 0.16（1M 窗口约 157k），这里钉死。preset 按会话锁定，
        // 只对**新开的** pet 会话生效，已存在的会话要重开一条。
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { retainTokens: 5000 } },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
      ],
    },
  ],
}
/* 词表白名单 / 程度词 / `canon` / `DANCE_VOCAB` / `WORD_LABEL` 2026-12-10 第 6 步搬进
   `lib/modules/index.js`（表本体在 expression / action，编舞词表接口在 choreo）；
   本文件只把 `DANCE_VOCAB` re-export 一轮。 */

/* 2026-12-10 第 3 步：`splitMarkers` / `markerWords` / `MAX_MARKER` /
   `trimThought` / `THINK_MAX` 搬进 `lib/core/stream.js`（facts / docs-lint 不抠它们）。 */

/** 交给 host 的规则/配置（第 4–6 步把表搬完后，只剩标记规则、默认配置和路径）。 */
const KIT = {
  DEFAULTS, MIME,
  MARKER_RULES_BASE, MARKER_RULE_DANCE, MARKER_RULES_REST, THINKING_ZH,
  PET_PRESET, PLUGIN_DIR, WINDOW_DIR,
}

export function apply(ctx, config = {}) {
  return createHost(ctx, config, KIT).start()
}
