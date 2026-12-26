-- ============================================================================
-- TÜBİTAK 2209-A: Azalt, Yeniden Kullan, Dolapla Paylaş
-- İP1: MySQL Veri Tabanı Şeması (Tasarım Gereği Gizlilik & KVKK Uyumlu)
-- ============================================================================

SET NAMES utf8mb4;

-- 1. ANONİM KULLANICILAR TABLOSU
CREATE TABLE IF NOT EXISTS users (
    anonim_id VARCHAR(36) PRIMARY KEY,              -- Rastgele atanan tekil UUID
    email_hash CHAR(64) NOT NULL UNIQUE,            -- Kurumsal e-postanın scrypt + pepper tek yönlü özeti
    nickname VARCHAR(50) NOT NULL,                  -- Kullanıcı adı
    password_hash VARCHAR(128) NULL DEFAULT NULL,   -- Rastgele tuz (salt) + scrypt şifre özeti
    r_success INT NOT NULL DEFAULT 0,               -- Başarılı işlem sayısı (r)
    s_fail INT NOT NULL DEFAULT 0,                  -- Başarısız işlem sayısı (s)
    active_requests_count INT NOT NULL DEFAULT 0,   -- Aynı anda açık talep sayısı (Maks: 2)
    semester_quota_limit INT NOT NULL DEFAULT 5,    -- Dönemlik talep hakkı (Başlangıç: 5, her bağışta +1)
    semester_used_quota INT NOT NULL DEFAULT 0,     -- Bu dönem kullanılan talep hakkı
    kvkk_consent BOOLEAN NOT NULL DEFAULT TRUE,     -- KVKK aydınlatma ve açık rıza onayı
    kvkk_consent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    locked_until TIMESTAMP NULL DEFAULT NULL,       -- 3 hatalı OTP denemesinde geçici kilit süresi
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 2. AKILLI DOLAP BÖLMELERİ TABLOSU (3 Bölmeli Fiziksel İstasyon)
CREATE TABLE IF NOT EXISTS lockers (
    compartment_id INT PRIMARY KEY,                 -- Bölme No: 1, 2, 3
    qr_code_tag VARCHAR(64) NOT NULL UNIQUE,        -- Dolap gözündeki sabit QR etiketi
    status ENUM('AVAILABLE', 'WAITING_DROP', 'OCCUPIED', 'MAINTENANCE') NOT NULL DEFAULT 'AVAILABLE',
    door_state ENUM('CLOSED', 'OPEN') NOT NULL DEFAULT 'CLOSED',
    door_opened_at TIMESTAMP NULL DEFAULT NULL,     -- 5 dk (300 sn) açık kalma kontrolü için zaman damgası
    esp32_online BOOLEAN NOT NULL DEFAULT TRUE,     -- Donanım çevrimiçi durumu
    locked_until TIMESTAMP NULL DEFAULT NULL,       -- Güvenlik (Rate-limit) kilit süresi
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 3. BAĞIŞLANAN MALZEMELER (İLANLAR) TABLOSU
-- Not: Bağışçı eşyayı dolaba koyup kapağı kapatana kadar status='PENDING_DROP' olur.
-- Eşya dolaba konulduğunda status='IN_LOCKER_OPEN' olarak diğer öğrencilerin ekranına düşer!
CREATE TABLE IF NOT EXISTS items (
    item_id INT AUTO_INCREMENT PRIMARY KEY,
    donor_anonim_id VARCHAR(36) NOT NULL,
    title VARCHAR(120) NOT NULL,                    -- Örn: "Dijital Multimetre", "Sensör Seti"
    item_condition ENUM('çok iyi', 'iyi', 'orta', 'meh', 'kötü') NOT NULL, -- Zorunlu 5 seçenek
    compartment_id INT NOT NULL,                    -- Eşyanın konulduğu dolap bölmesi (1, 2, 3)
    status ENUM('PENDING_DROP', 'IN_LOCKER_OPEN', 'RESERVED_FOR_PICKUP', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'PENDING_DROP',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (donor_anonim_id) REFERENCES users(anonim_id),
    FOREIGN KEY (compartment_id) REFERENCES lockers(compartment_id)
);

-- 4. MALZEME TALEPLERİ TABLOSU
CREATE TABLE IF NOT EXISTS item_requests (
    request_id INT AUTO_INCREMENT PRIMARY KEY,
    item_id INT NOT NULL,
    requester_anonim_id VARCHAR(36) NOT NULL,
    usage_purpose VARCHAR(255) NOT NULL,            -- Yalnızca bilgilendirme amaçlı kullanım amacı
    status ENUM('APPROVED', 'REJECTED', 'COMPLETED') NOT NULL DEFAULT 'APPROVED',
    rejection_reason VARCHAR(255) NULL,             -- Onaylanmadıysa nedeni
    created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
    FOREIGN KEY (item_id) REFERENCES items(item_id),
    FOREIGN KEY (requester_anonim_id) REFERENCES users(anonim_id)
);

-- 5. EŞLEŞME, OTP VE TESLİMAT İŞLEMLERİ TABLOSU
CREATE TABLE IF NOT EXISTS transactions (
    transaction_id VARCHAR(36) PRIMARY KEY,
    item_id INT NOT NULL,
    donor_anonim_id VARCHAR(36) NOT NULL,
    receiver_anonim_id VARCHAR(36) NULL,            -- Eşya dolaba konulurken henüz alıcı yoktur, talep onaylanınca atanır
    compartment_id INT NOT NULL,
    phase ENUM('WAITING_DROP', 'IN_LOCKER_WAITING_REQUEST', 'WAITING_PICKUP', 'COMPLETED', 'EXPIRED', 'FAILED') NOT NULL DEFAULT 'WAITING_DROP',
    otp_code VARCHAR(10) NULL,                      -- Tek kullanımlık şifre (Kullanıcı dolabın yanına gidip talep ettiğinde üretilir)
    otp_expires_at TIMESTAMP NULL,                  -- OTP geçerlilik süresi (5 dakika = 300 saniye)
    failed_otp_attempts INT NOT NULL DEFAULT 0,     -- Hatalı OTP sayacı (3 olunca kilitlenir)
    drop_deadline TIMESTAMP NULL,                   -- Eşyayı dolaba bırakma süresi (24 saat)
    pickup_deadline TIMESTAMP NULL,                 -- Eşyayı dolaptan alma süresi (24 saat)
    unlock_requested_at DATETIME(3) NULL,           -- Uçtan uca gecikme ölçümü: İstek anı (ms)
    device_ack_at DATETIME(3) NULL,                 -- Uçtan uca gecikme ölçümü: ESP32 onay anı (ms)
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (item_id) REFERENCES items(item_id),
    FOREIGN KEY (compartment_id) REFERENCES lockers(compartment_id)
);

-- 6. SORUN BİLDİRİM TABLOSU
CREATE TABLE IF NOT EXISTS issue_reports (
    report_id INT AUTO_INCREMENT PRIMARY KEY,
    transaction_id VARCHAR(36) NOT NULL,
    reporter_anonim_id VARCHAR(36) NOT NULL,
    issue_type ENUM('MISSING_ITEM', 'WRONG_OR_BROKEN_ITEM', 'LOCKER_PROBLEM') NOT NULL,
    description TEXT,
    admin_approved BOOLEAN NULL DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (transaction_id) REFERENCES transactions(transaction_id)
);

-- Başlangıç için 3 Bölmeli Fiziksel Dolap İstasyonunu Ekle
INSERT IGNORE INTO lockers (compartment_id, qr_code_tag, status, door_state, esp32_online) VALUES
(1, 'ESTU-DOLAP-BOLME-1', 'AVAILABLE', 'CLOSED', TRUE),
(2, 'ESTU-DOLAP-BOLME-2', 'AVAILABLE', 'CLOSED', TRUE),
(3, 'ESTU-DOLAP-BOLME-3', 'AVAILABLE', 'CLOSED', TRUE);
