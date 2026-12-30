# 验证记录：公开源码副本

日期：2026-12-30。环境：Windows、Node.js v24.22.1、Microsoft Edge 159（无头）、SwiftShader（软件 WebGL）。

这份记录只写本次**实际跑过**的内容；原项目的内部检查、真机记录和未验证项分开列。公开副本的渲染验证使用真实窗口页与真实运行时，但**没有启动 Electron 桌面壳**。

## 结论

| 检查 | 命令/方式 | 结果 |
|---|---|---|
| 记忆模块冒烟 | `npm run smoke` | 退出 0；8 组断言全过；3 张合成卡；BM25 命中 1 张 + 一跳邻居；搜卡/上下文/提示词/词表通过 |
| 源码语法 | `node --check`（全部 JS/MJS/CJS，除 `packs/web` 浏览器模块） | 全部通过 |
| 渲染清单覆盖 | 内部 `check-coverage.mjs` | 482 条清单；实际加载 471 条全部覆盖；`missingLoadedPaths: []`；`packs/web` PNG=0 |
| 真实窗口页渲染 | 内部无头 Edge + CDP；真实 `window/pet.html`、`runtime/pet-core.js`、whale figure、kit/rig WebGL | 11/11 断言通过；WebGL `gl=true, lost=false`；0 PNG 请求；0 失败请求；0 console error |
| 动作变化 | 真实 SSE `do` cue → `runtime/pet-core.js` 队列 → `body` | `jump` 进入真实 `core-actq-start`，截图时 `mode=air`；`wave` 进入真实队列，`pulse=wave`；像素差分别为 13.3% / 5.5% |
| 干净目录复测 | 把 `export` 复制到全新的 `clean-test` 后跑 `npm run smoke` + 启动 `demo/render-server.mjs`；另复制到 `clean-verify` 跑真实窗口页渲染 | 87 个文件、1.48 MB；smoke 退出 0；`/`、`/pets/pet.html`、清单、figure.js 均 HTTP 200；渲染 11/11 断言通过（6.96s） |
| 隐私/称呼扫描 | 对公开副本全部文本文件扫描旧称呼、本机路径、账号、密钥 | 旧称呼/本机路径/账号除 GitHub 仓库 URL 外为 0；未发现 key/cookie/`.env`/聊天记录/记忆卡数据 |

## 1. 记忆模块冒烟

```powershell
npm run smoke
# 等价：node scripts/public-demo.mjs
```

实际输出：

```
public-smoke: 复用 public-demo 的合成数据断言（不是真机测试）
1) 卡片落盘：3 张 → C-20261228-1000, C-20261229-1100, C-20261229-1200
2) 读卡与索引：读到 3 张；索引重建 {"written":null,"cards":["C-20261228-1000","C-20261229-1100","C-20261229-1200"]}
3) 信号图：C-20261228-1000 的邻居 C-20261229-1100(0.30), C-20261229-1200(0.30)
4) 自动召回：BM25 种子 + 一跳邻居 → C-20261229-1100, C-20261228-1000；注入文本 228 字
5) 工具：memory_card_search 搜索“动作队列” → ok=true，命中 1 张
6) 上下文：history 2 条，query 45 字，配额 3 张
7) 记忆管理agent：提示 9525 字（memory-manager.md + 公开兜底）；preset=memory-manager 含工具规则；压缩指令 2645 字；上限 7 张
8) 词表：表情 18 个、动作 31 个（pet_dance 由 choreo 模块注册）
OK public demo：全部断言通过；临时目录（系统临时目录下的 dsh-pet-public-demo-*，跑完已删除）
```

说明：

- 使用真实 `memory-cards` / `memory-admin` / `memory-signal` / `recall-cards` / `memory-card-search-tool` / `memory-manager`（提示词）/ `modules` 模块，数据是临时目录里的合成卡片；没有读取真实记忆库。
- 卡片图是手工加的两条正边；自动召回结果由 BM25 + 信号图一跳补邻居产生。
- 这是模块级冒烟，不是完整 DSH 会话 + 压缩 + 记忆管理agent 唤醒的端到端测试。

## 2. 真实窗口页渲染

本次使用一个**不随仓库发布**的 CDP 驱动脚本（位于审计工作区；公开仓库的 `demo/render-server.mjs` 是等价的手动入口），启动真实 `window/pet.html`，由真实 `window/pet.js` → `runtime/pet-core.js` 创建身体；没有启动 Electron 壳，`window.petShell` 为空走可选链分支。

- 页面就绪：`window.__pet`、`#stage svg`、`#stage canvas` 存在；`readyState=complete`。
- WebGL：`gl=true`，`lost=false`，canvas 547×547，renderer `WebKit WebGL`。
- 网络：49 个请求；`failed: []`；`png: []`；`placeholder-textures.json` HTTP 200。
- SSE：连接成功；`/__state` 记录 2 条 cue，均 `delivered:1`。
- 实际发送的 cue：

```json
{"t":"do","word":"jump","kind":"motion","batch":"jump-1798637489770"}
{"t":"do","word":"wave","kind":"motion","batch":"wave-1798637491278"}
```

- 状态机：`jump` 的 `core-mode` 顺序含 `crouch → air → land → idle`；截图时 `mode=air`。`wave` 截图时 `pulse=wave, face=happy`。两条都产生 `core-actq-start`。
- 截图：`760×820`，保存为 `docs/images/render-still.png`、`render-jump.png`、`render-wave.png`。
- 像素对比（仍以 `760×820` 截图为准）：
  - `still` vs `jump`：82,883 px 变化（13.30%），包围盒 `[264, 367, 526, 819]`。
  - `still` vs `wave`：34,401 px 变化（5.52%），包围盒 `[245, 485, 526, 819]`。
  - 包围盒显示跳起时身体整体上移（`box.y` 480→347，约 133px）；挥手时位置/姿态变化。
