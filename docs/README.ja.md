<div align="center">
 <img src="../public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>Cloud CLI（別名 Claude Code UI）</h1>
 <p><a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>、<a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>、<a href="https://developers.openai.com/codex">Codex</a>、<a href="https://opencode.ai">OpenCode</a>、<a href="https://antigravity.google">Antigravity</a> のためのデスクトップ／モバイル UI。<br>ローカルでもリモートでも使え、アクティブなプロジェクトとセッションをどこからでも閲覧できます。</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">ドキュメント</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">バグ報告</a> · <a href="../CONTRIBUTING.md">コントリビュート</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord コミュニティに参加"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><a href="../README.md">English</a> · <a href="./README.ru.md">Русский</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <b>日本語</b> · <a href="./README.tr.md">Türkçe</a> · <a href="./README.id.md">Bahasa Indonesia</a></i></div>

---

## スクリーンショット

<div align="center">

<table>
<tr>
<td align="center">
<h3>デスクトップビュー</h3>
<img src="../public/screenshots/desktop-main.png" alt="デスクトップインターフェース" width="400">
<br>
<em>プロジェクト概要とチャットを表示するメイン画面</em>
</td>
<td align="center">
<h3>モバイル体験</h3>
<img src="../public/screenshots/mobile-chat.png" alt="モバイルインターフェース" width="250">
<br>
<em>タッチ操作に対応したレスポンシブなモバイルデザイン</em>
</td>
</tr>
</table>



</div>

## 機能

**エージェントとチャット**

- **5 つのエージェントを 1 つの画面で** - Claude Code、Cursor CLI、Codex、OpenCode、Antigravity に対応し、それぞれ自分のアカウントでサインインして使います。各 CLI で開始したセッションは自動的に検出されます
- **インタラクティブチャット UI** - 応答は生成と同時に逐次表示され、ツール呼び出し、差分、サブエージェントも会話内にインラインで表示されます。モデルと権限モードはメッセージ入力欄から選択できます。Claude Code、OpenCode、Antigravity は、ツールの使用許可をチャット内で求めます
- **エージェントの作業中も入力を継続** - 次のメッセージをキューに追加したり、あとで送信するよう予約したりできます。対応しているエージェントでは、実行中のターンの方向修正や、セッションに残らない別枠の質問も可能です
- **セッション管理** - 会話の再開、名前変更、ピン留め、アーカイブ、すべての会話の全文検索、HTML／Markdown／JSON でのエクスポートに対応しています。Claude Code と Codex のセッションは任意のメッセージからフォークできます
- **モデル互換性** - モデル選択メニューには、Claude Code、Codex、OpenCode、Antigravity の各 CLI が報告するモデル、Claude Code または Codex を Bedrock で動かしている場合の Amazon Bedrock のモデル、自分で追加したカスタムモデルが表示され、モデルが対応していれば推論レベル（reasoning effort）も調整できます（サポートされるモデルの完全な一覧は実行時に `GET /api/providers/:provider/models` で取得可能）
- **音声** *（オプション）* - OpenAI、Groq、ローカルサーバーなどの OpenAI 互換オーディオバックエンドを使って、メッセージの音声入力と応答の読み上げができます

**ワークスペース**

- **統合シェルターミナル** - 内蔵ターミナルでエージェントの CLI に直接アクセス。スマートフォン向けのショートカットキーパネル付き
- **ファイルエクスプローラー** - 検索とアップロードに対応したインタラクティブなファイルツリーと、シンタックスハイライト、ライブ編集、Markdown／画像／PDF／動画／音声のプレビューを備えたエディター
- **Git エクスプローラー** - 変更の表示、ステージ、コミット、フェッチ／プル／プッシュ、ブランチの切り替えと比較、コミットの閲覧に加え、Git ワークツリーでセッションを並行して実行可能
- **ブラウザ操作** - エージェントが Web 調査やテストのためにブラウザセッションを開き、Browser タブでその様子を確認できます。エンジンは 2 種類で、自動チェック向けの Playwright と、ログインや承認の操作を自分で引き継げる、画面に見える Co-browse があります。既定ではオフで、設定 → Browser から有効にできます
- **コマンドパレット** - `Ctrl+K` / `⌘K` で、アクション、ファイル、セッション、コミット、ブランチにすばやく移動

**拡張と自動化**

