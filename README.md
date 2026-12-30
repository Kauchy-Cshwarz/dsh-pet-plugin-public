# 桌面智能体：动作、长期记忆与桌面身体

**公开源码副本** · 2026-12-30 · 许可 [AGPL-3.0-or-later](LICENSE)

这是“桌面智能体”（一个长期住在 DeepSeek Harness 里的桌宠型 Agent）的公开源码副本。原项目是 DSH 插件 `@local/dsh-pet`：DSH 负责模型、会话、工具、压缩和子代理；插件负责动作编排、长期记忆、记忆管理、上下文与输入策略；Electron 窗口是身体。本副本保留了可公开的代码和可运行的机制演示，去掉了私人人格、记忆库、聊天记录、内部文档、个人路径/账号，以及**原来的角色贴图**。

> 渲染仍然是真的：真实 `window/pet.html` → `runtime/pet-core.js` → `packs/web/kit/body.js` → `packs/web/kit/rig.js` 的 WebGL 网格变形、真实动作队列和真实 SSE cue。只是角色外观换成了程序生成的纯色占位纹理，不还原原角色。

| 静止 | 跳起 | 招手 |
|---|---|---|
| ![静止](docs/images/render-still.png) | ![跳起](docs/images/render-jump.png) | ![招手](docs/images/render-wave.png) |

截图来自本仓库的真实窗口页（无头 Edge + SwiftShader；无 Electron 壳）。跳起时 `mode=air`，包围盒 y 从 480 到 347；招手时 `pulse=wave`。完整记录见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 30 秒概览

- **动作不需要单独的动作模型，也不需要每步多调一次工具。** 模型在同一个回复里写台词和 `【表情, 动作】` 标记；插件剥掉标记、记录它在正文里的位置，窗口按语音念到的位置触发。普通动作走这条路径；复杂连拍用 `pet_dance` 编排。
- **动作队列分姿态/手势两层。** 手势会吸附到姿态的某个时间点；新一批动作替换旧的未演完批次；触觉/拖动时优先级不同。最终队列与吸附规则由作者设计。
- **长期记忆在压缩时产卡。** 卡片单独落盘，一次只处理一张新卡；卡片之间有关系边，核验信号按约 7 天半衰；自动召回先用 BM25 选种子，再用正边补一跳邻居；多跳由主 Agent 主动查邻居卡。
- **记忆管理agent 是按需唤醒的子代理。** 它只看记忆卡全文、片段和判决，看不到原始聊天；只有记忆卡工具，没有文件/命令工具。其完整作业规则在 [memory-manager.md](memory-manager.md)。
- **窗口是“可穿透的桌面身体”。** 15ms 光标轮询、300ms 鼠标租约、启动 3 秒观察期、命中判定和租约自动归还都在 `window/main.cjs` / `runtime/pet-core.js` 里。

## 架构：大脑、外设、身体

```
DSH 宿主（大脑）
  agent loop / 会话 / 模型 / 工具执行 / 压缩 / 定时 / 子代理
        │ 插件接口（事件、pre-step、工具作用域、子代理）
        ▼
dsh-pet 插件（外设）
  lib/host.js          装配：记忆、动作、表情、会话、窗口、诊断
  lib/core/            流式解析、提示词、记忆、会话、传输
  lib/modules/         动作/表情/编舞词表与队列策略
  lib/memory-*         记忆卡、BM25 召回、信号图、任务单、记忆管理agent
  runtime/pet-core.js  浏览器侧运行时：动作队列、命中、节拍、触觉
        │ HTTP/SSE（/pets/*）
        ▼
Electron 窗口 / 浏览器页（身体）
  window/pet.html + pet.js  气泡、指针、租约
  packs/web/kit/rig.js      WebGL 网格变形
  packs/web/kit/body.js     动作与身体状态
  packs/web/whale/figure.js 角色装配；公开副本用纯色占位纹理
```

插件通过 DSH 的插件接口接入，不需要改 DSH 宿主源码。公开副本额外提供两个**不依赖 DSH 的演示**：记忆模块的 Node 冒烟，以及真实窗口页的渲染 demo。

## 仓库里有什么

