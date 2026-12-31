<div align="center">
 <img src="../public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>Cloud CLI（又名 Claude Code UI）</h1>
 <p><a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>、<a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>、<a href="https://developers.openai.com/codex">Codex</a>、<a href="https://opencode.ai">OpenCode</a>、<a href="https://antigravity.google">Antigravity</a> 的桌面和移动端 UI。可在本地或远程使用，从任何地方查看激活的项目与会话。</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">文档</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Bug 报告</a> · <a href="../CONTRIBUTING.md">贡献指南</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="加入 Discord 社区"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><a href="../README.md">English</a> · <a href="./README.ru.md">Русский</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.ko.md">한국어</a> · <b>简体中文</b> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.tr.md">Türkçe</a> · <a href="./README.id.md">Bahasa Indonesia</a></i></div>

---

## 截图

<div align="center">

<table>
<tr>
<td align="center">
<h3>桌面视图</h3>
<img src="../public/screenshots/desktop-main.png" alt="桌面界面" width="400">
<br>
<em>显示项目概览和聊天的主界面</em>
</td>
<td align="center">
<h3>移动体验</h3>
<img src="../public/screenshots/mobile-chat.png" alt="移动界面" width="250">
<br>
<em>具有触控导航的响应式移动设计</em>
</td>
</tr>
</table>

</div>

## 功能

**Agent 与聊天**

- **五个 Agent，一个界面** - 支持 Claude Code、Cursor CLI、Codex、OpenCode 和 Antigravity，各自使用你自己的账号登录。在它们的 CLI 中开始的会话会被自动发现
- **交互聊天界面** - 回复边生成边显示，工具调用、差异和子 Agent 直接在对话中呈现。可在输入框中选择模型和权限模式。Claude Code、OpenCode 和 Antigravity 会在聊天中请求你批准工具调用
- **Agent 工作时继续输入** - 可以让下一条消息排队发送，或定时发送。对于支持该功能的 Agent，还可以向正在进行的这一轮追加指令，或发起不计入会话的临时提问
- **会话管理** - 恢复、重命名、置顶和归档对话，全文搜索所有对话，并可将对话导出为 HTML、Markdown 或 JSON。Claude Code 和 Codex 的会话可以从任意一条消息派生
- **模型兼容性** - 模型选择器会显示 Claude Code、Codex、OpenCode 和 Antigravity CLI 列出的模型，在 Bedrock 上运行 Claude Code 或 Codex 时的 Amazon Bedrock 模型，以及你自己的自定义模型；模型支持时还可调整推理强度（完整支持列表可通过 `GET /api/providers/:provider/models` 接口获取）
- **语音** *(可选)* - 通过 OpenAI、Groq 或本地服务器等兼容 OpenAI 的音频后端，用语音输入消息并朗读回复

**工作区**

- **集成 Shell 终端** - 通过内置终端直接访问各 Agent 的 CLI，并为手机提供快捷键面板
- **文件浏览器** - 交互式文件树，支持搜索与上传；编辑器支持语法高亮、实时编辑，以及 Markdown、图片、PDF、视频和音频预览
- **Git 浏览器** - 查看、暂存并提交更改，执行 fetch、pull 和 push，切换和比较分支，浏览提交记录，并在 Git 工作树中并行运行多个会话
- **浏览器使用** - Agent 可打开浏览器会话进行网页调研和测试，你可以在“浏览器”标签页中查看。引擎有两种：用于自动检查的 Playwright，以及可见的 Co-browse——你可以接管它来登录或确认某个步骤。默认关闭，可在“设置 → 浏览器”中开启
- **命令面板** - 按 `Ctrl+K` / `⌘K` 快速跳转到操作、文件、会话、提交和分支

**扩展与自动化**

