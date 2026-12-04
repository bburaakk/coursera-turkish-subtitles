# Canlı Türkçe Altyazı

Coursera ve Vimeo videolarındaki İngilizce altyazıyı anında Türkçeye çeviren
ve iki dilli olarak (üstte Türkçe, altında orijinal İngilizce) doğrudan
oynatıcının üzerinde gösteren bir Chrome eklentisi.

> Bu proje, [manii-stack/coursera-persian-subtitles](https://github.com/manii-stack/coursera-persian-subtitles)
> projesinin Türkçe uyarlamasıdır. Orijinal eklenti Mohammadreza Sarmadi
> tarafından Farsça için geliştirilmiş ve MIT lisansı altında yayımlanmıştır.
> Ayrıntılar için [Kaynak ve atıf](#kaynak-ve-atıf) bölümüne bakın.

## Desteklenen siteler

| Site | Altyazı kaynağı | Durum |
|---|---|---|
| Coursera | `video.textTracks` | test edildi |
| Vimeo | `video.textTracks` | vimeo.com video sayfasında test edildi |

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

Çeviri **Google AI (Gemini)** ile yapılır:

- Tüm altyazı satır satır değil, 40 satırlık gruplar hâlinde gönderilir; böylece
  birden fazla altyazıya bölünmüş cümleler doğru çevrilir.
- Her grubun önündeki üç satır bağlam olarak gönderilir (çevrilmez).
- Çıktı, `responseSchema` ile string dizisine zorlanır; böylece satır sayısı
  girdiyle aynı kalır.
- «Teknik terimler çevrilmesin» anahtarı prompt'un dördüncü kuralını değiştirir:
  ya Latin terim olduğu gibi kalır ya da yerleşik Türkçe karşılığı varsa
  Türkçeleşir. Her iki durumun önbelleği ayrıdır; anahtarı değiştirmek eski
  çeviriyi geri getirmez.
- Önce şu an izlenen grup çevrilir, sonra ileri, en son geriye doğru gidilir —
  yani tüm videonun çevrilmesini beklemek gerekmez.
- Sıfır uzunluklu altyazılar (Vimeo otomatik altyazısında birkaç tane vardır)
  atılır; gösterim koşulu hiçbir zaman sağlanmadığı için çevrilmeleri yalnızca
  kota harcar.
- Her grup `chrome.storage.local` içinde önbelleğe alınır; aynı videoyu tekrar
  izlemek API'ye hiç istek göndermez.

Bir satırın çevirisi gelene kadar o satırın İngilizcesi gösterilir; ekran boş
kalmaz.

## Kurulum

1. Chrome → `chrome://extensions`
2. **Geliştirici modu**nu açın.
3. **Paketlenmemiş öğe yükle** → bu klasörü seçin.

## Anahtar ayarı

1. Ücretsiz anahtarı <https://aistudio.google.com/apikey> adresinden alın.
2. Eklenti simgesine tıklayın, anahtarı «Google AI anahtarı» kutusuna yazın ve
   **Kaydet**'e basın.
3. **Anahtarı test et** düğmesiyle doğruluğunu sınayın; **Modeller** düğmesiyle
   anahtarınızın erişebildiği modelleri listeleyin.

Anahtar yalnızca bu tarayıcıda saklanır ve yalnızca service worker tarafından
okunur; content script anahtarı hiçbir zaman görmez.

## Popup ayarları

Panelin üstünde bu sekmenin hangi sitede olduğu yazar. Görünüm ayarları **her
site için ayrı** saklanır, çünkü oynatıcıların kontrol çubukları aynı yükseklikte
değildir; çeviri ayarları ise geneldir.

| Ayar | Kapsam | İşlev |
|---|---|---|
| Etkin | genel | Altyazıyı tamamen açıp kapatır |
| İngilizce metni göster | site başına | Türkçenin altındaki İngilizce satırı gösterir/gizler |
| Yazı boyutu | site başına | Türkçe metnin boyutu (İngilizce buna göre ölçeklenir) |
| Alt boşluk | site başına | Kontrol çubuğunun üstüne denk gelmesi için dikey kaydırma |
| Altyazı yazı tipi | site başına | Cihazda yüklü olmayan yazı tipleri devre dışı görünür |
| Teknik terimler çevrilmesin | genel | Latin teknik terim kalsın mı, Türkçe karşılığı mı kullanılsın |
| Model | genel | Gemini modeli; varsayılan `gemini-3.5-flash-lite` |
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
- Google AI ücretsiz kotasının hız sınırı vardır. Sınıra takılırsanız videonun
  üzerinde hata mesajı çıkar ve eklenti bir süre sonra yeniden dener.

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
| `background.js` | Gemini çağrıları, gruplama, önbellek, yeniden deneme |
| `overlay.css` | Altyazı görünümü |
| `popup.html/js` | Ayarlar ve anahtar yönetimi |

## Kaynak ve atıf

Bu eklenti, [manii-stack/coursera-persian-subtitles](https://github.com/manii-stack/coursera-persian-subtitles)
projesinden uyarlanmıştır. 

Orijinal proje: <https://github.com/manii-stack/coursera-persian-subtitles>

Türkçe uyarlama: [bburaakk](https://github.com/bburaakk)

