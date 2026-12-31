<div align="center">
 <img src="../public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>Cloud CLI（又名 Claude Code UI）</h1>
 <p><a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>、<a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>、<a href="https://developers.openai.com/codex">Codex</a>、<a href="https://opencode.ai">OpenCode</a>、<a href="https://antigravity.google">Antigravity</a> 的桌面和行動裝置 UI。可在本機或遠端使用，從任何地方查看您的專案與工作階段。</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">文件</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Bug 回報</a> · <a href="../CONTRIBUTING.md">貢獻指南</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="加入 Discord 社群"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><a href="../README.md">English</a> · <a href="./README.ru.md">Русский</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.zh-CN.md">简体中文</a> · <b>繁體中文</b> · <a href="./README.ja.md">日本語</a> · <a href="./README.tr.md">Türkçe</a> · <a href="./README.id.md">Bahasa Indonesia</a></i></div>

---

## 截圖

<div align="center">

<table>
<tr>
<td align="center">
<h3>桌面檢視</h3>
<img src="../public/screenshots/desktop-main.png" alt="桌面介面" width="400">
<br>
<em>顯示專案總覽和聊天的主介面</em>
</td>
<td align="center">
<h3>行動裝置體驗</h3>
<img src="../public/screenshots/mobile-chat.png" alt="行動裝置介面" width="250">
<br>
<em>具有觸控導覽的響應式行動裝置設計</em>
</td>
</tr>
</table>

</div>

## 功能

**Agent 與聊天**

- **五個 Agent，一個介面** — 支援 Claude Code、Cursor CLI、Codex、OpenCode 和 Antigravity，各自使用你自己的帳號登入。在它們的 CLI 中開始的工作階段會被自動發現
- **互動聊天介面** — 回覆會邊產生邊顯示，工具呼叫、差異和子 Agent 直接呈現在對話中。可在輸入框中選擇模型和權限模式。Claude Code、OpenCode 和 Antigravity 會在聊天中請你核准工具呼叫
- **Agent 工作時繼續輸入** — 可以讓下一則訊息排隊傳送，或排程稍後傳送。對於支援此功能的 Agent，還可以向進行中的回合追加指示，或提出不計入工作階段的臨時提問
- **工作階段管理** — 恢復、重新命名、釘選和封存對話，全文搜尋所有對話，並可將對話匯出為 HTML、Markdown 或 JSON。Claude Code 和 Codex 的工作階段可以從任意一則訊息分叉
- **模型相容性** — 模型選擇器會顯示 Claude Code、Codex、OpenCode 和 Antigravity CLI 回報的模型，在 Bedrock 上執行 Claude Code 或 Codex 時的 Amazon Bedrock 模型，以及你自己的自訂模型；模型支援時還可調整推理強度（完整支援清單可透過 `GET /api/providers/:provider/models` 端點取得）
- **語音** *(選用)* — 透過 OpenAI、Groq 或本機伺服器等相容 OpenAI 的音訊後端，以語音輸入訊息並朗讀回覆

**工作區**

- **整合 Shell 終端機** — 透過內建終端機直接存取各 Agent 的 CLI，並為手機提供快速鍵面板
- **檔案瀏覽器** — 互動式檔案樹，支援搜尋與上傳；編輯器支援語法醒目提示、即時編輯，以及 Markdown、圖片、PDF、影片和音訊預覽
- **Git 瀏覽器** — 檢視、暫存並提交變更，執行 fetch、pull 和 push，切換和比較分支，瀏覽提交紀錄，並在 Git 工作樹中並行執行多個工作階段
- **瀏覽器使用** — Agent 可開啟瀏覽器工作階段進行網路研究和測試，你可以在「瀏覽器」分頁中查看。引擎有兩種：用於自動檢查的 Playwright，以及可見的 Co-browse——你可以接手操作來登入或核准某個步驟。預設關閉，可在「設定 → Browser」中開啟
- **指令面板** — 按 `Ctrl+K` / `⌘K` 快速跳到操作、檔案、工作階段、提交和分支

**擴充與自動化**