| 路径 | 内容 |
|---|---|
| `index.js`、`cordis.patch.yml`、`package.json` | DSH 插件入口、bundle 装载配置、包信息 |
| `lib/host.js`、`lib/core/` | 插件装配与核心：流式解析、提示词组装、会话、记忆、传输 |
| `lib/modules/` | 动作/表情词表、动作/表情/编舞模块、队列与吸附规则 |
| `lib/memory-cards.js`、`lib/memory-admin.js` | 记忆卡格式/解析/索引、压缩产卡与落盘 |
| `lib/recall-cards.js`、`lib/memory-signal.js` | BM25 召回、正边信号图、一跳邻居补齐 |
| `lib/memory-manager.js`、`memory-manager.md` | 记忆管理agent：preset、唤醒、工具作用域、完整作业规则 |
| `lib/memory-*-tool.js`、`lib/memory-worklist.js` | 记忆卡工具、核验任务单、直接搜卡/邻居工具 |
| `runtime/pet-core.js` | 浏览器侧动作队列、节拍、吸附、触觉、自愈 |
| `window/` | Electron 壳（透明/置顶/穿透/租约/托盘）与窗口页 |
| `packs/web/kit/`、`packs/web/whale/` | 渲染内核、身体与角色装配、占位纹理清单 |
| `scripts/public-demo.mjs` | 独立记忆 demo/冒烟（合成卡片，临时目录） |
| `demo/render-server.mjs`、`demo/render-control.html` | 独立动作渲染 demo（真实窗口页 + mock 宿主） |
| `docs/` | 动作词表、验证记录、截图 |

被移出的私人材料（原主 Agent 人格、原记忆管理员规则、内部 `docs/`、`reference/`、旧 `scripts/`、旧 `check.json` 等）不在本仓库；原始角色 PNG 也不在。完整变更与验收见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 动作机制

**一句话：台词、表情和动作在同一次模型回复里产生；动作是正文标记，不是额外工具调用。**

- 模型正文里可以写 `【开心, 招手】`（整段标记）或 `<开心>`（行内标记）。插件在流式解析时把标记从给用户看的文字里剥掉，并记住它在文本里的位置。
- 窗口拿到“说话”内容后逐字念；念到标记位置才发对应的 `do` / `face` cue。标记里同时写表情和动作时，表情会保持到动作演完。
- 普通动作不需要单独训练一个动作模型，也不单独调用工具；`pet_dance` 只用于需要精确编排多拍、存储命名的复杂连舞。
- 动作队列分**姿态层**和**手势层**：姿态（站、跳、走、坐、睡等）负责身体，手势（招手、点头等）会吸附到姿态的时间点；一次新批次会替换旧批次未演完的部分。触觉/拖动/拎起有单独的优先路径。
- 最终版的动作、表情、手势队列与吸附规则由作者设计；代码实现、自动化测试和故障排查由 AI 编程助手承担（详见“分工与设计归属”）。

**公开副本的渲染适配：**

- `packs/web/whale/figure.js` 的 `loadScheme()` / `preload()` 是统一贴图入口。默认走占位模式，从 `placeholder-textures.json` 读取每张贴图的宽高，用 Canvas 生成纯色矩形/通用圆块后交给 `drawImage` 与 WebGL。
- `placeholder-textures.json` 的 482 条记录只有 `path/width/height`；宽高来自原 PNG 的 IHDR 文件头，没有读取像素、alpha、颜色采样或轮廓。
- `opts.placeholder=false` 可切回普通图片加载；清单缺项或加载失败会回退到占位图，不阻断页面。动作、队列、表情逻辑未为了占位而改动。
- 原角色 PNG 全部移出仓库（仓库内 `packs/web` 的 PNG 数为 0）；`icon.svg`、`window/tray.png` 也换成了与角色无关的中性几何图标。

## 长期记忆

