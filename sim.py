#!/usr/bin/env python3
import sys
import time
import json
import tty
import termios
import select
import subprocess
import urllib.request
import urllib.error

API_BASE = "http://localhost:3000/api"
VALID_CONDITIONS = ["çok iyi", "iyi", "orta", "meh", "kötü"]


def api_call(method, path, data=None):
    url = f"{API_BASE}{path}"
    headers = {"Content-Type": "application/json"}
    body = json.dumps(data).encode("utf-8") if data is not None else None
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            err_json = json.loads(e.read().decode("utf-8"))
        except Exception:
            err_json = {"error": str(e)}
        return e.code, err_json


def show_mysql_table(title, sql_query):
    print(f"\n📊 \033[1;35m[MySQL VERİTABANI TABLOSU: {title}]\033[0m")
    cmd = [
        "docker", "exec", "-i", "dolap_mysql",
        "mysql", "--default-character-set=utf8mb4", "-udolap_user", "-pdolap_sifre_2026", "dolap_db",
        "-t", "-e", sql_query
    ]
    subprocess.run(cmd, stderr=subprocess.DEVNULL)


def wait_for_server():
    sys.stdout.write("🔄 Sunucu (Node.js API ve MySQL) bağlantısı kontrol ediliyor...")
    sys.stdout.flush()
    for _ in range(45):
        try:
            status, data = api_call("GET", "/health")
            if status == 200 and data.get("status") == "OK":
                print(" HAZIR! ✅")
                return True
        except Exception:
            pass
        time.sleep(1)
        sys.stdout.write(".")
        sys.stdout.flush()
    print("\n❌ Sunucuya ulaşılamadı!")
    return False


def format_mmss(seconds):
    s = max(0, int(seconds))
    return f"{s // 60:02d}:{s % 60:02d}"


def register_student_interactively(student_number, role_desc):
    """
    E-posta, Takma Ad ve KVKK adımlarının her birini kendi satırında ayrı ayrı doğrular!
    Böylece KVKK satırında yanlış bir harfe basıldığında e-postayı baştan sormaz veya e-posta hatası vermez.
    """
    print("\n" + "=" * 74)
    print(f" 👤 {student_number}. KULLANICI KAYIT EKRANI ({role_desc})")
    print("=" * 74)

    # 1. ADIM: E-posta doğrulaması (Sadece e-posta geçerli olana kadar sorar)
    while True:
        email = input(f"📧 {student_number}. Öğrencinin Kurumsal E-Postası (@ogr.eskisehir.edu.tr): ").strip()
        st, check_res = api_call("POST", "/auth/check-email", {"email": email})
        if st == 200 and check_res.get("valid"):
            break
        print(f"   ❌ \033[1;31mE-Posta Hatası:\033[0m {check_res.get('error')}\n")

    # 2. ADIM: Takma Ad (Nickname) doğrulaması
    while True:
        nickname = input(f"🏷️  {student_number}. Öğrencinin Takma Adı (Nickname): ").strip()
        if len(nickname) >= 2:
            break
        print("   ❌ \033[1;31mTakma Ad Hatası:\033[0m Takma ad en az 2 karakter olmalıdır.\n")

    # 3. ADIM: KVKK Onayı (Sadece E veya H kabul eder, yanlış harfe basılırsa sadece bu satırı tekrar sorar!)
    while True:
        kvkk_in = input("📜 KVKK Aydınlatma Metnini okudum, açık rıza veriyorum (E/H): ").strip().lower()
        if kvkk_in in ("e", "evet"):
            kvkk_consent = True
            break
        elif kvkk_in in ("h", "hayır", "hayir"):
            print("   ❌ \033[1;31mKVKK Uyarısı:\033[0m KVKK açık rıza onayı olmadan sisteme kayıt yapılamaz! Kayıt olmak için 'E' vermelisiniz.\n")
        else:
            print(f"   ⚠️  \033[1;33mGeçersiz Tuşlama ('{kvkk_in}'):\033[0m Lütfen yalnızca onaylamak için 'E' veya reddetmek için 'H' harfini giriniz.\n")

    status, res = api_call(
        "POST",
        "/auth/register",
        {"email": email, "nickname": nickname, "kvkk_consent": kvkk_consent}
    )

    if status == 201:
        print(f"\n✅ \033[1;32mKAYIT BAŞARILI!\033[0m")
        print(f"   -> Atanan Anonim ID (UUID) : \033[1;36m{res['anonim_id']}\033[0m")
        print(f"   -> E-Posta SHA-256 Özeti   : {res['email_hash_preview']} (Açık e-posta kaydedilmedi!)")
        print(f"   -> Takma Ad (Nickname)     : \033[1;33m{res['nickname']}\033[0m")
        print(f"   -> Başlangıç Beta İtibar R : {res['reputation_R']} (r=0, s=0)")
        print(f"   -> Dönemlik Talep Kotası   : {res['quota']['semester_limit']} (Aynı anda maks {res['quota']['max_active_requests']} açık talep)")
        return res
    else:
        print(f"\n❌ \033[1;31mKAYIT HATASI:\033[0m {res.get('error')}")
        return register_student_interactively(student_number, role_desc)


