# Canlı Türkçe Altyazı

Coursera, Udemy ve Vimeo videolarındaki İngilizce altyazıyı anında Türkçeye
çeviren ve iki dilli olarak (üstte Türkçe, altında orijinal İngilizce) doğrudan
oynatıcının üzerinde gösteren bir Chrome eklentisi.

> Bu proje, [manii-stack/coursera-persian-subtitles](https://github.com/manii-stack/coursera-persian-subtitles)
> projesinin Türkçe uyarlamasıdır.
> Ayrıntılar için [Kaynak ve atıf](#kaynak-ve-atıf) bölümüne bakın.

## Desteklenen siteler

| Site | Altyazı kaynağı | Durum |
|---|---|---|
| Coursera | `video.textTracks` | test edildi |
| Vimeo | `video.textTracks` | vimeo.com video sayfasında test edildi |
| Udemy | Ders API'si (`asset.captions` → VTT) | eklendi, Udemy hesabıyla test edilmedi |

Eklenti hangi sitede çalıştığını kendisi algılar, o sitenin altyazı kaynağını
kullanır ve görünüm ayarlarını yine o siteye özel uygular.

## Nasıl çalışır

Metnin kaynağı konuşma tanıma değil, **sitenin kendi İngilizce altyazısıdır**.
Eklenti altyazı izini `<video>` öğesi üzerinde bulur (`video.textTracks`),
zamanlamaları doğru yüklenmesi için izi `hidden` moduna alır (tarayıcı
göstermez) ve altyazıyı kendisi çizer.

Uygulamada gerekli olan iki ince ayar:

- **Oynatıcı izin modunu geri alıyor.** Hem Coursera hem Vimeo medya
  yüklendikten sonra izi `disabled` durumuna döndürür ve `track.cues` boşalır.
  İz, bir `change` dinleyicisi ve saniyelik bir gözcüde yeniden `hidden`
  moduna sabitlenerek korunur.
- **Sayfadaki en büyük video, altyazısı olan video olmayabilir.** Vimeo asıl
  oynatıcıyı gecikmeli yerleştirirken ekranda altyazısız küçük bir oynatıcı
  bulunur. Bu yüzden kullanılabilir altyazı izi taşıyan video kazanır; alan
  yalnızca eşitlik bozucudur.

Udemy'de altyazılar `video.textTracks` üzerinde durmaz; oynatıcı kendi CC
menüsünü ders API'sinden (`asset.captions`) kurar. Bu yüzden Udemy kaynağı,
ders sayfasının adresinden ders kimliğini alır, API'den İngilizce altyazıyı
seçer (eğitmenin yüklediği iz, otomatik olana tercih edilir) ve VTT dosyasını
indirir. VTT dosyaları Udemy CDN'inde, sayfadan farklı bir origin'de olduğu
için indirme işini host iznine sahip service worker yapar.

Çeviri iki sağlayıcıdan biriyle yapılır; popup'tan seçilir:

| Sağlayıcı | Varsayılan model | Not |
|---|---|---|
| **OpenRouter** (varsayılan) | `deepseek/deepseek-v4.1-flash-1017` | DeepSeek, Nemotron ve diğer modeller |
| Google AI (Gemini) | `gemini-3.5-flash-lite` | Gemini API anahtarı |

Ortak çeviri akışı:

- Tüm altyazı satır satır değil, gruplar hâlinde gönderilir (Gemini'de 40,
  OpenRouter'da 20 satır); böylece birden fazla altyazıya bölünmüş cümleler
  doğru çevrilir ve OpenRouter'da uzun grupların takılması önlenir.
- Her grubun önündeki üç satır bağlam olarak gönderilir (çevrilmez).
- Gemini'de çıktı `responseSchema` ile string dizisine zorlanır; OpenRouter'da
  modelden JSON dizisi istenir ve yanıt savunmalı biçimde ayrıştırılır. Böylece
  satır sayısı girdiyle aynı kalır.
- «Teknik terimler çevrilmesin» anahtarı prompt'un dördüncü kuralını değiştirir:
  ya Latin terim olduğu gibi kalır ya da yerleşik Türkçe karşılığı varsa
  Türkçeleşir. Her iki durumun önbelleği ayrıdır; anahtarı değiştirmek eski
  çeviriyi geri getirmez.
- Önce şu an izlenen grup çevrilir, sonra ileri, en son geriye doğru gidilir —
  yani tüm videonun çevrilmesini beklemek gerekmez.
- Sıfır uzunluklu altyazılar (Vimeo otomatik altyazısında birkaç tane vardır)
  atılır; gösterim koşulu hiçbir zaman sağlanmadığı için çevrilmeleri yalnızca
  kota harcar.
- Her grup `chrome.storage.local` içinde önbelleğe alınır; önbellek anahtarı
  sağlayıcıyı ve modeli de içerir. Aynı videoyu tekrar izlemek API'ye hiç istek
  göndermez.

Bir satırın çevirisi gelene kadar o satırın İngilizcesi gösterilir; ekran boş
kalmaz.

## Kurulum

1. Chrome → `chrome://extensions`
2. **Geliştirici modu**nu açın.
3. **Paketlenmemiş öğe yükle** → bu klasörü seçin.

## Anahtar ayarı

Eklenti simgesine tıklayın ve önce **Sağlayıcı**yı seçin.

### OpenRouter (varsayılan, DeepSeek)

1. Ücretsiz anahtarı <https://openrouter.ai/keys> adresinden alın.
2. Anahtarı «OpenRouter API anahtarı» kutusuna yazın.
3. **Kaydet**'e basın.
4. **Anahtarı test et** ile doğrulayın; **Modeller** ile DeepSeek ve ücretsiz
   modelleri listeleyin.

Varsayılan model `deepseek/deepseek-v4.1-flash-1017`. Ücretsiz denemek için
`nvidia/nemotron-3-ultra-550b-a55b:free` gibi `:free` modelleri seçebilirsiniz.

Altyazı gelmiyorsa **Anahtarı test et** düğmesi hatayı gösterir: 401 anahtar
geçersiz, 402 kredi yetersiz, 404 model bulunamadı demektir. Anahtar kaydedilmeden
video sekmesine geçilirse eklenti artık katmanda «OpenRouter anahtarı
ayarlanmamış» uyarısı gösterir; anahtar alanı değiştiğinde otomatik kaydedilir.

### Google AI (Gemini)

1. Ücretsiz anahtarı <https://aistudio.google.com/apikey> adresinden alın.
2. Sağlayıcıyı **Google AI (Gemini)** yapın.
3. Anahtarı «Google AI anahtarı» kutusuna yazın ve **Kaydet**'e basın.
4. **Anahtarı test et** ve **Modeller** düğmeleriyle doğrulayın.

Anahtarlar yalnızca bu tarayıcıda saklanır ve yalnızca service worker tarafından
okunur; content script anahtarları hiçbir zaman görmez.

## Popup ayarları

Panelin üstünde bu sekmenin hangi sitede olduğu yazar. Görünüm ayarları **her
site için ayrı** saklanır, çünkü oynatıcıların kontrol çubukları aynı yükseklikte
değildir; çeviri ayarları ise geneldir.

| Ayar | Kapsam | İşlev |
|---|---|---|
| Sağlayıcı | genel | OpenRouter (DeepSeek) veya Google AI (Gemini) |
| Etkin | genel | Altyazıyı tamamen açıp kapatır |
| İngilizce metni göster | site başına | Türkçenin altındaki İngilizce satırı gösterir/gizler |
| Yazı boyutu | site başına | Türkçe metnin boyutu (İngilizce buna göre ölçeklenir) |
| Alt boşluk | site başına | Kontrol çubuğunun üstüne denk gelmesi için dikey kaydırma |
| Altyazı yazı tipi | site başına | Cihazda yüklü olmayan yazı tipleri devre dışı görünür |
| Teknik terimler çevrilmesin | genel | Latin teknik terim kalsın mı, Türkçe karşılığı mı kullanılsın |
| Model | genel | Sağlayıcıya göre model; varsayılan DeepSeek V4.1 Flash 1017 |
| Önbelleği temizle | genel | Saklanan çevirileri siler |

Yazı boyutu ve alt boşluk oynatıcı genişliğine göre ölçeklenir; tam ekranda da
doğru kalır. Yazı tipi listesi metin genişliğini ölçerek hangi yazı tipinin
gerçekten yüklü olduğunu tespit eder ve diğerlerini devre dışı bırakır; her
seçimin, yazı tipi yoksa metnin bozulmaması için bir yedek zinciri vardır.

## Sınırlamalar

- İngilizce altyazısı olmayan video çevrilmez; «Bu videoda İngilizce altyazı
  yok» mesajı gösterilir.
- YouTube bu mekanizmayla çalışmaz: orada `video.textTracks` boştur ve altyazı
  DOM ile çizilir. Eklemek ayrı bir bağdaştırıcı gerektirir.
- Udemy'de ders API'sine erişmek için tarayıcıda oturum açmış ve kursa kayıtlı
  olmak gerekir; aksi halde altyazı listesi gelmez ve «Bu videoda İngilizce
  altyazı yok» mesajı görünür.
- Udemy oynatıcısında CC açıksa altyazı iki kez görünür; eklentinin katmanını
  kullanırken Udemy'nin kendi altyazısını CC menüsünden kapatın.
- Google AI ücretsiz kotasının hız sınırı vardır. Sınıra takılırsanız videonun
  üzerinde hata mesajı çıkar ve eklenti bir süre sonra yeniden dener.
- OpenRouter'ın `:free` modellerinde günlük istek sınırı vardır (kredi
  yüklenmemiş hesaplarda 50 istek/gün). 20 satırlık gruplarla bu, günde yaklaşık
  1-1,5 saatlik videoya denk gelir. Ücretli DeepSeek modellerinde bu sınır yoktur.
- OpenRouter ücretsiz modellerinde gizlilik ayarlarına dikkat edin; bazı
  modellerde girdilerin eğitim için kullanılmasına izin vermeniz gerekebilir.

## Yeni site ekleme

`content.js` içindeki `SITES` tablosuna bir kayıt ekleyin:

```js
{ id: 'example', label: 'Example', source: 'texttracks',
  match: (h) => /(^|\.)example\.com$/i.test(h),
  defaults: { bottomOffset: 64 } }
```

Site altyazılarını başka yerde tutuyorsa, `SOURCES` içine aynı sözleşmeyle
(`candidate`, `acquire`, `cues`, `hold`, `ready`, `watch`, `release`) yeni bir
kayıt yazın. Çekirdek değişmez.

## Dosyalar

| Dosya | Rolü |
|---|---|
| `content.js` | Site algılama, altyazı kaynağı bağdaştırıcısı, katman, senkronizasyon |
| `background.js` | Gemini/OpenRouter çağrıları, gruplama, önbellek, yeniden deneme, Udemy CDN'inden VTT indirme |
| `overlay.css` | Altyazı görünümü |
| `popup.html/js` | Sağlayıcı, anahtar, model ve görünüm ayarları |

## Kaynak ve atıf

Bu eklenti, [manii-stack/coursera-persian-subtitles](https://github.com/manii-stack/coursera-persian-subtitles)
projesinden uyarlanmıştır. Orijinal proje Mohammadreza Sarmadi tarafından
geliştirilmiş ve MIT lisansı ile yayımlanmıştır. Site bağdaştırıcısı mimarisi,
altyazı toplama ve çeviri akışı bu uyarlamanın temelini oluşturur.

Orijinal proje: <https://github.com/manii-stack/coursera-persian-subtitles>

Türkçe uyarlama: [bburaakk](https://github.com/bburaakk)

---

## In English

A Chrome extension that adds live Turkish subtitles to Coursera, Udemy and
Vimeo videos. On Coursera and Vimeo it reads the site's own English caption
track from the `<video>` element (`video.textTracks`, held in `hidden` mode).
Udemy does not expose its captions there, so for Udemy the extension reads the
lecture API's `asset.captions` list, picks the English track, and downloads its
VTT file through the service worker (the CDN is a different origin). In every
case it translates the cues and draws a bilingual overlay on the player —
Turkish on top, the original English underneath.

Translation runs through either **OpenRouter** (default:
`deepseek/deepseek-v4.1-flash-1017`, plus free Nemotron models) or **Google AI
(Gemini)**; the provider is selected in the popup. Cues are sent in batches of
40 with three preceding lines as context. Gemini uses a JSON array
`responseSchema`; OpenRouter is asked for a JSON array and the reply is parsed
defensively. Every batch is cached in `chrome.storage.local`, and the cache key
includes the provider and model, so re-watching a video costs nothing.

Bring your own API key from <https://openrouter.ai/keys> or
<https://aistudio.google.com/apikey>. Keys are stored locally and only ever
read by the service worker.

This is a Turkish adaptation of
[manii-stack/coursera-persian-subtitles](https://github.com/manii-stack/coursera-persian-subtitles),
originally by Mohammadreza Sarmadi and released under the MIT license.

MIT licensed.
