<div align="center">
 <img src="../public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>Cloud CLI (aka Claude Code UI)</h1>
 <p>Десктопный и мобильный UI для <a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>, <a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>, <a href="https://developers.openai.com/codex">Codex</a>, <a href="https://opencode.ai">OpenCode</a>, <a href="https://antigravity.google">Antigravity</a>.<br>Используйте локально или удалённо, чтобы просматривать активные проекты и сессии отовсюду.</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">Документация</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Сообщить об ошибке</a> · <a href="../CONTRIBUTING.md">Участие в разработке</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join our Discord"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><a href="../README.md">English</a> · <b>Русский</b> · <a href="./README.de.md">Deutsch</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.tr.md">Türkçe</a> · <a href="./README.id.md">Bahasa Indonesia</a></i></div>

---

## Скриншоты

<div align="center">

<table>
<tr>
<td align="center">
<h3>Версия для десктопа</h3>
<img src="../public/screenshots/desktop-main.png" alt="Desktop Interface" width="400">
<br>
<em>Основной интерфейс с обзором проекта и чатом</em>
</td>
<td align="center">
<h3>Мобильный режим</h3>
<img src="../public/screenshots/mobile-chat.png" alt="Mobile Interface" width="250">
<br>
<em>Адаптивный мобильный дизайн с сенсорной навигацией</em>
</td>
</tr>
</table>



</div>

## Возможности

**Агенты и чат**

- **Пять агентов, один интерфейс** - Claude Code, Cursor CLI, Codex, OpenCode и Antigravity — в каждый вы входите под своим аккаунтом. Сессии, начатые в их CLI, обнаруживаются автоматически
- **Интерактивный чат-интерфейс** - ответы появляются по мере написания, а вызовы инструментов, диффы и субагенты показываются прямо в ленте. Модель и режим разрешений выбираются в поле ввода. Claude Code, OpenCode и Antigravity запрашивают разрешение на использование инструментов прямо в чате
- **Пишите, пока агент работает** - ставьте следующее сообщение в очередь или планируйте его отправку на потом. Если агент это поддерживает, можно скорректировать текущий ответ или задать побочный вопрос, который не попадёт в сессию
- **Управление сессиями** - возобновляйте, переименовывайте, закрепляйте и архивируйте диалоги, используйте полнотекстовый поиск по всем диалогам и экспортируйте любой из них в HTML, Markdown или JSON. Сессии Claude Code и Codex можно ответвить (fork) от любого сообщения
- **Совместимость с моделями** - в списках моделей показывается то, что сообщают CLI Claude Code, Codex, OpenCode и Antigravity, а также модели Amazon Bedrock (если Claude Code или Codex работает через Bedrock) и ваши собственные модели; там, где модель это поддерживает, есть настройка уровня рассуждения (полный список поддерживаемых моделей доступен через `GET /api/providers/:provider/models`)
- **Голос** *(опционально)* - диктуйте сообщения и слушайте озвученные ответы через OpenAI-совместимый аудиобэкенд, например OpenAI, Groq или локальный сервер

**Рабочее пространство**

- **Интегрированный shell-терминал** - прямой доступ к CLI агентов через встроенный терминал, с панелью горячих клавиш для телефона
- **Проводник файлов** - интерактивное дерево файлов с поиском и загрузкой, а также редактор с подсветкой синтаксиса, редактированием в реальном времени и предпросмотром Markdown, изображений, PDF, видео и аудио
- **Git Explorer** - просмотр, stage и commit изменений, fetch, pull и push, переключение и сравнение веток, просмотр коммитов и параллельные сессии в Git worktree
- **Использование браузера** - агенты открывают сессии браузера для поиска в вебе и тестирования, а вы наблюдаете за ними на вкладке Browser. Есть два движка: Playwright для автоматических проверок и Co-browse — видимый браузер, управление которым вы можете перехватить, чтобы войти в аккаунт или подтвердить шаг. По умолчанию выключено; включается в разделе Настройки → Browser
- **Палитра команд** - нажмите `Ctrl+K` / `⌘K`, чтобы перейти к действиям, файлам, сессиям, коммитам и веткам

**Расширение и автоматизация**