def live_otp_countdown_input(tx_id, active_otp, initial_remaining_sec, role_label, compartment_id, is_deactivated_by_attempts=False):
    fd = sys.stdin.fileno()
    old_settings = termios.tcgetattr(fd)
    typed_chars = []
    expired_notified = False
    deadline = time.time() + initial_remaining_sec

    print(f"\n📱 \033[1;34m[{role_label} - MOBİL UYGULAMA OTP EKRANI]\033[0m")
    print(f"   📍 Hedef Dolap Bölmesi   : \033[1;36mBölme {compartment_id}\033[0m")
    if not is_deactivated_by_attempts:
        print(f"   🔑 Tek Kullanımlık Şifre : \033[1;33m{active_otp}\033[0m (Geçerlilik: 05:00 / Toplam 5 Deneme Hakkı)")
        print("   💡 Şifreyi aşağıya yazıp Enter'a basarak dolap kilidini açabilirsiniz.\n")
    else:
        print(f"   🔒 Mevcut OTP ({active_otp}) 5 hatalı deneme nedeniyle İPTAL (DEAKTİF) edilmiştir!")
        print("   👉 Yeni bir 5 dakikalık OTP şifresi üretmek için \033[1;32mY\033[0m yazıp Enter'a basın.\n")

    try:
        tty.setcbreak(fd)
        while True:
            remaining = 0 if is_deactivated_by_attempts else max(0, int(round(deadline - time.time())))

            if remaining == 0 and not expired_notified and not is_deactivated_by_attempts:
                expired_notified = True
                _, st = api_call("GET", f"/transactions/{tx_id}/otp-status")
                sys.stdout.write("\r\033[K")
                print(f"\n🚨 \033[1;31m[00:00 - SÜRE DOLDU!] {st.get('ui_alert')}\033[0m")
                print(f"   👉 Eski şifreyi ({active_otp}) yazıp sunucunun reddettiğini deneyebilir")
                print("   👉 Veya yeni bir 5 dakikalık OTP şifresi üretmek için \033[1;32mY\033[0m yazıp Enter'a basabilirsiniz!\n")

            current_input = "".join(typed_chars)
            if remaining > 0 and not is_deactivated_by_attempts:
                color = "\033[1;32m" if remaining > 30 else "\033[1;31m"
                prompt = (
                    f"\r\033[K⏳ OTP Geri Sayım: {color}[{format_mmss(remaining)}]\033[0m "
                    f"| Şifre: \033[1;33m{active_otp}\033[0m "
                    f"| 👉 Dolabı Açmak İçin Şifreyi Girin: \033[1;36m{current_input}\033[0m"
                )
            else:
                reason_tag = "5 HATALI GİRİŞ - İPTAL" if is_deactivated_by_attempts else "00:00 - DEAKTİF"
                prompt = (
                    f"\r\033[K❌ OTP Durumu: \033[1;31m[{reason_tag}]\033[0m "
                    f"| Eski Şifre: {active_otp} "
                    f"| 👉 Yeni OTP Üretmek İçin 'Y' Yazıp Enter'a Basın: \033[1;36m{current_input}\033[0m"
                )

            sys.stdout.write(prompt)
            sys.stdout.flush()

            rlist, _, _ = select.select([sys.stdin], [], [], 0.25)
            if rlist:
                ch = sys.stdin.read(1)
                if ch in ("\n", "\r"):
                    sys.stdout.write("\n")
                    sys.stdout.flush()
                    return current_input.strip()
                elif ch in ("\x7f", "\x08"):
                    if typed_chars:
                        typed_chars.pop()
                elif ch == "\x03":
                    raise KeyboardInterrupt
                elif ch.isprintable():
                    typed_chars.append(ch)
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old_settings)