- **MCP 伺服器與技能** — 在設定中管理每個 Agent 的 MCP 伺服器和技能，讀寫的都是該 Agent 自己的設定檔
- **外掛系統** — 透過自訂分頁、後端服務與整合來擴充 CloudCLI。[開始建構 →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** — 使用 API 金鑰從你自己的工具中發起新的 Agent 執行，並可繼續既有的工作階段（`/api/agent`）
- **通知** — 當執行停止、失敗或需要你處理時，透過瀏覽器推播、桌面應用程式通知、提示音或傳送到你自己端點的 Webhook 提醒你
- **TaskMaster AI 整合** *(選用)* — 結合 AI 任務規劃、PRD 分析與工作流程自動化，實現進階專案管理

**隨處存取**

- **響應式設計** — 在桌面、平板和行動裝置上無縫運作，讓你隨時隨地使用 Agent，並可作為 PWA 安裝到主畫面
- **桌面應用程式** — 適用於 macOS、Windows 和 Linux 的選單列／系統匣輔助應用程式（選用），可開啟本機、遠端和雲端工作區
- **15 種語言** — 介面已翻譯，聊天訊息中會自動辨識由右至左書寫的文字

以上所有功能都屬於開源 UI，無論自架還是使用 CloudCLI Cloud 都可使用。

## 快速開始

### CloudCLI Cloud（推薦）

無需本機設定即可快速啟動。提供可透過[網路瀏覽器、行動應用程式、API 或慣用的 IDE](https://cloudcli.ai/cross-device) 存取的[完全容器化託管開發環境](https://cloudcli.ai/cloud-environments)。

它執行同一套開源 UI，並補上自架伺服器本身無法提供的能力：

- **持續運作的環境** — 每個專案一個持久、隔離的容器，預先安裝 Claude Code、Cursor CLI、Codex、OpenCode 和 Antigravity。闔上筆電後，Agent 仍會繼續工作
- **任意裝置與 IDE** — 瀏覽器、[Android 應用程式](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile)、從控制台直接開啟的 VS Code 和 Cursor，或透過任意終端機及 JetBrains Gateway 等 IDE 進行 SSH 連線
- **雲端 REST API** — 透過指令碼和 CI 建立、啟動和停止環境，在其中執行 Agent，並查看或繼續其工作階段。[API 文件 →](https://developer.cloudcli.ai/)
- **託管 MCP 伺服器** — 讓 Claude 或其他 MCP 用戶端[管理你的環境並在其中執行程式設計 Agent](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients)
- **n8n 節點** — [經過驗證的 n8n 節點](https://cloudcli.ai/integrations)，附帶可從 Jira、Linear 或 GitHub issue 啟動 Agent 的範本
- **團隊** — [與隊友共享環境](https://cloudcli.ai/teams)，為整個組織一次設定好 MCP 伺服器和技能，並透過角色和統一帳單管理成員

**[立即開始 CloudCLI Cloud](https://cloudcli.ai)**

### 自架（開源）

#### npm

啟動 CloudCLI UI，只需一行 `npx`（需要 Node.js v22+）：

```bash
npx @cloudcli-ai/cloudcli
```

或進行全域安裝，便於日常使用：

```bash
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

開啟 `http://localhost:3001`，系統會自動發現所有現有工作階段。

更多設定選項、PM2、遠端伺服器設定等，請參閱 **[文件 →](https://cloudcli.ai/docs)**。

#### Docker Sandboxes（實驗性）

在隔離的沙箱中執行代理，具有虛擬機管理程式等級的隔離。預設啟動 Claude Code。需要 [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/)。

```bash
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

支援 Claude Code 和 Codex。詳情請參閱[沙箱文件](../docker/)。

---

## 哪個選項更適合你？

CloudCLI UI 是 CloudCLI Cloud 的[開源 UI 層](https://cloudcli.ai/open-source)。你可以在本機上自架它，也可以使用提供團隊功能與深入整合的 CloudCLI Cloud。

| | CloudCLI UI（自架） | CloudCLI Cloud |
|---|---|---|
| **適合對象** | 需要為本機代理工作階段提供完整 UI 的開發者 | 需要部署在雲端，隨時從任何地方存取代理的[團隊](https://cloudcli.ai/teams)與開發者 |
| **存取方式** | 透過 `[yourip]:port` 在瀏覽器中存取 | 瀏覽器、任意 IDE、[REST API、n8n](https://cloudcli.ai/integrations)、MCP 用戶端 |
| **設定** | `npx @cloudcli-ai/cloudcli` | 無需設定 |
| **機器需保持開機嗎** | 是 | 否 |
| **行動裝置存取** | 網路內任意瀏覽器 | 任意裝置（另有 Android 應用程式） |
| **可用工作階段** | 自動發現 `~/.claude` 中的所有工作階段 | 雲端環境內的工作階段 |
| **支援的 Agents** | Claude Code、Cursor CLI、Codex、OpenCode、Antigravity | [Claude Code、Cursor CLI、Codex、OpenCode、Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **檔案瀏覽與 Git** | 內建於 UI | 內建於 UI |
| **MCP 設定** | UI 管理，與本機 `~/.claude` 設定同步 | UI 管理 |
| **IDE 存取** | 本機 IDE | 任何連線到雲端環境的 IDE |
| **REST API** | 是，可執行 Agent | 是，可執行 Agent 並管理環境 |
| **n8n 節點** | 否 | 是 |
| **團隊共享** | 否 | 是 |
| **平台費用** | 免費開源 | [起價 €7/月](https://cloudcli.ai/pricing) |

> 兩種方式都使用你自己的 AI 訂閱（Claude、Cursor 等）— CloudCLI 提供環境，而非 AI。

---

## 安全與工具設定

預設不會事先允許任何工具。智慧代理在使用工具前會先在聊天中詢問，你可以只允許這一次，或選擇 **一律允許**。

- **權限模式**：訊息框中的選單決定操作如何核准：**預設模式**（先詢問）、**編輯模式**、**無限制模式** 或 **計畫模式**。在訊息框中按 Tab 鍵切換。可選的模式依智慧代理而定。
- **允許與停用的工具**：設定 → 智慧代理 → 權限 中有 **允許的工具**（不詢問即可執行）與 **停用的工具** 兩份清單，項目如 `Bash(git log:*)` 或 `Bash(rm:*)`。在聊天中選擇 **一律允許** 會把該工具加入 **允許的工具**。
- **略過權限提示**：同一頁面上的開關，開啟後所有工具都會不經詢問直接執行。請謹慎使用。
- **透過 API 啟動的執行**（`/api/agent`）不會等待核准：除非請求指定其他 `permissionMode`，否則使用 `bypassPermissions`。

---

## 外掛

CloudCLI 配備外掛系統，允許你新增帶有自訂前端 UI 和選用 Node.js 後端的分頁。在 Settings > Plugins 中直接從 Git 儲存庫安裝外掛，或自行開發。

### 可用外掛

| 外掛 | 描述 |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | 展示目前專案的檔案數、程式碼行數、檔案類型分佈、最大檔案以及最近修改的檔案 |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | 支援多分頁的完整 xterm.js 終端機 |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | 建立工作區範圍的排程提示詞，並透過 Codex、Claude Code 等本機 CLI 執行 |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | 在 CloudCLI 中提供 Claude Code 工作階段智慧分析，包括 token 消耗可視化 |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | 檢視、管理並終止作用中的 Claude Code 工作階段 |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | 根據模型價格與 token 用量計算 API 成本，並支援模型價格預設 |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | 用於檢視、篩選和啟動代理任務的任務佇列儀表板 |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | 用於 GitHub Issues 的看板，支援 TaskMaster 雙向同步和 /github-task CLI 技能自動安裝 |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | 顯示 Claude 和 Codex 的用量，並將目前開啟的工作階段連同對話紀錄交給另一個代理繼續（macOS，需要 ccx） |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | 讓 Claude 或 Codex 工作階段作為主導，指揮兩種提供者的工作階段協作（每個寫入型工作階段使用各自的 git worktree），並在時間軸分頁中核准計畫、審查與合併 |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | 依 AWS 價格表估算 Amazon Bedrock 上 Claude Code 與 Codex 的權杖用量與成本，並可選擇與 Cost Explorer 帳單比對 |

### 自行建構

**[Plugin Starter Template →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — Fork 該儲存庫以建構自己的外掛。範例包括前端渲染、即時上下文更新和 RPC 通訊。

**[外掛文件 →](https://cloudcli.ai/docs/plugins/plugin-overview)** — 提供外掛 API、清單格式、安全模型等完整指南。

---

## 常見問題

<details>
<summary>與 Claude Code Remote Control 有何不同？</summary>

Claude Code Remote Control 讓你傳送訊息到本機終端機中已經執行的工作階段。該方式要求你的機器保持開機，終端機保持開啟，中斷網路後約 10 分鐘工作階段會逾時。

CloudCLI UI 與 CloudCLI Cloud 是對 Claude Code 的擴充，而非旁觀 — MCP 伺服器、權限、設定、工作階段與 Claude Code 完全一致。

- **涵蓋全部工作階段** — CloudCLI UI 會自動掃描 `~/.claude` 資料夾中的每個工作階段。Remote Control 只暴露目前活動的工作階段。
- **設定統一** — 在 CloudCLI UI 中修改的 MCP、工具權限等設定會立即寫入 Claude Code。
- **支援更多 Agents** — Claude Code、Cursor CLI、Codex、OpenCode、Antigravity。
- **完整 UI** — 除了聊天介面，還包括檔案瀏覽器、Git 整合、MCP 管理和 Shell 終端機。
- **CloudCLI Cloud 持續運作於雲端** — 關閉本機裝置也不會中斷代理執行，無需監控終端機。

</details>

<details>
<summary>需要額外購買 AI 訂閱嗎？</summary>

視你選擇的方案而定。你需要使用自己的 Claude、Cursor、Codex 或 Antigravity 帳號。例如，[Antigravity 的免費個人方案](https://antigravity.google/pricing/)可讓你在額度內使用 CLI。CloudCLI Cloud 代管服務另行收費，每月 €7 起。

</details>

<details>
<summary>能在手機上使用 CloudCLI UI 嗎？</summary>

可以。自架時，在你的裝置上執行伺服器，然後在網路中的任意瀏覽器開啟 `[yourip]:port`。CloudCLI Cloud 可從任意裝置存取，也可以使用 [Android 應用程式](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile)。該應用程式需要 CloudCLI 帳號，無法連線到自架伺服器。

</details>

<details>
<summary>UI 中的變更會影響本機 Claude Code 設定嗎？</summary>

會的。自架模式下，CloudCLI UI 讀取並寫入 Claude Code 使用的 `~/.claude` 設定。透過 UI 新增的 MCP 伺服器會立即在 Claude Code 中可見。

</details>

---

## 社群與支援

- **[文件](https://cloudcli.ai/docs)** — 安裝、設定、功能與疑難排解指南
- **[Discord](https://discord.gg/buxwujPNRE)** — 取得協助並與社群交流
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — 回報 Bug 與建議功能
- **[貢獻指南](../CONTRIBUTING.md)** — 如何參與專案貢獻

## 授權條款

GNU Affero 通用公共授權條款 v3.0 或更高版本 (AGPL-3.0-or-later) — 詳見 [LICENSE](../LICENSE) 檔案。

該專案為開源軟體，在 GNU Affero 通用公共授權條款 v3.0 或更高版本 (AGPL-3.0-or-later) 下可自由使用、修改與散布。

## 致謝

### 使用技術
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** — Anthropic 官方 CLI
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** — Cursor 官方 CLI
- **[Codex](https://developers.openai.com/codex)** — OpenAI Codex
- **[OpenCode](https://opencode.ai)** — 開源程式設計智慧代理
- **[Antigravity](https://antigravity.google)** — Google 的程式設計智慧代理
- **[React](https://react.dev/)** — 使用者介面函式庫
- **[Vite](https://vitejs.dev/)** — 快速建構工具與開發伺服器
- **[Tailwind CSS](https://tailwindcss.com/)** — 實用優先 CSS 框架
- **[CodeMirror](https://codemirror.net/)** — 進階程式碼編輯器
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(選用)* — AI 驅動的專案管理與任務規劃

### 贊助商
- [Siteboon - AI powered website builder](https://siteboon.ai)
---

<div align="center">
 <strong>為 Claude Code、Cursor 和 Codex 社群精心打造。</strong>
</div>
