<div align="center">
 <img src="../public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>Cloud CLI (alias Claude Code UI)</h1>
 <p>UI desktop dan mobile untuk <a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>, <a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>, <a href="https://developers.openai.com/codex">Codex</a>, <a href="https://opencode.ai">OpenCode</a>, dan <a href="https://antigravity.google">Antigravity</a>.<br>Gunakan secara lokal atau remote untuk melihat project dan session aktif Anda dari mana saja.</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">Dokumentasi</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Laporan Bug</a> · <a href="../CONTRIBUTING.md">Kontribusi</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join our Discord"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><a href="../README.md">English</a> · <a href="./README.ru.md">Русский</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.tr.md">Türkçe</a> · <b>Bahasa Indonesia</b></i></div>

---

## Tangkapan Layar

<div align="center">

<table>
<tr>
<td align="center">
<h3>Tampilan Desktop</h3>
<img src="../public/screenshots/desktop-main.png" alt="Antarmuka Desktop" width="400">
<br>
<em>Antarmuka utama yang menampilkan ringkasan project dan chat</em>
</td>
<td align="center">
<h3>Pengalaman Mobile</h3>
<img src="../public/screenshots/mobile-chat.png" alt="Antarmuka Mobile" width="250">
<br>
<em>Desain mobile responsif dengan navigasi sentuh</em>
</td>
</tr>
</table>



</div>

## Fitur

**Agent dan chat**

- **Lima Agent, Satu Antarmuka** - Claude Code, Cursor CLI, Codex, OpenCode, dan Antigravity, masing-masing masuk dengan akun Anda sendiri. Session yang Anda mulai di CLI masing-masing ditemukan secara otomatis
- **Antarmuka Chat Interaktif** - Balasan muncul saat sedang ditulis, sementara pemanggilan tool, diff, dan subagent ditampilkan langsung di dalam percakapan. Pilih model dan mode izin dari kolom input pesan. Claude Code, OpenCode, dan Antigravity meminta persetujuan tool di dalam chat
- **Tetap Mengetik Saat Agent Bekerja** - Masukkan pesan berikutnya ke antrean atau jadwalkan untuk nanti. Pada agent yang mendukungnya, arahkan giliran yang sedang berjalan atau ajukan pertanyaan sampingan yang tidak masuk ke session
- **Manajemen Session** - Lanjutkan, ganti nama, sematkan, dan arsipkan percakapan, cari di seluruh isi semua percakapan, dan ekspor satu percakapan sebagai HTML, Markdown, atau JSON. Session Claude Code dan Codex dapat di-fork dari pesan mana pun
- **Kompatibilitas Model** - Pemilih model menampilkan model yang dilaporkan CLI Claude Code, Codex, OpenCode, dan Antigravity, model Amazon Bedrock saat Claude Code atau Codex berjalan di Bedrock, serta model kustom Anda sendiri, dengan pengaturan tingkat penalaran jika modelnya mendukung (daftar lengkap model yang didukung tersedia saat runtime melalui `GET /api/providers/:provider/models`)
- **Suara** *(Opsional)* - Diktekan pesan dan dengarkan balasan yang dibacakan melalui backend audio yang kompatibel dengan OpenAI, seperti OpenAI, Groq, atau server lokal

**Workspace**

- **Terminal Shell Terintegrasi** - Akses langsung ke CLI agent melalui terminal bawaan, dengan panel tombol pintasan untuk ponsel
- **File Explorer** - Struktur file interaktif dengan pencarian dan unggahan, serta editor dengan syntax highlighting, pengeditan langsung, dan pratinjau Markdown, gambar, PDF, video, dan audio
- **Git Explorer** - Lihat perubahan, lakukan stage dan commit, fetch, pull, dan push, pindah dan bandingkan branch, telusuri commit, serta jalankan session berdampingan di Git worktree
- **Penggunaan Browser** - Agent membuka session browser untuk riset web dan pengujian, dan Anda memantaunya di tab Browser. Ada dua engine: Playwright untuk pemeriksaan otomatis, dan Co-browse, browser yang terlihat dan bisa Anda ambil alih untuk masuk atau menyetujui sebuah langkah. Nonaktif secara default; aktifkan di Pengaturan → Browser
- **Palet Perintah** - Tekan `Ctrl+K` / `⌘K` untuk melompat ke tindakan, file, session, commit, dan branch

