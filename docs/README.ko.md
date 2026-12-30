<div align="center">
 <img src="../public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>Cloud CLI (일명 Claude Code UI)</h1>
 <p><a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>, <a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>, <a href="https://developers.openai.com/codex">Codex</a>, <a href="https://opencode.ai">OpenCode</a>, <a href="https://antigravity.google">Antigravity</a> 용 데스크톱 및 모바일 UI입니다.<br>로컬 또는 원격에서 실행하여 어디서나 활성 프로젝트와 세션을 확인하세요.</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">문서</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">버그 신고</a> · <a href="../CONTRIBUTING.md">기여 안내</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord 커뮤니티"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><a href="../README.md">English</a> · <a href="./README.ru.md">Русский</a> · <a href="./README.de.md">Deutsch</a> · <b>한국어</b> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.tr.md">Türkçe</a> · <a href="./README.id.md">Bahasa Indonesia</a></i></div>

---

## 스크린샷

<div align="center">

<table>
<tr>
<td align="center">
<h3>데스크톱 보기</h3>
<img src="../public/screenshots/desktop-main.png" alt="데스크톱 인터페이스" width="400">
<br>
<em>프로젝트 개요와 채팅을 보여주는 메인 인터페이스</em>
</td>
<td align="center">
<h3>모바일 경험</h3>
<img src="../public/screenshots/mobile-chat.png" alt="모바일 인터페이스" width="250">
<br>
<em>터치 내비게이션이 포함된 반응형 모바일 디자인</em>
</td>
</tr>
</table>

</div>

## 기능

**에이전트와 채팅**

- **다섯 가지 에이전트, 하나의 인터페이스** - Claude Code, Cursor CLI, Codex, OpenCode, Antigravity를 각각 본인 계정으로 로그인해 사용합니다. 각 CLI에서 시작한 세션은 자동으로 인식됩니다
- **대화형 채팅 인터페이스** - 응답이 작성되는 대로 표시되고, 도구 호출, diff, 하위 에이전트가 대화 안에 바로 표시됩니다. 메시지 입력창에서 모델과 권한 모드를 선택할 수 있습니다. Claude Code, OpenCode, Antigravity는 채팅에서 도구 사용 승인을 요청합니다
- **에이전트가 작업하는 동안에도 계속 입력** - 다음 메시지를 대기열에 넣거나 나중에 보내도록 예약할 수 있습니다. 지원하는 에이전트에서는 진행 중인 응답에 메시지를 전달하거나, 세션에 남지 않는 별도 질문을 할 수 있습니다
- **세션 관리** - 대화를 재개하고, 이름을 바꾸고, 핀으로 고정하고, 보관할 수 있으며, 모든 대화를 전문 검색하고 HTML, Markdown 또는 JSON으로 내보낼 수 있습니다. Claude Code와 Codex 세션은 어느 메시지에서든 포크할 수 있습니다
- **모델 호환성** - 모델 선택기에 Claude Code, Codex, OpenCode, Antigravity CLI가 제공하는 모델, Claude Code 또는 Codex를 Bedrock에서 실행할 때의 Amazon Bedrock 모델, 직접 추가한 커스텀 모델이 표시되며, 모델이 지원하면 추론 강도(reasoning effort)도 조절할 수 있습니다 (지원 모델 전체 목록은 런타임에 `GET /api/providers/:provider/models`로 확인)
- **음성** *(선택사항)* - OpenAI, Groq 또는 로컬 서버 같은 OpenAI 호환 오디오 백엔드를 통해 메시지를 음성으로 입력하고 응답을 소리 내어 읽어 주기

**워크스페이스**