def live_door_open_countdown(compartment_id, action_description):
    fd = sys.stdin.fileno()
    old_settings = termios.tcgetattr(fd)
    start_time = time.time()
    deadline = start_time + 300  # 5 Dakika (300 saniye)
    warned_300s = False

    print(f"\n🔓 \033[1;32m[DOLAP BÖLME {compartment_id} KAPAĞI AÇILDI! (door_state = OPEN)]\033[0m")
    print(f"   📦 {action_description}")
    print("   ⚠️  Kural: Dolap kapağı 5 dakika (05:00) içinde kapatılmazsa kapı sensörü bunu algılar ve 's' (başarısız işlem) cezası yazar!\n")

    try:
        tty.setcbreak(fd)
        while True:
            rem = max(0, int(round(deadline - time.time())))
            elapsed = int(round(time.time() - start_time))

            if rem == 0 and not warned_300s:
                warned_300s = True
                sys.stdout.write("\r\033[K")
                print("\n🚨 \033[1;31m[05:00 SÜRE DOLDU!] Kapak 5 dakika boyunca açık bırakıldığı için sunucu kullanıcıya uyarı gönderdi ve başarısız işlem (s+1) kaydetti!\033[0m\n")

            color = "\033[1;32m" if rem > 30 else "\033[1;31m"
            line = (
                f"\r\033[K🚪 Kapak Kapatma Süresi: {color}[Kalan: {format_mmss(rem)}]\033[0m "
                f"| 👉 İşlemi Tamamlayıp Dolap Kapağını Kapatmak İçin \033[1;33m[ENTER]\033[0m Tuşuna Basın..."
            )
            sys.stdout.write(line)
            sys.stdout.flush()

            rlist, _, _ = select.select([sys.stdin], [], [], 0.25)
            if rlist:
                ch = sys.stdin.read(1)
                if ch in ("\n", "\r"):
                    sys.stdout.write("\n")
                    sys.stdout.flush()
                    return elapsed
                elif ch == "\x03":
                    raise KeyboardInterrupt
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old_settings)


