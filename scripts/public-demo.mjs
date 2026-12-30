/**
 * 公开副本的独立演示 / 冒烟：不接 DSH、不读私人记忆，全部用临时目录里的合成卡片。
 * 跑法：node scripts/public-demo.mjs（npm run demo / npm run smoke）
 *
 * 验证的是真实模块：
 *   - memory-cards / memory-admin：卡片落盘、读取、索引
 *   - recall-cards：BM25 种子 + 信号图一跳补邻居
 *   - memory-signal：正边信号与邻居
 *   - memory-card-search-tool：主 Agent 的直接搜卡工具
 *   - memory-admin 的压缩指令、memory-manager 提示与 preset
 *   - 上下文窗口：historyFromSession / buildWindow / quotaFor
 *   - 工具：pet_dance 词表 / memory_card_search 工具定义
 * 不替代真机：DSH 插件加载、Electron 窗口和完整 MemGPT 流程需要 DSH 环境。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

import { renderCard, readAllCards, rebuildIndex, getCard } from '../lib/memory-cards.js'
import { persistCards, compactionInstruction, cardCapForTokens } from '../lib/memory-admin.js'
import { createSignalGraph } from '../lib/memory-signal.js'
import { createRecall, historyFromSession, buildWindow, quotaFor } from '../lib/recall-cards.js'
import { createMemoryCardSearchTool } from '../lib/memory-card-search-tool.js'
import { memoryManagerPromptText, memoryManagerPreset } from '../lib/memory-manager.js'
import { MOVES } from '../lib/modules/action.js'
import { EXPRESSIONS } from '../lib/modules/expression.js'

const now = new Date(2026, 11, 30, 12, 0, 0) // 2026-12-30 12:00
const nowMs = now.getTime()
const out = []
const say = (s) => { out.push(s); console.log(s) }

const dir = await mkdtemp(join(tmpdir(), 'dsh-pet-public-demo-'))
try {
  const cards = [
    {
      id: 'C-20261228-1000', title: '项目目标',
      fields: {
        日期: '2026-12-28 10:00', 重要度: '高', 情绪: '期待', 关键词: '桌面智能体 长期记忆 动作',
        状态: '进行中', 来源: '文件', 概括: '桌宠要同时有动作表现和长期记忆。',
        正文: '项目由 DSH 宿主、插件外设和 Electron 身体组成；插件负责动作、记忆和输入策略。',
      },
    },
    {
      id: 'C-20261229-1100', title: '渲染内核',
      fields: {
        日期: '2026-12-29 11:00', 重要度: '高', 情绪: '认真', 关键词: 'WebGL 网格 动作队列',
        状态: '进行中', 来源: '文件', 概括: '动作通过网格变形渲染，手势吸附在姿态上。',
        正文: '渲染用网格和变形器驱动；动作队列分姿态/手势两层，手势等姿态到点后吸附。',
        关系: '相关 → C-20261228-1000',
      },
    },
    {
      id: 'C-20261229-1200', title: '记忆召回',
      fields: {
        日期: '2026-12-29 12:00', 重要度: '中', 情绪: '平静', 关键词: 'BM25 记忆卡 召回',
        状态: '进行中', 来源: '文件', 概括: '每轮用当前消息的 BM25 种子召回，再沿正边补一跳邻居。',
        正文: '压缩时产卡；自动召回先用 BM25 选种子，空位再沿正边补邻居。',
        关系: '印证 → C-20261228-1000',
      },
    },
  ]
  const written = await persistCards({ cards: cards.map(renderCard), dir, now })
  assert.equal(written.written, 3, '三张合成卡片应落盘')
  say(`1) 卡片落盘：${written.written} 张 → ${written.cardIds.join(', ')}`)

  const all = await readAllCards({ dir })
  assert.equal(all.length, 3, '应读到三张卡')
  const rebuild = await rebuildIndex({ dir, now })
  say(`2) 读卡与索引：读到 ${all.length} 张；索引重建 ${JSON.stringify({ written: rebuild.written ?? null, cards: rebuild.cards ?? null })}`)

  const graph = createSignalGraph({ dir, now: () => nowMs })
  await graph.ensurePositive('C-20261228-1000', 'C-20261229-1100', { at: nowMs })
  await graph.ensurePositive('C-20261228-1000', 'C-20261229-1200', { at: nowMs })
  const nb = await graph.neighbors('C-20261228-1000', { at: nowMs })
  assert.ok(nb.length >= 2, '信号图应记录两条正边')
  say(`3) 信号图：C-20261228-1000 的邻居 ${nb.map((x) => `${x.id}(${x.strength?.toFixed?.(2) ?? x.strength})`).join(', ')}`)

  const recall = createRecall({ dir, signal: graph, now: () => nowMs })
  const r = await recall({
    messages: [{ role: 'user', content: [{ type: 'text', text: '动作队列和网格渲染是怎么工作的？' }] }],
    at: nowMs,
  })
  assert.ok(r && r.cards?.length >= 1, 'BM25 应召回至少一张卡')
  const rIds = r.cards.map((c) => c.id)
  assert.ok(rIds.includes('C-20261229-1100'), 'BM25 应命中“渲染内核”卡')
  assert.ok(rIds.includes('C-20261228-1000'), '应沿正边补到一跳邻居“项目目标”')
  say(`4) 自动召回：BM25 种子 + 一跳邻居 → ${rIds.join(', ')}；注入文本 ${r.text.length} 字`)

  const searchTool = createMemoryCardSearchTool({ dir, limit: 5, now: () => nowMs })
  const found = await searchTool.execute({ query: '动作队列' })
  assert.equal(found.ok, true, 'memory_card_search 应成功')
  assert.ok(found.total >= 1, '搜卡应命中')
  say(`5) 工具：memory_card_search 搜索“动作队列” → ok=${found.ok}，命中 ${found.total} 张`)

  const ctxMessages = [
    { role: 'user', content: [{ type: 'text', text: '先记住：动作手势要吸附在姿态上。' }] },
    { role: 'user', content: [{ type: 'text', text: '再看一下记忆卡怎么召回。' }] },
  ]
  const hist = historyFromSession({ deriveMessages: () => ctxMessages })
  const win = buildWindow([...hist, { role: 'user', content: [{ type: 'text', text: '当前问题：动作和记忆怎么配合？' }] }])
  assert.equal(win.current, '当前问题：动作和记忆怎么配合？', '上下文窗口应取当前用户消息')
  say(`6) 上下文：history ${hist.length} 条，query ${win.query.length} 字，配额 ${quotaFor(win.current)} 张`)

  const prompt = memoryManagerPromptText()
  assert.ok(prompt.length > 100 && !/D:\\\\|C:\\\\/.test(prompt), '记忆管理agent提示应有公开规则且不含本机路径')
  for (const tool of ['memory_cards_list', 'memory_card_get', 'memory_cards_check', 'memory_worklist_get', 'memory_verify_submit', 'memory_signal_get']) {
    assert.ok(prompt.includes(tool), `记忆管理agent提示应提到工具 ${tool}`)
  }
  const preset = memoryManagerPreset()
  assert.equal(preset.id, 'memory-manager', 'preset id 应为 memory-manager')
  assert.ok(preset.plugins?.[0]?.config?.prefix?.includes('memory_worklist_get'), 'preset 应带记忆管理作业规则')
  const instr = compactionInstruction(now)
  assert.ok(instr.includes('memory-cards'), '压缩指令应要求产卡')
  assert.ok(cardCapForTokens(12000) >= 1, '卡片上限应为正数')
  say(`7) 记忆管理agent：提示 ${prompt.length} 字（memory-manager.md + 公开兜底）；preset=${preset.id} 含工具规则；压缩指令 ${instr.length} 字；上限 ${cardCapForTokens(12000)} 张`)

  assert.ok(MOVES.length >= 30 && EXPRESSIONS.length >= 15, '动作/表情词表应可加载')
  say(`8) 词表：表情 ${EXPRESSIONS.length} 个、动作 ${MOVES.length} 个（pet_dance 由 choreo 模块注册）`)

  say(`OK public demo：全部断言通过；临时目录 ${dir}`)
} finally {
  await rm(dir, { recursive: true, force: true })
}
