#!/bin/bash
# ============================================================================
# TÜBİTAK 2209-A Etkileşimli (İnteraktif) Prototip Test Simülatörü
# Bu scriptte OTP kodlarını kendi ellerinle klavyeden girersin ve
# 5 dakikalık (300 sn) canlı geri sayımı ekranda görürsün!
# ============================================================================

API="http://localhost:3000/api"

echo "======================================================================"
echo "   TÜBİTAK 2209-A: AKILLI DOLAP ETKİLEŞİMLİ PROTOTİP SİMÜLATÖRÜ"
echo "======================================================================"

echo ""
echo "[1/5] İki öğrenci (@ogr.eskisehir.edu.tr) oluşturuluyor..."
BAGISCI_ID=$(curl -s -X POST $API/auth/register -H "Content-Type: application/json" \
  -d '{"email":"bagisci_ogrenci@ogr.eskisehir.edu.tr","nickname":"DevreUstasi","kvkk_consent":true}' \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['anonim_id'])")

ALICI_ID=$(curl -s -X POST $API/auth/register -H "Content-Type: application/json" \
  -d '{"email":"alici_ogrenci@ogr.eskisehir.edu.tr","nickname":"LabMeraklisi","kvkk_consent":true}' \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['anonim_id'])")

echo "  -> Bağışçı (DevreUstasi) Anonim ID : $BAGISCI_ID"
echo "  -> Alıcı   (LabMeraklisi) Anonim ID: $ALICI_ID"

echo ""
echo "[2/5] DevreUstasi 'UNI-T Dijital Multimetre' ilanı açıyor ve LabMeraklisi talep ediyor..."
ITEM_ID=$(curl -s -X POST $API/items -H "Content-Type: application/json" \
  -d "{\"donor_anonim_id\":\"$BAGISCI_ID\",\"title\":\"UNI-T Dijital Multimetre\",\"description\":\"Lab dersi icin saglam multimetre\"}" \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['item_id'])")

curl -s -X POST $API/items/$ITEM_ID/request -H "Content-Type: application/json" \
  -d "{\"requester_anonim_id\":\"$ALICI_ID\",\"usage_purpose\":\"Bitirme projesi olcumleri icin\"}" > /dev/null

echo ""
echo "----------------------------------------------------------------------"
read -p "OTP geçerlilik süresi kaç saniye olsun? (Normali 300 sn [5 dk], hızlı zaman aşımı testi için örn. 20 yazabilirsin) [Varsayılan: 300]: " OTP_SURE
OTP_SURE=${OTP_SURE:-300}

echo ""
echo "[3/5] Otomatik Eşleştirme çalıştırılıyor ve $OTP_SURE saniyelik OTP üretiliyor..."
MATCH_JSON=$(curl -s -X POST $API/items/$ITEM_ID/auto-match -H "Content-Type: application/json" -d "{\"otp_duration_seconds\": $OTP_SURE}")
echo "$MATCH_JSON" | python3 -m json.tool

TX_ID=$(echo "$MATCH_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['transaction_id'])")
QR_TAG=$(echo "$MATCH_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['qr_code_tag'])")

echo ""
echo "======================================================================"
echo " AŞAMA A: BAĞIŞÇI (DevreUstasi) DOLABA EŞYA BIRAKMA"
echo " Atanan Dolap QR Etiketi: $QR_TAG"
echo "======================================================================"

