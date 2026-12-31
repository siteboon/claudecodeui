<div align="center">
 <img src="public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>CloudCLI (aka Claude Code UI)</h1>
 <p>A desktop and mobile UI for <a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>, <a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>, <a href="https://developers.openai.com/codex">Codex</a>, <a href="https://opencode.ai">OpenCode</a>, and <a href="https://antigravity.google">Antigravity</a>.<br>Use it locally or remotely to view your active projects and sessions from everywhere.</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">Documentation</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Bug Reports</a> · <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join our Discord"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><b>English</b> · <a href="./docs/README.ru.md">Русский</a> · <a href="./docs/README.de.md">Deutsch</a> · <a href="./docs/README.ko.md">한국어</a> · <a href="./docs/README.zh-CN.md">简体中文</a> · <a href="./docs/README.zh-TW.md">繁體中文</a> · <a href="./docs/README.ja.md">日本語</a> · <a href="./docs/README.tr.md">Türkçe</a> · <a href="./docs/README.id.md">Bahasa Indonesia</a></i></div>

---

## Screenshots

<div align="center">

<table>
<tr>
<td align="center">
<h3>Desktop View</h3>
<img src="public/screenshots/desktop-main.png" alt="Desktop Interface" width="400">
<br>
<em>Main interface showing project overview and chat</em>
</td>
<td align="center">
<h3>Mobile Experience</h3>
<img src="public/screenshots/mobile-chat.png" alt="Mobile Interface" width="250">
<br>
<em>Responsive mobile design with touch navigation</em>
</td>
</tr>
</table>



</div>

## Features

**Agents and chat**

- **Five Agents, One Interface** - Claude Code, Cursor CLI, Codex, OpenCode and Antigravity, each signed in with your own account. Sessions you started in their CLIs are discovered automatically
- **Interactive Chat Interface** - Replies appear as they are written, with tool calls, diffs and subagents shown inline. Choose the model and permission mode from the message box. Claude Code, OpenCode and Antigravity ask for tool approval in the chat
- **Keep Typing While an Agent Works** - Queue your next message or schedule one for later. With agents that support it, steer the running turn or ask a side question that stays out of the session
- **Session Management** - Resume, rename, pin and archive conversations, search the full text of all of them, and export one as HTML, Markdown or JSON. Claude Code and Codex sessions can be forked from any message
- **Model Compatibility** - The model pickers show what the Claude Code, Codex, OpenCode and Antigravity CLIs report, Amazon Bedrock's models when Claude Code or Codex runs on Bedrock, and your own custom models, with a reasoning effort control where the model has one (the full list of supported models is available at runtime via `GET /api/providers/:provider/models`)
- **Voice** *(Optional)* - Dictate messages and have replies read aloud through an OpenAI-compatible audio backend such as OpenAI, Groq or a local server

**Workspace**

- **Integrated Shell Terminal** - Direct access to the Agents CLI through a built-in terminal, with a shortcut-key panel for phones
- **File Explorer** - Interactive file tree with search and uploads, and an editor with syntax highlighting, live editing, and previews of Markdown, images, PDFs, video and audio
- **Git Explorer** - View, stage and commit your changes, fetch, pull and push, switch and compare branches, browse commits, and run sessions side by side in Git worktrees
- **Browser Use** - Agents open browser sessions for web research and testing, and you watch them in the Browser tab. Two engines: Playwright for automated checks, and Co-browse, a visible browser you can take over to sign in or approve a step. Off by default; turn it on in Settings → Browser
- **Command Palette** - Press `Ctrl+K` / `⌘K` to jump to actions, files, sessions, commits and branches

**Extend and automate**

