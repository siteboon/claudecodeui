<div align="center">
 <img src="../public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>Cloud CLI (auch bekannt als Claude Code UI)</h1>
 <p>Eine Desktop- und Mobile-Oberfläche für <a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>, <a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>, <a href="https://developers.openai.com/codex">Codex</a>, <a href="https://opencode.ai">OpenCode</a> und <a href="https://antigravity.google">Antigravity</a>.<br>Lokal oder remote nutzbar – verwalte deine aktiven Projekte und Sitzungen von überall.</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">Dokumentation</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Fehler melden</a> · <a href="../CONTRIBUTING.md">Mitwirken</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join_Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join Community"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><a href="../README.md">English</a> · <a href="./README.ru.md">Русский</a> · <b>Deutsch</b> · <a href="./README.ko.md">한국어</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.tr.md">Türkçe</a> · <a href="./README.id.md">Bahasa Indonesia</a></i></div>

---

## Screenshots

<div align="center">

<table>
<tr>
<td align="center">
<h3>Desktop-Ansicht</h3>
<img src="../public/screenshots/desktop-main.png" alt="Desktop-Oberfläche" width="400">
<br>
<em>Hauptoberfläche mit Projektübersicht und Chat</em>
</td>
<td align="center">
<h3>Mobile-Erfahrung</h3>
<img src="../public/screenshots/mobile-chat.png" alt="Mobile-Oberfläche" width="250">
<br>
<em>Responsives mobiles Design mit Touch-Navigation</em>
</td>
</tr>
</table>



</div>

## Funktionen

**Agents und Chat**

- **Fünf Agents, eine Oberfläche** – Claude Code, Cursor CLI, Codex, OpenCode und Antigravity, jeweils mit deinem eigenen Konto angemeldet. Sitzungen, die du in ihren CLIs gestartet hast, werden automatisch erkannt
- **Interaktives Chat-Interface** – Antworten erscheinen, während sie geschrieben werden; Tool-Aufrufe, Diffs und Subagents werden direkt im Verlauf angezeigt. Modell und Berechtigungsmodus wählst du im Eingabefeld. Claude Code, OpenCode und Antigravity bitten im Chat um die Freigabe von Tools
- **Weiterschreiben, während ein Agent arbeitet** – Stelle deine nächste Nachricht in die Warteschlange oder plane sie für später. Bei Agents, die es unterstützen, kannst du die laufende Antwort steuern oder eine Nebenfrage stellen, die nicht in die Sitzung einfließt
- **Sitzungsverwaltung** – Unterhaltungen fortsetzen, umbenennen, anheften und archivieren, alle im Volltext durchsuchen und einzelne als HTML, Markdown oder JSON exportieren. Sitzungen von Claude Code und Codex lassen sich ab jeder Nachricht verzweigen
- **Modell-Kompatibilität** – Die Modellauswahl zeigt, was die CLIs von Claude Code, Codex, OpenCode und Antigravity melden, dazu die Modelle von Amazon Bedrock, wenn Claude Code oder Codex über Bedrock läuft, und deine eigenen Modelle – mit einer Einstellung für den Reasoning-Aufwand, wo das Modell sie bietet (vollständige Liste unterstützter Modelle zur Laufzeit über `GET /api/providers/:provider/models`)
- **Spracheingabe und -ausgabe** *(Optional)* – Nachrichten diktieren und Antworten vorlesen lassen, über ein OpenAI-kompatibles Audio-Backend wie OpenAI, Groq oder einen lokalen Server

**Arbeitsbereich**

- **Integriertes Shell-Terminal** – Direkter Zugriff auf die CLIs der Agents über ein eingebautes Terminal, mit einem Tastenkürzel-Panel für das Smartphone
- **Datei-Explorer** – Interaktiver Dateibaum mit Suche und Uploads sowie ein Editor mit Syntaxhervorhebung, Live-Bearbeitung und Vorschau für Markdown, Bilder, PDFs, Video und Audio
- **Git-Explorer** – Änderungen anzeigen, stagen und committen, Fetch, Pull und Push ausführen, Branches wechseln und vergleichen, Commits durchsehen und Sitzungen parallel in Git-Worktrees laufen lassen
- **Browser-Nutzung** – Agents öffnen Browser-Sitzungen für Web-Recherche und Tests, und im Tab „Browser“ siehst du ihnen zu. Zwei Engines: Playwright für automatische Prüfungen und Co-browse, ein sichtbarer Browser, den du übernehmen kannst, um dich anzumelden oder einen Schritt freizugeben. Standardmäßig aus; aktiviere sie unter Einstellungen → Browser
- **Befehlspalette** – Mit `Strg+K` / `⌘K` springst du zu Aktionen, Dateien, Sitzungen, Commits und Branches

