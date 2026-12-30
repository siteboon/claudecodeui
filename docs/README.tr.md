<div align="center">
 <img src="../public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>Cloud CLI (Claude Code UI olarak da bilinir)</h1>
 <p><a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>, <a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>, <a href="https://developers.openai.com/codex">Codex</a>, <a href="https://opencode.ai">OpenCode</a>, <a href="https://antigravity.google">Antigravity</a> için masaüstü ve mobil arayüz.<br>Yerel ya da uzaktan kullanarak aktif projelerine ve oturumlarına her yerden erişebilirsin.</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">Dokümantasyon</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Sorun Bildir</a> · <a href="../CONTRIBUTING.md">Katkıda Bulun</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Hemen_Dene-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Toplulu%C4%9Fa%20Kat%C4%B1l-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord'a Katıl"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><a href="../README.md">English</a> · <a href="./README.ru.md">Русский</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <b>Türkçe</b> · <a href="./README.id.md">Bahasa Indonesia</a></i></div>

---

## Ekran Görüntüleri

<div align="center">

<table>
<tr>
<td align="center">
<h3>Masaüstü Görünümü</h3>
<img src="../public/screenshots/desktop-main.png" alt="Masaüstü Arayüzü" width="400">
<br>
<em>Proje genel bakışı ve sohbeti gösteren ana arayüz</em>
</td>
<td align="center">
<h3>Mobil Deneyim</h3>
<img src="../public/screenshots/mobile-chat.png" alt="Mobil Arayüz" width="250">
<br>
<em>Dokunma gezinmesiyle duyarlı mobil tasarım</em>
</td>
</tr>
</table>



</div>

## Özellikler

**Ajanlar ve sohbet**

- **Beş Ajan, Tek Arayüz** — Claude Code, Cursor CLI, Codex, OpenCode ve Antigravity; her birine kendi hesabınla giriş yaparsın. CLI'larında başlattığın oturumlar otomatik olarak algılanır
- **Etkileşimli Sohbet Arayüzü** — Yanıtlar yazılırken görünür; araç çağrıları, diff'ler ve alt ajanlar akışın içinde gösterilir. Modeli ve izin modunu mesaj giriş alanından seçersin. Claude Code, OpenCode ve Antigravity araç onayını sohbette ister
- **Ajan Çalışırken Yazmaya Devam Et** — Sonraki mesajını sıraya al veya daha sonrası için zamanla. Destekleyen ajanlarda devam eden turu yönlendirebilir ya da oturuma dahil olmayan bir ara soru sorabilirsin
- **Oturum Yönetimi** — Konuşmaları sürdür, yeniden adlandır, sabitle ve arşivle; hepsinin tam metninde ara ve istediğini HTML, Markdown veya JSON olarak dışa aktar. Claude Code ve Codex oturumları herhangi bir mesajdan çatallanabilir
- **Model Uyumluluğu** — Model seçiciler Claude Code, Codex, OpenCode ve Antigravity CLI'larının bildirdiği modelleri, Claude Code veya Codex Bedrock üzerinde çalışırken Amazon Bedrock modellerini ve kendi özel modellerini gösterir; model destekliyorsa akıl yürütme düzeyi ayarı da bulunur (desteklenen modellerin tam listesi çalışma zamanında `GET /api/providers/:provider/models` üzerinden alınabilir)
- **Ses** *(İsteğe Bağlı)* — OpenAI, Groq veya yerel bir sunucu gibi OpenAI uyumlu bir ses arka ucu üzerinden mesajlarını dikte et ve yanıtları sesli okut

**Çalışma alanı**

- **Entegre Shell Terminali** — Yerleşik terminal üzerinden ajan CLI'larına doğrudan erişim ve telefonlar için kısayol tuşları paneli
- **Dosya Gezgini** — Arama ve yükleme destekli etkileşimli dosya ağacı; sözdizimi vurgulama, canlı düzenleme ve Markdown, görsel, PDF, video ve ses önizlemesi sunan bir düzenleyici
- **Git Gezgini** — Değişikliklerini görüntüle, staging'e ekle ve commit'le; fetch, pull ve push yap, dal değiştir ve dalları karşılaştır, commit'lere göz at ve Git çalışma ağaçlarında oturumları yan yana çalıştır
- **Tarayıcı Kullanımı** — Ajanlar web araştırması ve test için tarayıcı oturumları açar, sen de onları Browser sekmesinde izlersin. İki motor var: otomatik kontroller için Playwright ve oturum açmak ya da bir adımı onaylamak için devralabileceğin, görünür bir tarayıcı olan Co-browse. Varsayılan olarak kapalıdır; Ayarlar → Tarayıcı bölümünden aç
- **Komut Paleti** — Eylemlere, dosyalara, oturumlara, commit'lere ve dallara atlamak için `Ctrl+K` / `⌘K` tuşlarına bas