while true; do
  # Canlı kalan süreyi sunucudan çek
  STATUS_JSON=$(curl -s $API/transactions/$TX_ID/otp-status)
  KALAN=$(echo "$STATUS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['countdown'])")
  DURUM=$(echo "$STATUS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['otp_status'])")
  UYARI=$(echo "$STATUS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['ui_alert'])")

  echo ""
  echo "⏱️  [CANLI OTP DURUMU]: $UYARI"

  if [ "$DURUM" = "DEACTIVATED_EXPIRED" ]; then
    read -p "OTP süresi dolup deaktif olduğu için yeni OTP üretilsin mi? (e/h): " YENI
    if [ "$YENI" = "e" ] || [ "$YENI" = "E" ]; then
      REGEN=$(curl -s -X POST $API/transactions/$TX_ID/regenerate-otp -H "Content-Type: application/json" -d "{\"otp_duration_seconds\": $OTP_SURE}")
      echo "$REGEN" | python3 -m json.tool
      continue
    else
      echo "İşlem sonlandırıldı."
      exit 0
    fi
  fi

  read -p "🔑 Dolabı açmak için yukarıdaki 6 haneli OTP kodunu klavyeden girin (veya sürenin azalmasını görmek için sadece Enter'a basın): " GIRILEN_OTP

  if [ -z "$GIRILEN_OTP" ]; then
    continue
  fi

  UNLOCK_RES=$(curl -s -X POST $API/lockers/unlock -H "Content-Type: application/json" \
    -d "{\"transaction_id\":\"$TX_ID\",\"qr_code_tag\":\"$QR_TAG\",\"otp_code\":\"$GIRILEN_OTP\",\"otp_duration_seconds\":$OTP_SURE}")

  echo "$UNLOCK_RES" | python3 -m json.tool

  # Eğer kilit açıldıysa (next_phase == WAITING_PICKUP) döngüden çık ve Alıcı aşamasına geç
  NEXT_PHASE=$(echo "$UNLOCK_RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('next_phase',''))")
  if [ "$NEXT_PHASE" = "WAITING_PICKUP" ]; then
    break
  fi
done

echo ""
echo "======================================================================"
echo " AŞAMA B: ALICI (LabMeraklisi) DOLAPTAN EŞYAYI TESLİM ALMA"
echo "======================================================================"

while true; do
  STATUS_JSON=$(curl -s $API/transactions/$TX_ID/otp-status)
  DURUM=$(echo "$STATUS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['otp_status'])")
  UYARI=$(echo "$STATUS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['ui_alert'])")

  echo ""
  echo "⏱️  [CANLI OTP DURUMU]: $UYARI"

  if [ "$DURUM" = "DEACTIVATED_EXPIRED" ]; then
    read -p "Alıcı OTP süresi dolup deaktif oldu! Yeni OTP üretilsin mi? (e/h): " YENI
    if [ "$YENI" = "e" ] || [ "$YENI" = "E" ]; then
      REGEN=$(curl -s -X POST $API/transactions/$TX_ID/regenerate-otp -H "Content-Type: application/json" -d "{\"otp_duration_seconds\": $OTP_SURE}")
      echo "$REGEN" | python3 -m json.tool
      continue
    else
      exit 0
    fi
  fi

  read -p "🔑 Alıcı olarak dolabı açmak için yeni 6 haneli OTP kodunu girin (veya sürenin azalmasını görmek için Enter'a basın): " ALICI_OTP

  if [ -z "$ALICI_OTP" ]; then
    continue
  fi

  UNLOCK_RES=$(curl -s -X POST $API/lockers/unlock -H "Content-Type: application/json" \
    -d "{\"transaction_id\":\"$TX_ID\",\"qr_code_tag\":\"$QR_TAG\",\"otp_code\":\"$ALICI_OTP\"}")

  echo "$UNLOCK_RES" | python3 -m json.tool

  NEXT_PHASE=$(echo "$UNLOCK_RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('next_phase',''))")
  if [ "$NEXT_PHASE" = "COMPLETED" ]; then
    break
  fi
done

echo ""
echo "======================================================================"
echo " [5/5] TESLİMAT TAMAMLANDI! GÜNCEL MYSQL VERİTABANI VE İTİBAR TABLOSU:"
echo "======================================================================"
docker exec -i dolap_mysql mysql -udolap_user -pdolap_sifre_2026 dolap_db -t -e \
  "SELECT nickname, r_success, s_fail, ROUND((r_success+1)/(r_success+s_fail+2), 4) AS Beta_Itibar_R, active_requests_count AS acik_talep, semester_quota_limit AS donem_kotasi, semester_used_quota AS kullanilan FROM users;"