- **MCP Servers and Skills** - Manage each agent's MCP servers and skills from Settings. They are read from and written to the agent's own configuration
- **Plugin System** - Extend CloudCLI with custom plugins — add new tabs, backend services, and integrations. [Build your own →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** - Start agent runs and continue existing sessions from your own tools with an API key (`/api/agent`)
- **Notifications** - Browser push, desktop app notifications, a sound, or a webhook to your own endpoint when a run stops, fails or needs your attention
- **TaskMaster AI Integration** *(Optional)* - Advanced project management with AI-powered task planning, PRD parsing, and workflow automation

**Access from anywhere**

- **Responsive Design** - Works seamlessly across desktop, tablet, and mobile so you can also use Agents from mobile. Installs to your home screen as a PWA
- **Desktop App** - Optional menu bar and tray companion for macOS, Windows and Linux that opens local, remote and cloud workspaces
- **15 Languages** - A translated interface, with right-to-left text detected in chat messages

All of this is part of the open source UI, whether you self-host it or use CloudCLI Cloud.


## Quick Start

### CloudCLI Cloud (Recommended)

The fastest way to get started — no local setup required. Get a fully managed, [containerized development environment](https://cloudcli.ai/cloud-environments) accessible from [the web, mobile app, API, or your favorite IDE](https://cloudcli.ai/cross-device).

It runs the same open source UI and adds what a self-hosted server cannot provide on its own:

- **Always-on Environments** - A persistent, isolated container per project with Claude Code, Cursor CLI, Codex, OpenCode and Antigravity pre-installed. Agents keep working after you close your laptop
- **Every Device and IDE** - The browser, the [Android app](#mobile-app), VS Code and Cursor straight from the dashboard, or SSH from any terminal or IDE such as JetBrains Gateway
- **Cloud REST API** - Create, start and stop environments, run an agent in one, and follow or continue its session from scripts and CI. [API documentation →](https://developer.cloudcli.ai/)
- **Hosted MCP Server** - Let Claude or another MCP client [manage your environments and run coding agents in them](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients)
- **n8n Node** - A [verified n8n node](https://cloudcli.ai/integrations) with templates that start an agent from a Jira, Linear or GitHub issue
- **Teams** - [Share environments with teammates](https://cloudcli.ai/teams), set up MCP servers and skills once for the whole organization, and manage members with roles and one bill

**[Get started with CloudCLI Cloud](https://cloudcli.ai)**

### Self-Hosted (Open source)

#### npm

Try CloudCLI UI instantly with **npx** (requires **Node.js** v22+):

```
npx @cloudcli-ai/cloudcli
```

Or install **globally** for regular use:

```
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

Open `http://localhost:3001` — all your existing sessions are discovered automatically.

Visit the **[documentation →](https://cloudcli.ai/docs)** for full configuration options, PM2, remote server setup and more.

#### Docker Sandboxes (Experimental)

Run agents in isolated sandboxes with hypervisor-level isolation. Starts Claude Code by default. Requires the [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/).

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

Supports Claude Code and Codex. See the [sandbox docs](docker/) for setup and advanced options.

### Desktop Companion App

CloudCLI Desktop is an optional native companion for CloudCLI Cloud and Local CloudCLI. It ships from this repository's GitHub Releases and keeps CloudCLI available from your menu bar or tray.

- **[macOS](https://cloudcli.ai/download/macos)**
- **[Windows](https://cloudcli.ai/download/windows)**
- **Linux** — `.deb` (Debian/Ubuntu) from [GitHub Releases](https://github.com/siteboon/claudecodeui/releases)
- **[Download page](https://cloudcli.ai/download)** · **[GitHub Releases and checksums](https://github.com/siteboon/claudecodeui/releases)**

Use it to open CloudCLI Cloud environments, switch between local and remote workspaces, and copy mobile/browser URLs. To work locally, choose **Local CloudCLI** in the desktop app; it will use your running local server or start one for you. To use a CloudCLI server running on another computer, such as a home server, choose **Remote servers** and enter its address (for example `http://192.168.1.20:3001`).

### Mobile App

The CloudCLI app for Android is on **[Google Play](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile)**. It works with CloudCLI Cloud environments and needs a CloudCLI account. From your phone you can start chats with your agents and follow their sessions, see what changed in Git, browse the project's files, and start or stop environments.

The app does not connect to a self-hosted CloudCLI UI server. If you self-host, open `[yourip]:port` in your phone's browser instead.


---

## Which option is right for you?

CloudCLI UI is the [open source UI layer](https://cloudcli.ai/open-source) that powers CloudCLI Cloud. You can self-host it on your own machine, run it in a Docker sandbox for isolation, or use CloudCLI Cloud for a fully managed environment.

| | Self-Hosted (npm) | Self-Hosted (Docker Sandbox) *(Experimental)* | CloudCLI Cloud |
|---|---|---|---|
| **Best for** | Local agent sessions on your own machine | Isolated agents with web/mobile IDE | [Teams who want agents in the cloud](https://cloudcli.ai/teams) |
| **How you access it** | Browser via `[yourip]:port` | Browser via `localhost:port` | Browser, any IDE, [REST API, n8n](https://cloudcli.ai/integrations), MCP clients |
| **Setup** | `npx @cloudcli-ai/cloudcli` | `npx @cloudcli-ai/cloudcli@latest sandbox ~/project` | No setup required |
| **Isolation** | Runs on your host | Hypervisor-level sandbox (microVM) | Full cloud isolation |
| **Machine needs to stay on** | Yes | Yes | No |
| **Mobile access** | Any browser on your network | Any browser on your network | Any device, plus the Android app |
| **Desktop companion** | Optional. Choose Local CloudCLI | Optional. Choose Local CloudCLI | Optional. Opens cloud environments |
| **Agents supported** | Claude Code, Cursor CLI, Codex, OpenCode, Antigravity | Claude Code, Codex | [Claude Code, Cursor CLI, Codex, OpenCode, Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **File explorer and Git** | Yes | Yes | Yes |
| **MCP configuration** | Synced with `~/.claude` | Managed via UI | Managed via UI |
| **REST API** | Yes, runs agents | Yes, runs agents | Yes, runs agents and manages environments |
| **Team sharing** | No | No | Yes |
| **Platform cost** | Free, open source | Free, open source | [Starts at €7/month](https://cloudcli.ai/pricing) |

> All options use your own AI subscriptions (Claude, Cursor, etc.) — CloudCLI provides the environment, not the AI.

---

## Security & Tools Configuration

No tool is allowed in advance. When an agent wants to use a tool, it asks in the chat first, and you can allow it once or choose **Always allow**.

- **Permission mode**: the menu in the message box sets how actions are approved: **Default Mode** (asks first), **Accept Edits**, **Bypass Permissions** or **Plan Mode**. Press Tab in the message box to switch. Which modes you can pick depends on the agent.
- **Allowed and blocked tools**: Settings → Agents → Permissions has an **Allowed Tools** list (runs without asking) and a **Blocked Tools** list, with entries such as `Bash(git log:*)` or `Bash(rm:*)`. **Always allow** in the chat adds the tool to **Allowed Tools**.
- **Skip permission prompts**: the same page has a switch that runs every tool without asking. Use it with care.
- **Runs started through the API** (`/api/agent`) don't wait for approval: they use `bypassPermissions` unless the request sets another `permissionMode`.

---

## Plugins

CloudCLI has a plugin system that lets you add custom tabs with their own frontend UI and optional Node.js backend. Install plugins from git repos directly in **Settings > Plugins**, or build your own.

### Available Plugins

| Plugin | Description |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | Shows file counts, lines of code, file-type breakdown, largest files, and recently modified files for your current project |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | Full xterm.js terminal with multi-tab support |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | Create workspace-scoped scheduled prompts and execute them through a local CLI such as Codex or Claude Code |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | Session intelligence for Claude Code inside CloudCLI, including token burn visibility |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | View, manage, and kill active Claude Code sessions |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | Calculate API costs from model prices and token usage, with preset model pricing support |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | Task queue dashboard to view, filter, and launch agent tasks |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | Kanban board for GitHub Issues with bidirectional TaskMaster sync and /github-task CLI skill auto-install |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | Shows Claude and Codex usage and hands the open session to the other agent with its conversation history (macOS, needs ccx) |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | Lets a Claude or Codex session lead worker sessions on either provider, each writer in its own git worktree, with plan, review and merge approvals in a timeline tab |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | Token use and estimated cost for Claude Code and Codex on Amazon Bedrock, priced from the AWS price list, with an optional comparison against the Cost Explorer bill |

### Build Your Own

**[Plugin Starter Template →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — fork this repo to create your own plugin. It includes a working example with frontend rendering, live context updates, and RPC communication to a backend server.

**[Plugin Documentation →](https://cloudcli.ai/docs/plugins/plugin-overview)** — full guide to the plugin API, manifest format, security model, and more.

### Private Repositories

The server installs and updates plugins with `git clone` and `git pull`, using the git credentials of the operating-system user it runs as (for a systemd service, the unit's `User=`). The server cannot answer a password or passphrase prompt during an install, so set up credentials for that user before installing from a private repository:

- **`https://` URLs:** configure a git credential helper, for example `gh auth login` followed by `gh auth setup-git`, or a token in `~/.git-credentials` with `git config --global credential.helper store`.
- **`git@` URLs:** give that user an SSH key the git host accepts and that works without a prompt: either it has no passphrase, or it is loaded into an `ssh-agent` whose `SSH_AUTH_SOCK` the server process inherits. Also add the host to that user's `~/.ssh/known_hosts`, for example by running `ssh -T git@github.com` once as that user.

Without credentials, an `https://` install fails with a message saying that the repository is private or does not exist. Most git hosts, GitHub included, answer the same way for both. If the host rejects the credentials (wrong, expired or revoked), or ssh cannot log in for a `git@` URL, the message says so.

---
## FAQ

<details>
<summary>How is this different from Claude Code Remote Control?</summary>

Claude Code Remote Control lets you send messages to a session already running in your local terminal. Your machine has to stay on, your terminal has to stay open, and sessions time out after roughly 10 minutes without a network connection.

CloudCLI UI and CloudCLI Cloud extend Claude Code rather than sit alongside it — your MCP servers, permissions, settings, and sessions are the exact same ones Claude Code uses natively. Nothing is duplicated or managed separately.

Here's what that means in practice:

- **All your sessions, not just one** — CloudCLI UI auto-discovers every session from your `~/.claude` folder. Remote Control only exposes the single active session to make it available in the Claude mobile app.
- **Your settings are your settings** — MCP servers, tool permissions, and project config you change in CloudCLI UI are written directly to your Claude Code config and take effect immediately, and vice versa.
- **Works with more agents** — Claude Code, Cursor CLI, Codex, OpenCode and Antigravity, not just Claude Code.
- **Full UI, not just a chat window** — file explorer, Git integration, MCP management, and a shell terminal are all built in.
- **CloudCLI Cloud runs in the cloud** — close your laptop, the agent keeps running. No terminal to babysit, no machine to keep awake.

</details>

<details>
<summary>Do I need to pay for an AI subscription separately?</summary>

It depends on your plan. You use your own Claude, Cursor, Codex, or Antigravity account. For example, [Antigravity's free individual plan](https://antigravity.google/pricing/) includes CLI access with a usage quota. CloudCLI Cloud hosting is billed separately and starts at €7/month.

</details>

<details>
<summary>Can I use CloudCLI UI on my phone?</summary>

Yes. For self-hosted, run the server on your machine and open `[yourip]:port` in any browser on your network. For CloudCLI Cloud, open it from any device — no VPN, no port forwarding, no setup — or use the [Android app](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile), which needs a CloudCLI account. The app does not connect to self-hosted servers.

</details>

<details>
<summary>Will changes I make in the UI affect my local Claude Code setup?</summary>

Yes, for self-hosted. CloudCLI UI reads from and writes to the same `~/.claude` config that Claude Code uses natively. MCP servers you add via the UI show up in Claude Code immediately and vice versa.

</details>

---

## Community & Support

- **[Documentation](https://cloudcli.ai/docs)** — installation, configuration, features, and troubleshooting
- **[Discord](https://discord.gg/buxwujPNRE)** — get help and connect with other users
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — bug reports and feature requests
- **[Contributing Guide](CONTRIBUTING.md)** — how to contribute to the project

## License

GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later) — see [LICENSE](LICENSE) for the full text, including additional terms under Section 7.

This project is open source and free to use, modify, and distribute under the AGPL-3.0-or-later license. If you modify this software and run it as a network service, you must make your modified source code available to users of that service.

CloudCLI UI - (https://cloudcli.ai).

Unattended root bypass runs reject interactive tools instead of waiting for a UI response. See [features](features.md) and [manual change records](docs/changelog.md).

## Acknowledgments

### Built With
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** - Anthropic's official CLI
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** - Cursor's official CLI
- **[Codex](https://developers.openai.com/codex)** - OpenAI Codex
- **[OpenCode](https://opencode.ai)** - Open-source coding agent
- **[Antigravity](https://antigravity.google)** - Google's coding agent
- **[React](https://react.dev/)** - User interface library
- **[Vite](https://vitejs.dev/)** - Fast build tool and dev server
- **[Tailwind CSS](https://tailwindcss.com/)** - Utility-first CSS framework
- **[CodeMirror](https://codemirror.net/)** - Advanced code editor
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(Optional)* - AI-powered project management and task planning


### Sponsors
- [Siteboon - AI powered website builder](https://siteboon.ai)
---

<div align="center">
 <strong>Made with care for the Claude Code, Cursor and Codex community.</strong>
</div>

## Claude Bypass Permissions on Root Hosts

When CloudCLI runs as root, Claude Chat handles Bypass Permissions and Skip Permissions through the SDK approval callback instead of passing native bypass mode, which Claude Code refuses as root. Ordinary tool approval requests are allowed automatically; interactive questions and plan-exit requests still reach the UI. Plan mode and non-root native bypass behavior are preserved. This uses the SDK default permission mode, not `auto` or `dontAsk`; Claude Code policies and explicit deny rules still apply.

Build with `npm ci && npm run build` and restart the existing CloudCLI service to deploy. See [feature details](features.md) and [manual change records](docs/changelog.md).