**Genişlet ve otomatikleştir**

- **MCP Sunucuları ve Beceriler** — Her ajanın MCP sunucularını ve becerilerini Ayarlar'dan yönet. Bunlar ajanın kendi yapılandırmasından okunur ve oraya yazılır
- **Eklenti Sistemi** — CloudCLI'ı özel eklentilerle genişlet: yeni sekmeler, arka uç servisleri ve entegrasyonlar ekle. [Kendi eklentini yaz →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **REST API** — Bir API anahtarıyla kendi araçlarından ajan çalıştır ve mevcut oturumlara devam et (`/api/agent`)
- **Bildirimler** — Bir çalıştırma durduğunda, başarısız olduğunda veya ilgini gerektirdiğinde tarayıcı push bildirimi, masaüstü uygulaması bildirimi, uyarı sesi veya kendi uç noktana webhook
- **TaskMaster AI Entegrasyonu** *(İsteğe Bağlı)* — AI destekli görev planlama, PRD ayrıştırma ve iş akışı otomasyonu ile gelişmiş proje yönetimi

**Her yerden erişim**

- **Duyarlı Tasarım** — Masaüstü, tablet ve mobilde sorunsuz çalışır; böylece ajanlarını telefondan da kullanabilirsin. PWA olarak ana ekranına eklenebilir
- **Masaüstü Uygulaması** — macOS, Windows ve Linux için isteğe bağlı menü çubuğu ve sistem tepsisi yardımcı uygulaması; yerel, uzak ve bulut çalışma alanlarını açar
- **15 Dil** — Çevrilmiş arayüz; sohbet mesajlarında sağdan sola yazılan metin algılanır

Bunların hepsi açık kaynak arayüzün parçasıdır; ister kendin barındır ister CloudCLI Cloud kullan.


## Hızlı Başlangıç

### CloudCLI Cloud (Önerilen)

