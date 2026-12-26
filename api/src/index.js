const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const tls = require('tls');
const path = require('path');
const mysql = require('mysql2/promise');
const mqtt = require('mqtt');

const app = express();
app.use(cors());
app.use(express.json());

// Sabit Kurallar (TÜBİTAK 2209-A)
const OTP_VALIDITY_SECONDS = 300;        // OTP geçerlilik süresi: 5 dakika (300 sn)
const DOOR_CLOSE_TIMEOUT_SECONDS = 300;  // Dolap kapağı kapatma süresi: 5 dakika (300 sn)
const MAX_OTP_ATTEMPTS = 5;              // Maksimum hatalı OTP deneme hakkı: 5
const VALID_CONDITIONS = ['çok iyi', 'iyi', 'orta', 'meh', 'kötü'];
const MIN_REPUTATION_SCORE = 0.30;       // Talep onayı için asgari Beta İtibar eşiği

// ============================================================================
// 1. VERİTABANI (MySQL) VE MQTT BAĞLANTI AYARLARI
// ============================================================================
const dbPool = mysql.createPool({
  host: process.env.DB_HOST || 'mysql',
  user: process.env.DB_USER || 'dolap_user',
  password: process.env.DB_PASSWORD || 'dolap_sifre_2026',
  database: process.env.DB_NAME || 'dolap_db',
  waitForConnections: true,
  connectionLimit: 20
});

const mqttClient = mqtt.connect(process.env.MQTT_URL || 'mqtt://mosquitto:1883');
const doorTimers = new Map();
const otpTimers = new Map();
const adminSessions = new Map(); // token -> { username, loginAt }
const pendingRegistrations = new Map(); // verification_id -> { email, emailHash, nickname, code, expiresAt, attempts }
const mqttLogs = [];

function addMqttLog(direction, topic, payload) {
  mqttLogs.unshift({
    time: new Date().toLocaleTimeString('tr-TR'),
    direction,
    topic,
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload)
  });
  if (mqttLogs.length > 25) mqttLogs.pop();
}

mqttClient.on('connect', () => {
  console.log('[MQTT] Mosquitto Broker bağlantısı başarılı!');
  mqttClient.subscribe('dolap/+/durum');
  mqttClient.subscribe('dolap/+/ack');
});

mqttClient.on('message', async (topic, message) => {
  const msgStr = message.toString();
  addMqttLog('ESP32 -> SUNUCU', topic, msgStr);
});

// ============================================================================
// 2. YARDIMCI FONKSİYONLAR VE ŞEMA GÜNCELLEYİCİ
// ============================================================================

async function ensureSchemaColumns() {
  try {
    // Admin hesaplari tablosu (Veritabani sifirlansa bile silinmez!)
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS admins (
        admin_id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(50) NOT NULL UNIQUE,
        password_plain VARCHAR(100) NOT NULL,
        password_hash CHAR(64) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    try {
      await dbPool.query('ALTER TABLE admins ADD COLUMN password_plain VARCHAR(100) NOT NULL DEFAULT "estu2026" AFTER username');
    } catch (e) {}

    const defaultHash = crypto.createHash('sha256').update('estu2026').digest('hex');
    const [existingAdmins] = await dbPool.query('SELECT COUNT(*) AS cnt FROM admins');
    if (existingAdmins[0].cnt === 0) {
      await dbPool.execute(
        'INSERT IGNORE INTO admins (username, password_plain, password_hash) VALUES (?, ?, ?)',
        ['bora', 'estu2026', defaultHash]
      );
      console.log('[ADMIN] Varsayilan admin hesabi olusturuldu (Kullanici: bora)');
    }

    for (const teamAdmin of ['kerem', 'emir']) {
      const [res] = await dbPool.execute(
        'INSERT IGNORE INTO admins (username, password_plain, password_hash) VALUES (?, ?, ?)',
        [teamAdmin, 'estu2026', defaultHash]
      );
      if (res.affectedRows > 0) {
        console.log(`[ADMIN] Ekip uyesi admin hesabi olusturuldu (Kullanici: ${teamAdmin})`);
      }
    }
  } catch (e) {
    console.error('[ADMIN TABLO HATASI]:', e.message);
  }

  try {
    // E-posta doğrulama kodu göndermek için kalıcı SMTP ayarları tablosu (DB sıfırlansa bile silinmez)
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS smtp_settings (
        id INT PRIMARY KEY,
        smtp_host VARCHAR(120) NOT NULL DEFAULT 'smtp.gmail.com',
        smtp_port INT NOT NULL DEFAULT 465,
        smtp_user VARCHAR(150) NOT NULL DEFAULT '',
        smtp_pass VARCHAR(150) NOT NULL DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);
  } catch (e) {
    console.error('[SMTP TABLO HATASI]:', e.message);
  }

  try {
    // Mevcut tabloyu bozmadan yeni aşamaları ve tek seferlik kontrol sütunlarını ekle
    await dbPool.query(`
      ALTER TABLE transactions
      MODIFY COLUMN phase ENUM(
        'WAITING_DROP',
        'IN_LOCKER_WAITING_REQUEST',
        'WAITING_PICKUP',
        'IN_USE_BY_RECEIVER',
        'WAITING_RETURN_DROP',
        'COMPLETED'
      ) NOT NULL DEFAULT 'WAITING_DROP'
    `);
  } catch (e) {}

  try {
    await dbPool.query('ALTER TABLE transactions ADD COLUMN return_deadline TIMESTAMP NULL DEFAULT NULL');
  } catch (e) {}

  try {
    await dbPool.query('ALTER TABLE transactions ADD COLUMN issue_reported BOOLEAN NOT NULL DEFAULT FALSE');
  } catch (e) {}

  try {
    await dbPool.query('ALTER TABLE transactions ADD COLUMN overdue_penalty_applied BOOLEAN NOT NULL DEFAULT FALSE');
  } catch (e) {}

  try {
    await dbPool.query('ALTER TABLE users ADD COLUMN password_hash VARCHAR(128) NULL DEFAULT NULL AFTER nickname');
  } catch (e) {}

  try {
    await dbPool.query(`
      ALTER TABLE items
      MODIFY COLUMN status ENUM(
        'PENDING_DROP',
        'IN_LOCKER_OPEN',
        'RESERVED_FOR_PICKUP',
        'IN_USE',
        'WAITING_RETURN_DROP',
        'COMPLETED',
        'CANCELLED'
      ) NOT NULL DEFAULT 'PENDING_DROP'
    `);
  } catch (e) {}
}

ensureSchemaColumns();

function calculateBetaReputation(r, s) {
  return Number(((r + 1) / (r + s + 2)).toFixed(4));
}

function hashInstitutionalEmail(email) {
  // Kaba kuvvet (brute-force) ve sözlük saldırılarına karşı düz SHA-256 yerine
  // bellek-yoğun (memory-hard) scrypt anahtar türetme fonksiyonu + veritabanından ayrı tutulan gizli sunucu pepper'ı kullanılır.
  const pepper = process.env.EMAIL_HASH_PEPPER || process.env.EMAIL_HASH_SALT || 'estu_proje26_gizli_sunucu_pepperi_2026_v2';
  const normalized = email.trim().toLowerCase();
  return crypto
    .scryptSync(normalized, pepper, 32, { N: 16384, r: 8, p: 1 })
    .toString('hex');
}

function hashUserPassword(password) {
  // Her öğrenci şifresi için rastgele 16 byte tuz (salt) + scrypt ile tek yönlü özet üretilir
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `${salt}:${derived}`;
}

function verifyUserPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derivedBuf = crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 });
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derivedBuf.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, keyBuf);
}

async function getSmtpConfig() {
  if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    return {
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 465),
      user: process.env.SMTP_USER.trim(),
      pass: process.env.SMTP_PASS.replace(/\s+/g, '')
    };
  }
  try {
    const [rows] = await dbPool.query('SELECT smtp_host, smtp_port, smtp_user, smtp_pass FROM smtp_settings WHERE id = 1');
    if (rows.length > 0 && rows[0].smtp_user && rows[0].smtp_pass) {
      return {
        host: rows[0].smtp_host || 'smtp.gmail.com',
        port: Number(rows[0].smtp_port || 465),
        user: rows[0].smtp_user.trim(),
        pass: rows[0].smtp_pass.replace(/\s+/g, '')
      };
    }
  } catch (e) {}
  return null;
}