**Perluas dan otomatiskan**

- **Server MCP dan Skills** - Kelola server MCP dan skills setiap agent dari Pengaturan. Keduanya dibaca dari konfigurasi milik agent itu sendiri dan ditulis kembali ke sana
- **Sistem Plugin** - Perluas CloudCLI dengan plugin kustom — tambahkan tab baru, layanan backend, dan integrasi. [Buat plugin Anda sendiri →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** - Jalankan agent dan lanjutkan session yang sudah ada dari tools Anda sendiri dengan API key (`/api/agent`)
- **Notifikasi** - Notifikasi push browser, notifikasi aplikasi desktop, bunyi notifikasi, atau webhook ke endpoint Anda sendiri saat sebuah proses berhenti, gagal, atau membutuhkan perhatian Anda
- **Integrasi TaskMaster AI** *(Opsional)* - Manajemen project tingkat lanjut dengan perencanaan tugas berbasis AI, parsing PRD, dan otomatisasi workflow

**Akses dari mana saja**

- **Desain Responsif** - Berfungsi mulus di desktop, tablet, dan mobile sehingga Anda juga dapat menggunakan agent dari perangkat mobile. Dapat ditambahkan ke layar utama sebagai PWA
- **Aplikasi Desktop** - Aplikasi pendamping opsional di menu bar dan tray yang membuka workspace lokal, remote, dan cloud; tersedia untuk macOS, Windows, dan Linux
- **15 Bahasa** - Antarmuka yang diterjemahkan, dengan deteksi otomatis teks kanan-ke-kiri di pesan chat

Semua ini merupakan bagian dari UI open source, baik Anda menjalankannya secara self-hosted maupun menggunakan CloudCLI Cloud.


## Mulai Cepat

### CloudCLI Cloud (Direkomendasikan)

Cara tercepat untuk memulai — tanpa setup lokal. Dapatkan [lingkungan pengembangan berbasis container](https://cloudcli.ai/cloud-environments) yang dikelola sepenuhnya dan dapat diakses melalui [web, aplikasi mobile, API, atau IDE favorit Anda](https://cloudcli.ai/cross-device).

CloudCLI Cloud menjalankan UI open source yang sama dan menambahkan hal-hal yang tidak dapat disediakan sendiri oleh server self-hosted:

- **Lingkungan yang Selalu Aktif** - Container persisten dan terisolasi untuk setiap project dengan Claude Code, Cursor CLI, Codex, OpenCode, dan Antigravity yang sudah terpasang. Agent tetap bekerja setelah Anda menutup laptop
- **Semua Perangkat dan IDE** - Browser, [aplikasi Android](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile), VS Code dan Cursor langsung dari dashboard, atau SSH dari terminal maupun IDE apa pun seperti JetBrains Gateway
- **REST API Cloud** - Buat, jalankan, dan hentikan lingkungan, jalankan agent di dalamnya, lalu pantau atau lanjutkan session-nya dari skrip dan CI. [Dokumentasi API →](https://developer.cloudcli.ai/)
- **Server MCP yang Di-host** - Biarkan Claude atau klien MCP lain [mengelola lingkungan Anda dan menjalankan coding agent di dalamnya](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients)
- **Node n8n** - [Node n8n terverifikasi](https://cloudcli.ai/integrations) dengan template yang memulai agent dari issue Jira, Linear, atau GitHub
- **Tim** - [Bagikan lingkungan dengan rekan tim](https://cloudcli.ai/teams), siapkan server MCP dan skills satu kali untuk seluruh organisasi, dan kelola anggota dengan peran dan satu tagihan

**[Mulai dengan CloudCLI Cloud](https://cloudcli.ai)**

### Self-Hosted (Open Source)

#### npm

Coba CloudCLI UI langsung dengan **npx** (memerlukan **Node.js** v22+):

```
npx @cloudcli-ai/cloudcli
```

Atau instal secara **global** untuk penggunaan rutin:

```
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

Buka `http://localhost:3001` — semua session Anda yang sudah ada akan ditemukan secara otomatis.

Kunjungi **[dokumentasi →](https://cloudcli.ai/docs)** untuk opsi konfigurasi lengkap, PM2, setup server remote, dan lainnya.

#### Docker Sandboxes (Eksperimental)

Jalankan agent di sandbox terisolasi dengan isolasi tingkat hypervisor. Claude Code dijalankan secara default. Memerlukan [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/).

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

Mendukung Claude Code dan Codex. Lihat [dokumentasi sandbox](../docker/) untuk setup dan opsi tingkat lanjut.

### Aplikasi Pendamping Desktop

CloudCLI Desktop adalah aplikasi native pendamping opsional untuk CloudCLI Cloud dan Local CloudCLI. Aplikasi ini dirilis melalui GitHub Releases repository ini dan membuat CloudCLI tetap mudah diakses dari menu bar atau tray Anda.

- **[macOS](https://cloudcli.ai/download/macos)**
- **[Windows](https://cloudcli.ai/download/windows)**
- **[Halaman unduhan](https://cloudcli.ai/download)** · **[GitHub Releases dan checksum](https://github.com/siteboon/claudecodeui/releases)**

Gunakan untuk membuka lingkungan CloudCLI Cloud, berpindah antara workspace lokal dan remote, serta menyalin URL mobile/browser. Untuk bekerja secara lokal, pilih **Local CloudCLI** di aplikasi desktop; aplikasi akan menggunakan server lokal yang sedang berjalan atau menjalankannya untuk Anda.


---

## Opsi mana yang tepat untuk Anda?

CloudCLI UI adalah [lapisan UI open source](https://cloudcli.ai/open-source) yang menjadi dasar CloudCLI Cloud. Anda dapat menjalankannya secara self-hosted di mesin sendiri, menjalankannya dalam Docker sandbox untuk isolasi, atau menggunakan CloudCLI Cloud untuk lingkungan yang dikelola sepenuhnya.

| | Self-Hosted (npm) | Self-Hosted (Docker Sandbox) *(Eksperimental)* | CloudCLI Cloud |
|---|---|---|---|
| **Paling cocok untuk** | Session agent lokal di mesin Anda sendiri | Agent terisolasi dengan IDE web/mobile | [Tim yang ingin menjalankan agent di cloud](https://cloudcli.ai/teams) |
| **Cara mengakses** | Browser melalui `[yourip]:port` | Browser melalui `localhost:port` | Browser, IDE apa pun, [REST API, n8n](https://cloudcli.ai/integrations), klien MCP |
| **Setup** | `npx @cloudcli-ai/cloudcli` | `npx @cloudcli-ai/cloudcli@latest sandbox ~/project` | Tidak perlu setup |
| **Isolasi** | Berjalan di host Anda | Sandbox tingkat hypervisor (microVM) | Isolasi cloud penuh |
| **Mesin harus tetap menyala** | Ya | Ya | Tidak |
| **Akses mobile** | Browser apa pun di jaringan Anda | Browser apa pun di jaringan Anda | Perangkat apa pun |
| **Aplikasi pendamping desktop** | Opsional. Pilih Local CloudCLI | Opsional. Pilih Local CloudCLI | Opsional. Membuka lingkungan cloud |
| **Agent yang didukung** | Claude Code, Cursor CLI, Codex, OpenCode, Antigravity | Claude Code, Codex | [Claude Code, Cursor CLI, Codex, OpenCode, Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **File explorer dan Git** | Ya | Ya | Ya |
| **Konfigurasi MCP** | Disinkronkan dengan `~/.claude` | Dikelola melalui UI | Dikelola melalui UI |
| **REST API** | Ya, menjalankan agent | Ya, menjalankan agent | Ya, menjalankan agent dan mengelola lingkungan |
| **Berbagi dengan tim** | Tidak | Tidak | Ya |
| **Biaya platform** | Gratis, open source | Gratis, open source | [Mulai €7/bulan](https://cloudcli.ai/pricing) |

> Semua opsi menggunakan langganan AI Anda sendiri (Claude, Cursor, dll.) — CloudCLI menyediakan lingkungan, bukan AI.

---

## Konfigurasi Keamanan & Tools

Tidak ada tool yang diizinkan sejak awal. Sebelum agen memakai tool, agen bertanya di chat, lalu Anda bisa mengizinkannya sekali atau memilih **Selalu izinkan**.

- **Mode izin**: menu di kotak pesan menentukan cara persetujuan tindakan: **Mode Default** (bertanya dulu), **Terima Edit**, **Lewati Izin**, atau **Mode Rencana**. Tekan Tab di kotak pesan untuk berganti mode. Mode yang tersedia bergantung pada agen.
- **Tool yang diizinkan dan diblokir**: Pengaturan → Agen → Izin berisi daftar **Tool yang Diizinkan** (berjalan tanpa bertanya) dan **Tool yang Diblokir**, dengan entri seperti `Bash(git log:*)` atau `Bash(rm:*)`. **Selalu izinkan** di chat menambahkan tool ke **Tool yang Diizinkan**.
- **Lewati prompt izin**: halaman yang sama punya sakelar yang menjalankan semua tool tanpa bertanya. Gunakan dengan hati-hati.
- **Proses yang dimulai lewat API** (`/api/agent`) tidak menunggu persetujuan: proses itu memakai `bypassPermissions` kecuali permintaan menetapkan `permissionMode` lain.

---

## Plugin

CloudCLI memiliki sistem plugin yang memungkinkan Anda menambahkan tab kustom dengan UI frontend sendiri dan backend Node.js opsional. Instal plugin langsung dari repository Git melalui **Settings > Plugins**, atau buat plugin Anda sendiri.

### Plugin yang Tersedia

| Plugin | Deskripsi |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | Menampilkan jumlah file, baris kode, rincian jenis file, file terbesar, dan file yang baru diubah untuk project saat ini |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | Terminal xterm.js lengkap dengan dukungan multi-tab |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | Membuat prompt terjadwal dalam lingkup workspace dan menjalankannya melalui CLI lokal seperti Codex atau Claude Code |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | Menyediakan informasi session untuk Claude Code di dalam CloudCLI, termasuk visibilitas penggunaan token |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | Melihat, mengelola, dan menghentikan session Claude Code yang aktif |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | Menghitung biaya API dari harga model dan penggunaan token, dengan dukungan preset harga model |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | Dashboard antrean tugas untuk melihat, memfilter, dan menjalankan tugas agent |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | Papan Kanban untuk GitHub Issues dengan sinkronisasi TaskMaster dua arah dan instalasi otomatis skill CLI /github-task |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | Menampilkan penggunaan Claude dan Codex serta menyerahkan session yang sedang terbuka ke agent lainnya beserta riwayat percakapannya (macOS, memerlukan ccx) |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | Memungkinkan session Claude atau Codex memimpin session worker dari kedua provider (setiap worker penulis di git worktree sendiri), dengan persetujuan rencana, review, dan merge di tab timeline |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | Penggunaan token dan perkiraan biaya untuk Claude Code dan Codex di Amazon Bedrock, dihitung dari daftar harga AWS, dengan perbandingan opsional terhadap tagihan Cost Explorer |

### Buat Plugin Anda Sendiri

**[Template Plugin Starter →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — fork repository ini untuk membuat plugin Anda sendiri. Template ini menyertakan contoh yang berfungsi dengan rendering frontend, pembaruan konteks secara langsung, dan komunikasi RPC ke server backend.

**[Dokumentasi Plugin →](https://cloudcli.ai/docs/plugins/plugin-overview)** — panduan lengkap untuk API plugin, format manifest, model keamanan, dan lainnya.

---
## FAQ

<details>
<summary>Apa bedanya dengan Claude Code Remote Control?</summary>

Claude Code Remote Control memungkinkan Anda mengirim pesan ke session yang sudah berjalan di terminal lokal. Mesin Anda harus tetap menyala, terminal harus tetap terbuka, dan session akan timeout setelah sekitar 10 menit tanpa koneksi jaringan.

CloudCLI UI dan CloudCLI Cloud memperluas Claude Code, bukan berjalan sebagai sistem terpisah di sampingnya — MCP server, izin, pengaturan, dan session Anda sama persis dengan yang digunakan Claude Code secara native. Tidak ada yang diduplikasi atau dikelola secara terpisah.

Dalam praktiknya, ini berarti:

- **Semua session Anda, bukan hanya satu** — CloudCLI UI secara otomatis menemukan setiap session dari folder `~/.claude`. Remote Control hanya mengekspos satu session aktif agar tersedia di aplikasi mobile Claude.
- **Pengaturan Anda tetap menjadi sumber utama** — MCP server, izin tool, dan konfigurasi project yang Anda ubah di CloudCLI UI ditulis langsung ke konfigurasi Claude Code dan langsung berlaku, begitu pula sebaliknya.
- **Mendukung lebih banyak agent** — Claude Code, Cursor CLI, Codex, OpenCode, dan Antigravity, bukan hanya Claude Code.
- **UI lengkap, bukan sekadar jendela chat** — file explorer, integrasi Git, manajemen MCP, dan terminal shell semuanya sudah tersedia.
- **CloudCLI Cloud berjalan di cloud** — tutup laptop Anda dan agent tetap berjalan. Tidak ada terminal yang harus terus dipantau, dan tidak ada mesin yang harus terus menyala.

</details>

<details>
<summary>Apakah saya perlu membayar langganan AI secara terpisah?</summary>

Ya. CloudCLI menyediakan lingkungan, bukan AI. Anda menggunakan langganan Claude, Cursor, Codex, atau Antigravity milik Anda sendiri. CloudCLI Cloud mulai dari €7/bulan untuk lingkungan terkelola tersebut, di luar biaya langganan AI.

</details>

<details>
<summary>Bisakah saya menggunakan CloudCLI UI di ponsel?</summary>

Ya. Untuk self-hosted, jalankan server di mesin Anda lalu buka `[yourip]:port` di browser apa pun pada jaringan Anda. Untuk CloudCLI Cloud, buka dari perangkat apa pun — tanpa VPN, tanpa port forwarding, tanpa setup. Anda juga bisa memakai [aplikasi Android](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile), yang memerlukan akun CloudCLI. Aplikasi ini tidak terhubung ke server self-hosted.

</details>

<details>
<summary>Apakah perubahan yang saya buat di UI akan memengaruhi setup Claude Code lokal saya?</summary>

Ya, untuk self-hosted. CloudCLI UI membaca dan menulis konfigurasi `~/.claude` yang sama dengan yang digunakan Claude Code secara native. MCP server yang Anda tambahkan melalui UI akan langsung muncul di Claude Code, begitu pula sebaliknya.

</details>

---

## Komunitas & Dukungan

- **[Dokumentasi](https://cloudcli.ai/docs)** — instalasi, konfigurasi, fitur, dan pemecahan masalah
- **[Discord](https://discord.gg/buxwujPNRE)** — dapatkan bantuan dan terhubung dengan pengguna lain
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — laporan bug dan permintaan fitur
- **[Panduan Kontribusi](../CONTRIBUTING.md)** — cara berkontribusi pada project

## Lisensi

GNU Affero General Public License v3.0 atau yang lebih baru (AGPL-3.0-or-later) — lihat [LICENSE](../LICENSE) untuk teks lengkap, termasuk ketentuan tambahan pada Bagian 7.

Project ini bersifat open source dan bebas digunakan, dimodifikasi, serta didistribusikan berdasarkan lisensi AGPL-3.0-or-later. Jika Anda memodifikasi software ini dan menjalankannya sebagai layanan jaringan, Anda harus menyediakan kode sumber hasil modifikasi kepada pengguna layanan tersebut.

CloudCLI UI - (https://cloudcli.ai).

## Ucapan Terima Kasih

### Dibangun Dengan
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** - CLI resmi Anthropic
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** - CLI resmi Cursor
- **[Codex](https://developers.openai.com/codex)** - OpenAI Codex
- **[OpenCode](https://opencode.ai)** - Coding agent open source
- **[Antigravity](https://antigravity.google)** - Coding agent dari Google
- **[React](https://react.dev/)** - Library antarmuka pengguna
- **[Vite](https://vitejs.dev/)** - Build tool cepat dan server pengembangan
- **[Tailwind CSS](https://tailwindcss.com/)** - Framework CSS utility-first
- **[CodeMirror](https://codemirror.net/)** - Editor kode tingkat lanjut
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(Opsional)* - Manajemen project dan perencanaan tugas berbasis AI


### Sponsor
- [Siteboon - pembuat website berbasis AI](https://siteboon.ai)
---

<div align="center">
 <strong>Dibuat dengan sepenuh hati untuk komunitas Claude Code, Cursor, dan Codex.</strong>
</div>
