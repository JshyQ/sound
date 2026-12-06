# Sound Sticker Bot — WhatsApp Sound Sticker Maker (Stickers with Audio)

[![Tests](https://github.com/emreviaas/sound-sticker-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/emreviaas/sound-sticker-bot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** · [Türkçe](#türkçe)

Make **WhatsApp sound stickers** (animated stickers with audio) even if the "add sound" button has not reached your account yet. Send the bot a **video** or a **YouTube / TikTok link** and it replies with an animated sticker that plays sound. Save it to favourites and send it anywhere.

- 🎬 Video → animated sticker with sound (512×512 WebP + Opus)
- 🔗 YouTube & TikTok links → sound sticker (via yt-dlp), with clip ranges: `!ses <link> 0:12-0:17`
- 🏷️ Your own sticker pack name and author on every sticker
- 📦 Automatically fits WhatsApp's 500 KB sticker limit
- 🪟 Windows, Linux, macOS and Docker

**Quick start**

```bash
git clone https://github.com/emreviaas/sound-sticker-bot
cd sound-sticker-bot
npm ci --ignore-scripts --omit=dev
cp .env.example .env      # Windows: copy .env.example .env
npm start                 # scan the QR code with a SPARE WhatsApp number
```

Then message the bot: a video with the caption `!ses`, or `!ses https://youtu.be/...`.

Requirements: Node.js 22.12+, FFmpeg, yt-dlp (for links). Recipients see the sound only if their WhatsApp supports sound stickers.

> ⚠️ Not affiliated with WhatsApp or Meta. Uses the unofficial Baileys library as a linked device, which is against WhatsApp's terms and can get the number banned. **Use a spare number.**

---

## Türkçe

**WhatsApp sesli sticker / sesli çıkartma yapma botu.** Videoları ve **YouTube / TikTok linklerini** WhatsApp için **sesli hareketli çıkartmaya** çeviren bot.

Sen bota video ya da link gönderirsin, bot sana sesli çıkartmayı geri yollar. Çıkartmayı favorilerine ekleyip her sohbette kullanabilirsin. WhatsApp'ın kendi "sesli çıkartma oluştur" özelliği hesabına henüz gelmediyse işe yarar: sesli çıkartma **alabiliyorsan**, bu botla **üretebilirsin**.

> ⚠️ Resmi bir WhatsApp ürünü değildir. Bot, gayriresmi [Baileys](https://github.com/WhiskeySockets/Baileys) kütüphanesiyle bir hesaba "bağlı cihaz" olarak girer. Bu, WhatsApp kullanım koşullarına aykırıdır ve hesabın kapatılmasına yol açabilir. **Ana numaranı değil, yedek bir numara kullan.**

## Özellikler

- 🎬 Video → sesli hareketli çıkartma (512×512 WebP + Opus ses)
- 🔗 YouTube ve TikTok linki → sesli çıkartma (yt-dlp ile)
- ✂️ Kesit seçme: `!ses <link> 0:12-0:17`
- 🏷️ Her çıkartmaya kendi paket adın ve yazar adın
- 📦 500 KB çıkartma sınırına otomatik sığdırma (kare hızı ve kalite ayarı)
- 🔁 Bağlantı kopunca otomatik yeniden bağlanma, iş kuyruğu, zaman aşımı korumaları
- 🔒 Videolar geçici klasörde işlenir ve silinir; varsayılan olarak hiçbir şey saklanmaz

## Gereksinimler

- [Node.js](https://nodejs.org) 22.12 veya üstü
- [FFmpeg](https://ffmpeg.org) (ffmpeg ve ffprobe PATH'te)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (yalnızca link komutu için)
- Botun bağlanacağı **yedek** bir WhatsApp numarası

Windows'ta hepsi tek komutla kurulur:

```powershell
winget install OpenJS.NodeJS.LTS Gyan.FFmpeg yt-dlp.yt-dlp
```

## Kurulum

```powershell
git clone https://github.com/emreviaas/sound-sticker-bot
cd sound-sticker-bot
npm ci --ignore-scripts --omit=dev
copy .env.example .env
npm start
```

Linux / macOS'ta `copy` yerine `cp` kullan.

Terminalde QR kodu çıkar. **Yedek numaranın** telefonunda: WhatsApp → Ayarlar → Bağlı cihazlar → Cihaz bağla → QR'ı okut. Terminalde `linked` yazısını görünce bot hazırdır.

Kamera yoksa `.env` içinde `PAIRING_NUMBER=905xxxxxxxxx` yaz. Bot 8 haneli bir kod verir, telefonda "Bunun yerine telefon numarasıyla bağla" seçeneğine bu kodu gir.

Giriş bilgileri `whatsapp_session/` klasöründe saklanır. Bir sonraki açılışta QR gerekmez. **Bu klasör hesaba tam erişim verir: kimseyle paylaşma, asla commit'leme.**

## Kullanım

Bota (yedek numaraya) şunlardan birini gönder:

| Mesaj | Sonuç |
| --- | --- |
| Video + açıklama `!ses` | Videonun ilk 25 saniyesi |
| `!ses https://youtu.be/...` | YouTube videosunun ilk 25 saniyesi |
| `!ses https://vm.tiktok.com/...` | TikTok videosu |
| `!ses <link> 0:12-0:17` | Sadece 12. ile 17. saniye arası |

Gelen çıkartmaya basılı tut → **Favorilere ekle**. Artık her sohbette gönderebilirsin.

Link komutu yalnızca `youtube.com`, `youtu.be` ve `tiktok.com` adreslerini kabul eder. Kesit en fazla 25 saniyedir; video 720p'ye kadar ve en fazla 200 MB indirilir.

## Ayarlar (`.env`)

| Değişken | Varsayılan | Açıklama |
| --- | --- | --- |
| `COMMAND` | `!ses` | Botu tetikleyen kelime |
| `STICKER_PACK_NAME` | boş | Çıkartmada görünen paket adı |
| `STICKER_AUTHOR` | boş | Çıkartmada görünen yazar |
| `MAX_SECONDS` | `25` | En uzun çıkartma süresi |
| `AUDIO_KBPS` | `32` | Ses kalitesi (Opus kbps) |
| `MAX_PARALLEL_JOBS` | `2` | Aynı anda işlenen video sayısı |
| `REPLY_TO_MESSAGE` | `1` | Çıkartmayı isteğe yanıt olarak gönder |
| `PAIRING_NUMBER` | boş | QR yerine eşleştirme kodu |
| `YTDLP_PATH` | `yt-dlp` | yt-dlp PATH'te değilse tam yolu |

Diğer tüm ayarlar `.env.example` içinde açıklamalı olarak durur.

## Docker

```bash
docker compose up -d
docker compose logs -f   # QR kodu burada çıkar
```

Oturum ve dosyalar `/data` biriminde saklanır.

## Nasıl çalışır

WhatsApp'ta sesli çıkartma tek bir dosya değildir. Normal bir hareketli çıkartma mesajının içine ayrı yüklenmiş bir ses mesajı gömülür:

1. Video FFmpeg ile 512×512 animasyonlu WebP'ye çevrilir ve 500 KB'a sığdırılır.
2. Ses, animasyonla tam aynı uzunlukta Opus/Ogg olarak çıkarılır (döngüde kayma olmasın diye).
3. Paket adı ve yazar WebP'nin EXIF bölümüne yazılır.
4. İki dosya ayrı ayrı yüklenir; ses mesajı çıkartma mesajının içine eklenip gönderilir.

Çıkartmayı **alan** kişinin WhatsApp'ında sesli çıkartma oynatma desteği yoksa çıkartma sessiz görünür.

## Güvenlik ve gizlilik

- **Botun izinli kullanıcı listesi yoktur.** Yedek numarayı bilen herkes komut gönderebilir. Numarayı paylaşma ya da `COMMAND` değerini tahmin edilmesi zor bir kelime yap.
- Bota gönderilen videolar botun çalıştığı bilgisayarda işlenir; uçtan uca şifreleme orada biter.
- `whatsapp_session/` ve `.env` `.gitignore` içindedir. Bunları hiçbir yere yükleme.
- Bağımlılıkları `--ignore-scripts` ile kur.
- YouTube ve TikTok içerik indirmeyi kendi koşullarında kısıtlar; başkalarının videolarını kullanırken telif hakkına dikkat et.

## Sorun giderme

| Sorun | Çözüm |
| --- | --- |
| Link "indiremedim" diyor | `yt-dlp -U` veya `winget upgrade yt-dlp.yt-dlp` ile yt-dlp'yi güncelle |
| Çıkartma sessiz | Alıcının WhatsApp'ında sesli çıkartma desteği yok ya da uygulama eski |
| QR sürekli yenileniyor | Yedek telefonda Bağlı cihazlar menüsünden tekrar okut |
| "another instance" hatası | Bot zaten açık; diğer pencereyi kapat |

## Testler

```bash
npm ci --ignore-scripts
npm test
```

## Lisans

[MIT](LICENSE)