**Erweitern und automatisieren**

- **MCP-Server und Skills** – Verwalte die MCP-Server und Skills jedes Agents in den Einstellungen. Sie werden aus der eigenen Konfiguration des Agents gelesen und dorthin geschrieben
- **Plugin-System** – CloudCLI mit eigenen Plugins erweitern – neue Tabs, Backend-Dienste und Integrationen hinzufügen. [Eigenes Plugin erstellen →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** – Starte Agent-Läufe und setze bestehende Sitzungen fort – aus deinen eigenen Tools, mit einem API-Schlüssel (`/api/agent`)
- **Benachrichtigungen** – Browser-Push, Benachrichtigungen der Desktop-App, ein Ton oder ein Webhook an deinen eigenen Endpunkt, wenn ein Lauf endet, fehlschlägt oder deine Aufmerksamkeit braucht
- **TaskMaster AI Integration** *(Optional)* – Erweitertes Projektmanagement mit KI-gestützter Aufgabenplanung, PRD-Parsing und Workflow-Automatisierung

**Zugriff von überall**

- **Responsives Design** – Funktioniert nahtlos auf Desktop, Tablet und Mobilgerät, sodass du Agents auch vom Smartphone aus nutzen kannst. Lässt sich als PWA auf dem Startbildschirm installieren
- **Desktop-App** – Optionale Begleit-App für Menüleiste und Tray unter macOS, Windows und Linux, die lokale, Remote- und Cloud-Arbeitsbereiche öffnet
- **15 Sprachen** – Übersetzte Oberfläche; in Chat-Nachrichten wird Text mit Schreibrichtung von rechts nach links erkannt

All das gehört zur Open-Source-UI – egal, ob du sie selbst hostest oder CloudCLI Cloud nutzt.


## Schnellstart

### CloudCLI Cloud (Empfohlen)

Der schnellste Einstieg – keine lokale Einrichtung erforderlich. Erhalte eine vollständig verwaltete, [containerisierte Entwicklungsumgebung](https://cloudcli.ai/cloud-environments), die über [Web, Mobile App, API oder deine bevorzugte IDE](https://cloudcli.ai/cross-device) erreichbar ist.

Darin läuft dieselbe Open-Source-UI – ergänzt um das, was ein selbst gehosteter Server allein nicht bieten kann:

- **Immer aktive Umgebungen** – Ein persistenter, isolierter Container pro Projekt, in dem Claude Code, Cursor CLI, Codex, OpenCode und Antigravity vorinstalliert sind. Agents arbeiten weiter, nachdem du den Laptop zugeklappt hast
- **Jedes Gerät und jede IDE** – Der Browser, die [Android-App](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile), VS Code und Cursor direkt aus dem Dashboard – oder per SSH aus jedem Terminal und jeder IDE wie JetBrains Gateway
- **Cloud-REST-API** – Umgebungen erstellen, starten und stoppen, darin einen Agent ausführen und dessen Sitzung aus Skripten und CI verfolgen oder fortsetzen. [API-Dokumentation →](https://developer.cloudcli.ai/)
- **Gehosteter MCP-Server** – Lass Claude oder einen anderen MCP-Client [deine Umgebungen verwalten und Coding-Agents darin ausführen](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients)
- **n8n-Node** – Ein [verifizierter n8n-Node](https://cloudcli.ai/integrations) mit Vorlagen, die einen Agent aus einem Jira-, Linear- oder GitHub-Issue starten
- **Teams** – [Umgebungen mit Teammitgliedern teilen](https://cloudcli.ai/teams), MCP-Server und Skills einmal für die ganze Organisation einrichten und Mitglieder mit Rollen und einer gemeinsamen Rechnung verwalten

**[Mit CloudCLI Cloud starten](https://cloudcli.ai)**


### Self-Hosted (Open Source)

#### npm

CloudCLI UI sofort mit **npx** ausprobieren (erfordert **Node.js** v22+):

```bash
npx @cloudcli-ai/cloudcli
```

Oder **global** installieren für regelmäßige Nutzung:

```bash
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

Öffne `http://localhost:3001` – alle vorhandenen Sitzungen werden automatisch erkannt.

Die **[Dokumentation →](https://cloudcli.ai/docs)** enthält weitere Konfigurationsoptionen, PM2, Remote-Server-Einrichtung und mehr.

#### Docker Sandboxes (Experimentell)

Agents in isolierten Sandboxes mit Hypervisor-Isolation ausführen. Standardmäßig wird Claude Code gestartet. Erfordert die [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/).

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

Unterstützt Claude Code und Codex. Weitere Details in der [Sandbox-Dokumentation](../docker/).

---

## Welche Option passt zu dir?

CloudCLI UI ist die [Open-Source-UI-Schicht](https://cloudcli.ai/open-source), die CloudCLI Cloud antreibt. Du kannst es auf deinem eigenen Rechner selbst hosten oder CloudCLI Cloud nutzen, das darauf aufbaut und eine vollständig verwaltete Cloud-Umgebung, Team-Funktionen und tiefere Integrationen bietet.

| | CloudCLI UI (Self-hosted) | CloudCLI Cloud |
|---|---|---|
| **Am besten für** | Entwickler:innen, die eine vollständige UI für lokale Agent-Sitzungen auf ihrem eigenen Rechner möchten | [Teams](https://cloudcli.ai/teams) und Entwickler:innen, die Agents in der Cloud betreiben möchten, überall erreichbar |
| **Zugriff** | Browser via `[deineIP]:port` | Browser, jede IDE, [REST API, n8n](https://cloudcli.ai/integrations), MCP-Clients |
| **Einrichtung** | `npx @cloudcli-ai/cloudcli` | Keine Einrichtung erforderlich |
| **Rechner muss laufen** | Ja | Nein |
| **Mobiler Zugriff** | Jeder Browser im Netzwerk | Jedes Gerät, dazu die Android-App |
| **Verfügbare Sitzungen** | Alle Sitzungen automatisch aus `~/.claude` erkannt | Alle Sitzungen in deiner Cloud-Umgebung |
| **Unterstützte Agents** | Claude Code, Cursor CLI, Codex, OpenCode, Antigravity | [Claude Code, Cursor CLI, Codex, OpenCode, Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **Datei-Explorer und Git** | Ja, direkt in der UI | Ja, direkt in der UI |
| **MCP-Konfiguration** | Über UI verwaltet, synchronisiert mit lokalem `~/.claude` | Über UI verwaltet |
| **IDE-Zugriff** | Deine lokale IDE | Jede IDE, die mit deiner Cloud-Umgebung verbunden ist |
| **REST API** | Ja, führt Agents aus | Ja, führt Agents aus und verwaltet Umgebungen |
| **n8n-Node** | Nein | Ja |
| **Team-Sharing** | Nein | Ja |
| **Plattformkosten** | Kostenlos, Open Source | [Ab €7/Monat](https://cloudcli.ai/pricing) |

> Beide Optionen verwenden deine eigenen KI-Abonnements (Claude, Cursor usw.) – CloudCLI stellt die Umgebung bereit, nicht die KI.

---

## Sicherheit & Tool-Konfiguration

Kein Werkzeug ist vorab erlaubt. Bevor ein Agent ein Werkzeug benutzt, fragt er im Chat, und du kannst es einmal erlauben oder **Immer erlauben** wählen.

- **Berechtigungsmodus**: Das Menü im Eingabefeld legt fest, wie Aktionen bestätigt werden: **Standardmodus** (fragt vorher), **Bearbeitungen akzeptieren**, **Berechtigungen umgehen** oder **Planungsmodus**. Mit der Tab-Taste im Eingabefeld wechselst du den Modus. Welche Modi verfügbar sind, hängt vom Agenten ab.
- **Erlaubte und gesperrte Werkzeuge**: Unter Einstellungen → Agenten → Berechtigungen gibt es die Listen **Erlaubte Werkzeuge** (laufen ohne Nachfrage) und **Gesperrte Werkzeuge**, mit Einträgen wie `Bash(git log:*)` oder `Bash(rm:*)`. **Immer erlauben** im Chat fügt das Werkzeug zu **Erlaubte Werkzeuge** hinzu.
- **Berechtigungsaufforderungen überspringen**: Auf derselben Seite gibt es einen Schalter, der jedes Werkzeug ohne Nachfrage ausführt. Mit Vorsicht verwenden.
- **Über die API gestartete Läufe** (`/api/agent`) warten nicht auf eine Bestätigung: Sie verwenden `bypassPermissions`, solange die Anfrage keinen anderen `permissionMode` angibt.

---

## Plugins

CloudCLI verfügt über ein Plugin-System, mit dem benutzerdefinierte Tabs mit eigener Frontend-UI und optionalem Node.js-Backend hinzugefügt werden können. Plugins können direkt in **Einstellungen > Plugins** aus Git-Repos installiert oder selbst entwickelt werden.

### Verfügbare Plugins

| Plugin | Beschreibung |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | Zeigt Dateianzahl, Codezeilen, Dateityp-Aufschlüsselung, größte Dateien und zuletzt geänderte Dateien des aktuellen Projekts |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | Vollwertiges xterm.js-Terminal mit Multi-Tab-Unterstützung |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | Erstellt arbeitsbereichsbezogene geplante Prompts und führt sie über eine lokale CLI wie Codex oder Claude Code aus |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | Sitzungsintelligenz für Claude Code in CloudCLI, inklusive Sichtbarkeit des Token-Verbrauchs |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | Aktive Claude-Code-Sitzungen anzeigen, verwalten und beenden |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | API-Kosten anhand von Modellpreisen und Token-Nutzung berechnen, mit Unterstützung für Preisvorlagen |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | Task-Queue-Dashboard zum Anzeigen, Filtern und Starten von Agent-Aufgaben |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | Kanban-Board für GitHub Issues mit bidirektionaler TaskMaster-Synchronisierung und automatischer Installation des /github-task CLI-Skills |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | Zeigt die Claude- und Codex-Nutzung und übergibt die geöffnete Sitzung samt Gesprächsverlauf an den anderen Agenten (macOS, benötigt ccx) |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | Lässt eine Claude- oder Codex-Sitzung Worker-Sitzungen beider Anbieter leiten (jeder schreibende Worker in einem eigenen Git-Worktree), mit Freigabe von Plan, Review und Merge in einem Zeitleisten-Tab |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | Token-Verbrauch und geschätzte Kosten für Claude Code und Codex auf Amazon Bedrock, berechnet nach der AWS-Preisliste, mit optionalem Abgleich mit der Cost-Explorer-Rechnung |

### Eigenes Plugin erstellen

**[Plugin-Starter-Vorlage →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** – Forke dieses Repository, um ein eigenes Plugin zu erstellen. Es enthält ein funktionierendes Beispiel mit Frontend-Rendering, Live-Kontext-Updates und RPC-Kommunikation zu einem Backend-Server.

**[Plugin-Dokumentation →](https://cloudcli.ai/docs/plugins/plugin-overview)** – Vollständige Anleitung zur Plugin-API, zum Manifest-Format, zum Sicherheitsmodell und mehr.

---
## FAQ

<details>
<summary>Wie unterscheidet sich das von Claude Code Remote Control?</summary>

Claude Code Remote Control ermöglicht es, Nachrichten an eine bereits im lokalen Terminal laufende Sitzung zu senden. Der Rechner muss eingeschaltet bleiben, das Terminal muss offen bleiben, und Sitzungen laufen nach etwa 10 Minuten ohne Netzwerkverbindung ab.

CloudCLI UI und CloudCLI Cloud erweitern Claude Code, anstatt neben ihm zu laufen – MCP-Server, Berechtigungen, Einstellungen und Sitzungen sind exakt dieselben, die Claude Code nativ verwendet. Nichts wird dupliziert oder separat verwaltet.

Das bedeutet in der Praxis:

- **Alle Sitzungen, nicht nur eine** – CloudCLI UI erkennt automatisch jede Sitzung aus dem `~/.claude`-Ordner. Remote Control stellt nur die einzelne aktive Sitzung bereit, um sie in der Claude Mobile App verfügbar zu machen.
- **Deine Einstellungen sind deine Einstellungen** – MCP-Server, Tool-Berechtigungen und Projektkonfiguration, die in CloudCLI UI geändert werden, werden direkt in die Claude Code-Konfiguration geschrieben und treten sofort in Kraft – und umgekehrt.
- **Funktioniert mit mehr Agents** – Claude Code, Cursor CLI, Codex, OpenCode und Antigravity, nicht nur Claude Code.
- **Vollständige UI, nicht nur ein Chat-Fenster** – Datei-Explorer, Git-Integration, MCP-Verwaltung und ein Shell-Terminal sind alle eingebaut.
- **CloudCLI Cloud läuft in der Cloud** – Laptop zuklappen, der Agent läuft weiter. Kein Terminal zu überwachen, kein Rechner, der laufen muss.

</details>

<details>
<summary>Muss ich ein KI-Abonnement separat bezahlen?</summary>

Ja. CloudCLI stellt die Umgebung bereit, nicht die KI. Du bringst dein eigenes Claude-, Cursor-, Codex- oder Antigravity-Abonnement mit. CloudCLI Cloud beginnt bei €7/Monat für die gehostete Umgebung zusätzlich dazu.

</details>

<details>
<summary>Kann ich CloudCLI UI auf meinem Smartphone nutzen?</summary>

Ja. Bei Self-Hosted: Server auf dem eigenen Rechner starten und `[deineIP]:port` in einem beliebigen Browser im Netzwerk öffnen. Bei CloudCLI Cloud: Von jedem Gerät aus öffnen – kein VPN, keine Portweiterleitung, keine Einrichtung. Oder mit der [Android-App](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile), die ein CloudCLI-Konto braucht. Mit Self-Hosted-Servern verbindet sie sich nicht.

</details>

<details>
<summary>Wirken sich Änderungen in der UI auf mein lokales Claude Code-Setup aus?</summary>

Ja, bei Self-Hosted. CloudCLI UI liest aus und schreibt in dieselbe `~/.claude`-Konfiguration, die Claude Code nativ verwendet. MCP-Server, die über die UI hinzugefügt werden, erscheinen sofort in Claude Code und umgekehrt.

</details>

---

## Community & Support

- **[Dokumentation](https://cloudcli.ai/docs)** — Installation, Konfiguration, Funktionen und Fehlerbehebung
- **[Discord](https://discord.gg/buxwujPNRE)** — Hilfe erhalten und mit anderen Nutzer:innen in Kontakt treten
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — Fehlerberichte und Feature-Anfragen
- **[Beitragsrichtlinien](../CONTRIBUTING.md)** — So kannst du zum Projekt beitragen

## Lizenz

GNU General Public License v3.0 – siehe [LICENSE](../LICENSE)-Datei für Details.

Dieses Projekt ist Open Source und kann unter der GPL v3-Lizenz kostenlos genutzt, modifiziert und verteilt werden.

## Danksagungen

### Erstellt mit
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** - Anthropics offizielle CLI
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** - Cursors offizielle CLI
- **[Codex](https://developers.openai.com/codex)** - OpenAI Codex
- **[OpenCode](https://opencode.ai)** - Open-Source-Coding-Agent
- **[Antigravity](https://antigravity.google)** - Coding-Agent von Google
- **[React](https://react.dev/)** - UI-Bibliothek
- **[Vite](https://vitejs.dev/)** - Schnelles Build-Tool und Dev-Server
- **[Tailwind CSS](https://tailwindcss.com/)** - Utility-first CSS-Framework
- **[CodeMirror](https://codemirror.net/)** - Erweiterter Code-Editor
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(Optional)* - KI-gestütztes Projektmanagement und Aufgabenplanung


### Sponsoren
- [Siteboon - KI-gestützter Website-Builder](https://siteboon.ai)
---

<div align="center">
 <strong>Mit Sorgfalt für die Claude Code-, Cursor- und Codex-Community erstellt.</strong>
</div>