- 浏览器 console：0 error、0 exception；4 条 warning 均为 SwiftShader 的 `GPU stall due to ReadPixels` 性能提示。
- 覆盖检查：482 条清单；实际加载 471 条（8 方案 × 3 服装的实际可达路径）；无缺失；`packs/web` 内 PNG=0。只实际渲染了 `deepseek-maid`，其余组合未逐个打开验证。

**诚实边界：** electron 桌面壳（`window/main.cjs`、鼠标租约、托盘、面板）没有启动；`window.petShell` 为空。这里的“真实”指真实窗口页、真实 `pet-core` 动作队列、真实 figure/kit/WebGL，而不是真实 Electron 壳。

## 3. 干净目录复测

把 `export` 复制到一个全新目录（`clean-test`）后：

```powershell
npm run smoke
# → 退出 0，8 组断言全过（与上面一致）

$env:PORT='8791'
node demo/render-server.mjs
# → 启动后：
# GET /                                   → 200，包含“动作渲染 demo”控制页
# GET /pets/pet.html                      → 200
# GET /pets/web/whale/placeholder-textures.json → 200，482 条
# GET /pets/web/whale/figure.js           → 200
```

干净副本共 87 个文件、1.48 MB。它不含 `orig-textures`、`render-test`、审计隔离区或任何私人数据。复制后 `packs/web` 内 PNG=0（只有 `window/tray.png` 中立托盘图标）。

另外把最终 `export` 复制到 `clean-verify`，并从审计工作区复制只读的 CDP 驱动脚本，实际复跑了真实窗口页：**11/11 断言通过、6.96s、0 PNG 请求、0 失败请求、0 console error**。这证明渲染不依赖 `orig-textures` 或原项目目录。

说明：控制页 `/` 通过 HTTP 探测验证；实际角色页的渲染由上面的无头 Edge/CDP 验证。控制页只是把 `/pets/pet.html` 放进 iframe 并调用 `/__cue`；没有额外业务逻辑。

## 4. 隐私与称呼扫描

对公开副本全部文本文件（js/mjs/cjs/md/json/html/svg/yml/txt/css）扫描：

- 密钥/凭据：未发现 API key、GitHub token、cookie、`.env`、私聊/会话导出、记忆卡数据文件。
- 本机路径：未发现本机用户目录、工作区或工具安装目录的绝对路径。
- 旧称呼：原项目的角色/用户/子代理称呼为 0；作者 GitHub 账号只出现在必要的仓库 URL 中。
- 原图：`packs/web` 内 PNG 为 0；`export` 内唯一 PNG 是 `window/tray.png`（公开副本重画的中性几何图标）。
- 原角色原设/二创/商标只作为**不随仓库分发**的说明出现在 `THIRD_PARTY_NOTICES.md` 中，用于说明权利边界；没有原图或轮廓被复制。

扫描是模式扫描 + 人工核对关键文件，不是形式化证明；发布前仍建议再做一次 diff 审查。

## 5. 原项目记录、本次未复跑

- 原项目 `check`（结构/文档/生成/冒烟）曾记录 42 个编号组、1,055 条通过；1,055 是冒烟输出条数，不是严格用例数。公开副本移除了旧 `scripts/smoke*`、内部 `docs/` 与旧 `check.json`，本轮**没有复跑**这组数字。
- 长期记忆端到端质量没有独立评测；BM25 + 一跳召回、上下文窗口函数、记忆卡工具都只在合成数据上验证。
- 向量/RRF 检索只在原项目的离线原型中验证过；本仓库不含向量库。
- 窗口“只到 up”的根因未坐实；本仓库保留自愈逻辑，未在本轮重跑长稳场景。
- 200k token 分支、7.5w 新分档、7 天半衰长期行为等来自原项目记录，未在本轮真机复测。
- 全新 DSH profile 的插件安装、`memory-manager` 的真实唤醒/工具调用、Electron 桌面壳未在本轮验证。
- 其余 7 个配色方案 × 2 套服装只做清单覆盖，未逐个渲染；`thumb` 字段已删除，若外部 UI 需要缩略图需自行补。

## 6. 复现入口

- 记忆冒烟：`npm run smoke`（无需安装依赖）。
- 动作渲染：`npm run demo:render`，打开 `http://127.0.0.1:8787/`；用按钮发送真实 cue。
- 源码语法：对 `index.js`、`lib/`、`runtime/`、`window/`、`scripts/`、`demo/` 的 JS/MJS/CJS 运行 `node --check`；`packs/web` 的浏览器 ES 模块由浏览器实际加载验证。
- 本次 CDP 自动验证脚本未随仓库发布；公开仓库保留可手动操作的 `demo/`。如需自动化，可复用 `docs/images` 的截图基准与 `demo/render-server.mjs` 的 `/__cue`、`/__state`。

## 7. 许可与上游

- AGPL-3.0-or-later；见根 [LICENSE](../LICENSE) 与 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
- 上游：Pal-AI-Lab/Coopanion，内置包 `cortico-world-desktop-pet` 0.2.0；`packs/LICENSE` 与上游 LICENSE 逐字节相同。
- 原角色贴图已移除；占位纹理来自尺寸信息和运行时程序生成。