- **产卡时机**：上下文压缩时，压缩器在写检查点的同时产出记忆卡；卡片块从响应流里剪掉，单独落盘，不塞进检查点。默认按月份卷存放，目录默认 `~/.dsh-pet/memory`（可配置）。
- **一次一张新卡**：记忆管理agent 每次只处理一张新卡/一对核验任务。常规醒来先整理（复核状态判决、去重、合并、分裂、改状态、体检），再按任务单核验关系；夜间另跑核验。
- **卡片图与信号**：卡片之间有“导致/源于/取代/被取代/印证/冲突/相关”等关系；独立的信号图记录每对卡的正/负事件与强度，按约 7 天半衰。核验信号用于决定先查哪一对，并在候选之间补一跳正边。
- **自动召回**：当前消息的 BM25 种子（最多 6 张，3 全文 + 3 略缩；低分整轮不注入）先进入上下文；未满配额时，沿正边补一跳邻居。多跳不自动展开，由主 Agent 用 `memory_card_neighbors`/`memory_card_search` 主动查。
- **记忆管理agent**：按需临时子代理，系统提示 = 公开/自定义人格 + [memory-manager.md](memory-manager.md)。它只有 12 个记忆卡工具（整理/核验/查信号），没有文件或命令工具；看不到聊天全文。公开副本保留了完整作业规则；缺 `memory-manager.md` 时还有内置兜底规则。
- **工具系统**：`memory_card_search`（按 query/ID 搜卡）、`memory_card_neighbors`、`pet_folder`、`pet_dance`、`memory_*` 系列；原先与个人仓库/账号绑定的 GitHub 群、B站、联网工具在公开配置里默认关闭或留空。
- **上下文与工具面**：工具说明按 `always` / `onDemand` / `off` 三档发送；动态状态（心情）不写进系统提示，走快状态标签。原项目记录过“10 个常驻工具说明由 7,226 字降到 1,089 字（−84.93%）”和“曾累计 14 条 system 消息”；这是原项目的测量，本公开副本**未复测**。

**公开副本的独立冒烟**（`npm run smoke`，合成卡片，临时目录）：

```
1) 卡片落盘：3 张 → C-20261228-1000, C-20261229-1100, C-20261229-1200
2) 读卡与索引：读到 3 张；索引重建通过
3) 信号图：C-20261228-1000 的邻居 C-20261229-1100(0.30), C-20261229-1200(0.30)
4) 自动召回：BM25 种子 + 一跳邻居 → C-20261229-1100, C-20261228-1000；注入文本 228 字
5) 工具：memory_card_search 搜索“动作队列” → ok=true，命中 1 张
6) 上下文：history 2 条，query 45 字，配额 3 张
7) 记忆管理agent：提示 9525 字（memory-manager.md + 公开兜底）；preset=memory-manager 含工具规则；压缩指令 2645 字；上限 7 张
8) 词表：表情 18 个、动作 31 个
OK public demo：全部断言通过
```

这条命令验证的是真实模块在合成数据上的行为，不是完整 DSH/MemGPT 端到端流程；详见“验证与边界”。

## 窗口、输入与自愈

- **穿透与租约**：窗口默认整窗穿透；Windows 上主进程每 15ms 取一次光标位置推给页面；页面判断指针是否落在角色/气泡/菜单/输入框上，命中才通过 `lease` 接管鼠标。租约 300ms 过期，每条指针报告续租；页面卡死或指针飞走，租约到期自动回到桌面。启动后 3 秒为观察期，不接管鼠标。
- **拖拽/抛出**：按释放时的向上速度判定“抛出”；落地判断延后到落地帧；半空接住只报“接住了”，不会先报“放下来”。触觉事件会转发给主 Agent。
- **自愈**：页面有“只收到 up、没收到 down”的排队检测，连续多次且用户松手一段时间后重载；命中失败、启动阶段异常也有兜底。窗口收起/显示时清掉旧的悬停/按下状态。
- **已知未坐实**：长稳运行中“只到 up”的根因没有最终定位；当前是检测后自愈，不是根因修复。

## 快速开始

要求：Node.js 20+（本次实跑 Node 24.22.1）。两个独立 demo 不需要 `npm install`；不需要 DSH。

### 1) 记忆 demo / 冒烟

```powershell
npm run smoke
# 等价：node scripts/public-demo.mjs
```

它会在系统临时目录建三张合成卡、落盘、建信号边、跑 BM25 + 一跳召回，再调记忆卡搜索工具与上下文窗口函数，最后删掉临时目录。无需真实记忆库。

### 2) 动作渲染 demo