// Sıfır dış bağımlılıkla saf Node.js TLS (Port 465 SMTPS - Gmail vb.) e-posta gönderici
function sendSmtpEmail({ host, port, user, pass, to, subject, text }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: true });
    let buffer = '';
    let step = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const done = () => {
      if (settled) return;
      settled = true;
      socket.end();
      resolve();
    };

    socket.setTimeout(15000, () => fail(new Error('SMTP sunucusuna bağlanırken zaman aşımı oluştu (15 sn).')));
    socket.on('error', fail);

    const senderDomain = (user.split('@')[1] || 'gmail.com').trim();
    const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
    const messageId = `<${crypto.randomUUID()}@${senderDomain}>`;
    const dateHeader = new Date().toUTCString();
    const safeBody = text
      .replace(/\r?\n/g, '\r\n')
      .replace(/^\./gm, '..');
    const rawMsg = [
      `Date: ${dateHeader}`,
      `Message-ID: ${messageId}`,
      `From: "proje26 Dolapla Paylas" <${user}>`,
      `Reply-To: <${user}>`,
      `To: <${to}>`,
      `Subject: ${encodedSubject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      safeBody,
      '.'
    ].join('\r\n') + '\r\n';

    const commands = [
      { expect: '220', send: () => `EHLO ${senderDomain}\r\n` },
      { expect: '250', send: () => `AUTH LOGIN\r\n` },
      { expect: '334', send: () => `${Buffer.from(user, 'utf8').toString('base64')}\r\n` },
      { expect: '334', send: () => `${Buffer.from(pass, 'utf8').toString('base64')}\r\n` },
      { expect: '235', send: () => `MAIL FROM:<${user}>\r\n` },
      { expect: '250', send: () => `RCPT TO:<${to}>\r\n` },
      { expect: '250', send: () => `DATA\r\n` },
      { expect: '354', send: () => rawMsg },
      { expect: '250', send: () => `QUIT\r\n` }
    ];

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();

      for (const line of lines) {
        if (!line) continue;
        // Çok satırlı SMTP cevaplarında (ör: 250-...) son satırı (250 ...) bekle
        if (/^\d{3}-/.test(line)) continue;
        if (!/^\d{3} /.test(line)) continue;

        const code = line.slice(0, 3);
        const current = commands[step];
        if (!current) {
          done();
          return;
        }
        if (code !== current.expect) {
          if (step === 4) {
            fail(new Error('Gmail/SMTP girişi reddedildi! Lütfen gönderen e-posta adresini ve 16 haneli Google Uygulama Şifresini kontrol edin.'));
          } else {
            fail(new Error(`SMTP sunucusu hata döndürdü (Adım ${step}, Kod ${code}): ${line}`));
          }
          return;
        }
        step++;
        if (step === commands.length) {
          socket.write(current.send());
          done();
          return;
        }
        socket.write(current.send());
      }
    });
  });
}

function isValidEstuEmail(email) {
  if (!email || typeof email !== 'string') return false;
  const clean = email.trim().toLowerCase();
  const parts = clean.split('@');
  if (parts.length !== 2) return false;
  return parts[0].length >= 2 && parts[1] === 'ogr.eskisehir.edu.tr';
}

function generateOTP() {
  return crypto.randomInt(100000, 999999).toString();
}

function formatCountdown(seconds) {
  const s = Math.max(0, seconds);
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function scheduleOtpDeactivation(transactionId, otpCode) {
  if (otpTimers.has(transactionId)) {
    clearTimeout(otpTimers.get(transactionId));
  }

  const timer = setTimeout(async () => {
    try {
      await dbPool.execute(
        'UPDATE transactions SET otp_code = NULL WHERE transaction_id = ? AND otp_code = ?',
        [transactionId, otpCode]
      );
    } catch (err) {
      console.error('[OTP ZAMANLAYICI HATASI]:', err.message);
    } finally {
      otpTimers.delete(transactionId);
    }
  }, OTP_VALIDITY_SECONDS * 1000);

  otpTimers.set(transactionId, timer);
}

// ============================================================================
// 3. YÖNETİCİ (ADMIN) GİRİŞİ VE YETKİ KONTROLÜ
// ============================================================================

function hashAdminPassword(password) {
  return crypto.createHash('sha256').update(String(password)).digest('hex');
}

function requireAdminAuth(req, res, next) {
  const authHeader = req.headers['x-admin-token'] || '';
  if (!authHeader || !adminSessions.has(authHeader)) {
    return res.status(401).json({ error: 'Yönetici oturumu geçersiz veya süresi dolmuş. Lütfen giriş yapınız.' });
  }
  req.adminUser = adminSessions.get(authHeader);
  next();
}

app.post('/api/admin/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Kullanıcı adı ve şifre zorunludur!' });
    }
    const passHash = hashAdminPassword(password);
    const [rows] = await dbPool.execute(
      'SELECT admin_id, username FROM admins WHERE username = ? AND password_hash = ?',
      [username.trim(), passHash]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Hatalı yönetici kullanıcı adı veya şifre!' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    adminSessions.set(token, { username: rows[0].username, loginAt: new Date() });
    res.json({
      message: 'Yönetici girişi başarılı!',
      token,
      username: rows[0].username
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/logout', requireAdminAuth, (req, res) => {
  const token = req.headers['x-admin-token'];
  adminSessions.delete(token);
  res.json({ message: 'Oturum kapatıldı.' });
});

app.post('/api/admin/change-credentials', requireAdminAuth, async (req, res) => {
  try {
    const { new_username, current_password, new_password } = req.body;
    if (!current_password || !new_password || new_password.length < 4) {
      return res.status(400).json({ error: 'Mevcut şifrenizi girmeli ve en az 4 karakterli yeni bir şifre belirlemelisiniz!' });
    }
    const currentHash = hashAdminPassword(current_password);
    const [rows] = await dbPool.execute(
      'SELECT admin_id FROM admins WHERE username = ? AND password_hash = ?',
      [req.adminUser.username, currentHash]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Mevcut şifrenizi hatalı girdiniz!' });
    }
    const targetUsername = (new_username && new_username.trim()) ? new_username.trim() : req.adminUser.username;
    const newHash = hashAdminPassword(new_password);
    await dbPool.execute(
      'UPDATE admins SET username = ?, password_plain = ?, password_hash = ? WHERE admin_id = ?',
      [targetUsername, new_password, newHash, rows[0].admin_id]
    );
    req.adminUser.username = targetUsername;
    res.json({
      message: `Yönetici bilgileriniz güncellendi! (Yeni Kullanıcı Adı: ${targetUsername})`,
      username: targetUsername
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// 4. GÖRSEL WEB KONTROL PANELİ VE GENEL BAKIŞ (DASHBOARD)
// ============================================================================

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

// [GET] /api/admin/smtp -> Kayıtlı SMTP durumunu döner (şifre açık gönderilmez)
app.get('/api/admin/smtp', requireAdminAuth, async (req, res) => {
  const cfg = await getSmtpConfig();
  res.json({
    configured: Boolean(cfg),
    smtp_host: cfg ? cfg.host : 'smtp.gmail.com',
    smtp_port: cfg ? cfg.port : 465,
    smtp_user: cfg ? cfg.user : ''
  });
});

// [POST] /api/admin/smtp -> Gmail/SMTP bilgilerini kaydeder
app.post('/api/admin/smtp', requireAdminAuth, async (req, res) => {
  try {
    const { smtp_host, smtp_port, smtp_user, smtp_pass } = req.body;
    if (!smtp_user || !smtp_user.includes('@')) {
      return res.status(400).json({ error: 'Geçerli bir gönderen e-posta adresi giriniz (Örn: gmail adresiniz).' });
    }
    if (!smtp_pass || smtp_pass.replace(/\s+/g, '').length < 8) {
      return res.status(400).json({ error: 'Geçerli bir SMTP / Google Uygulama Şifresi giriniz.' });
    }
    const cleanHost = (smtp_host && smtp_host.trim()) ? smtp_host.trim() : 'smtp.gmail.com';
    const cleanPort = Number(smtp_port) || 465;
    const cleanUser = smtp_user.trim();
    const cleanPass = smtp_pass.replace(/\s+/g, '');

    await dbPool.execute(
      `INSERT INTO smtp_settings (id, smtp_host, smtp_port, smtp_user, smtp_pass)
       VALUES (1, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE smtp_host = VALUES(smtp_host), smtp_port = VALUES(smtp_port), smtp_user = VALUES(smtp_user), smtp_pass = VALUES(smtp_pass)`,
      [cleanHost, cleanPort, cleanUser, cleanPass]
    );

    res.json({
      message: `Mail sunucusu (SMTP) ayarları kaydedildi (${cleanUser}). Artık öğrenci kayıtlarında gerçek doğrulama e-postası gönderilecektir.`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// [GET] /api/kvkk/text -> Hem Admin Paneli hem React Native Mobil Uygulama için ortak resmi KVKK Aydınlatma Metni
app.get('/api/kvkk/text', (req, res) => {
  res.json({
    version: '2.0',
    updated_at: '2026-12-20',
    title: '6698 Sayılı KVKK Kapsamında Aydınlatma ve Açık Rıza Metni',
    sections: [
      {
        heading: '1. Veri Sorumlusu ve Projenin Amacı',
        body: 'Bu aydınlatma metni, Eskişehir Teknik Üniversitesi (ESTÜ) Elektrik-Elektronik Mühendisliği Bölümü bünyesinde yürütülen "Azalt, Yeniden Kullan, Dolapla Paylaş" bitirme projesi kapsamında, 6698 sayılı Kişisel Verilerin Korunması Kanunu (KVKK) uyarınca kullanıcıları bilgilendirmek amacıyla hazırlanmıştır.'
      },
      {
        heading: '2. Tasarım Gereği Gizlilik, E-Posta Doğrulama ve Kriptografik Koruma (scrypt + Pepper)',
        body: 'Sistemde ad, soyad, T.C. kimlik numarası, telefon numarası ve öğrenci numarası gibi doğrudan kimlik tanımlayıcı veriler TOPLANMAZ. Kayıt sırasında kurumsal mensubiyeti doğrulamak amacıyla girilen @ogr.eskisehir.edu.tr adresine 3 dakika geçerli 6 haneli tek kullanımlık doğrulama kodu gönderilir; açık e-posta adresi yalnızca bu doğrulama süresince geçici bellekte (RAM) tutulur ve doğrulama tamamlandığı anda kalıcı olarak silinir. Veritabanına açık e-posta yazılmaz; mükerrer kaydı önlemek için düz SHA-256 yerine kaba kuvvet (brute-force) ve sözlük saldırılarına karşı dirençli, bellek-yoğun (memory-hard) scrypt anahtar türetme fonksiyonu (N=16384, r=8, p=1) ve veritabanından ayrı tutulan gizli sunucu anahtarı (pepper) ile üretilen tek yönlü özet saklanır.'
      },
      {
        heading: '3. Takma Adlandırılmış Kişisel Veri Niteliği ve İşleme Amaçları',
        body: 'Kurumsal e-posta özetleri ve rastgele atanan tekil sistem numarası (anonim ID) yüksek kriptografik korumaya sahip olsa da, KVKK kapsamında tam anonimleştirme yerine "takma adlandırılmış kişisel veri" (pseudonymized data) olarak değerlendirilmekte ve yalnızca açık rızanızla işlenmektedir. Bu veriler; takma ad (nickname), ilan/talep kayıtları, kota (maksimum 2 açık talep / dönemlik 5 talep hakkı), Beta İtibar puanı (r, s), 5 dakikalık dolap OTP kodu ve 24 saatlik iade takibi amacıyla kullanılır.'
      },
      {
        heading: '4. Yurt Dışına Veri Aktarımı ve Güvenlik Tedbirleri',
        body: 'Takma adlandırılmış işlem kayıtları, Avrupa Birliği veri merkezinde (Oracle Cloud — Torino/İtalya) barındırılan izole Docker konteynerleri içerisinde tutulmakta; doğrulama e-postaları TLS ile, donanım haberleşmesi MQTTS/TLS ile şifrelenmektedir. Veritabanı kimlik bilgileri ve gizli sunucu anahtarı (pepper) uç donanımda (ESP32) veya veritabanı tablolarında tutulmaz. Yurt dışına aktarım süreci KVKK Madde 9 kapsamında açık rıza esasına dayanmaktadır.'
      },
      {
        heading: '5. İlgili Kişinin Hakları ve Açık Rıza',
        body: 'KVKK Madde 11 kapsamında verilerinizin işlenip işlenmediğini öğrenme, silinmesini talep etme ve dilediğiniz an rızanızı geri çekerek hesabınızı kapatma hakkına sahipsiniz. Onay kutucuğunu işaretleyerek yukarıdaki bilgilendirmeyi okuduğunuzu, e-postanızın doğrulama ve scrypt özetleme amacıyla işlenmesine, takma adlandırılmış kayıtlarınızın belirtilen amaçlarla AB bölgesi sunucusunda barındırılmasına açık rıza verdiğinizi beyan edersiniz.'
      }
    ]
  });
});

app.get('/api/health', async (req, res) => {
  try {
    await dbPool.query('SELECT 1');
    res.json({
      status: 'OK',
      project: 'TÜBİTAK 2209-A: Azalt, Yeniden Kullan, Dolapla Paylaş',
      mysql: 'CONNECTED',
      mqtt: mqttClient.connected ? 'CONNECTED' : 'DISCONNECTED',
      serverTime: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({ status: 'ERROR', error: err.message });
  }
});

app.get('/api/overview', requireAdminAuth, async (req, res) => {
  try {
    // 24 saatlik iade süresi doğal olarak dolmuş olanlar varsa otomatik olarak s_fail + 1 uygula
    const [overdueRows] = await dbPool.query(
      `SELECT transaction_id, receiver_anonim_id FROM transactions
       WHERE phase IN ('IN_USE_BY_RECEIVER', 'WAITING_RETURN_DROP')
         AND overdue_penalty_applied = FALSE
         AND return_deadline IS NOT NULL
         AND TIMESTAMPDIFF(SECOND, NOW(), return_deadline) <= 0`
    ).catch(() => [[]]);

    for (const row of overdueRows) {
      if (row.receiver_anonim_id) {
        await dbPool.execute('UPDATE users SET s_fail = s_fail + 1 WHERE anonim_id = ?', [row.receiver_anonim_id]);
        await dbPool.execute('UPDATE transactions SET overdue_penalty_applied = TRUE WHERE transaction_id = ?', [row.transaction_id]);
      }
    }

    const [usersRaw] = await dbPool.query(
      'SELECT anonim_id, LEFT(email_hash, 16) AS email_hash_short, nickname, r_success, s_fail, active_requests_count, semester_quota_limit, semester_used_quota, created_at FROM users ORDER BY created_at ASC'
    );
    const users = usersRaw.map(u => ({
      ...u,
      reputation_R: calculateBetaReputation(u.r_success, u.s_fail)
    }));

    const [lockers] = await dbPool.query(
      `SELECT compartment_id, qr_code_tag, status, door_state, door_opened_at, esp32_online,
              CASE WHEN door_state = 'OPEN' AND door_opened_at IS NOT NULL
                   THEN GREATEST(0, ${DOOR_CLOSE_TIMEOUT_SECONDS} - TIMESTAMPDIFF(SECOND, door_opened_at, NOW()))
                   ELSE NULL END AS door_remaining_seconds
       FROM lockers ORDER BY compartment_id ASC`
    );

    const [items] = await dbPool.query(
      `SELECT i.*, u.nickname AS donor_nickname
       FROM items i JOIN users u ON i.donor_anonim_id = u.anonim_id
       ORDER BY i.item_id DESC`
    );

    const [transactions] = await dbPool.query(
      `SELECT t.*, i.title AS item_title, i.item_condition,
              u1.nickname AS donor_nickname, u2.nickname AS receiver_nickname,
              CASE WHEN t.otp_code IS NOT NULL AND t.otp_expires_at IS NOT NULL
                   THEN GREATEST(0, TIMESTAMPDIFF(SECOND, NOW(), t.otp_expires_at))
                   ELSE 0 END AS otp_remaining_seconds,
              CASE WHEN t.return_deadline IS NOT NULL
                   THEN GREATEST(0, TIMESTAMPDIFF(SECOND, NOW(), t.return_deadline))
                   ELSE NULL END AS return_remaining_seconds
       FROM transactions t
       JOIN items i ON t.item_id = i.item_id
       JOIN users u1 ON t.donor_anonim_id = u1.anonim_id
       LEFT JOIN users u2 ON t.receiver_anonim_id = u2.anonim_id
       ORDER BY t.created_at DESC`
    );

    const smtpCfg = await getSmtpConfig();

    res.json({
      mysql: 'CONNECTED',
      mqtt: mqttClient.connected ? 'CONNECTED' : 'DISCONNECTED',
      smtpConfigured: Boolean(smtpCfg),
      smtpUser: smtpCfg ? smtpCfg.user : '',
      users,
      lockers,
      items,
      transactions,
      mqttLogs
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/test/reset-all', requireAdminAuth, async (req, res) => {
  try {
    for (const t of otpTimers.values()) clearTimeout(t);
    otpTimers.clear();
    for (const t of doorTimers.values()) clearTimeout(t);
    doorTimers.clear();
    mqttLogs.length = 0;

    const conn = await dbPool.getConnection();
    try {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      await conn.query('DROP TABLE IF EXISTS issue_reports, transactions, item_requests, items, users, lockers');
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');

      await conn.query(`
        CREATE TABLE users (
          anonim_id VARCHAR(36) PRIMARY KEY,
          email_hash CHAR(64) NOT NULL UNIQUE,
          nickname VARCHAR(50) NOT NULL,
          password_hash VARCHAR(128) NULL DEFAULT NULL,
          r_success INT NOT NULL DEFAULT 0,
          s_fail INT NOT NULL DEFAULT 0,
          active_requests_count INT NOT NULL DEFAULT 0,
          semester_quota_limit INT NOT NULL DEFAULT 5,
          semester_used_quota INT NOT NULL DEFAULT 0,
          kvkk_consent BOOLEAN NOT NULL DEFAULT TRUE,
          kvkk_consent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          locked_until TIMESTAMP NULL DEFAULT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await conn.query(`
        CREATE TABLE lockers (
          compartment_id INT PRIMARY KEY,
          qr_code_tag VARCHAR(64) NOT NULL UNIQUE,
          status ENUM('AVAILABLE', 'WAITING_DROP', 'OCCUPIED', 'MAINTENANCE') NOT NULL DEFAULT 'AVAILABLE',
          door_state ENUM('CLOSED', 'OPEN') NOT NULL DEFAULT 'CLOSED',
          door_opened_at TIMESTAMP NULL DEFAULT NULL,
          esp32_online BOOLEAN NOT NULL DEFAULT TRUE,
          locked_until TIMESTAMP NULL DEFAULT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `);

      await conn.query(`
        CREATE TABLE items (
          item_id INT AUTO_INCREMENT PRIMARY KEY,
          donor_anonim_id VARCHAR(36) NOT NULL,
          title VARCHAR(120) NOT NULL,
          item_condition ENUM('çok iyi', 'iyi', 'orta', 'meh', 'kötü') NOT NULL,
          compartment_id INT NOT NULL,
          status ENUM('PENDING_DROP', 'IN_LOCKER_OPEN', 'RESERVED_FOR_PICKUP', 'IN_USE', 'WAITING_RETURN_DROP', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'PENDING_DROP',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (donor_anonim_id) REFERENCES users(anonim_id),
          FOREIGN KEY (compartment_id) REFERENCES lockers(compartment_id)
        )
      `);

      await conn.query(`
        CREATE TABLE item_requests (
          request_id INT AUTO_INCREMENT PRIMARY KEY,
          item_id INT NOT NULL,
          requester_anonim_id VARCHAR(36) NOT NULL,
          usage_purpose VARCHAR(255) NOT NULL,
          status ENUM('APPROVED', 'REJECTED', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'APPROVED',
          rejection_reason VARCHAR(255) NULL,
          created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
          FOREIGN KEY (item_id) REFERENCES items(item_id),
          FOREIGN KEY (requester_anonim_id) REFERENCES users(anonim_id)
        )
      `);

      await conn.query(`
        CREATE TABLE transactions (
          transaction_id VARCHAR(36) PRIMARY KEY,
          item_id INT NOT NULL,
          donor_anonim_id VARCHAR(36) NOT NULL,
          receiver_anonim_id VARCHAR(36) NULL,
          compartment_id INT NOT NULL,
          phase ENUM('WAITING_DROP', 'IN_LOCKER_WAITING_REQUEST', 'WAITING_PICKUP', 'IN_USE_BY_RECEIVER', 'WAITING_RETURN_DROP', 'COMPLETED') NOT NULL DEFAULT 'WAITING_DROP',
          otp_code VARCHAR(10) NULL,
          otp_expires_at TIMESTAMP NULL,
          failed_otp_attempts INT NOT NULL DEFAULT 0,
          drop_deadline TIMESTAMP NULL,
          pickup_deadline TIMESTAMP NULL,
          return_deadline TIMESTAMP NULL,
          issue_reported BOOLEAN NOT NULL DEFAULT FALSE,
          overdue_penalty_applied BOOLEAN NOT NULL DEFAULT FALSE,
          unlock_requested_at DATETIME(3) NULL,
          device_ack_at DATETIME(3) NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (item_id) REFERENCES items(item_id),
          FOREIGN KEY (compartment_id) REFERENCES lockers(compartment_id)
        )
      `);

      await conn.query(`
        CREATE TABLE issue_reports (
          report_id INT AUTO_INCREMENT PRIMARY KEY,
          transaction_id VARCHAR(36) NOT NULL UNIQUE,
          reporter_anonim_id VARCHAR(36) NOT NULL,
          issue_type ENUM('MISSING_ITEM', 'WRONG_OR_BROKEN_ITEM', 'LOCKER_PROBLEM') NOT NULL,
          description TEXT,
          admin_approved BOOLEAN NULL DEFAULT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (transaction_id) REFERENCES transactions(transaction_id)
        )
      `);

      await conn.query(`
        INSERT INTO lockers (compartment_id, qr_code_tag, status, door_state, esp32_online) VALUES
        (1, 'ESTU-DOLAP-BOLME-1', 'AVAILABLE', 'CLOSED', TRUE),
        (2, 'ESTU-DOLAP-BOLME-2', 'AVAILABLE', 'CLOSED', TRUE),
        (3, 'ESTU-DOLAP-BOLME-3', 'AVAILABLE', 'CLOSED', TRUE)
      `);
    } finally {
      conn.release();
    }
    res.json({ status: 'OK', message: 'Tüm eski kullanıcılar, ilanlar ve işlemler veritabanından silindi. Dolaplar sıfırlandı.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// 4. KULLANICI KAYIT VE DOĞRULAMA UÇ NOKTALARI
// ============================================================================

app.post('/api/auth/check-email', async (req, res) => {
  try {
    const { email } = req.body;
    if (!isValidEstuEmail(email)) {
      return res.status(400).json({
        valid: false,
        error: 'Geçersiz e-posta! Lütfen "kullaniciadi@ogr.eskisehir.edu.tr" formatında kurumsal öğrenci e-postası giriniz.'
      });
    }
    const emailHash = hashInstitutionalEmail(email);
    const [existing] = await dbPool.execute('SELECT anonim_id FROM users WHERE email_hash = ?', [emailHash]);
    if (existing.length > 0) {
      return res.status(409).json({
        valid: false,
        error: 'Bu kurumsal e-posta adresiyle zaten kayıt olunmuş! Lütfen farklı bir e-posta giriniz.'
      });
    }
    res.json({ valid: true });
  } catch (err) {
    res.status(500).json({ valid: false, error: err.message });
  }
});

// [POST] /api/auth/request-verification -> 1. Adım: Okul e-postasına 6 haneli doğrulama kodu gönderir
app.post('/api/auth/request-verification', async (req, res) => {
  try {
    const { email, nickname, password, password_confirm, kvkk_consent } = req.body;
    if (!isValidEstuEmail(email)) {
      return res.status(400).json({ error: 'Sisteme yalnızca geçerli bir @ogr.eskisehir.edu.tr uzantılı öğrenci e-postası ile kayıt olunabilir!' });
    }
    if (!nickname || nickname.trim().length < 2) {
      return res.status(400).json({ error: 'Lütfen en az 2 karakterli bir kullanıcı adı giriniz.' });
    }
    if (!password || String(password).length < 6) {
      return res.status(400).json({ error: 'Şifre en az 6 karakter olmalıdır.' });
    }
    if (String(password) !== String(password_confirm || '')) {
      return res.status(400).json({ error: 'Girilen şifreler birbiriyle eşleşmiyor!' });
    }
    if (kvkk_consent !== true) {
      return res.status(400).json({ error: 'KVKK aydınlatma metni ve açık rıza onayı zorunludur!' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanNickname = nickname.trim();
    const emailHash = hashInstitutionalEmail(cleanEmail);

    const [existing] = await dbPool.execute('SELECT anonim_id FROM users WHERE email_hash = ?', [emailHash]);
    if (existing.length > 0) {
      return res.status(409).json({ error: 'Bu kurumsal e-posta adresiyle zaten bir hesap oluşturulmuş!' });
    }

    const [existingNick] = await dbPool.execute('SELECT anonim_id FROM users WHERE LOWER(nickname) = LOWER(?)', [cleanNickname]);
    if (existingNick.length > 0) {
      return res.status(409).json({ error: 'Bu kullanıcı adı zaten alınmış! Lütfen farklı bir kullanıcı adı seçiniz.' });
    }

    const smtpCfg = await getSmtpConfig();
    if (!smtpCfg) {
      return res.status(503).json({
        error: 'Mail sunucusu (SMTP) henüz ayarlanmadı! Üst menüdeki "Mail Ayarları" butonundan Gmail adresinizi ve 16 haneli Google Uygulama Şifrenizi kaydedin.'
      });
    }

    const passwordHash = hashUserPassword(password);
    const code = generateOTP();
    const verificationId = crypto.randomUUID();
    const verifyTtlSeconds = 3 * 60; // 3 dakika (180 saniye)
    const expiresAt = Date.now() + verifyTtlSeconds * 1000;

    await sendSmtpEmail({
      host: smtpCfg.host,
      port: smtpCfg.port,
      user: smtpCfg.user,
      pass: smtpCfg.pass,
      to: cleanEmail,
      subject: 'proje26 - Öğrenci E-Posta Doğrulama Kodu',
      text: [
        `Merhaba ${cleanNickname},`,
        '',
        'Dolapla Paylaş sistemine kayıt olabilmek için 6 haneli doğrulama kodunuz:',
        '',
        `    ${code}`,
        '',
        'Bu kod 3 dakika boyunca geçerlidir ve yalnızca tek sefer kullanılabilir.',
        'Eğer bu kayıt talebini siz yapmadıysanız bu e-postayı dikkate almayınız.',
        '',
        'Not: E-posta adresiniz veritabanında açık metin olarak saklanmaz; doğrulama sonrası yalnızca scrypt kriptografik özeti tutulur.'
      ].join('\n')
    });

    // Geçici kayıt yalnızca RAM'de tutulur (açık şifre tutulmaz, sadece scrypt özeti) ve 3 dakika sonra silinir
    pendingRegistrations.set(verificationId, {
      emailHash,
      nickname: cleanNickname,
      passwordHash,
      code,
      expiresAt,
      attempts: 0
    });
    setTimeout(() => { pendingRegistrations.delete(verificationId); }, verifyTtlSeconds * 1000);

    const [localPart, domainPart] = cleanEmail.split('@');
    const masked = `${localPart.slice(0, 2)}***@${domainPart}`;

    res.json({
      message: `6 haneli doğrulama kodu ${masked} adresine gönderildi. Okul e-postanızı (Gelen Kutusu veya Gereksiz/Spam) kontrol edip kodu 3 dakika içinde giriniz.`,
      verification_id: verificationId,
      masked_email: masked,
      expires_in_seconds: verifyTtlSeconds
    });
  } catch (err) {
    res.status(500).json({ error: `Doğrulama e-postası gönderilemedi: ${err.message}` });
  }
});

// [POST] /api/auth/verify-register -> 2. Adım: E-postaya gelen 6 haneli kodu doğrular ve anonim kaydı oluşturur
app.post('/api/auth/verify-register', async (req, res) => {
  try {
    const { verification_id, code } = req.body;
    if (!verification_id || !pendingRegistrations.has(verification_id)) {
      return res.status(410).json({ error: 'Doğrulama oturumu bulunamadı veya 3 dakikalık süresi doldu. Lütfen tekrar kod isteyiniz.' });
    }

    const pending = pendingRegistrations.get(verification_id);
    if (Date.now() > pending.expiresAt) {
      pendingRegistrations.delete(verification_id);
      return res.status(410).json({ error: 'Doğrulama kodunun 3 dakikalık süresi doldu! Lütfen yeni doğrulama kodu isteyiniz.' });
    }

    if (String(pending.code) !== String(code || '').trim()) {
      pending.attempts += 1;
      if (pending.attempts >= 5) {
        pendingRegistrations.delete(verification_id);
        return res.status(429).json({ error: '5 kez hatalı doğrulama kodu girildi! Kod iptal edildi, lütfen yeniden kod isteyiniz.' });
      }
      return res.status(401).json({ error: `Hatalı doğrulama kodu! Kalan deneme hakkınız: ${5 - pending.attempts}/5` });
    }

    // Tekrar mükerrer kontrolü (aynı anda iki istek gelirse)
    const [existing] = await dbPool.execute('SELECT anonim_id FROM users WHERE email_hash = ?', [pending.emailHash]);
    if (existing.length > 0) {
      pendingRegistrations.delete(verification_id);
      return res.status(409).json({ error: 'Bu e-posta adresiyle zaten kayıt tamamlanmış!' });
    }
    const [existingNick] = await dbPool.execute('SELECT anonim_id FROM users WHERE LOWER(nickname) = LOWER(?)', [pending.nickname]);
    if (existingNick.length > 0) {
      pendingRegistrations.delete(verification_id);
      return res.status(409).json({ error: 'Bu kullanıcı adı az önce başka biri tarafından alınmış! Lütfen farklı bir kullanıcı adı ile tekrar deneyiniz.' });
    }

    const anonimId = crypto.randomUUID();
    await dbPool.execute(
      'INSERT INTO users (anonim_id, email_hash, nickname, password_hash, kvkk_consent) VALUES (?, ?, ?, ?, ?)',
      [anonimId, pending.emailHash, pending.nickname, pending.passwordHash, true]
    );

    // RAM'deki geçici kaydı anında sil
    pendingRegistrations.delete(verification_id);

    res.status(201).json({
      message: `${pending.nickname} için kurumsal e-posta doğrulandı ve anonim kayıt tamamlandı.`,
      anonim_id: anonimId,
      nickname: pending.nickname,
      reputation_R: 0.5,
      quota: { max_active_requests: 2, semester_limit: 5, semester_used: 0 }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// [POST] /api/auth/login -> Mobil uygulama için kurumsal e-posta veya kullanıcı adı + şifre ile öğrenci girişi
app.post('/api/auth/login', async (req, res) => {
  try {
    const { identifier, email, nickname, password } = req.body;
    const rawId = (identifier || email || nickname || '').trim();
    if (!rawId || !password) {
      return res.status(400).json({ error: 'Kurumsal e-posta (veya kullanıcı adı) ve şifre zorunludur.' });
    }

    let rows;
    if (rawId.includes('@')) {
      const emailHash = hashInstitutionalEmail(rawId);
      [rows] = await dbPool.execute(
        'SELECT anonim_id, nickname, password_hash, r_success, s_fail, active_requests_count, semester_quota_limit, semester_used_quota FROM users WHERE email_hash = ?',
        [emailHash]
      );
    } else {
      [rows] = await dbPool.execute(
        'SELECT anonim_id, nickname, password_hash, r_success, s_fail, active_requests_count, semester_quota_limit, semester_used_quota FROM users WHERE LOWER(nickname) = LOWER(?)',
        [rawId]
      );
    }

    if (rows.length === 0 || !verifyUserPassword(password, rows[0].password_hash)) {
      return res.status(401).json({ error: 'E-posta/kullanıcı adı veya şifre hatalı!' });
    }

    const u = rows[0];
    res.json({
      message: `Hoş geldiniz, ${u.nickname}.`,
      anonim_id: u.anonim_id,
      nickname: u.nickname,
      reputation_R: calculateBetaReputation(u.r_success, u.s_fail),
      quota: {
        active_requests_count: u.active_requests_count,
        max_active_requests: 2,
        semester_limit: u.semester_quota_limit,
        semester_used: u.semester_used_quota
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Eski doğrudan kayıt ucu artık e-posta doğrulamasına yönlendirir (doğrulamasız kayıt kapalı)
app.post('/api/auth/register', (req, res) => {
  res.status(400).json({
    error: 'Doğrudan kayıt kapatılmıştır. Kayıt için önce /api/auth/request-verification ile okul e-postanıza doğrulama kodu isteyiniz.'
  });
});

// ============================================================================
// 5. İLAN AÇMA, OTP ÜRETME, DOLAP AÇMA/KAPATMA, TALEP VE İADE UÇ NOKTALARI
// ============================================================================

app.post('/api/items', async (req, res) => {
  try {
    const { donor_anonim_id, title, item_condition } = req.body;
    if (!donor_anonim_id) return res.status(400).json({ error: 'Lütfen bağışçı öğrenciyi seçiniz!' });
    if (!title || !title.trim()) return res.status(400).json({ error: 'Malzeme adı boş bırakılamaz!' });
    const normalizedCondition = (item_condition || '').trim().toLowerCase();
    if (!VALID_CONDITIONS.includes(normalizedCondition)) {
      return res.status(400).json({ error: `Geçersiz malzeme durumu! Seçenekler: ${VALID_CONDITIONS.join(' / ')}` });
    }
    const [availableLockers] = await dbPool.query('SELECT * FROM lockers WHERE status = "AVAILABLE" ORDER BY compartment_id ASC LIMIT 1');
    if (availableLockers.length === 0) return res.status(409).json({ error: 'Şu an 3 dolap bölmesi de dolu! Boş dolap bölmesi yok.' });
    const locker = availableLockers[0];

    const [result] = await dbPool.execute(
      'INSERT INTO items (donor_anonim_id, title, item_condition, compartment_id, status) VALUES (?, ?, ?, ?, "PENDING_DROP")',
      [donor_anonim_id, title.trim(), normalizedCondition, locker.compartment_id]
    );
    const itemId = result.insertId;
    const transactionId = crypto.randomUUID();
    await dbPool.execute(
      `INSERT INTO transactions (transaction_id, item_id, donor_anonim_id, compartment_id, phase, otp_code, otp_expires_at, drop_deadline)
       VALUES (?, ?, ?, ?, 'WAITING_DROP', NULL, NULL, DATE_ADD(NOW(), INTERVAL 24 HOUR))`,
      [transactionId, itemId, donor_anonim_id, locker.compartment_id]
    );
    await dbPool.execute('UPDATE lockers SET status = "WAITING_DROP" WHERE compartment_id = ?', [locker.compartment_id]);
    res.status(201).json({
      message: `İlan taslağı oluşturuldu ve Bölme ${locker.compartment_id} ayrıldı. Eşyayı dolaba koyduğunuzda ilan diğer öğrencilere açılacaktır.`,
      item_id: itemId,
      title: title.trim(),
      item_condition: normalizedCondition,
      transaction_id: transactionId,
      assigned_compartment: locker.compartment_id
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// [POST] /api/transactions/:transaction_id/withdraw-request -> Alıcının Talebini Geri Çekmesi
app.post('/api/transactions/:transaction_id/withdraw-request', async (req, res) => {
  try {
    const transactionId = req.params.transaction_id;
    const [rows] = await dbPool.execute(
      'SELECT t.*, l.door_state FROM transactions t JOIN lockers l ON t.compartment_id = l.compartment_id WHERE t.transaction_id = ?',
      [transactionId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'İşlem bulunamadı.' });
    const tx = rows[0];

    if (tx.door_state === 'OPEN') {
      return res.status(400).json({ error: 'Dolap kapağı şu an açıkken talep geri çekilemez! Lütfen önce kapağı kapatınız.' });
    }
    if (tx.phase !== 'WAITING_PICKUP') {
      return res.status(400).json({ error: 'Yalnızca teslim alınmayı bekleyen (WAITING_PICKUP) talepler geri çekilebilir.' });
    }

    if (otpTimers.has(transactionId)) {
      clearTimeout(otpTimers.get(transactionId));
      otpTimers.delete(transactionId);
    }

    if (tx.receiver_anonim_id) {
      await dbPool.execute(
        'UPDATE users SET active_requests_count = GREATEST(0, active_requests_count - 1) WHERE anonim_id = ?',
        [tx.receiver_anonim_id]
      );
    }

    await dbPool.execute(
      'UPDATE item_requests SET status = "REJECTED", rejection_reason = "Kullanıcı kendi talebini geri çekti" WHERE item_id = ? AND status = "APPROVED"',
      [tx.item_id]
    );
    await dbPool.execute('UPDATE items SET status = "IN_LOCKER_OPEN" WHERE item_id = ?', [tx.item_id]);
    await dbPool.execute(
      `UPDATE transactions
       SET receiver_anonim_id = NULL, phase = 'IN_LOCKER_WAITING_REQUEST',
           otp_code = NULL, otp_expires_at = NULL, failed_otp_attempts = 0, pickup_deadline = NULL
       WHERE transaction_id = ?`,
      [transactionId]
    );

    res.json({
      message: 'Talebiniz başarıyla geri çekildi! Açık talep kotanız iade edildi ve malzeme tekrar diğer öğrencilerin ekranına açıldı.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// [POST] /api/transactions/:transaction_id/start-return -> Alıcı Eşyayı 24 Saat İçinde Dolaba Geri Bırakmak (İade Etmek) İçin Boş Bölme ve OTP Talep Eder
app.post('/api/transactions/:transaction_id/start-return', async (req, res) => {
  try {
    const transactionId = req.params.transaction_id;
    const [rows] = await dbPool.execute('SELECT * FROM transactions WHERE transaction_id = ?', [transactionId]);
    if (rows.length === 0) return res.status(404).json({ error: 'İşlem bulunamadı.' });
    const tx = rows[0];

    if (tx.phase !== 'IN_USE_BY_RECEIVER' && tx.phase !== 'WAITING_RETURN_DROP') {
      return res.status(400).json({ error: 'Bu eşya şu an iade aşamasında değil.' });
    }

    let targetCompartmentId = tx.compartment_id;

    // Eğer IN_USE_BY_RECEIVER aşamasındaysa boş bir dolap bölmesi ayır
    if (tx.phase === 'IN_USE_BY_RECEIVER') {
      const [availableLockers] = await dbPool.query('SELECT * FROM lockers WHERE status = "AVAILABLE" ORDER BY compartment_id ASC LIMIT 1');
      if (availableLockers.length === 0) {
        return res.status(409).json({ error: 'Şu anda 3 dolap bölmesi de dolu! Eşyayı iade etmek için boş bölme bulunmuyor.' });
      }
      targetCompartmentId = availableLockers[0].compartment_id;
      await dbPool.execute('UPDATE lockers SET status = "WAITING_DROP" WHERE compartment_id = ?', [targetCompartmentId]);
      await dbPool.execute('UPDATE items SET compartment_id = ?, status = "WAITING_RETURN_DROP" WHERE item_id = ?', [targetCompartmentId, tx.item_id]);
    }

    const otpCode = generateOTP();
    await dbPool.execute(
      `UPDATE transactions
       SET phase = 'WAITING_RETURN_DROP', compartment_id = ?, otp_code = ?,
           otp_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND), failed_otp_attempts = 0
       WHERE transaction_id = ?`,
      [targetCompartmentId, otpCode, OTP_VALIDITY_SECONDS, transactionId]
    );

    scheduleOtpDeactivation(transactionId, otpCode);

    res.json({
      message: `İade işlemi için Bölme #${targetCompartmentId} ayrıldı ve 5 dakikalık iade OTP şifreniz üretildi!`,
      compartment_id: targetCompartmentId,
      otp_info: {
        otp_code: otpCode,
        remaining_seconds: OTP_VALIDITY_SECONDS
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// [POST] /api/transactions/:transaction_id/simulate-return-overdue -> 24 Saat İçinde İade Edilmeme Cezasını (s+1) Test Etme
app.post('/api/transactions/:transaction_id/simulate-return-overdue', async (req, res) => {
  try {
    const transactionId = req.params.transaction_id;
    const [rows] = await dbPool.execute('SELECT * FROM transactions WHERE transaction_id = ?', [transactionId]);
    if (rows.length === 0) return res.status(404).json({ error: 'İşlem bulunamadı.' });
    const tx = rows[0];

    if (tx.overdue_penalty_applied) {
      return res.status(409).json({
        error: 'Bu işlem için 24 saat iade gecikme cezası (s+1) zaten uygulanmış! Aynı gecikme için birden fazla ceza kesilemez.'
      });
    }

    await dbPool.execute(
      'UPDATE transactions SET return_deadline = DATE_SUB(NOW(), INTERVAL 1 MINUTE), overdue_penalty_applied = TRUE WHERE transaction_id = ?',
      [transactionId]
    );

    if (tx.receiver_anonim_id) {
      await dbPool.execute('UPDATE users SET s_fail = s_fail + 1 WHERE anonim_id = ?', [tx.receiver_anonim_id]);
    }

    res.json({
      message: '24 saatlik iade süresi aşıldı! Eşyayı zamanında dolaba geri bırakmayan alıcının başarısız işlem sayısı (s) +1 artırıldı ve Beta İtibar Puanı (R) düşürüldü!'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/transactions/:transaction_id/request-otp', async (req, res) => {
  try {
    const transactionId = req.params.transaction_id;
    const [rows] = await dbPool.execute('SELECT * FROM transactions WHERE transaction_id = ?', [transactionId]);
    if (rows.length === 0) return res.status(404).json({ error: 'İşlem bulunamadı.' });
    const tx = rows[0];
    const otpCode = generateOTP();
    await dbPool.execute(
      'UPDATE transactions SET otp_code = ?, otp_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND), failed_otp_attempts = 0 WHERE transaction_id = ?',
      [otpCode, OTP_VALIDITY_SECONDS, transactionId]
    );
    await dbPool.execute('UPDATE lockers SET locked_until = NULL WHERE compartment_id = ?', [tx.compartment_id]);
    scheduleOtpDeactivation(transactionId, otpCode);
    res.json({
      transaction_id: transactionId,
      compartment_id: tx.compartment_id,
      phase: tx.phase,
      otp_info: {
        otp_code: otpCode,
        status: 'ACTIVE',
        max_attempts: MAX_OTP_ATTEMPTS,
        remaining_seconds: OTP_VALIDITY_SECONDS,
        countdown_clock: formatCountdown(OTP_VALIDITY_SECONDS)
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/transactions/:transaction_id/otp-status', async (req, res) => {
  try {
    const [rows] = await dbPool.execute(
      `SELECT transaction_id, phase, compartment_id, otp_code, otp_expires_at, failed_otp_attempts,
              TIMESTAMPDIFF(SECOND, NOW(), otp_expires_at) AS remaining_seconds
       FROM transactions WHERE transaction_id = ?`,
      [req.params.transaction_id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'İşlem bulunamadı.' });
    const tx = rows[0];
    const rem = tx.remaining_seconds !== null ? Number(tx.remaining_seconds) : 0;
    const isLockedByAttempts = tx.failed_otp_attempts >= MAX_OTP_ATTEMPTS;
    const isExpired = !tx.otp_code || !tx.otp_expires_at || rem <= 0;

    if (isExpired && tx.otp_code) {
      await dbPool.execute('UPDATE transactions SET otp_code = NULL WHERE transaction_id = ?', [tx.transaction_id]);
    }

    let statusLabel = 'ACTIVE';
    let alertText = `OTP aktif. Kalan süre: ${formatCountdown(rem)} | Kalan deneme hakkı: ${MAX_OTP_ATTEMPTS - tx.failed_otp_attempts}/${MAX_OTP_ATTEMPTS}`;
    if (isLockedByAttempts) {
      statusLabel = 'DEACTIVATED_MAX_ATTEMPTS';
      alertText = `${MAX_OTP_ATTEMPTS} kez hatalı şifre girildiği için bu OTP kodu güvenlik amacıyla DEAKTİF edildi! Yeni OTP kodu talep ediniz.`;
    } else if (isExpired) {
      statusLabel = 'DEACTIVATED_EXPIRED';
      alertText = 'Tek kullanımlık şifrenizin (OTP) 5 dakikalık süresi dolduğu için kod sunucu tarafından DEAKTİF edilmiştir!';
    }

    res.json({
      transaction_id: tx.transaction_id,
      phase: tx.phase,
      compartment_id: tx.compartment_id,
      otp_status: statusLabel,
      remaining_attempts: Math.max(0, MAX_OTP_ATTEMPTS - tx.failed_otp_attempts),
      remaining_seconds: isExpired ? 0 : rem,
      countdown: isExpired ? '00:00' : formatCountdown(rem),
      ui_alert: alertText
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/lockers/unlock', async (req, res) => {
  try {
    const { transaction_id, otp_code } = req.body;
    const [txRows] = await dbPool.execute(
      `SELECT t.*, TIMESTAMPDIFF(SECOND, NOW(), t.otp_expires_at) AS remaining_seconds, l.esp32_online
       FROM transactions t JOIN lockers l ON t.compartment_id = l.compartment_id WHERE t.transaction_id = ?`,
      [transaction_id]
    );
    if (txRows.length === 0) return res.status(404).json({ error: 'İşlem bulunamadı.' });
    const tx = txRows[0];

    if (!tx.esp32_online) {
      return res.status(503).json({
        error: 'UYARI: Dolap donanımı (ESP32) şu anda çevrimdışı (ağ bağlantısı kopuk)! Güvenlik protokolü gereği kilit açma isteği engellendi.'
      });
    }

    if (tx.failed_otp_attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({
        otp_status: 'DEACTIVATED_MAX_ATTEMPTS',
        error: `GÜVENLİK ENGELİ: ${MAX_OTP_ATTEMPTS} kez hatalı giriş yapıldığı için mevcut OTP şifreniz İPTAL (DEAKTİF) edilmiştir! Yeni bir OTP şifresi üretmelisiniz.`
      });
    }

    const rem = tx.remaining_seconds !== null ? Number(tx.remaining_seconds) : 0;
    if (!tx.otp_code || !tx.otp_expires_at || rem <= 0) {
      await dbPool.execute('UPDATE transactions SET otp_code = NULL WHERE transaction_id = ?', [transaction_id]);
      return res.status(410).json({
        otp_status: 'DEACTIVATED_EXPIRED',
        error: 'SÜRESİ DOLDU: Tek kullanımlık şifrenizin (OTP) 5 dakikalık geçerlilik süresi dolmuş ve kod sunucu tarafından DEAKTİF edilmiştir! Yeni OTP üretiniz.'
      });
    }

    if (String(tx.otp_code).trim() !== String(otp_code).trim()) {
      const newFailCount = tx.failed_otp_attempts + 1;
      await dbPool.execute('UPDATE transactions SET failed_otp_attempts = ? WHERE transaction_id = ?', [newFailCount, transaction_id]);

      if (newFailCount >= MAX_OTP_ATTEMPTS) {
        if (otpTimers.has(transaction_id)) {
          clearTimeout(otpTimers.get(transaction_id));
          otpTimers.delete(transaction_id);
        }
        await dbPool.execute('UPDATE transactions SET otp_code = NULL WHERE transaction_id = ?', [transaction_id]);
        return res.status(429).json({
          otp_status: 'DEACTIVATED_MAX_ATTEMPTS',
          error: `${MAX_OTP_ATTEMPTS} kez hatalı OTP girildi! Güvenlik protokolü gereği mevcut OTP kodunuz DEAKTİF (iptal) edildi. Devam etmek için yeni OTP talep ediniz.`
        });
      }

      return res.status(401).json({
        remaining_attempts: MAX_OTP_ATTEMPTS - newFailCount,
        error: `Hatalı OTP kodu girdiniz! Kalan deneme hakkınız: ${MAX_OTP_ATTEMPTS - newFailCount}/${MAX_OTP_ATTEMPTS} (OTP kalan süre: ${formatCountdown(rem)})`
      });
    }

    if (otpTimers.has(transaction_id)) {
      clearTimeout(otpTimers.get(transaction_id));
      otpTimers.delete(transaction_id);
    }

    await dbPool.execute('UPDATE transactions SET otp_code = NULL, failed_otp_attempts = 0, unlock_requested_at = NOW(3), device_ack_at = NOW(3) WHERE transaction_id = ?', [transaction_id]);

    const activeUserId = tx.phase === 'WAITING_DROP' ? tx.donor_anonim_id : tx.receiver_anonim_id;
    const mqttTopic = `dolap/${tx.compartment_id}/komut`;
    const payload = { command: 'UNLOCK', compartment_id: tx.compartment_id, transaction_id: tx.transaction_id, pulse_duration_ms: 800 };
    mqttClient.publish(mqttTopic, JSON.stringify(payload), { qos: 1 });
    addMqttLog('SUNUCU -> ESP32', mqttTopic, payload);

    await dbPool.execute('UPDATE lockers SET door_state = "OPEN", door_opened_at = NOW() WHERE compartment_id = ?', [tx.compartment_id]);

    if (doorTimers.has(tx.compartment_id)) clearTimeout(doorTimers.get(tx.compartment_id));
    const doorTimer = setTimeout(async () => {
      if (activeUserId) {
        await dbPool.execute('UPDATE users SET s_fail = s_fail + 1 WHERE anonim_id = ?', [activeUserId]);
      }
    }, DOOR_CLOSE_TIMEOUT_SECONDS * 1000);
    doorTimers.set(tx.compartment_id, doorTimer);

    res.json({
      message: `Bölme ${tx.compartment_id} kilidi AÇILDI! Kapak şu an AÇIK (OPEN). Lütfen işleminizi yapıp 5 dakika (300 saniye) içinde kapağı kapatınız.`,
      mqtt_topic: mqttTopic,
      door_state: 'OPEN',
      used_otp_status: 'DEACTIVATED_AFTER_USE',
      door_close_timeout_seconds: DOOR_CLOSE_TIMEOUT_SECONDS
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/lockers/close-door', async (req, res) => {
  try {
    const { transaction_id } = req.body;
    const [txRows] = await dbPool.execute('SELECT * FROM transactions WHERE transaction_id = ?', [transaction_id]);
    if (txRows.length === 0) return res.status(404).json({ error: 'İşlem bulunamadı.' });
    const tx = txRows[0];

    if (doorTimers.has(tx.compartment_id)) {
      clearTimeout(doorTimers.get(tx.compartment_id));
      doorTimers.delete(tx.compartment_id);
    }

    const closeTopic = `dolap/${tx.compartment_id}/durum`;
    mqttClient.publish(closeTopic, JSON.stringify({ door: 'CLOSED' }), { qos: 1 });
    addMqttLog('ESP32 -> SUNUCU', closeTopic, { door: 'CLOSED' });

    await dbPool.execute('UPDATE lockers SET door_state = "CLOSED", door_opened_at = NULL WHERE compartment_id = ?', [tx.compartment_id]);

    // A) Bağışçı ilk kez eşyayı dolaba bıraktı
    if (tx.phase === 'WAITING_DROP') {
      await dbPool.execute('UPDATE transactions SET phase = "IN_LOCKER_WAITING_REQUEST", otp_code = NULL WHERE transaction_id = ?', [transaction_id]);
      await dbPool.execute('UPDATE lockers SET status = "OCCUPIED" WHERE compartment_id = ?', [tx.compartment_id]);
      await dbPool.execute('UPDATE items SET status = "IN_LOCKER_OPEN" WHERE item_id = ?', [tx.item_id]);
      return res.json({
        message: `Bölme ${tx.compartment_id} kapağı KAPATILDI ve kilitlendi! Eşya dolaba yerleştirildiği için ilanınız şimdi diğer öğrencilerin ekranına düştü!`,
        door_state: 'CLOSED',
        locker_status: 'OCCUPIED',
        item_status: 'IN_LOCKER_OPEN'
      });
    }

    // B) Alıcı eşyayı dolaptan teslim aldı
    if (tx.phase === 'WAITING_PICKUP') {
      const isSelfClaim = tx.donor_anonim_id === tx.receiver_anonim_id;

      // Eşya dolaptan alındığı için o dolap bölmesi artık BOŞ (AVAILABLE)
      await dbPool.execute('UPDATE lockers SET status = "AVAILABLE" WHERE compartment_id = ?', [tx.compartment_id]);

      if (isSelfClaim) {
        // KURAL 1: Bağışçı kendi bağışladığı eşyayı geri aldıysa İTİBAR PUANI VE KOTA DEĞİŞMEZ!
        await dbPool.execute('UPDATE transactions SET phase = "COMPLETED", otp_code = NULL WHERE transaction_id = ?', [transaction_id]);
        await dbPool.execute('UPDATE items SET status = "COMPLETED" WHERE item_id = ?', [tx.item_id]);
        await dbPool.execute('UPDATE item_requests SET status = "COMPLETED" WHERE item_id = ? AND status = "APPROVED"', [tx.item_id]);
        await dbPool.execute(
          'UPDATE users SET active_requests_count = GREATEST(0, active_requests_count - 1) WHERE anonim_id = ?',
          [tx.receiver_anonim_id]
        );
        return res.json({
          message: `Bölme ${tx.compartment_id} kapağı KAPATILDI! Kendi bağışladığınız malzemeyi geri aldığınız için suistimali önlemek adına Beta İtibar Puanınızda (R) ve dönemlik kotanızda herhangi bir değişiklik yapılmadı.`,
          door_state: 'CLOSED',
          locker_status: 'AVAILABLE'
        });
      }

      // Farklı bir öğrenci teslim aldıysa:
      // 1) Bağışçının r puanı +1 ve dönemlik kotası +1 artar, alıcının kullanılan dönem kotası +1 artar
      await dbPool.execute('UPDATE users SET r_success = r_success + 1, semester_quota_limit = semester_quota_limit + 1 WHERE anonim_id = ?', [tx.donor_anonim_id]);
      await dbPool.execute('UPDATE users SET semester_used_quota = semester_used_quota + 1 WHERE anonim_id = ?', [tx.receiver_anonim_id]);

      // 2) Alıcı için 24 saatlik kullanım ve dolaba geri bırakma (iade) süreci başlar!
      await dbPool.execute(
        `UPDATE transactions
         SET phase = 'IN_USE_BY_RECEIVER', otp_code = NULL,
             return_deadline = DATE_ADD(NOW(), INTERVAL 24 HOUR), overdue_penalty_applied = FALSE
         WHERE transaction_id = ?`,
        [transaction_id]
      );
      await dbPool.execute('UPDATE items SET status = "IN_USE" WHERE item_id = ?', [tx.item_id]);

      return res.json({
        message: `Bölme ${tx.compartment_id} kapağı KAPATILDI! Eşya teslim alındı (Bağışçının itibar puanı r+1 ve kotası +1 artırıldı). Alıcının bu malzemeyi 24 saat içinde dolaba geri bırakması (iade etmesi) gerekmektedir!`,
        door_state: 'CLOSED',
        locker_status: 'AVAILABLE'
      });
    }

    // C) Alıcı kullandığı eşyayı 24 saat içinde dolaba GERİ BIRAKTI (İADE ETTİ)
    if (tx.phase === 'WAITING_RETURN_DROP') {
      // Zamanında iade edildiyse (ceza yememişse) alıcının başarılı işlem sayısı (r) +1 artar!
      if (!tx.overdue_penalty_applied) {
        await dbPool.execute(
          'UPDATE users SET r_success = r_success + 1, active_requests_count = GREATEST(0, active_requests_count - 1) WHERE anonim_id = ?',
          [tx.receiver_anonim_id]
        );
      } else {
        await dbPool.execute(
          'UPDATE users SET active_requests_count = GREATEST(0, active_requests_count - 1) WHERE anonim_id = ?',
          [tx.receiver_anonim_id]
        );
      }

      // Dolap tekrar OCCUPIED olur ve eşya diğer öğrencilerin tekrar alıp kullanabilmesi için IN_LOCKER_OPEN durumuna geçer!
      await dbPool.execute('UPDATE lockers SET status = "OCCUPIED" WHERE compartment_id = ?', [tx.compartment_id]);
      await dbPool.execute('UPDATE items SET status = "IN_LOCKER_OPEN" WHERE item_id = ?', [tx.item_id]);
      await dbPool.execute('UPDATE item_requests SET status = "COMPLETED" WHERE item_id = ? AND status = "APPROVED"', [tx.item_id]);
      await dbPool.execute(
        `UPDATE transactions
         SET receiver_anonim_id = NULL, phase = 'IN_LOCKER_WAITING_REQUEST',
             otp_code = NULL, otp_expires_at = NULL, return_deadline = NULL,
             issue_reported = FALSE, overdue_penalty_applied = FALSE
         WHERE transaction_id = ?`,
        [transaction_id]
      );

      return res.json({
        message: `Bölme ${tx.compartment_id} kapağı KAPATILDI! Malzeme başarıyla dolaba İADE EDİLDİ. İade eden öğrencinin Beta İtibar Puanı (r+1) artırıldı ve malzeme diğer öğrencilerin kullanabilmesi için tekrar aktif ilanlara eklendi!`,
        door_state: 'CLOSED',
        locker_status: 'OCCUPIED',
        item_status: 'IN_LOCKER_OPEN'
      });
    }

    res.json({ message: 'Dolap kapağı kapatıldı.', door_state: 'CLOSED' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/items/available', async (req, res) => {
  try {
    const [items] = await dbPool.query(
      `SELECT i.item_id, i.title, i.item_condition, i.compartment_id, i.status, u.nickname AS donor_nickname, i.created_at
       FROM items i JOIN users u ON i.donor_anonim_id = u.anonim_id WHERE i.status = 'IN_LOCKER_OPEN' ORDER BY i.item_id ASC`
    );
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/items/:item_id/request', async (req, res) => {
  try {
    const itemId = parseInt(req.params.item_id, 10);
    const { requester_anonim_id, usage_purpose } = req.body;
    const [users] = await dbPool.execute('SELECT * FROM users WHERE anonim_id = ?', [requester_anonim_id]);
    if (users.length === 0) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
    const user = users[0];

    const [items] = await dbPool.execute('SELECT * FROM items WHERE item_id = ?', [itemId]);
    if (items.length === 0) return res.status(404).json({ error: 'İlan bulunamadı.' });
    const item = items[0];

    if (item.status !== 'IN_LOCKER_OPEN') {
      return res.status(400).json({ approved: false, rejection_reason: 'Bu malzeme henüz dolaba konulmamış veya başka bir öğrenciye tahsis edilmiş.' });
    }

    const isSelfClaim = item.donor_anonim_id === requester_anonim_id;
    const repR = calculateBetaReputation(user.r_success, user.s_fail);
    const evaluationDetails = {
      reputation_R: repR,
      min_required_R: MIN_REPUTATION_SCORE,
      active_requests: user.active_requests_count,
      max_active_requests: 2,
      semester_used: user.semester_used_quota,
      semester_limit: user.semester_quota_limit
    };

    if (!isSelfClaim) {
      if (repR < MIN_REPUTATION_SCORE) {
        const reason = `İtibar puanı yetersiz! (Mevcut R=${repR}, asgari gerekli: ${MIN_REPUTATION_SCORE})`;
        return res.status(403).json({ approved: false, rejection_reason: reason, evaluation: evaluationDetails });
      }
      if (user.active_requests_count >= 2) {
        const reason = `Hali hazırda çok fazla açık talebiniz/kullanımda malzemeniz bulunuyor! (Açık talep: ${user.active_requests_count}/2)`;
        return res.status(403).json({ approved: false, rejection_reason: reason, evaluation: evaluationDetails });
      }
      if (user.semester_used_quota >= user.semester_quota_limit) {
        const reason = `Dönemlik malzeme talep hakkınız dolmuştur! (Kullanılan: ${user.semester_used_quota}/${user.semester_quota_limit})`;
        return res.status(403).json({ approved: false, rejection_reason: reason, evaluation: evaluationDetails });
      }
    }

    await dbPool.execute('INSERT INTO item_requests (item_id, requester_anonim_id, usage_purpose, status) VALUES (?, ?, ?, "APPROVED")', [itemId, requester_anonim_id, usage_purpose || 'Lab']);
    await dbPool.execute('UPDATE users SET active_requests_count = active_requests_count + 1 WHERE anonim_id = ?', [requester_anonim_id]);
    await dbPool.execute('UPDATE items SET status = "RESERVED_FOR_PICKUP" WHERE item_id = ?', [itemId]);
    const [txRows] = await dbPool.execute('SELECT * FROM transactions WHERE item_id = ?', [itemId]);
    const tx = txRows[0];
    await dbPool.execute('UPDATE transactions SET receiver_anonim_id = ?, phase = "WAITING_PICKUP", otp_code = NULL, otp_expires_at = NULL WHERE transaction_id = ?', [requester_anonim_id, tx.transaction_id]);

    res.status(200).json({
      approved: true,
      message: isSelfClaim
        ? `Kendi bağışladığınız malzeme için geri alma talebiniz onaylandı! (Not: Kendi malzemenizi aldığınızda itibar puanınız değişmez). Bölme ${item.compartment_id} yanına gidip OTP kodunuzu talep ediniz.`
        : `TALEBİNİZ ONAYLANDI! Eşyayı Bölme ${item.compartment_id} içinden teslim alabilirsiniz. Teslim aldıktan sonra 24 saat içinde dolaba geri bırakmanız (iade etmeniz) gerekmektedir.`,
      transaction_id: tx.transaction_id,
      compartment_id: item.compartment_id,
      evaluation: evaluationDetails
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/lockers/:compartment_id/toggle-esp32', async (req, res) => {
  try {
    const compId = parseInt(req.params.compartment_id, 10);
    await dbPool.execute('UPDATE lockers SET esp32_online = NOT esp32_online WHERE compartment_id = ?', [compId]);
    const [rows] = await dbPool.execute('SELECT esp32_online FROM lockers WHERE compartment_id = ?', [compId]);
    res.json({
      compartment_id: compId,
      esp32_online: Boolean(rows[0]?.esp32_online),
      message: rows[0]?.esp32_online
        ? `Bölme ${compId} ESP32 bağlantısı tekrar ÇEVRİMİÇİ (ONLINE) oldu.`
        : `Bölme ${compId} ESP32 bağlantısı KOPTU (OFFLINE)! Bu bölme için kilit açma istekleri güvenlik amacıyla engellenecek.`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// [POST] /api/issues/report -> Tek Seferlik "Eksik/Farklı Ürün Çıktı" Sorun Bildirimi
app.post('/api/issues/report', async (req, res) => {
  try {
    const { transaction_id } = req.body;
    const [txRows] = await dbPool.execute('SELECT * FROM transactions WHERE transaction_id = ?', [transaction_id]);
    if (txRows.length === 0) return res.status(404).json({ error: 'İşlem bulunamadı.' });
    const tx = txRows[0];

    if (tx.issue_reported) {
      return res.status(409).json({
        error: 'Bu işlem için daha önce "Eksik/Farklı Ürün Çıktı" bildirimi zaten yapılmış! Aynı işlem için birden fazla kez sorun bildirilemez.'
      });
    }

    await dbPool.execute('UPDATE transactions SET issue_reported = TRUE WHERE transaction_id = ?', [transaction_id]);
    await dbPool.execute(
      'INSERT IGNORE INTO issue_reports (transaction_id, reporter_anonim_id, issue_type, description, admin_approved) VALUES (?, ?, "WRONG_OR_BROKEN_ITEM", "Eksik/Farklı ürün çıktı", TRUE)',
      [transaction_id, tx.receiver_anonim_id || tx.donor_anonim_id]
    );
    await dbPool.execute('UPDATE users SET s_fail = s_fail + 1 WHERE anonim_id = ?', [tx.donor_anonim_id]);

    res.status(201).json({
      message: 'Sorun bildirimi ("Eksik/Farklı Ürün Çıktı") kaydedildi ve bağışçının başarısız işlem sayısı (s) +1 artırılarak Beta İtibar Puanı düşürüldü! (Bu buton bu işlem için kilitlendi).'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[API] TÜBİTAK 2209-A Akıllı Dolap Sunucusu port ${PORT} üzerinde çalışıyor!`);
});

// ============================================================================
// 7. ORACLE CLOUD IDLE (BOŞTA KALMA) ÖNLEYİCİ OTOMATİK KEEP-ALIVE GÖREVİ
// Senin bilgisayarın kapalı olsa bile sunucu kendi içinde düzenli olarak
// ufak bir SQL yazma/silme, MQTT ping ve SHA-256 işlemi yapıp temizler.
// ============================================================================
async function runKeepAliveTask() {
  try {
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS server_keepalive (
        id INT AUTO_INCREMENT PRIMARY KEY,
        ping_hash CHAR(64),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Kısa bir CPU + Disk + Veritabanı aktivitesi üret ve hemen temizle
    let dummyHash = 'oracle_keep_alive';
    for (let i = 0; i < 50000; i++) {
      dummyHash = crypto.createHash('sha256').update(dummyHash + i).digest('hex');
    }
    await dbPool.execute('INSERT INTO server_keepalive (ping_hash) VALUES (?)', [dummyHash]);
    await dbPool.query('DELETE FROM server_keepalive');
    mqttClient.publish('dolap/keepalive', JSON.stringify({ status: 'ALIVE', ts: Date.now() }));
    console.log(`[KEEP-ALIVE] Sunucu aktif tutma görevi çalıştı ve geçici veriler temizlendi (${new Date().toISOString()})`);
  } catch (err) {
    console.error('[KEEP-ALIVE HATA]:', err.message);
  }
}

// Sunucu açıldığında bir kez ve sonrasında her 6 saatte bir otomatik çalışır
setTimeout(runKeepAliveTask, 10 * 1000);
setInterval(runKeepAliveTask, 6 * 60 * 60 * 1000);