- **통합 셸 터미널** - 내장 터미널을 통해 에이전트 CLI에 직접 접근. 휴대폰용 단축키 패널 제공
- **파일 탐색기** - 검색과 업로드를 지원하는 인터랙티브 파일 트리, 그리고 구문 강조, 실시간 편집, Markdown·이미지·PDF·동영상·오디오 미리보기를 갖춘 편집기
- **Git 탐색기** - 변경 사항 보기, 스테이징 및 커밋, fetch·pull·push, 브랜치 전환 및 비교, 커밋 탐색, Git 워크트리에서 여러 세션을 나란히 실행
- **브라우저 사용** - 에이전트가 웹 조사와 테스트를 위해 브라우저 세션을 열고, '브라우저' 탭에서 그 모습을 지켜볼 수 있습니다. 엔진은 두 가지로, 자동 확인에는 Playwright를, 로그인이나 승인 단계를 직접 이어받을 수 있는 화면에 보이는 브라우저로는 Co-browse를 쓸 수 있습니다. 기본적으로 꺼져 있으며 설정 → 브라우저에서 켤 수 있습니다
- **명령 팔레트** - `Ctrl+K` / `⌘K`를 눌러 작업, 파일, 세션, 커밋, 브랜치로 바로 이동

**확장 및 자동화**