- **MCP サーバーとスキル** - 各エージェントの MCP サーバーとスキルを設定画面から管理できます。いずれもエージェント自身の設定から読み込まれ、変更もそこへ書き戻されます
- **プラグインシステム** - カスタムプラグインで CloudCLI を拡張 — 新しいタブ、バックエンドサービス、連携を追加できます。[自分で構築する →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** - API キーを使って、自分のツールからエージェントの実行を開始したり、既存のセッションを続行したりできます（`/api/agent`）
- **通知** - 実行が停止したとき、失敗したとき、対応が必要なときに、ブラウザのプッシュ通知、デスクトップアプリの通知、サウンド、または自分のエンドポイントへの Webhook でお知らせ
- **TaskMaster AI 連携** *（オプション）* - AI によるタスク計画、PRD の解析、ワークフロー自動化を備えた高度なプロジェクト管理

**どこからでもアクセス**

- **レスポンシブデザイン** - デスクトップ／タブレット／モバイルでシームレスに動作し、モバイルからもエージェントを利用できます。PWA としてホーム画面にインストールできます
- **デスクトップアプリ** - macOS、Windows、Linux 向けの、メニューバー／トレイに常駐するオプションのコンパニオンアプリ。ローカル、リモート、クラウドのワークスペースを開けます
- **15 言語対応** - UI は翻訳済みで、チャットメッセージでは右から左に書く言語のテキストを自動判別します

これらはすべてオープンソースの UI に含まれており、セルフホストでも CloudCLI Cloud でも利用できます。

## クイックスタート

### CloudCLI Cloud（推奨）

最速で始める方法 — ローカルのセットアップは不要です。[Web、モバイルアプリ、API、またはお気に入りの IDE](https://cloudcli.ai/cross-device) からアクセスできる、フルマネージドで[コンテナ化された開発環境](https://cloudcli.ai/cloud-environments)を利用できます。

同じオープンソースの UI が動作し、セルフホストのサーバーだけでは実現できない次の機能が加わります。

- **常時稼働の環境** - プロジェクトごとに、Claude Code、Cursor CLI、Codex、OpenCode、Antigravity がプリインストールされた永続的で分離されたコンテナ。ノート PC を閉じてもエージェントは作業を続けます
- **あらゆるデバイスと IDE** - ブラウザ、[Android アプリ](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile)、ダッシュボードから直接開ける VS Code と Cursor、任意のターミナルや IDE（JetBrains Gateway など）からの SSH 接続
- **クラウド REST API** - 環境の作成・起動・停止、環境内でのエージェント実行、そのセッションの追跡や続行を、スクリプトや CI から行えます。[API ドキュメント →](https://developer.cloudcli.ai/)
- **ホスト型 MCP サーバー** - Claude などの MCP クライアントから[環境を管理し、その中でコーディングエージェントを実行](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients)できます
- **n8n ノード** - Jira、Linear、GitHub の issue からエージェントを起動するテンプレート付きの[認証済み n8n ノード](https://cloudcli.ai/integrations)
- **チーム** - [環境をチームメイトと共有](https://cloudcli.ai/teams)し、MCP サーバーとスキルを組織全体に一度だけ設定して、ロールと一括請求でメンバーを管理

**[CloudCLI Cloud を始める](https://cloudcli.ai)**

### セルフホスト（オープンソース）

#### npm

**npx** で今すぐ CloudCLI UI を試せます（**Node.js** v22+ が必要）：

```bash
npx @cloudcli-ai/cloudcli
```

または、普段使いするなら **グローバル** にインストール：

```bash
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

`http://localhost:3001` を開いてください — 既存のセッションは自動的に検出されます。

より詳細な設定オプション、PM2、リモートサーバー設定などについては **[ドキュメントはこちら →](https://cloudcli.ai/docs)** を参照してください。

#### Docker Sandboxes（実験的）

ハイパーバイザーレベルの分離でエージェントをサンドボックスで実行します。デフォルトでは Claude Code が起動します。[`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/) が必要です。

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

Claude Code、Codex に対応。詳細は[サンドボックスのドキュメント](../docker/)をご覧ください。

---

## どちらの選択肢が適していますか？

CloudCLI UI は、CloudCLI Cloud を支える[オープンソースの UI レイヤー](https://cloudcli.ai/open-source)です。自分のマシンにセルフホストすることも、フルマネージドのクラウド環境、チーム機能、より深い統合を備えた CloudCLI Cloud を使うこともできます。

| | CloudCLI UI（セルフホスト） | CloudCLI Cloud |
|---|---|---|
| **対象ユーザー** | 自分のマシン上でローカルの agent セッションに対してフル UI を使いたい開発者 | クラウド上で動く agents をどこからでも利用したい[チーム](https://cloudcli.ai/teams)／開発者 |
| **アクセス方法** | ブラウザ（`[yourip]:port`） | ブラウザ、任意の IDE、[REST API、n8n](https://cloudcli.ai/integrations)、MCP クライアント |
| **セットアップ** | `npx @cloudcli-ai/cloudcli` | セットアップ不要 |
| **マシンの稼働継続** | はい | いいえ |
| **モバイルアクセス** | 同一ネットワーク内の任意のブラウザ | 任意のデバイス（Android アプリもあり） |
| **利用可能なセッション** | `~/.claude` から全セッションを自動検出 | クラウド環境内の全セッション |
| **対応エージェント** | Claude Code、Cursor CLI、Codex、OpenCode、Antigravity | [Claude Code、Cursor CLI、Codex、OpenCode、Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **ファイルエクスプローラとGit** | はい（UI に内蔵） | はい（UI に内蔵） |
| **MCP設定** | UI で管理し、ローカルの `~/.claude` 設定と同期 | UI で管理 |
| **IDEアクセス** | ローカル IDE | クラウド環境に接続された任意の IDE |
| **REST API** | はい（エージェントの実行） | はい（エージェントの実行と環境の管理） |
| **n8n ノード** | いいえ | はい |
| **チーム共有** | いいえ | はい |
| **料金プラン** | 無料（オープンソース） | [月 €7〜](https://cloudcli.ai/pricing) |

> どちらの選択肢でも、AI のサブスクリプション（Claude、Cursor など）はご自身のものを使用します — CloudCLI が提供するのは環境であり、AI そのものではありません。

---

## セキュリティとツール設定

あらかじめ許可されているツールはありません。エージェントはツールを使う前にチャットで確認を求めるので、1 回だけ許可するか **常に許可** を選べます。

- **権限モード**: メッセージ欄のメニューで操作の承認方法を選びます。**デフォルトモード**（事前に確認）、**編集を許可**、**権限をバイパス**、**プランモード** があり、メッセージ欄で Tab キーを押すと切り替わります。選べるモードはエージェントによって異なります。
- **許可・ブロックするツール**: 設定 → エージェント → 権限 に **許可されたツール**（確認なしで実行）と **ブロックされたツール** のリストがあり、`Bash(git log:*)` や `Bash(rm:*)` のように指定します。チャットで **常に許可** を選ぶと、そのツールが **許可されたツール** に追加されます。
- **権限プロンプトをスキップ**: 同じページにある、すべてのツールを確認なしで実行するスイッチです。注意して使ってください。
- **API から開始した実行**（`/api/agent`）は承認を待ちません。リクエストで別の `permissionMode` を指定しない限り `bypassPermissions` で動きます。

---

## プラグイン

CloudCLI にはプラグインシステムがあり、独自のフロントエンド UI と（必要に応じて）Node.js バックエンドを持つカスタムタブを追加できます。プラグインは **Settings > Plugins** から git リポジトリを直接指定してインストールするか、自作できます。

### 利用可能なプラグイン

| プラグイン | 説明 |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | 現在のプロジェクトについて、ファイル数、コード行数、ファイル種別の内訳、最大ファイル、最近変更されたファイルを表示 |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | 複数タブに対応した本格的な xterm.js ターミナル |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | ワークスペース単位のスケジュール済みプロンプトを作成し、Codex、Claude Code などのローカル CLI で実行 |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | CloudCLI 内で Claude Code のセッション分析を行い、トークン消費の可視化も提供 |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | アクティブな Claude Code セッションを表示、管理、終了 |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | モデル価格とトークン使用量から API コストを計算し、モデル価格プリセットにも対応 |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | エージェントタスクを表示、フィルタリング、起動するためのタスクキューダッシュボード |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | GitHub Issues 用の Kanban ボード。TaskMaster との双方向同期と /github-task CLI スキルの自動インストールに対応 |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | Claude と Codex の使用量を表示し、開いているセッションを会話履歴ごともう一方のエージェントへ引き継ぎ（macOS、ccx が必要） |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | Claude または Codex のセッションが、両プロバイダーのワーカーセッションを指揮し（書き込みを行うワーカーはそれぞれ専用の git worktree を使用）、計画・レビュー・マージの承認をタイムラインタブで行う |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | Amazon Bedrock 上の Claude Code と Codex のトークン使用量と推定コストを AWS 価格表に基づいて表示し、オプションで Cost Explorer の請求額と比較 |

### 自作する

**[Plugin Starter Template →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — このリポジトリを fork して独自プラグインを作れます。フロントエンド描画、ライブコンテキスト更新、バックエンドサーバーへの RPC 通信を含む動作例が入っています。

**[プラグインのドキュメント →](https://cloudcli.ai/docs/plugins/plugin-overview)** — プラグイン API、manifest 形式、セキュリティモデルなどの完全ガイド。

---
## FAQ

<details>
<summary>Claude Code Remote Control とはどう違いますか？</summary>

Claude Code Remote Control は、ローカル端末で既に動作しているセッションへメッセージを送れる仕組みです。マシンを起動したままにし、端末も開いたままにする必要があり、ネットワーク接続がない状態が約 10 分続くとセッションがタイムアウトします。

CloudCLI UI と CloudCLI Cloud は、Claude Code の横に別物として存在するのではなく、Claude Code を拡張します — MCP サーバー、権限、設定、セッションは Claude Code がネイティブに使うものと完全に同一です。複製したり、別系統で管理したりしません。

- **すべてのセッションにアクセス** — CloudCLI UI は `~/.claude` フォルダのすべてのセッションを自動検出します。Remote Control は、Claude モバイルアプリで利用可能にするため、1つのアクティブセッションだけを公開します。
- **設定はあなたの設定** — CloudCLI UI で変更した MCP サーバー、ツール権限、プロジェクト構成は、Claude Code の設定に直接書き込まれて即座に反映され、その逆（Claude Code での変更が UI に反映）も同様です。
- **対応エージェントがさらに充実** — Claude Code に加えて Cursor CLI、Codex、OpenCode、Antigravity にも対応しています。
- **チャット窓だけではない完全な UI** — ファイルエクスプローラー、Git 統合、MCP 管理、シェル端末などがすべて組み込まれています。
- **CloudCLI Cloud はクラウド上で稼働** — ノートパソコンを閉じてもエージェントは動き続けます。監視が要る端末も、スリープ防止も不要です。

</details>

<details>
<summary>AI のサブスクリプションは別途支払いが必要ですか？</summary>

はい。CloudCLI は環境を提供するものであり、AI は含まれません。Claude、Cursor、Codex、Antigravity のいずれかのサブスクリプションはご自身でご用意ください。CloudCLI Cloud のホスティング環境はそれに加えて月額 €7 から提供されます。

</details>

<details>
<summary>CloudCLI UI をスマホで使えますか？</summary>

はい。セルフホストの場合は、自身のマシンでサーバーを起動し、ネットワーク内のブラウザで `[yourip]:port` を開いてください。CloudCLI Cloud を使う場合は、任意のデバイスからアクセスできます。VPN もポートフォワーディングも不要で、セットアップも不要です。[Android アプリ](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile)も使えます。CloudCLI アカウントが必要で、セルフホストのサーバーには接続できません。

</details>

<details>
<summary>UI で加えた変更はローカルの Claude Code 設定に影響しますか？</summary>

はい、セルフホストの場合です。CloudCLI UI は Claude Code がネイティブに使う `~/.claude` 設定を読み書きします。UI から追加した MCP サーバーは即座に Claude Code に反映され、その逆も同様です。

</details>

---

## コミュニティとサポート

- **[ドキュメント](https://cloudcli.ai/docs)** — インストール、設定、機能、トラブルシューティング
- **[Discord](https://discord.gg/buxwujPNRE)** — ヘルプを得たり、ユーザー同士で交流したりできます
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — バグ報告と機能要望
- **[コントリビューションガイド](../CONTRIBUTING.md)** — プロジェクトへの貢献方法

## ライセンス

GNU General Public License v3.0 - 詳細は [LICENSE](../LICENSE) ファイルを参照してください。

このプロジェクトはオープンソースであり、GPL v3 ライセンスの下で無料で使用、修正、再配布できます。

## 謝辞

### 使用技術

- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** - Anthropic の公式 CLI
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** - Cursor の公式 CLI
- **[Codex](https://developers.openai.com/codex)** - OpenAI Codex
- **[OpenCode](https://opencode.ai)** - オープンソースのコーディングエージェント
- **[Antigravity](https://antigravity.google)** - Google のコーディングエージェント
- **[React](https://react.dev/)** - ユーザーインターフェースライブラリ
- **[Vite](https://vitejs.dev/)** - 高速ビルドツールと開発サーバー
- **[Tailwind CSS](https://tailwindcss.com/)** - ユーティリティファーストの CSS フレームワーク
- **[CodeMirror](https://codemirror.net/)** - 高度なコードエディタ
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(オプション)* - AI を活用したプロジェクト管理とタスク計画

## スポンサー
- [Siteboon - AI を活用したウェブサイトビルダー](https://siteboon.ai)
---

<div align="center">
 <strong>Claude Code、Cursor、Codex コミュニティのために心を込めて作りました。</strong>
</div>