def perform_locker_step(tx_id, compartment_id, role_label, button_prompt_text, door_action_text):
    input(f"\n📍 [{role_label}] {button_prompt_text} \033[1;33m[ENTER]\033[0m tuşuna basın...")

    status, otp_res = api_call("POST", f"/transactions/{tx_id}/request-otp")
    if status != 200:
        print(f"❌ OTP Üretme Hatası: {otp_res.get('error')}")
        return None

    current_otp = otp_res["otp_info"]["otp_code"]
    current_duration = otp_res["otp_info"]["remaining_seconds"]
    deactivated_by_attempts = False

    while True:
        entered_otp = live_otp_countdown_input(
            tx_id, current_otp, current_duration, role_label, compartment_id, deactivated_by_attempts
        )

        if not entered_otp:
            _, st_info = api_call("GET", f"/transactions/{tx_id}/otp-status")
            current_duration = st_info.get("remaining_seconds", 0)
            continue

        if entered_otp.lower() == "y":
            st, regen_res = api_call("POST", f"/transactions/{tx_id}/request-otp")
            if st == 200:
                current_otp = regen_res["otp_info"]["otp_code"]
                current_duration = regen_res["otp_info"]["remaining_seconds"]
                deactivated_by_attempts = False
                print(f"\n✅ \033[1;32mYeni 5 Dakikalık OTP Şifresi Üretildi: {current_otp} (5 Deneme Hakkınız Sıfırlandı!)\033[0m")
            else:
                print(f"❌ Hata: {regen_res.get('error')}")
            continue

        st, unlock_res = api_call(
            "POST",
            "/lockers/unlock",
            {"transaction_id": tx_id, "otp_code": entered_otp}
        )

        if st == 200:
            print(f"\n✅ \033[1;32mŞİFRE DOĞRULANDI VE DOLAP KAPAĞI AÇILDI!\033[0m")
            print(f"   📡 Sunucu -> MQTT ({unlock_res.get('mqtt_topic')}) üzerinden ESP32'ye UNLOCK sinyali gönderdi.")
            print(f"   🔒 Kullanılan OTP ({current_otp}) durumu: {unlock_res.get('used_otp_status')}")
            break
        else:
            print(f"\n❌ \033[1;31mSUNUCU KİLİDİ AÇMADI (HTTP {st}):\033[0m {unlock_res.get('error')}")
            if unlock_res.get("otp_status") == "DEACTIVATED_MAX_ATTEMPTS":
                deactivated_by_attempts = True
                current_duration = 0
            else:
                _, st_info = api_call("GET", f"/transactions/{tx_id}/otp-status")
                current_duration = st_info.get("remaining_seconds", 0)

    show_mysql_table("DOLAP DURUMU (KAPAK ŞU AN AÇIK - OPEN)", "SELECT compartment_id, status, door_state, door_opened_at FROM lockers;")

    elapsed_open_sec = live_door_open_countdown(compartment_id, door_action_text)

    _, close_res = api_call(
        "POST",
        "/lockers/close-door",
        {"transaction_id": tx_id, "open_duration_seconds": elapsed_open_sec}
    )

    print(f"\n🔒 \033[1;32mDOLAP KAPAĞI KAPANDI (door_state = CLOSED)!\033[0m")
    print(f"   ℹ️  {close_res.get('message')}")
    return close_res