- **MCP 서버와 스킬** - 설정 화면에서 각 에이전트의 MCP 서버와 스킬을 관리합니다. 이 항목들은 에이전트 자체 설정에서 읽어 오며, 변경 내용도 그곳에 저장됩니다
- **플러그인 시스템** - 커스텀 탭, 백엔드 서비스, 통합을 추가하여 CloudCLI 확장. [직접 빌드 →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** - API 키로 자신의 도구에서 에이전트 실행을 시작하고 기존 세션을 이어가기 (`/api/agent`)
- **알림** - 실행이 중지되거나 실패하거나 확인이 필요할 때 브라우저 푸시, 데스크톱 앱 알림, 소리 또는 직접 지정한 엔드포인트로 보내는 웹훅으로 알림
- **TaskMaster AI 통합** *(선택사항)* - AI 중심의 작업 계획, PRD 파싱, 워크플로 자동화를 통한 고급 프로젝트 관리

**어디서나 접근**

- **반응형 디자인** - 데스크톱, 태블릿, 모바일을 아우르는 매끄러운 경험으로 어디서든 에이전트를 사용할 수 있습니다. PWA로 홈 화면에 설치할 수 있습니다
- **데스크톱 앱** - macOS, Windows, Linux용 메뉴 막대·트레이에 상주하는 컴패니언 앱(선택 사항)으로, 로컬, 원격, 클라우드 워크스페이스를 엽니다
- **15개 언어** - 번역된 인터페이스 제공, 채팅 메시지에서 오른쪽에서 왼쪽으로 쓰는 텍스트를 자동 감지

이 모든 기능은 오픈 소스 UI에 포함되어 있으며, 셀프 호스트하든 CloudCLI Cloud를 사용하든 동일합니다.

## 빠른 시작

### CloudCLI Cloud (추천)

가장 빠르게 시작하는 방법 — 로컬 설정 없이도 가능합니다. [웹, 모바일 앱, API 또는 선호하는 IDE](https://cloudcli.ai/cross-device)에서 이용할 수 있는 완전 관리형 [컨테이너화된 개발 환경](https://cloudcli.ai/cloud-environments)을 제공합니다.

동일한 오픈 소스 UI를 실행하며, 셀프 호스트 서버만으로는 제공할 수 없는 기능을 더합니다:

- **상시 실행 환경** - 프로젝트마다 Claude Code, Cursor CLI, Codex, OpenCode, Antigravity가 사전 설치된 영구적이고 격리된 컨테이너를 제공합니다. 노트북을 닫아도 에이전트는 계속 작업합니다
- **모든 기기와 IDE** - 브라우저, [Android 앱](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile), 대시보드에서 바로 여는 VS Code와 Cursor, 또는 터미널이나 IDE(JetBrains Gateway 등)에서의 SSH 접속
- **클라우드 REST API** - 스크립트와 CI에서 환경을 생성·시작·중지하고, 그 안에서 에이전트를 실행하고, 해당 세션을 확인하거나 이어갈 수 있습니다. [API 문서 →](https://developer.cloudcli.ai/)
- **호스팅형 MCP 서버** - Claude나 다른 MCP 클라이언트가 [환경을 관리하고 그 안에서 코딩 에이전트를 실행](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients)하도록 할 수 있습니다
- **n8n 노드** - Jira, Linear 또는 GitHub 이슈에서 에이전트를 시작하는 템플릿을 갖춘 [인증된 n8n 노드](https://cloudcli.ai/integrations)
- **팀** - [팀원과 환경을 공유](https://cloudcli.ai/teams)하고, MCP 서버와 스킬을 조직 전체에 한 번만 설정하며, 역할과 통합 청구로 멤버를 관리

**[CloudCLI Cloud 시작하기](https://cloudcli.ai)**

### 셀프 호스트 (오픈 소스)

#### npm

**npx**로 즉시 CloudCLI UI를 실행하세요 (Node.js v22+ 필요):

```bash
npx @cloudcli-ai/cloudcli
```

**정기적으로 사용한다면 전역 설치:**

```bash
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

`http://localhost:3001`을 열면 기존 세션이 자동으로 발견됩니다.

자세한 구성 옵션, PM2, 원격 서버 설정 등은 **[문서 →](https://cloudcli.ai/docs)**를 참고하세요.

#### Docker Sandboxes (실험적)

하이퍼바이저 수준 격리로 에이전트를 샌드박스에서 실행합니다. 기본 에이전트는 Claude Code입니다. [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/)가 필요합니다.

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

Claude Code, Codex를 지원합니다. 자세한 내용은 [샌드박스 문서](../docker/)를 참고하세요.

---

## 어느 옵션이 적합한가요?

CloudCLI UI는 CloudCLI Cloud를 구동하는 [오픈 소스 UI 계층](https://cloudcli.ai/open-source)입니다. 로컬 머신에서 직접 셀프 호스트하거나, CloudCLI Cloud(완전 관리형 클라우드 환경, 팀 기능, 심화 통합 제공)를 사용할 수 있습니다.

| | CloudCLI UI (셀프 호스트) | CloudCLI Cloud |
|---|---|---|
| **적합한 대상** | 로컬 에이전트 세션을 위한 전체 UI가 필요한 개발자 | 어디서든 접근 가능한 클라우드에서 에이전트를 운영하고자 하는 [팀](https://cloudcli.ai/teams) 및 개발자 |
| **접근 방법** | `[yourip]:port`를 통해 브라우저 접속 | 브라우저, IDE, [REST API, n8n](https://cloudcli.ai/integrations), MCP 클라이언트 |
| **설정** | `npx @cloudcli-ai/cloudcli` | 설정 불필요 |
| **기기 유지 필요 여부** | 예 (머신 켜둬야 함) | 아니오 |
| **모바일 접근** | 네트워크 내 브라우저 | 모든 기기 (Android 앱 제공) |
| **세션 접근** | `~/.claude`에서 자동 발견 | 클라우드 환경 내 세션 |
| **지원 에이전트** | Claude Code, Cursor CLI, Codex, OpenCode, Antigravity | [Claude Code, Cursor CLI, Codex, OpenCode, Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **파일 탐색기 및 Git** | UI에 통합됨 | UI에 통합됨 |
| **MCP 구성** | UI에서 관리, 로컬 `~/.claude` 설정과 동기화됨 | UI에서 관리 |
| **IDE 접근** | 로컬 IDE | 클라우드 환경에 연결된 모든 IDE |
| **REST API** | 예 (에이전트 실행) | 예 (에이전트 실행 및 환경 관리) |
| **n8n 노드** | 아니오 | 예 |
| **팀 공유** | 아니오 | 예 |
| **플랫폼 비용** | 무료, 오픈 소스 | [월 €7부터](https://cloudcli.ai/pricing) |

> 둘 다 자체 AI 구독(Claude, Cursor 등)을 그대로 사용합니다 — CloudCLI는 환경만 제공합니다.

---

## 보안 및 도구 구성

미리 허용된 도구는 없습니다. 에이전트는 도구를 쓰기 전에 채팅에서 먼저 묻고, 한 번만 허용하거나 **항상 허용**을 선택할 수 있습니다.

- **권한 모드**: 메시지 입력창의 메뉴에서 작업 승인 방식을 고릅니다. **기본 모드**(먼저 확인), **편집 허용**, **권한 우회**, **계획 모드**가 있으며, 입력창에서 Tab 키를 누르면 바뀝니다. 선택할 수 있는 모드는 에이전트마다 다릅니다.
- **허용 및 차단 도구**: 설정 → 에이전트 → 권한에 **허용된 도구**(확인 없이 실행)와 **차단된 도구** 목록이 있으며, `Bash(git log:*)`나 `Bash(rm:*)`처럼 지정합니다. 채팅에서 **항상 허용**을 누르면 해당 도구가 **허용된 도구**에 추가됩니다.
- **권한 확인 건너뛰기**: 같은 페이지에 있는 스위치로, 모든 도구를 확인 없이 실행합니다. 주의해서 사용하세요.
- **API로 시작한 실행**(`/api/agent`)은 승인을 기다리지 않습니다. 요청에서 다른 `permissionMode`를 지정하지 않으면 `bypassPermissions`로 실행됩니다.

---

## 플러그인

CloudCLI는 커스텀 탭과 선택적 Node.js 백엔드가 포함된 플러그인 시스템을 제공합니다. Settings > Plugins에서 Git 저장소에서 플러그인을 설치하거나 직접 빌드할 수 있습니다.

### 이용 가능한 플러그인

| 플러그인 | 설명 |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | 현재 프로젝트의 파일 수, 코드 줄 수, 파일 유형 분포, 가장 큰 파일, 최근 수정 파일을 표시 |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | 다중 탭을 지원하는 전체 xterm.js 터미널 |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | 워크스페이스 범위 예약 프롬프트를 만들고 Codex, Claude Code 같은 로컬 CLI로 실행 |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | CloudCLI 안에서 Claude Code 세션 인텔리전스와 토큰 소모 가시성을 제공 |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | 활성 Claude Code 세션을 보고, 관리하고, 종료 |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | 모델 가격과 토큰 사용량으로 API 비용을 계산하고 모델 가격 프리셋을 지원 |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | 에이전트 작업을 보고, 필터링하고, 실행하는 작업 큐 대시보드 |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | GitHub Issues용 Kanban 보드. TaskMaster 양방향 동기화와 /github-task CLI 스킬 자동 설치 지원 |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | Claude와 Codex 사용량을 표시하고, 열린 세션을 대화 기록과 함께 다른 에이전트에 인계 (macOS, ccx 필요) |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | Claude 또는 Codex 세션이 두 제공자의 워커 세션을 이끌고(쓰기 워커는 각자의 git worktree 사용), 계획·리뷰·병합 승인을 타임라인 탭에서 처리 |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | Amazon Bedrock에서 사용하는 Claude Code와 Codex의 토큰 사용량과 예상 비용을 AWS 가격표 기준으로 표시하며, 선택적으로 Cost Explorer 청구액과 비교 |

### 직접 만들기

**[Plugin Starter Template →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — 이 저장소를 포크하여 플러그인 구축. 프런트엔드 렌더링, 실시간 컨텍스트 업데이트, RPC 통신 예제 포함.

**[플러그인 문서 →](https://cloudcli.ai/docs/plugins/plugin-overview)** — 플러그인 API, 매니페스트 포맷, 보안 모델 등을 설명.

---

## FAQ

<details>
<summary>Claude Code Remote Control과 어떻게 다른가요?</summary>

Claude Code Remote Control은 이미 로컬 터미널에서 실행 중인 세션으로 메시지를 전송합니다. 이 경우 기계가 켜져 있어야 하고 터미널을 열어 둬야 하며, 네트워크 연결 없이 약 10분 후 타임아웃됩니다.

CloudCLI UI와 CloudCLI Cloud는 Claude Code를 확장하며 별도로 존재하지 않습니다 — MCP 서버, 권한, 설정, 세션은 Claude Code에서 그대로 사용됩니다.

- **모든 세션을 다룬다** — CloudCLI UI는 `~/.claude` 폴더에서 모든 세션을 자동 발견합니다. Remote Control은 단일 활성 세션만 노출합니다.
- **설정은 그대로** — CloudCLI UI에서 변경한 MCP, 도구 권한, 프로젝트 설정은 Claude Code에 즉시 반영됩니다.
- **지원 에이전트가 더 많음** — Claude Code, Cursor CLI, Codex, OpenCode, Antigravity 지원.
- **전체 UI 제공** — 단일 채팅 창이 아닌 파일 탐색기, Git 통합, MCP 관리 및 셸 터미널 포함.
- **CloudCLI Cloud는 클라우드에서 실행** — 노트북을 닫아도 에이전트가 실행됩니다. 터미널을 계속 확인할 필요 없음.

</details>

<details>
<summary>AI 구독을 별도로 결제해야 하나요?</summary>

네. CloudCLI는 환경만 제공합니다. Claude, Cursor, Codex, Antigravity 구독 비용은 별도로 부과됩니다. CloudCLI Cloud는 관리형 환경을 월 €7부터 제공합니다.

</details>

<details>
<summary>CloudCLI UI를 휴대폰에서 사용할 수 있나요?</summary>

네. 셀프 호스트인 경우 기계에서 서버를 실행하고 네트워크의 아무 브라우저에서 `[yourip]:port`를 열면 됩니다. CloudCLI Cloud는 어떤 기기에서도 열 수 있으며, [Android 앱](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile)도 사용할 수 있습니다. 앱에는 CloudCLI 계정이 필요하며 셀프 호스트 서버에는 연결되지 않습니다.

</details>

<details>
<summary>UI에서 변경하면 로컬 Claude Code 설정에 영향을 주나요?</summary>

네, 셀프 호스트에서는 그렇습니다. CloudCLI UI는 Claude Code가 사용하는 동일한 `~/.claude` 설정을 읽고 씁니다. UI에서 추가한 MCP 서버가 Claude Code에 즉시 나타납니다.

</details>

---

## 커뮤니티 및 지원

- **[문서](https://cloudcli.ai/docs)** — 설치, 구성, 기능, 문제 해결 안내
- **[Discord](https://discord.gg/buxwujPNRE)** — 도움 및 커뮤니티 참여
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — 버그 보고 및 기능 요청
- **[기여 안내](../CONTRIBUTING.md)** — 프로젝트 참여 방법

## 라이선스

GNU General Public License v3.0 - 자세한 내용은 [LICENSE](../LICENSE) 파일 참조.

이 프로젝트는 GPL v3 라이선스 하에 오픈 소스로 공개되어 있으며 자유롭게 사용, 수정, 배포할 수 있습니다.

## 감사의 말

### 사용 기술
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** - Anthropic 공식 CLI
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** - Cursor 공식 CLI
- **[Codex](https://developers.openai.com/codex)** - OpenAI Codex
- **[OpenCode](https://opencode.ai)** - 오픈소스 코딩 에이전트
- **[Antigravity](https://antigravity.google)** - Google의 코딩 에이전트
- **[React](https://react.dev/)** - 사용자 인터페이스 라이브러리
- **[Vite](https://vitejs.dev/)** - 빠른 빌드 도구 및 개발 서버
- **[Tailwind CSS](https://tailwindcss.com/)** - 유틸리티 우선 CSS 프레임워크
- **[CodeMirror](https://codemirror.net/)** - 고급 코드 에디터
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(선택사항)* - AI 기반 프로젝트 관리 및 작업 계획

### 스폰서
- [Siteboon - AI powered website builder](https://siteboon.ai)
---

<div align="center">
 <strong>Claude Code, Cursor, Codex 커뮤니티를 위해 정성껏 제작되었습니다.</strong>
</div>