- **MCP-серверы и навыки** - управляйте MCP-серверами и навыками (skills) каждого агента в настройках. Они читаются из собственной конфигурации агента и записываются в неё
- **Система плагинов** - расширяйте CloudCLI кастомными плагинами — добавляйте новые вкладки, бэкенд-сервисы и интеграции. [Создать свой →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** - запускайте агентов и продолжайте существующие сессии из своих инструментов с помощью API-ключа (`/api/agent`)
- **Уведомления** - push в браузере, уведомления приложения для десктопа, звук или вебхук на ваш собственный эндпоинт, когда запуск остановлен, завершился ошибкой или требует вашего внимания
- **Интеграция с TaskMaster AI** *(опционально)* - продвинутое управление проектами с планированием задач на базе AI, разбором PRD и автоматизацией workflow

**Доступ откуда угодно**

- **Адаптивный дизайн** - одинаково хорошо работает на десктопе, планшете и телефоне, поэтому можно пользоваться агентами и с мобильных устройств. Устанавливается на главный экран как PWA
- **Приложение для десктопа** - необязательное приложение-компаньон в строке меню и трее для macOS, Windows и Linux, которое открывает локальные, удалённые и облачные рабочие пространства
- **15 языков** - переведённый интерфейс; в сообщениях чата определяется текст с направлением письма справа налево

Всё это входит в open source UI — и при самостоятельном размещении, и в CloudCLI Cloud.


## Быстрый старт

### CloudCLI Cloud (рекомендуется)

Самый быстрый способ начать — локальная настройка не требуется. Получите полностью управляемую [контейнеризированную среду разработки](https://cloudcli.ai/cloud-environments) с доступом [из веба, мобильного приложения, API или вашей любимой IDE](https://cloudcli.ai/cross-device).

В CloudCLI Cloud работает тот же open source UI, дополненный тем, чего self-hosted-сервер сам по себе дать не может:

- **Постоянно работающие среды** - отдельный постоянный изолированный контейнер для каждого проекта с предустановленными Claude Code, Cursor CLI, Codex, OpenCode и Antigravity. Агенты продолжают работать после того, как вы закрыли ноутбук
- **Любое устройство и любая IDE** - браузер, [приложение для Android](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile), VS Code и Cursor прямо из панели управления, а также по SSH из любого терминала или IDE, например JetBrains Gateway
- **Облачный REST API** - создавайте, запускайте и останавливайте среды, запускайте в них агента, следите за его сессией или продолжайте её из скриптов и CI. [Документация API →](https://developer.cloudcli.ai/)
- **Облачный MCP-сервер** - позвольте Claude или другому MCP-клиенту [управлять вашими средами и запускать в них агентов](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients)
- **n8n node** - [верифицированный n8n node](https://cloudcli.ai/integrations) с шаблонами, которые запускают агента из задачи Jira, Linear или GitHub
- **Команды** - [делитесь средами с коллегами](https://cloudcli.ai/teams), настраивайте MCP-серверы и навыки один раз для всей организации, назначайте участникам роли и оплачивайте всё одним счётом

**[Начать с CloudCLI Cloud](https://cloudcli.ai)**


### Self-Hosted (Open source)

#### npm

Попробовать CloudCLI UI можно сразу через **npx** (требуется **Node.js** v22+):

```bash
npx @cloudcli-ai/cloudcli
```

Или установить **глобально** для регулярного использования:

```bash
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

Откройте `http://localhost:3001` — все ваши существующие сессии будут обнаружены автоматически.

Посетите **[документацию →](https://cloudcli.ai/docs)**, чтобы узнать про дополнительные варианты конфигурации, PM2, настройку удалённого сервера и многое другое.

#### Docker Sandboxes (Экспериментально)

Запускайте агентов в изолированных песочницах с гипервизорной изоляцией. По умолчанию запускается Claude Code. Требуется [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/).

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

Поддерживаются Claude Code и Codex. Подробнее в [документации sandbox](../docker/).

---

## Какой вариант подходит вам?

CloudCLI UI — это [open source UI-слой](https://cloudcli.ai/open-source), на котором построен CloudCLI Cloud. Вы можете развернуть его на своей машине или использовать CloudCLI Cloud, который добавляет полностью управляемую облачную среду, командные функции и более глубокие интеграции.

| | CloudCLI UI (Self-hosted) | CloudCLI Cloud |
|---|---|---|
| **Лучше всего подходит для** | Разработчиков, которым нужен полноценный UI для локальных агентских сессий на своей машине | [Команд](https://cloudcli.ai/teams) и разработчиков, которым нужны агенты в облаке с доступом откуда угодно |
| **Как вы получаете доступ** | Браузер через `[yourip]:port` | Браузер, любая IDE, [REST API, n8n](https://cloudcli.ai/integrations), MCP-клиенты |
| **Настройка** | `npx @cloudcli-ai/cloudcli` | Настройка не требуется |
| **Машина должна оставаться включённой** | Да | Нет |
| **Доступ с мобильных устройств** | Любой браузер в вашей сети | Любое устройство, а также приложение для Android |
| **Доступные сессии** | Все сессии автоматически обнаруживаются из `~/.claude` | Все сессии внутри вашей облачной среды |
| **Поддерживаемые агенты** | Claude Code, Cursor CLI, Codex, OpenCode, Antigravity | [Claude Code, Cursor CLI, Codex, OpenCode, Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **Проводник файлов и Git** | Да, встроены в UI | Да, встроены в UI |
| **Конфигурация MCP** | Управляется через UI, синхронизируется с вашим локальным конфигом `~/.claude` | Управляется через UI |
| **Доступ из IDE** | Ваша локальная IDE | Любая IDE, подключенная к вашей облачной среде |
| **REST API** | Да, запускает агентов | Да, запускает агентов и управляет средами |
| **n8n node** | Нет | Да |
| **Совместная работа** | Нет | Да |
| **Стоимость платформы** | Бесплатно, open source | [От €7/месяц](https://cloudcli.ai/pricing) |

> В обоих вариантах используются ваши собственные AI-подписки (Claude, Cursor и т.д.) — CloudCLI предоставляет среду, а не сам AI.

---

## Безопасность и конфигурация инструментов

Заранее не разрешён ни один инструмент. Перед использованием инструмента агент спрашивает в чате, и вы можете разрешить его один раз или выбрать **Всегда разрешать**.

- **Режим разрешений**: меню в поле ввода задаёт, как подтверждаются действия: **Режим по умолчанию** (сначала спрашивает), **Принимать правки**, **Обход разрешений** или **Режим планирования**. Клавиша Tab в поле ввода переключает режим. Доступные режимы зависят от агента.
- **Разрешённые и заблокированные инструменты**: в разделе Настройки → Агенты → Разрешения есть списки **Разрешенные инструменты** (запускаются без вопроса) и **Заблокированные инструменты**, например `Bash(git log:*)` или `Bash(rm:*)`. **Всегда разрешать** в чате добавляет инструмент в **Разрешенные инструменты**.
- **Пропускать запросы разрешений**: на той же странице есть переключатель, который запускает любой инструмент без вопроса. Используйте его с осторожностью.
- **Запуски через API** (`/api/agent`) не ждут подтверждения: они используют `bypassPermissions`, если в запросе не указан другой `permissionMode`.

---

## Плагины

У CloudCLI есть система плагинов, которая позволяет добавлять кастомные вкладки со своим frontend UI и (опционально) Node.js бэкендом. Устанавливайте плагины напрямую из git-репозиториев в **Settings > Plugins** или создавайте свои.

### Доступные плагины

| Плагин | Описание |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | Показывает количество файлов, строки кода, разбивку по типам файлов, самые большие файлы и недавно изменённые файлы для текущего проекта |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | Полноценный терминал xterm.js с поддержкой нескольких вкладок |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | Создаёт запланированные промпты для рабочей области и запускает их через локальную CLI, например Codex или Claude Code |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | Аналитика сессий Claude Code внутри CloudCLI, включая видимость расхода токенов |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | Просмотр, управление и завершение активных сессий Claude Code |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | Расчёт стоимости API по ценам моделей и использованию токенов, с поддержкой пресетов цен |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | Дашборд очереди задач для просмотра, фильтрации и запуска агентских задач |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | Kanban-доска для GitHub Issues с двусторонней синхронизацией TaskMaster и автоустановкой CLI-навыка /github-task |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | Показывает расход лимитов Claude и Codex и передаёт открытую сессию другому агенту вместе с историей диалога (macOS, нужен ccx) |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | Позволяет сессии Claude или Codex руководить рабочими сессиями обоих провайдеров (каждый пишущий воркер — в отдельном git worktree), с утверждением плана, ревью и слияния во вкладке с таймлайном |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | Расход токенов и оценка стоимости Claude Code и Codex на Amazon Bedrock по прайс-листу AWS, с необязательным сравнением со счётом из Cost Explorer |

### Создать свой

**[Plugin Starter Template →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — сделайте форк этого репозитория, чтобы создать свой плагин. В шаблоне есть рабочий пример с рендерингом на фронтенде, live-обновлением контекста и RPC-коммуникацией с бэкенд-сервером.

**[Plugin Documentation →](https://cloudcli.ai/docs/plugins/plugin-overview)** — полный гайд по plugin API, формату манифеста, модели безопасности и другому.

---
## FAQ

<details>
<summary>Чем это отличается от Claude Code Remote Control?</summary>

Claude Code Remote Control позволяет отправлять сообщения в сессию, которая уже запущена в вашем локальном терминале. Ваша машина должна оставаться включённой, терминал — открытым, а сессии завершаются примерно через 10 минут без сетевого соединения.

CloudCLI UI и CloudCLI Cloud расширяют Claude Code, а не работают рядом с ним — ваши MCP-серверы, разрешения, настройки и сессии остаются теми же самыми, что и в нативном Claude Code. Ничего не дублируется и не управляется отдельно.

Вот что это означает на практике:

- **Все ваши сессии, а не одна** — CloudCLI UI автоматически находит каждую сессию из папки `~/.claude`. Remote Control предоставляет только одну активную сессию, чтобы сделать её доступной в мобильном приложении Claude.
- **Ваши настройки — это ваши настройки** — MCP-серверы, права инструментов и конфигурация проекта, изменённые в CloudCLI UI, записываются напрямую в конфиг Claude Code и вступают в силу сразу же, и наоборот.
- **Работает с большим числом агентов** — Claude Code, Cursor CLI, Codex, OpenCode и Antigravity, а не только Claude Code.
- **Полноценный UI, а не просто окно чата** — проводник файлов, Git-интеграция, управление MCP и shell-терминал — всё встроено.
- **CloudCLI Cloud работает в облаке** — закройте ноутбук, и агент продолжит работать. Не нужно следить за терминалом и держать машину постоянно активной.

</details>

<details>
<summary>Нужно ли отдельно платить за AI-подписку?</summary>

Это зависит от тарифа. Вы используете свою учётную запись Claude, Cursor, Codex или Antigravity. Например, [бесплатный тариф Antigravity для частных лиц](https://antigravity.google/pricing/) включает доступ к CLI с лимитом использования. Хостинг CloudCLI Cloud оплачивается отдельно и стоит от 7 € в месяц.

</details>

<details>
<summary>Можно ли пользоваться CloudCLI UI с телефона?</summary>

Да. Для self-hosted запустите сервер на своей машине и откройте `[yourip]:port` в любом браузере в вашей сети. Для CloudCLI Cloud откройте сервис с любого устройства — без VPN, проброса портов и дополнительной настройки. Также есть [приложение для Android](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile): для него нужен аккаунт CloudCLI, к self-hosted серверам оно не подключается.

</details>

<details>
<summary>Повлияют ли изменения, сделанные в UI, на мой локальный Claude Code?</summary>

Да, в self-hosted режиме. CloudCLI UI читает и записывает тот же конфиг `~/.claude`, который Claude Code использует нативно. MCP-серверы, добавленные через UI, сразу появляются в Claude Code, и наоборот.

</details>

---

## Сообщество и поддержка

- **[Документация](https://cloudcli.ai/docs)** — установка, настройка, возможности и устранение неполадок
- **[Discord](https://discord.gg/buxwujPNRE)** — помощь и общение с другими пользователями
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — сообщения об ошибках и запросы новых функций
- **[Руководство для контрибьюторов](../CONTRIBUTING.md)** — как участвовать в развитии проекта

## Лицензия

GNU General Public License v3.0 - подробности в файле [LICENSE](../LICENSE).

Этот проект open source и бесплатен для использования, модификации и распространения в рамках лицензии GPL v3.

## Благодарности

### Используется
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** - официальный CLI от Anthropic
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** - официальный CLI от Cursor
- **[Codex](https://developers.openai.com/codex)** - OpenAI Codex
- **[OpenCode](https://opencode.ai)** - Открытый агент для программирования
- **[Antigravity](https://antigravity.google)** - Агент для программирования от Google
- **[React](https://react.dev/)** - библиотека пользовательских интерфейсов
- **[Vite](https://vitejs.dev/)** - быстрый инструмент сборки и dev-сервер
- **[Tailwind CSS](https://tailwindcss.com/)** - utility-first CSS framework
- **[CodeMirror](https://codemirror.net/)** - продвинутый редактор кода
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(опционально)* - AI-управление проектами и планирование задач


### Спонсоры
- [Siteboon - AI powered website builder](https://siteboon.ai)
---

<div align="center">
 <strong>Сделано с заботой для сообщества Claude Code, Cursor и Codex.</strong>
</div>