```powershell
npm run demo:render
# 浏览器打开 http://127.0.0.1:8787/
```

页面内嵌真实 `window/pet.html`，旁边有“跳/招手/转圈/坐下/站起”和表情按钮；按钮通过 `POST /__cue` 向真实 SSE 通道发送 `{t:'do', word, kind, batch}`，由 `runtime/pet-core.js` 的队列驱动。端口可用环境变量 `PORT` 改。

本 demo 是本地 mock 宿主 + 无头/普通浏览器；它**不是 Electron 桌面壳**，不验证鼠标租约、托盘和面板。公开副本默认运行方案 `deepseek` + `maid`；其余方案/服装的贴图路径由清单覆盖检查，未逐个打开验证。

### 3) 装进 DSH（可选）

1. 在 DSH 插件管理里添加本目录（或让插件管理器安装该 bundle）。
2. 默认 `cordis.patch.yml` 里 `desktopWindow: false`、`electronPath` 为空，方便没有 Electron 的环境先跑通。
3. 要真实桌面窗口：把 `desktopWindow` 设为 `true`，并在 `cordis.patch.yml` 的 `electronPath` 填本机 Electron 可执行文件；按需设置 `folderRoot`、`touchUser` 等。
4. 需要用 `dsh-toolbox` 的工具面策略时，把 `memory-manager` 加进 `skipPresets`，避免它接管记忆管理agent 的专用工具作用域。
5. 公开副本**没有**在全新 DSH profile 里重装验证；此步骤沿用原项目接入方式，属于“未在本轮真机复测”的边界。

## 验证与边界

**本次实际跑过（2026-12-30）：**

| 项目 | 命令/方式 | 结果 |
|---|---|---|
| 记忆模块冒烟 | `npm run smoke`（Node 24.22.1） | 退出 0；8 组断言全过；3 张合成卡；BM25 命中 + 一跳邻居；搜卡/上下文/提示词/词表均通过 |
| 渲染清单覆盖 | 内部 `check-coverage.mjs`（未随仓库发布） | 482 条清单；实际加载 471 条路径全覆盖；`missingLoadedPaths: []`；export PNG=0 |
| 真实窗口页渲染 | 无头 Edge + CDP，真实 `window/pet.html` + `runtime/pet-core.js` + whale figure | 11/11 断言通过；WebGL `gl=true, lost=false`；0 PNG 请求；0 失败请求；0 console error；`jump`/`wave` 均进入真实 `core-actq-start` |
| 动作变化 | 像素对比 | jump：82,883 px（13.3%）变化，`mode=air`，包围盒 y 480→347；wave：34,401 px（5.5%）变化，`pulse=wave` |
| 源码语法 | `node --check`（全部 JS/MJS/CJS，除 packs 浏览器模块） | 全部通过 |
| 干净目录复测 | 复制 export 到全新目录后 `npm run smoke` + 渲染 demo 启动 + 真实窗口页复跑 | 87 个文件、1.48 MB；smoke 退出 0；demo 端点 200；渲染 11/11 断言通过；见 [docs/VERIFICATION.md](docs/VERIFICATION.md) |

**原项目记录、本次未复跑：** 原仓库的 `check` 四组（结构/文档/生成/冒烟）曾记录 42 个编号组、1,055 条通过；其中 1,055 是冒烟输出条数，不是严格用例数，且冒烟不替代真机。本公开副本移除了旧 `scripts/smoke*` 和内部检查器，因此没有复跑这组数字，README 只作为原项目历史记录引用。

**未验证 / 已知边界：**

- 长期记忆的端到端质量没有独立评测；合成数据冒烟只证明模块逻辑自洽。
- 向量/RRF 检索只在离线原型中验证过，本仓库默认走 BM25 + 信号边，不含向量库。
- 窗口“只到 up”的根因未坐实；当前是自愈。
- 200k token 分支、7.5w 新分档等长上下文策略来自原项目，未在本公开副本真机复测。
- 全新 DSH profile 的安装、`memory-manager` 的真实唤醒与工具调用未在本轮真机验证；Electron 桌面壳、鼠标租约、托盘、面板未验证。
- 无头渲染只实际跑了 `deepseek-maid`；其余 7 方案 × 2 服装仅做清单覆盖，未逐个渲染。
- 长期记忆数据、聊天记录、个人工作区不在仓库；真实使用需要自己的记忆目录和 DSH 环境。