Başlamanın en hızlı yolu — yerel kurulum yok. [Web, mobil uygulama, API veya favori IDE'nden](https://cloudcli.ai/cross-device) erişilebilen, tam yönetilen, [konteyner tabanlı bir geliştirme ortamına](https://cloudcli.ai/cloud-environments) sahip ol.

CloudCLI Cloud aynı açık kaynak arayüzü çalıştırır ve kendin barındırdığın bir sunucunun tek başına sağlayamayacaklarını ekler:

- **Her Zaman Açık Ortamlar** — Her proje için Claude Code, Cursor CLI, Codex, OpenCode ve Antigravity önceden kurulu, kalıcı ve izole bir konteyner. Dizüstü bilgisayarını kapattıktan sonra da ajanlar çalışmaya devam eder
- **Her Cihaz ve IDE** — Tarayıcı, [Android uygulaması](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile), doğrudan kontrol panelinden VS Code ve Cursor ya da herhangi bir terminalden veya JetBrains Gateway gibi bir IDE'den SSH
- **Bulut REST API'si** — Ortam oluştur, başlat ve durdur; içinde bir ajan çalıştır ve oturumunu betiklerden ve CI'dan izle veya sürdür. [API dokümantasyonu →](https://developer.cloudcli.ai/)
- **Barındırılan MCP Sunucusu** — Claude'un veya başka bir MCP istemcisinin [ortamlarını yönetmesini ve içlerinde kodlama ajanları çalıştırmasını](https://cloudcli.ai/docs/mcp-servers/connect-cloudcli-to-ai-clients) sağla
- **n8n Node'u** — Bir Jira, Linear veya GitHub issue'sundan ajan başlatan şablonlarla birlikte gelen [doğrulanmış n8n node'u](https://cloudcli.ai/integrations)
- **Ekipler** — [Ortamları ekip arkadaşlarınla paylaş](https://cloudcli.ai/teams), MCP sunucularını ve becerileri tüm organizasyon için bir kez kur, üyeleri rollerle ve tek faturayla yönet

**[CloudCLI Cloud ile başla](https://cloudcli.ai)**


### Kendin Barındır (Açık Kaynak)

#### npm

CloudCLI UI'yi **npx** ile anında dene (**Node.js** v22+ gerekir):

```
npx @cloudcli-ai/cloudcli
```

Veya düzenli kullanım için **genel olarak** kur:

```
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

`http://localhost:3001` adresini aç — mevcut tüm oturumların otomatik olarak keşfedilir.

Tam yapılandırma seçenekleri, PM2, uzak sunucu kurulumu ve daha fazlası için **[dokümantasyonu ziyaret et →](https://cloudcli.ai/docs)**.

#### Docker Sandbox'lar (Deneysel)

Ajanları hipervizör seviyesinde izolasyonlu sandbox'larda çalıştır. Varsayılan olarak Claude Code başlar. [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/) gerekir.

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

Claude Code ve Codex'i destekler. Kurulum ve gelişmiş seçenekler için [sandbox dokümantasyonuna](../docker/) bak.


---

## Hangi seçenek sana uygun?

CloudCLI UI, CloudCLI Cloud'u güçlendiren [açık kaynak](https://cloudcli.ai/open-source) arayüz katmanıdır. Kendi makinende barındırabilir, izolasyon için Docker sandbox'ta çalıştırabilir veya tam yönetilen ortam için CloudCLI Cloud kullanabilirsin.

| | Kendin Barındır (npm) | Kendin Barındır (Docker Sandbox) *(Deneysel)* | CloudCLI Cloud |
|---|---|---|---|
| **En iyi şunun için** | Kendi makinende yerel ajan oturumları | Web/mobil IDE ile izole ajanlar | [Ajanlarını bulutta isteyen ekipler](https://cloudcli.ai/teams) |
| **Nasıl erişilir** | `[yourip]:port` üzerinden tarayıcıda | `localhost:port` üzerinden tarayıcıda | Tarayıcı, herhangi bir IDE, [REST API, n8n](https://cloudcli.ai/integrations), MCP istemcileri |
| **Kurulum** | `npx @cloudcli-ai/cloudcli` | `npx @cloudcli-ai/cloudcli@latest sandbox ~/project` | Kurulum gerekmez |
| **İzolasyon** | Kendi host'unda çalışır | Hipervizör seviyesi sandbox (microVM) | Tam bulut izolasyonu |
| **Makinenin açık kalması gerek** | Evet | Evet | Hayır |
| **Mobil erişim** | Ağındaki herhangi bir tarayıcı | Ağındaki herhangi bir tarayıcı | Herhangi bir cihaz, ayrıca Android uygulaması |
| **Desteklenen ajanlar** | Claude Code, Cursor CLI, Codex, OpenCode, Antigravity | Claude Code, Codex | [Claude Code, Cursor CLI, Codex, OpenCode, Antigravity](https://cloudcli.ai/ai-coding-agents) |
| **Dosya gezgini ve Git** | Evet | Evet | Evet |
| **MCP yapılandırması** | `~/.claude` ile senkron | UI üzerinden yönetilir | UI üzerinden yönetilir |
| **REST API** | Evet, ajan çalıştırır | Evet, ajan çalıştırır | Evet, ajan çalıştırır ve ortamları yönetir |
| **Ekip paylaşımı** | Hayır | Hayır | Evet |
| **Platform maliyeti** | Ücretsiz, açık kaynak | Ücretsiz, açık kaynak | [Aylık 7 €'dan başlar](https://cloudcli.ai/pricing) |

> Tüm seçenekler kendi AI aboneliklerini (Claude, Cursor, vb.) kullanır — CloudCLI AI'ı değil, ortamı sağlar.

---

## Güvenlik ve Araç Yapılandırması

Hiçbir araca önceden izin verilmez. Ajan bir aracı kullanmadan önce sohbette sorar; bir kez izin verebilir ya da **Her zaman izin ver** seçeneğini seçebilirsin.

- **İzin modu**: mesaj kutusundaki menü, işlemlerin nasıl onaylanacağını belirler: **Varsayılan Mod** (önce sorar), **Düzenlemeleri Kabul Et**, **İzinleri Atla** veya **Plan Modu**. Mesaj kutusunda Tab tuşuna basarak mod değiştirebilirsin. Hangi modların sunulduğu ajana göre değişir.
- **İzin verilen ve engellenen araçlar**: Ayarlar → Ajanlar → İzinler sayfasında **İzin Verilen Araçlar** (sormadan çalışır) ve **Engellenen Araçlar** listeleri vardır; örneğin `Bash(git log:*)` veya `Bash(rm:*)`. Sohbette **Her zaman izin ver** seçilince araç **İzin Verilen Araçlar** listesine eklenir.
- **İzin istemlerini atla**: aynı sayfadaki bu anahtar her aracı sormadan çalıştırır. Dikkatli kullan.
- **API ile başlatılan çalıştırmalar** (`/api/agent`) onay beklemez: istek başka bir `permissionMode` belirtmezse `bypassPermissions` kullanılır.

---

## Eklentiler

CloudCLI, kendi frontend UI'sı ve isteğe bağlı Node.js arka ucu olan özel sekmeler eklemeni sağlayan bir eklenti sistemine sahiptir. Git depolarından eklentileri doğrudan **Ayarlar > Eklentiler**'den yükleyebilir veya kendi eklentini yazabilirsin.

### Mevcut Eklentiler

| Eklenti | Açıklama |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | Mevcut projen için dosya sayıları, kod satırları, dosya türü dağılımı, en büyük dosyalar ve son değiştirilen dosyaları gösterir |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | Çoklu sekme destekli tam xterm.js terminali |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | Çalışma alanı kapsamlı zamanlanmış prompt'lar oluşturur ve bunları Codex veya Claude Code gibi yerel CLI'larla çalıştırır |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | CloudCLI içinde Claude Code oturum zekası ve token tüketimi görünürlüğü sağlar |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | Aktif Claude Code oturumlarını görüntülemeni, yönetmeni ve sonlandırmanı sağlar |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | Model fiyatları ve token kullanımından API maliyetlerini hesaplar; model fiyatı hazır ayarlarını destekler |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | Ajan görevlerini görüntülemek, filtrelemek ve başlatmak için görev kuyruğu paneli |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | GitHub Issues için Kanban panosu; çift yönlü TaskMaster senkronizasyonu ve /github-task CLI becerisi otomatik kurulumu içerir |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | Claude ve Codex kullanımını gösterir ve açık oturumu konuşma geçmişiyle birlikte diğer ajana devreder (macOS, ccx gerekir) |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | Bir Claude veya Codex oturumunun, her iki sağlayıcıdaki çalışan oturumlarını yönetmesini sağlar (her yazıcı çalışan kendi git worktree'sinde); plan, inceleme ve birleştirme onayları bir zaman çizelgesi sekmesinde yapılır |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | Amazon Bedrock üzerindeki Claude Code ve Codex için token kullanımı ve AWS fiyat listesine göre tahmini maliyet; isteğe bağlı olarak Cost Explorer faturasıyla karşılaştırma |

### Kendi Eklentini Yaz

**[Plugin Starter Şablonu →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — kendi eklentini oluşturmak için bu repo'yu fork'la. Frontend render, canlı bağlam güncellemeleri ve arka uç sunucusuyla RPC iletişimi içeren çalışan bir örnek içerir.

**[Plugin Dokümantasyonu →](https://cloudcli.ai/docs/plugins/plugin-overview)** — plugin API'sı, manifest formatı, güvenlik modeli ve daha fazlası için tam rehber.

---
## Sık Sorulan Sorular

<details>
<summary>Bu Claude Code Remote Control'dan nasıl farklı?</summary>

Claude Code Remote Control, yerel terminalinde zaten çalışan bir oturuma mesaj göndermeni sağlar. Makinen açık kalmak zorunda, terminalin açık kalmak zorunda ve ağ bağlantısı olmadan yaklaşık 10 dakika sonra oturumlar zaman aşımına uğrar.

CloudCLI UI ve CloudCLI Cloud, Claude Code'un yanında değil içinde çalışır — MCP sunucuların, izinlerin, ayarların ve oturumların, Claude Code'un yerel olarak kullandığının birebir aynısıdır. Hiçbir şey çoğaltılmaz veya ayrı yönetilmez.

Pratikte bu ne demek:

- **Tek oturum değil, tüm oturumların** — CloudCLI UI, `~/.claude` klasöründeki her oturumu otomatik keşfeder. Remote Control yalnızca tek aktif oturumu Claude mobil uygulamasına açar.
- **Ayarların sana ait** — UI'da değiştirdiğin MCP sunucuları, araç izinleri ve proje yapılandırması doğrudan Claude Code yapılandırmana yazılır ve anında etkili olur; tersi de geçerli.
- **Daha fazla ajanla çalışır** — Sadece Claude Code değil; Cursor CLI, Codex, OpenCode ve Antigravity de.
- **Sadece sohbet penceresi değil, tam UI** — dosya gezgini, Git entegrasyonu, MCP yönetimi ve shell terminali hepsi yerleşik.
- **CloudCLI Cloud bulutta çalışır** — laptop'unu kapat, ajan çalışmaya devam eder. Beklemen gereken terminal yok, uyanık tutman gereken makine yok.

</details>

<details>
<summary>AI aboneliği için ayrıca ödeme yapmam gerekiyor mu?</summary>

Planına bağlı. Kendi Claude, Cursor, Codex veya Antigravity hesabını kullanırsın. Örneğin [Antigravity’nin ücretsiz bireysel planı](https://antigravity.google/pricing/) belirli bir kota dahilinde CLI erişimi sunar. CloudCLI Cloud barındırma hizmeti ayrı ücretlendirilir ve aylık 7 €’dan başlar.

</details>

<details>
<summary>CloudCLI UI'yi telefonumda kullanabilir miyim?</summary>

Evet. Kendin barındırdığında, sunucuyu makinende çalıştır ve ağındaki herhangi bir tarayıcıda `[yourip]:port` adresini aç. CloudCLI Cloud için, herhangi bir cihazdan aç — VPN yok, port yönlendirme yok, kurulum yok. Ayrıca [Android uygulaması](https://play.google.com/store/apps/details?id=ai.cloudcli.mobile) da var; bir CloudCLI hesabı gerektirir ve kendi barındırdığın sunuculara bağlanmaz.

</details>

<details>
<summary>UI'da yaptığım değişiklikler yerel Claude Code kurulumumu etkiler mi?</summary>

Evet, kendin barındırdığında. CloudCLI UI, Claude Code'un yerel olarak kullandığı aynı `~/.claude` yapılandırmasından okur ve ona yazar. UI üzerinden eklediğin MCP sunucuları Claude Code'da anında görünür; tersi de geçerli.

</details>

---

## Topluluk ve Destek

- **[Dokümantasyon](https://cloudcli.ai/docs)** — kurulum, yapılandırma, özellikler ve sorun giderme
- **[Discord](https://discord.gg/buxwujPNRE)** — yardım al ve diğer kullanıcılarla tanış
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — hata raporları ve özellik istekleri
- **[Katkı Rehberi](../CONTRIBUTING.md)** — projeye nasıl katkıda bulunulur

## Lisans

GNU Affero General Public License v3.0 veya sonrası (AGPL-3.0-or-later) — tam metin ve Bölüm 7 altındaki ek şartlar için [LICENSE](../LICENSE) dosyasına bak.

Bu proje açık kaynaklıdır ve AGPL-3.0-or-later lisansı altında özgürce kullanılabilir, değiştirilebilir ve dağıtılabilir. Bu yazılımı değiştirir ve bir ağ servisi olarak çalıştırırsan, değiştirilmiş kaynak kodunu o servisin kullanıcılarına sunmak zorundasın.

CloudCLI UI — (https://cloudcli.ai).

## Teşekkürler

### Kullanılan Teknolojiler
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** — Anthropic'in resmi CLI'ı
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** — Cursor'un resmi CLI'ı
- **[Codex](https://developers.openai.com/codex)** — OpenAI Codex
- **[OpenCode](https://opencode.ai)** — Açık kaynaklı kodlama ajanı
- **[Antigravity](https://antigravity.google)** — Google'ın kodlama ajanı
- **[React](https://react.dev/)** — Kullanıcı arayüzü kütüphanesi
- **[Vite](https://vitejs.dev/)** — Hızlı derleme aracı ve geliştirme sunucusu
- **[Tailwind CSS](https://tailwindcss.com/)** — Utility-first CSS framework
- **[CodeMirror](https://codemirror.net/)** — Gelişmiş kod editörü
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(İsteğe Bağlı)* — AI destekli proje yönetimi ve görev planlama


### Sponsorlar
- [Siteboon — AI destekli web sitesi oluşturucu](https://siteboon.ai)
---

<div align="center">
 <strong>Claude Code, Cursor ve Codex topluluğu için özenle yapıldı.</strong>
</div>