def main():
    print("==========================================================================")
    print("   TÜBİTAK 2209-A: UÇTAN UCA ETKİLEŞİMLİ AKILLI DOLAP SİMÜLATÖRÜ")
    print("==========================================================================")

    if not wait_for_server():
        return

    # ADIM 0: Eski tüm kullanıcıları ve verileri sil
    print("\n🧹 [ADIM 0] Önceki testlerde oluşturulan tüm kullanıcılar, ilanlar ve işlemler siliniyor...")
    _, reset_res = api_call("POST", "/test/reset-all")
    print(f"   ✅ {reset_res.get('message')}")
    show_mysql_table("SIFIRLANMIŞ KULLANICILAR TABLOSU (BOŞ)", "SELECT anonim_id, nickname, r_success, s_fail FROM users;")

    # ADIM 1: İki Öğrenciyi Klavyeden Bilgilerini Girerek Oluştur
    user1 = register_student_interactively(1, "Malzeme Bağışlayacak Öğrenci / Bağışçı")
    user2 = register_student_interactively(2, "Malzeme Talep Edecek Öğrenci / Alıcı")

    show_mysql_table(
        "YENİ OLUŞTURULAN ANONİM KULLANICILAR (users)",
        "SELECT LEFT(anonim_id, 13) AS anonim_id, LEFT(email_hash, 16) AS eposta_sha256, nickname, r_success, s_fail, semester_quota_limit AS kota FROM users;"
    )

    # ADIM 2: 1. Öğrenci İlan Formunu Doldurur (Malzeme Durumu Zorunlu 5 Seçenek!)
    print("\n" + "=" * 74)
    print(f" 📦 ADIM 2: {user1['nickname']} ADINA MALZEME BAĞIŞ İLANI OLUŞTURMA")
    print("=" * 74)

    while True:
        title = input("🔧 Bağışlanacak Malzemenin Adı (Örn: UNI-T Multimetre, Arduino Seti): ").strip()
        if title:
            break
        print("❌ Malzeme adı boş olamaz! Lütfen tekrar girin.")

    while True:
        print("\n📋 Malzeme Fiziksel Durum Seçenekleri: [ çok iyi / iyi / orta / meh / kötü ]")
        cond = input("👉 Malzemenin Durumunu Seçin (Yukarıdaki 5 seçenekten birini yazın): ").strip().lower()
        if cond in VALID_CONDITIONS:
            break
        print(f"❌ Geçersiz seçim ('{cond}')! Yalnızca şu 5 seçenekten birini girebilirsiniz: çok iyi / iyi / orta / meh / kötü")

    st, item_res = api_call(
        "POST",
        "/items",
        {"donor_anonim_id": user1["anonim_id"], "title": title, "item_condition": cond}
    )
    if st != 201:
        print(f"❌ İlan Hatası: {item_res.get('error')}")
        return

    item_id = item_res["item_id"]
    tx_id = item_res["transaction_id"]
    comp_id = item_res["assigned_compartment"]

    print(f"\n✅ \033[1;32mİLAN KAYDI OLUŞTURULDU!\033[0m")
    print(f"   -> Malzeme: {item_res['title']} (Durumu: \033[1;33m{item_res['item_condition']}\033[0m)")
    print(f"   -> Ayrılan Dolap Gözü: \033[1;36mBölme {comp_id}\033[0m")
    print("   -> ⏳ Not: Eşya henüz dolaba konulmadığı için ilan diğer öğrencilerin ekranına DÜŞMEDİ.")

    show_mysql_table("HENÜZ DOLABA KONULMAMIŞ İLAN DURUMU (items -> status = PENDING_DROP)", "SELECT item_id, title, item_condition, compartment_id, status FROM items;")

    # ADIM 3: Bağışçı Gidip Eşyayı Dolaba Koyar -> Kapak Kapanınca İlan Diğer Kullanıcılara Açılır!
    print("\n" + "=" * 74)
    print(f" 🔓 ADIM 3: BAĞIŞÇI ({user1['nickname']}) EŞYAYI DOLABA YERLEŞTİRİYOR")
    print("=" * 74)

    perform_locker_step(
        tx_id,
        comp_id,
        f"BAĞIŞÇI: {user1['nickname']}",
        f"Bölme {comp_id} yanına gittiğinizde dolap açma kodunu (OTP) ekranda görüntülemek için",
        f"{user1['nickname']} malzemeyi ({title} - {cond}) Bölme {comp_id} içine koyuyor..."
    )

    print("\n📢 \033[1;32m[SİSTEM BİLDİRİMİ]: Eşya dolaba kilitlendiği için ilan artık diğer tüm öğrencilerin ekranına düştü!\033[0m")
    show_mysql_table(
        "DİĞER ÖĞRENCİLERİN EKRANINA DÜŞEN AKTİF İLANLAR (items -> status = IN_LOCKER_OPEN)",
        "SELECT item_id, title, item_condition AS durum, compartment_id AS bolme, status AS ilan_durumu FROM items;"
    )

    # ADIM 4: 2. Öğrenci (Alıcı) Ekranında İlanı Görür, Talep Eder -> Sunucu Onay/Red Kontrolü Yapar
    print("\n" + "=" * 74)
    print(f" 🙋 ADIM 4: ALICI ({user2['nickname']}) İLANI GÖRÜNTÜLÜYOR VE TALEP EDİYOR")
    print("=" * 74)

    _, open_items = api_call("GET", "/items/available")
    print("📱 Alıcının Ekranındaki Dolapta Hazır Malzemeler:")
    for it in open_items:
        print(f"   -> [İlan No: {it['item_id']}] {it['title']} | Durumu: {it['item_condition']} | Bağışçı: {it['donor_nickname']} | Dolap: Bölme {it['compartment_id']}")

    req_id_in = input(f"\n🔢 Talep etmek istediğiniz İlan Numarası (item_id) [{item_id}]: ").strip()
    selected_item_id = int(req_id_in) if req_id_in.isdigit() else item_id
    purpose = input("🎯 Malzemeyi Kullanım Amacınız (Örn: Bitirme projesi devre ölçümleri): ").strip()

    st, req_res = api_call(
        "POST",
        f"/items/{selected_item_id}/request",
        {"requester_anonim_id": user2["anonim_id"], "usage_purpose": purpose}
    )

    ev = req_res.get("evaluation", {})
    print("\n🔍 \033[1;36m[SUNUCU ALGORİTMİK TALEP DEĞERLENDİRME RAPORU]\033[0m")
    print(f"   1. Beta İtibar Puanı Kontrolü      : R = {ev.get('reputation_R')} (Asgari Gerekli: {ev.get('min_required_R')})")
    print(f"   2. Hali Hazırda Açık Talep Sınırı  : {ev.get('active_requests')}/{ev.get('max_active_requests')} Açık Talep")
    print(f"   3. Dönemlik Malzeme Alma Kotası    : {ev.get('semester_used')}/{ev.get('semester_limit')} Kullanılan Hak")

    if not req_res.get("approved"):
        print(f"\n❌ \033[1;31mTALEP ONAYLANMADI (REDDEDİLDİ)!\033[0m")
        print(f"   Sebep: {req_res.get('rejection_reason')}")
        return

    print(f"\n✅ \033[1;32mTALEP ONAYLANDI!\033[0m")
    print(f"   {req_res.get('message')}")

    show_mysql_table("ONAYLANAN MALZEME TALEPLERİ (item_requests)", "SELECT request_id, item_id, usage_purpose, status, rejection_reason FROM item_requests;")

    # ADIM 5: Alıcı Dolabın Yanına Gittiğinde OTP Kodunu Talep Eder, Dolabı Açar, Eşyayı Alıp Kapağı Kapatır
    print("\n" + "=" * 74)
    print(f" 🔓 ADIM 5: ALICI ({user2['nickname']}) DOLABIN YANINA GİDİP EŞYAYI TESLİM ALIYOR")
    print("=" * 74)

    perform_locker_step(
        tx_id,
        comp_id,
        f"ALICI: {user2['nickname']}",
        f"Bölme {comp_id} yanına gittiğinizde dolap açma kodunu (OTP) ekranda görüntülemek için",
        f"{user2['nickname']} malzemeyi ({title}) Bölme {comp_id} içinden teslim alıyor..."
    )

    # ADIM 6: Final Veritabanı ve Beta İtibar / Kota Özeti
    print("\n" + "=" * 74)
    print(" 🏆 ADIM 6: TESLİMAT TAMAMLANDI! FİNAL MYSQL VERİTABANI TABLOLARI")
    print("=" * 74)

    show_mysql_table(
        "GÜNCEL KULLANICI İTİBAR VE KOTA TABLOSU (users)",
        "SELECT nickname, r_success AS basarili_r, s_fail AS basarisiz_s, ROUND((r_success+1)/(r_success+s_fail+2), 4) AS Beta_Itibar_R, active_requests_count AS acik_talep, semester_quota_limit AS donem_kotasi, semester_used_quota AS kullanilan_kota FROM users;"
    )
    show_mysql_table(
        "TAMAMLANAN İLAN VE İŞLEM DURUMU (items & lockers)",
        "SELECT i.item_id, i.title, i.item_condition AS durum, i.status AS ilan_durumu, l.compartment_id AS bolme, l.status AS dolap_durumu, l.door_state AS kapak FROM items i JOIN lockers l ON i.compartment_id = l.compartment_id;"
    )


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n\nSimülatörden çıkıldı.")