- **MCP 服务器与技能** - 在设置中管理每个 Agent 的 MCP 服务器和技能，读写的都是该 Agent 自己的配置
- **插件系统** - 通过自定义选项卡、后端服务与集成扩展 CloudCLI。 [开始构建 →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** - 使用 API 密钥从你自己的工具中发起新的 Agent 运行，并可继续已有会话（`/api/agent`）
- **通知** - 当运行停止、失败或需要你处理时，通过浏览器推送、桌面应用通知、提示音或发送到你自己端点的 Webhook 提醒你
- **TaskMaster AI 集成** *(可选)* - 结合 AI 任务规划、PRD 分析与工作流自动化，实现高级项目管理

**随处访问**

- **响应式设计** - 在桌面、平板和移动设备上无缝运行，让你随时随地使用 Agent，并可作为 PWA 安装到主屏幕
- **桌面应用** - 适用于 macOS、Windows 和 Linux 的可选菜单栏/托盘配套应用，可打开本地、远程和云端工作区
- **15 种语言** - 界面已翻译，聊天消息中会自动识别从右到左书写的文字

以上所有功能都属于开源 UI，无论自托管还是使用 CloudCLI Cloud 都可使用。

## 快速开始

### CloudCLI Cloud（推荐）

无需本地设置即可快速启动。提供可通过[网络浏览器、移动应用、API 或喜欢的 IDE](https://cloudcli.ai/cross-device) 访问的[完全集装式托管开发环境](https://cloudcli.ai/cloud-environments)。

它运行同一套开源 UI，并补上了自托管服务器自身无法提供的能力：

- **始终在线的环境** - 每个项目一个持久、隔离的容器，预装 Claude Code、Cursor CLI、Codex、OpenCode 和 Antigravity。合上笔记本电脑后，Agent 仍会继续工作
- **任意设备与 IDE** - 浏览器、[Android 应用](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile)、从控制台直接打开的 VS Code 和 Cursor，或通过任意终端及 JetBrains Gateway 等 IDE 进行 SSH 连接
- **云端 REST API** - 通过脚本和 CI 创建、启动和停止环境，在其中运行 Agent，并查看或继续其会话。[API 文档 →](https://developer.cloudcli.ai/)
- **托管 MCP 服务器** - 让 Claude 或其他 MCP 客户端[管理你的环境并在其中运行编码 Agent](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients)
- **n8n 节点** - [经过验证的 n8n 节点](https://cloudcli.ai/integrations)，附带可从 Jira、Linear 或 GitHub issue 启动 Agent 的模板
- **团队** - [与队友共享环境](https://cloudcli.ai/teams)，为整个组织一次性配置 MCP 服务器和技能，并通过角色和统一账单管理成员

**[立即开始 CloudCLI Cloud](https://cloudcli.ai)**

### 自托管（开源）

#### npm

启动 CloudCLI UI，只需一行 `npx`（需要 Node.js v22+）：

```bash
npx @cloudcli-ai/cloudcli
```

或进行全局安装，便于日常使用：

```bash
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

打开 `http://localhost:3001`，系统会自动发现所有现有会话。

更多配置选项、PM2、远程服务器设置等，请参阅 **[文档 →](https://cloudcli.ai/docs)**。

#### Docker Sandboxes（实验性）

在隔离的沙箱中运行代理，具有虚拟机管理程序级别的隔离。默认启动 Claude Code。需要 [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/)。

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

支持 Claude Code 和 Codex。详情请参阅 [沙箱文档](../docker/)。

---

## 哪个选项更适合你？

CloudCLI UI 是 CloudCLI Cloud 的[开源 UI 层](https://cloudcli.ai/open-source)。你可以在本地机器上自托管它，也可以使用提供团队功能与深入集成的 CloudCLI Cloud。

| | CloudCLI UI（自托管） | CloudCLI Cloud |
|---|---|---|
| **适合对象** | 需要为本地代理会话提供完整 UI 的开发者 | 需要部署在云端，随时从任何地方访问代理的[团队](https://cloudcli.ai/teams)与开发者 |
| **访问方式** | 通过 `[yourip]:port` 在浏览器中访问 | 浏览器、任意 IDE、[REST API、n8n](https://cloudcli.ai/integrations)、MCP 客户端 |
| **设置** | `npx @cloudcli-ai/cloudcli` | 无需设置 |
| **机器需保持开机吗** | 是 | 否 |
| **移动端访问** | 网络内任意浏览器 | 任意设备（另有 Android 应用） |
| **可用会话** | 自动发现 `~/.claude` 中的所有会话 | 云端环境内的会话 |
| **支持的 Agents** | Claude Code、Cursor CLI、Codex、OpenCode、Antigravity | [Claude Code、Cursor CLI、Codex、OpenCode、Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **文件浏览与 Git** | 内置于 UI | 内置于 UI |
| **MCP 配置** | UI 管理，与本地 `~/.claude` 配置同步 | UI 管理 |
| **IDE 访问** | 本地 IDE | 任何连接到云环境的 IDE |
| **REST API** | 是，可运行 Agent | 是，可运行 Agent 并管理环境 |
| **n8n 节点** | 否 | 是 |
| **团队共享** | 否 | 是 |
| **平台费用** | 免费开源 | [起价 €7/月](https://cloudcli.ai/pricing) |

> 两种方式都使用你自己的 AI 订阅（Claude、Cursor 等）— CloudCLI 提供环境，而非 AI。

---

## 安全与工具配置

默认不预先允许任何工具。智能体在使用工具前会先在聊天中询问，你可以只允许这一次，或选择 **始终允许**。

- **权限模式**：消息框里的菜单决定操作如何审批：**默认模式**（先询问）、**编辑模式**、**无限制模式** 或 **计划模式**。在消息框中按 Tab 键切换。可选的模式取决于智能体。
- **允许和禁用的工具**：设置 → 智能体 → 权限 中有 **允许的工具**（无需询问即可运行）和 **禁用的工具** 两个列表，条目如 `Bash(git log:*)` 或 `Bash(rm:*)`。在聊天中选择 **始终允许** 会把该工具加入 **允许的工具**。
- **跳过权限提示**：同一页面上的开关，开启后所有工具都会不经询问直接运行。请谨慎使用。
- **通过 API 启动的运行**（`/api/agent`）不会等待审批：除非请求指定了其他 `permissionMode`，否则使用 `bypassPermissions`。

---

## 插件

CloudCLI 配备插件系统，允许你添加带自定义前端 UI 和可选 Node.js 后端的选项卡。在 Settings > Plugins 中直接从 Git 仓库安装插件，或自行开发。

### 可用插件

| 插件 | 描述 |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | 展示当前项目的文件数、代码行数、文件类型分布、最大文件以及最近修改的文件 |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | 支持多标签页的完整 xterm.js 终端 |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | 创建工作区范围的定时提示词，并通过 Codex、Claude Code 等本地 CLI 执行 |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | 在 CloudCLI 中提供 Claude Code 会话智能分析，包括 token 消耗可视化 |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | 查看、管理并终止活动的 Claude Code 会话 |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | 根据模型价格和 token 用量计算 API 成本，并支持模型价格预设 |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | 用于查看、筛选和启动代理任务的任务队列仪表板 |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | 用于 GitHub Issues 的看板，支持 TaskMaster 双向同步和 /github-task CLI 技能自动安装 |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | 显示 Claude 和 Codex 的用量，并将当前打开的会话连同对话历史交给另一个代理继续（macOS，需要 ccx） |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | 让 Claude 或 Codex 会话作为主导，指挥两种提供方的工作会话协作（每个写入型工作会话使用各自的 git worktree），并在时间线标签页中审批计划、审查和合并 |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | 按 AWS 价格表估算 Amazon Bedrock 上 Claude Code 和 Codex 的令牌用量与成本，并可选择与 Cost Explorer 账单对比 |

### 自行构建

**[Plugin Starter Template →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — Fork 该仓库以构建自己的插件。示例包括前端渲染、实时上下文更新和 RPC 通信。

**[插件文档 →](https://cloudcli.ai/docs/plugins/plugin-overview)** — 提供插件 API、清单格式、安全模型等完整指南。

---

## 常见问题

<details>
<summary>与 Claude Code Remote Control 有何不同？</summary>

Claude Code Remote Control 让你发送消息到本地终端中已经运行的会话。该方式要求你的机器保持开机，终端保持开启，断开网络后约 10 分钟会话会超时。

CloudCLI UI 与 CloudCLI Cloud 是对 Claude Code 的扩展，而非旁观 — MCP 服务器、权限、设置、会话与 Claude Code 完全一致。

- **覆盖全部会话** — CloudCLI UI 会自动扫描 `~/.claude` 文件夹中的每个会话。Remote Control 只暴露当前活动的会话。
- **设置统一** — 在 CloudCLI UI 中修改的 MCP、工具权限等设置会立即写入 Claude Code。
- **支持更多 Agents** — Claude Code、Cursor CLI、Codex、OpenCode、Antigravity。
- **完整 UI** — 除了聊天界面，还包括文件浏览器、Git 集成、MCP 管理和 Shell 终端。
- **CloudCLI Cloud 保持运行于云端** — 关闭本地设备也不会中断代理运行，无需监控终端。

</details>

<details>
<summary>需要额外购买 AI 订阅吗？</summary>

取决于你选择的方案。你需要使用自己的 Claude、Cursor、Codex 或 Antigravity 账号。例如，[Antigravity 的免费个人方案](https://antigravity.google/pricing/)允许你在配额内使用 CLI。CloudCLI Cloud 托管服务单独收费，每月 €7 起。

</details>

<details>
<summary>能在手机上使用 CloudCLI UI 吗？</summary>

可以。自托管时，在你的设备上运行服务器，然后在网络中的任意浏览器打开 `[yourip]:port`。CloudCLI Cloud 可从任意设备访问，也可以使用 [Android 应用](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile)。该应用需要 CloudCLI 账号，无法连接自托管服务器。

</details>

<details>
<summary>UI 中的更改会影响本地 Claude Code 配置吗？</summary>

会的。自托管模式下，CloudCLI UI 读取并写入 Claude Code 使用的 `~/.claude` 配置。通过 UI 添加的 MCP 服务器会立即在 Claude Code 中可见。

</details>

---

## 社区与支持

- **[文档](https://cloudcli.ai/docs)** — 安装、配置、功能与故障排除指南
- **[Discord](https://discord.gg/buxwujPNRE)** — 获取帮助并与社区交流
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — 报告 Bug 与建议功能
- **[贡献指南](../CONTRIBUTING.md)** — 如何参与项目贡献

## 许可证

GNU Affero 通用公共许可证 v3.0 或更高版本 (AGPL-3.0-or-later) - 详见 [LICENSE](../LICENSE) 文件。

该项目为开源软件，在 GNU Affero 通用公共许可证 v3.0 或更高版本 (AGPL-3.0-or-later) 下可自由使用、修改与分发。

## 致谢

### 使用技术
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** - Anthropic 官方 CLI
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** - Cursor 官方 CLI
- **[Codex](https://developers.openai.com/codex)** - OpenAI Codex
- **[OpenCode](https://opencode.ai)** - 开源编程智能体
- **[Antigravity](https://antigravity.google)** - Google 的编程智能体
- **[React](https://react.dev/)** - 用户界面库
- **[Vite](https://vitejs.dev/)** - 快速构建工具与开发服务器
- **[Tailwind CSS](https://tailwindcss.com/)** - 实用先行 CSS 框架
- **[CodeMirror](https://codemirror.net/)** - 高级代码编辑器
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(可选)* - AI 驱动的项目管理与任务规划

### 赞助商
- [Siteboon - AI powered website builder](https://siteboon.ai)
---

<div align="center">
 <strong>为 Claude Code、Cursor 和 Codex 社区精心打造。</strong>
</div>
