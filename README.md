# proje26 — Azalt, Yeniden Kullan, Dolapla Paylaş (Sunucu / Arka Uç)

Eskişehir Teknik Üniversitesi (ESTÜ) Elektrik-Elektronik Mühendisliği Bölümü bitirme projesi kapsamında geliştirilen akıllı paylaşım dolabı sisteminin bulut arka uç (backend) ve yönetim paneli kodlarını içerir.

## Mimari ve Servisler

Sistem Docker Compose ile 3 izole konteyner halinde çalışır ([docker-compose.yml](./docker-compose.yml)):

1. **MySQL 8.0 (`dolap_mysql`, port 3306):** Kullanıcı özetleri, 3 bölmeli dolap durumları, ilanlar, talepler, teslimat/iade işlemleri, yönetici ve SMTP ayar tablolarını tutar ([mysql/init.sql](./mysql/init.sql)).
2. **Eclipse Mosquitto 2 (`dolap_mqtt`, port 1883 / 8883):** ESP32 donanımı ile kilit açma (`dolap/{id}/komut`) ve kapak sensörü/onay (`dolap/{id}/durum`, `dolap/{id}/ack`) haberleşmesini sağlar ([mosquitto/config/mosquitto.conf](./mosquitto/config/mosquitto.conf)).
3. **Node.js REST API ve Yönetim Paneli (`dolap_api`, port 3000):** Tüm iş kurallarını ve web yönetim arayüzünü barındırır ([api/src/index.js](./api/src/index.js), [api/src/dashboard.html](./api/src/dashboard.html)).

## Temel Özellikler

- **KVKK ve Gizlilik:** Ad, soyad, öğrenci numarası ve açık e-posta veritabanında saklanmaz. Kayıt sırasında `@ogr.eskisehir.edu.tr` adresine TLS/SMTPS üzerinden 3 dakika geçerli 6 haneli doğrulama kodu gönderilir. Doğrulama sonrası e-posta adresi RAM'den silinir ve yalnızca `scrypt` (`N=16384, r=8, p=1`) + gizli sunucu anahtarı (pepper) özeti ile rastgele UUID (`anonim_id`) kaydedilir.
- **Kota ve Beta İtibar Sistemi:** Açık talep sayısı en fazla 2, dönemlik talep hakkı `5 + bağış sayısı` ile sınırlıdır. İtibar puanı `R = (r + 1) / (r + s + 2)` formülüyle hesaplanır (asgari eşik: `0.30`).
- **Akıllı Dolap Teslimat ve 24 Saat İade Akışı:** Bağışçı ilanı açıp 5 dakikalık tek kullanımlık OTP (5 deneme hakkı) ile eşyayı bölmeye bıraktıktan sonra ilan diğer öğrencilere açılır. Eşyayı alan öğrenci 24 saat içinde dolaba iade etmekle yükümlüdür; iade veya gecikme durumuna göre itibar puanı güncellenir.
- **Yönetici Paneli:** Token tabanlı yönetici girişi, canlı dolap/MQTT izleme, SMTP ayarları ve test veritabanı sıfırlama özelliklerini içerir.

## Kurulum

1. Örnek ortam değişkenleri dosyasını kopyalayıp kendi değerlerinizi girin:
   ```bash
   cp .env.example .env
   ```
2. Konteynerleri ayağa kaldırın:
   ```bash
   docker compose up -d --build
   ```
3. Servis durumunu doğrulayın:
   ```bash
   curl http://localhost:3000/api/health
   ```

## Başlıca API Uç Noktaları

- `GET /api/health` — Sunucu, MySQL ve MQTT sağlık kontrolü
- `GET /api/kvkk/text` — Güncel KVKK aydınlatma ve açık rıza metni
- `POST /api/auth/request-verification` — Kurumsal e-posta, kullanıcı adı ve şifre ile 6 haneli doğrulama kodu gönderir
- `POST /api/auth/verify-register` — Kodu doğrular ve takma adlandırılmış kaydı oluşturur
- `POST /api/auth/login` — Kurumsal e-posta (veya kullanıcı adı) ve şifre ile öğrenci girişi yapar
- `GET /api/lockers` — 3 dolap bölmesinin anlık durumu
- `POST /api/items` — Yeni malzeme bağış ilanı oluşturur
- `POST /api/items/:item_id/request` — Kota ve itibar kontrolüyle talep açar
- `POST /api/transactions/:id/request-otp` — Dolap yanında 5 dakikalık OTP üretir
- `POST /api/lockers/unlock` — OTP doğrulaması sonrası MQTT ile kilit açar
- `POST /api/transactions/:id/close-door` — Kapak kapanışını işler (bırakma / teslim alma / iade)
- `POST /api/transactions/:id/start-return` — 24 saatlik iade sürecini başlatır