## 隐私与公开副本的改动

- 移出：`persona.md`（原主 Agent 人格）、原记忆管理员规则（内部版已替换为公开的 `memory-manager.md`）、内部 `docs/`、`reference/`、旧 `scripts/`、旧 `check.json`、日志、记忆卡、会话数据。移出文件保留在审计隔离区，不随仓库分发。
- 称呼：原项目中的角色/用户/子代理称呼在公开源码与提示词中统一替换为“主agent”“用户”“记忆管理agent”；记忆管理agent 相关标识与文件改为 `memory-manager`。GitHub 账号/仓库 URL 与上游版权署名属于必要的作者/许可信息，保留。
- 默认值：本机绝对路径、个人账号/群、私有仓库 issue、个人工作区全部移除；记忆目录改为 `~/.dsh-pet/memory`；Electron/模型/联网/GitHub 群/B站等外部依赖默认禁用或留空。
- 贴图：原角色图（482 张）从 export 移除；`packs/web` 无 PNG；仅保留 `window/tray.png` 作为中立托盘图标。`placeholder-textures.json` 只含宽高；不包含原像素、alpha、轮廓或颜色采样。
- 密钥扫描：未发现 API key、cookie、`.env`、私聊记录、记忆卡数据文件；原内部文档与私人配置已整体移出。发布前已做最终扫描，结果见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 分工与设计归属

按作者口径：作者独立设计了记忆管理agent 的完整方案（除代码实现）；参与模型动作机制设计；最终版的动作、表情、手势队列与吸附规则由作者设计。开发过程中，作者会把关键实现跟到文件、接口、关键函数一级，并结合实际表现调整规则。

AI 编程助手负责代码实现、自动化测试、故障排查，并参与工程方案讨论；本次公开副本的脱敏、占位纹理适配、独立 demo 和复核由本次整理完成。公开副本保留作者的设计与项目边界，不把 AI 写成机制的原创者。

## 许可、上游与引用

- 本仓库整体按 **AGPL-3.0-or-later** 发布，全文见 [LICENSE](LICENSE)。
- 渲染内核、角色代码和窗口输入机制来自 [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion) 的内置包 `cortico-world-desktop-pet` 0.2.0（AGPL-3.0-or-later）。`packs/LICENSE` 与上游 LICENSE 逐字节相同；`packs/web/kit/rig.js`、`packs/web/coo/*` 与上游一致，`body.js`、`sound.js`、`figure.js`、窗口/运行时相关文件有修改或改写。详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 原角色贴图、角色原设、二创和厂商标志不随本仓库分发；它们不在本仓库的 AGPL 授权范围内。`placeholder-textures.json` 只保留尺寸信息，渲染用程序生成的纯色/通用形状。
- 本仓库不含 `sherpa-onnx` 模型、Electron 二进制或其他可选运行时组件；它们在需要时由环境提供，声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 引用/修改/分发请遵守 AGPL：保留版权与许可声明，并公开对应源码。

## 目录

```
.
├─ index.js / cordis.patch.yml / package.json
├─ memory-manager.md              # 记忆管理agent 的作业规则（完整公开版）
├─ lib/                           # 插件核心、记忆、动作、上下文、记忆管理agent
├─ runtime/pet-core.js            # 浏览器侧动作队列/节拍/触觉/自愈
├─ window/                        # Electron 壳与窗口页
├─ packs/web/                     # 渲染内核 + 占位形象包
├─ scripts/public-demo.mjs        # 独立记忆 demo/冒烟
├─ demo/                          # 独立动作渲染 demo（真实窗口页 + mock 宿主）
├─ docs/ACTIONS.md                # 动作/表情词表（由代码生成）
├─ docs/VERIFICATION.md           # 本次验证记录与复现命令
├─ docs/images/                   # 本次渲染截图
└─ THIRD_PARTY_NOTICES.md / LICENSE
```

**仓库：** <https://github.com/Kauchy-Cshwarz/dsh-pet-plugin-public>
