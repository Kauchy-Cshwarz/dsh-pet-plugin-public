# 第三方声明与许可

本仓库是“桌面智能体”项目的**公开源码副本**，整体按 **AGPL-3.0-or-later** 发布，完整许可全文见根目录 [`LICENSE`](LICENSE)。原项目中的私人人格、记忆库、聊天记录、内部文档、个人路径和账号配置已移除；角色原贴图已移除。

## 1. 上游：Pal-AI-Lab / Coopanion

本仓库的渲染内核、角色代码和窗口输入机制来自 [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion) 的内置包 `cortico-world-desktop-pet` **0.2.0**（author: Pal AI Lab，license: AGPL-3.0-or-later，repository: `https://github.com/Pal-AI-Lab/Coopanion.git`，directory: `packages/cortico-world-desktop-pet`）。

已核对（2026-12-30，对本机 Coopanion 安装副本）：

- `packs/LICENSE` 与上游 `LICENSE` 逐字节相同（AGPL-3.0-or-later）。
- 与上游逐字节相同：`packs/web/coo/*`、`packs/web/kit/rig.js`（`reference/` 曾与上游相同，已从公开副本移除）。
- 有修改或改写：`packs/web/kit/body.js`、`packs/web/kit/sound.js`、`packs/web/whale/figure.js`、`window/main.cjs`、`window/pet.js`、`runtime/pet-core.js`。
- 本项目新写/扩展：`packs/web/kit/idle.js`、`lib/*`、`scripts/*`、`demo/*`（以及本次公开副本的占位纹理适配）。
- `web/whale` 的原始贴图曾与上游相同；本次公开副本已全部移除，改用程序生成的占位纹理（见下）。

上游代码按 AGPL-3.0-or-later 授权。本仓库保留上游版权与许可声明，公开提供对应源码；本仓库的修改也按 AGPL-3.0-or-later 提供。上游版权归 Pal AI Lab / Pal-AI-Lab 及其贡献者所有。

## 2. 角色、贴图与图标

- `packs/web/whale/` 下**不再包含原始角色图片**（PNG/JPG/WebP 等）。渲染使用 `placeholder-textures.json` 中的尺寸信息和 `figure.js` 在运行时用 Canvas 生成的纯色/通用几何占位纹理；不包含原图像素、alpha 轮廓、采样颜色或其他受保护视觉内容。
- 原来的角色原设（「溟月」/上善无形）、DeepSeek 女仆装二创（ZipZipPipe）、各家厂商标志及 ChatGPT 生成的贴图不随本仓库分发，也不在本仓库的 AGPL 授权范围内。需要原角色素材请自行确认原设、二创和各商标的权利。
- `icon.svg` 与 `window/tray.png` 已替换为与任何角色无关的中性几何图标。
- 音效是 `packs/web/kit/sound.js` 中实时合成的 WebAudio；本仓库不含音频文件。

## 3. 可选运行时组件（不随本仓库分发）

以下只在对应功能启用时由运行环境提供；本仓库不包含它们的代码/模型：

| 组件 | 用途 | 许可/来源 |
|---|---|---|
| [Electron](https://www.electronjs.org/) | 可选：桌面透明窗口（`desktopWindow: true` 且配置 `electronPath` 时） | MIT；其中 Chromium 等随各自许可 |
| DeepSeek Harness (DSH) | 宿主：模型、会话、工具、压缩、子代理 | 由 DSH 安装提供 |
| [GitHub CLI](https://cli.github.com/) | 可选：`github_chat` 工具，需自行配置 `githubChat.repo` / `issue` | MIT |
| Microsoft Edge | 可选：`web_fetch` 无头渲染，需自行启用 `webTools.fetch` | 随系统安装 |
| `dsh-bili-eyes` | 可选：`bili_text` 工具，需自行安装并登录 | 按该插件许可 |

本仓库自身没有需要 `npm install` 的运行时依赖；入口代码只使用 Node.js 内置模块和 DSH 提供的插件 API。`window/` 使用 Electron 时才需要 Electron 可执行文件。

## 4. 引用与修改说明

- 对上游文件的修改、以及本项目新写的 `lib/`、`runtime/`、`window/` 代码，均以本仓库为对应源码；仓库历史/README 说明变更范围。
- 如果你分发修改后的版本，请继续遵守 AGPL-3.0-or-later：保留许可和版权声明，并公开对应源码。
- 若发现遗漏的第三方权利，请通过仓库 Issue 指出；我们会在核实后修正声明。
