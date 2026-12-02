# คุมหน้าจอมือถือ (phone-ui)

ปลั๊กอิน `extensions/plugins/phone-ui` ให้ agent แตะ / พิมพ์ / กดปุ่ม / รอหน้าจอบนมือถือ Android
ผ่าน **adb** — โดยมัน **อ่านจอเป็นข้อความ** (UI tree) ไม่ใช่เดาพิกัด

```
agent ──phone_*──▶ adb ──▶ มือถือ (wireless debugging)
                     ▲
        อ่าน uiautomator dump → ได้ label + จุดกลางปุ่ม → แตะตามชื่อ
```

## ทำไมต้อง adb ไม่ใช่ `input` ใน Termux

`uiautomator dump` ต้องรันด้วยสิทธิ์ shell (`uid 2000`) — ถ้ารันจาก Termux (uid ของแอป) มักได้
`Permission denied` หรือ dump ว่าง. adb ให้สิทธิ์ shell ตั้งแต่ต้น จึงอ่านจอได้จริงและมี `screencap` ที่สมบูรณ์

ทำไมไม่ใช้พิกัดตายตัว: พิกัดเปลี่ยนตามรุ่น/ธีม/ขนาดฟอนต์/แถบโฆษณา และ **ไม่มีทางยืนยันว่ากดติด**
ปลั๊กอินนี้จึงอ่าน label → แตะกลาง `bounds` → แล้วบังคับให้ตรวจผลด้วย `phone_wait`

## ติดตั้ง (ครั้งเดียว)

1. **เปิด Wireless debugging** บนมือถือ: ตั้งค่า → ตัวเลือกนักพัฒนา → Wireless debugging (เปิด)
2. **จับคู่จากเครื่องที่รัน gateway** (Mac หรือ Termux) — ครั้งแรกครั้งเดียว
   ```bash
   adb pair 192.168.x.x:37xxx      # พอร์ต/รหัส 6 หลัก ดูจากหน้า Wireless debugging
   adb connect 192.168.x.x:xxxxx   # พอร์ต "IP address & Port" บนหน้าเดียวกัน
   adb devices                     # ต้องขึ้นสถานะ device
   ```
   - ผ่าน Tailscale ได้เลย: ใช้ IP Tailscale ของมือถือ (`adb connect 100.x.y.z:port`)
   - มือถือ Samsung บางรุ่นตัดการเชื่อมต่อเมื่อจอ sleep → ตั้ง "Keep screen awake" ใน Developer options
3. **ตรวจว่าอ่านจอได้** (read-only, ไม่แตะอะไร)
   ```bash
   adb shell 'uiautomator dump /sdcard/t.xml >/dev/null 2>&1; head -c 200 /sdcard/t.xml'
   ```
   ถ้าเจอ `<hierarchy` = พร้อมใช้
4. **ให้สิทธิ์ agent**: บอร์ด → ☰ → Extensions → เปิดปลั๊กอิน `phone-ui` ให้ agent ตัวที่ต้องการ
   (หนึ่งปลั๊กอิน = หนึ่งเครื่อง; agent ตัวอื่นไม่เห็น tool นี้)

ถ้าเครื่องต่อหลายตัว ให้ระบุใน `.env`:

```bash
PHONE_SERIAL=100.x.y.z:5555     # หรือ serial จาก `adb devices`
PHONE_ADB=/opt/homebrew/share/android-commandlinetools/platform-tools/adb
PHONE_ALLOW_HOSTS=facebook.com,chatgpt.com
```

## หลักการ: tool = primitive, workflow = skill

ตัว plugin ไม่รู้จักแอปไหนเลย และไม่มีลำดับขั้นฝังอยู่ในโค้ด — มีแค่วงจรพื้นฐาน
`อ่านจอ → เลือกหนึ่งการกระทำ → ตรวจผล` ส่วน “ทำอย่างไรให้งานสำเร็จ” อยู่ใน skill
`extensions/skills/media-handoff` ซึ่งเป็นข้อความให้ agent อ่านและ **เลือกทางเองตามจอจริง**
(เปลี่ยนแอป/ที่เก็บรูป/เมนูได้โดยไม่ต้องแก้โค้ด)

```
plugin (phone_*)  → ความสามารถดิบ: อ่าน/แตะ/พิมพ์/เปิด/รอ/ย้ายไฟล์
skill (media-handoff) → วิธีทำงาน: เลือกแหล่งรูป, แนบ, เก็บผล, เมื่อไรต้องหยุด
```

เปิด/ปิด skill ต่อ agent ได้ในบอร์ด (เหมือน skill อื่น) — agent ที่ไม่ได้เปิดจะยังใช้ tool ได้
แต่ต้องคิดเส้นทางเอง

## tool ที่ agent เห็น

| tool | ใช้ทำอะไร | ตัวอย่าง |
| --- | --- | --- |
| `phone_ui` | อ่านจอเป็นรายการ `#index "ข้อความ" id @x,y [tap]` | เรียกก่อนแตะทุกครั้ง |
| `phone_tap` | แตะตาม **ข้อความ** (แนะนำ), `index`, หรือ `x/y` | `{"text":"โพสต์"}` |
| `phone_type` | พิมพ์ลงช่องที่ focus (ASCII) / ผ่าน ADBKeyboard (ไทย) | `{"text":"สวัสดี","submit":true}` |
| `phone_key` | `back, home, enter, delete, tab, paste, recents, search, volume_*` | `{"key":"back"}` |
| `phone_open` | เปิด URL (allowlist) หรือเปิดแอป | `{"url":"https://m.facebook.com/"}` |
| `phone_wait` | รอข้อความโผล่ — **ตัวยืนยันผลจริง** | `{"text":"สร้างโพสต์","timeout_ms":20000}` |
| `phone_screen` | เก็บ PNG ลง `data/screens/` เป็นหลักฐานให้คนดู | — |
| `phone_ls` | ดูไฟล์ในเครื่อง (ค่าเริ่มต้นเอาแต่รูป/วิดีโอ) | `{"dir":"/sdcard/Download"}` |
| `phone_pull` | ดึงไฟล์จากเครื่องเข้า `data/images` (ตรวจไบต์ตรงขนาดจริง) | `{"remote":"/sdcard/Download/cat.png"}` |
| `phone_push` | วางรูปจาก gateway ไป `/sdcard/Pictures` + rescan ให้ picker เห็น | `{"local":"data/images/cat.png"}` |

พฤติกรรมที่ตั้งใจให้ปลอดภัย:

- ข้อความกำกวม (เจอหลายปุ่ม) → **ไม่เดา** คืนรายการให้เลือกด้วย `index`
- จอจัดรูปแบบเอง (เบอร์ `1234 5`, zero-width space ในคำไทย) → จับคู่แบบไม่สนช่องว่าง/อักขระซ่อน
  เพื่อไม่ให้ `phone_wait` รายงานว่า "ไม่เจอ" ทั้งที่พิมพ์ติดแล้ว
- หาไม่เจอ → คืนรายการข้อความที่อยู่บนจอจริง แทนการเดาพิกัด
- URL นอก allowlist → ปฏิเสธก่อนยิง `am start`
- ไม่มีเครื่องต่ออยู่ → บอกขั้นตอนตั้งค่า ไม่ throw จน gateway พัง
- `phone_screen` เก็บภาพให้ **คน** ดู เพราะโมเดลยังดูภาพไม่ได้ (harness เป็น text-only)

## ข้อจำกัดที่ต้องรู้ก่อนใช้จริง

| เรื่อง | สภาพจริง |
| --- | --- |
| พิมพ์ภาษาไทย | `input text` รองรับ ASCII เท่านั้น → ต้องติดตั้ง **ADBKeyboard** แล้วตั้งเป็นคีย์บอร์ดปัจจุบัน (plugin ตั้ง `"ime": "adbkeyboard"` ไว้แล้ว) ถ้ายังไม่มี ปลั๊กอินจะบอกตรง ๆ ว่า "ยังพิมพ์ไม่ได้" — ไม่รายงานว่าสำเร็จ เพราะ broadcast ที่ไม่มีคนรับก็ exit 0 |
| หน้าจอล็อก | `uiautomator` เห็นแค่ UI ของ systemui — ต้องให้คนปลดล็อกเอง (ห้ามให้ agent ใส่รหัสผ่าน) |
| แอปที่วาดด้วย canvas/เกม | ไม่มี node ให้อ่าน → แตะได้เฉพาะจุดที่รู้พิกัด (ไม่แนะนำ) |
| ความเร็ว | dump ใช้ ~0.5–2 วิ ต่อครั้ง; `phone_wait` polling ทุก 0.8 วิ |
| แอนิเมชัน/โฆษณา | ปุ่มอาจเลื่อนระหว่างอ่านกับแตะ → ถ้าแตะไม่ติด ให้ `phone_ui` ใหม่แล้วลองอีกครั้ง |
| แบต/จอ | จอต้องตื่น; ตั้ง Keep awake หรือ `phone_key` ไม่มีปุ่มปลุกเพื่อความปลอดภัย |

## ตัวอย่าง workflow (ไม่ใช่สูตรตายตัว): เจนรูป/กราฟ → โพสต์ Facebook

ตัวอย่างนี้มีไว้ให้เห็นภาพว่า skill `media-handoff` จะพา agent ไปทางไหน — ทางจริงขึ้นกับ
ว่าจอมีปุ่มอะไร และรูปไปอยู่โฟลเดอร์ไหน จงใจไม่เขียนเป็นลำดับที่ต้องทำตามเป๊ะ ๆ

**ทางที่ควรใช้ (ไม่ต้องแตะจอเลย):** `image_generate` → ได้ path → `facebook_post`
(ตอนนี้ `facebook_post` รองรับข้อความ+ลิงก์ ยังอัปรูปไม่ได้ — ต้องเพิ่ม `POST /{page}/photos` ก่อน)

**ทางที่ใช้ UI จริง** (เมื่อจำเป็นต้องใช้ ChatGPT web ในเบราว์เซอร์ที่ล็อกอินค้างไว้):

```
phone_open  {"url":"https://chatgpt.com/"}
phone_wait  {"text":"Ask anything"}          ← ยืนยันว่าโหลดเสร็จ
phone_tap   {"text":"Ask anything"}
phone_type  {"text":"วาดภาพโปรโมท..."}       ← ไทยต้องมี ADBKeyboard
phone_key   {"key":"enter"}
phone_wait  {"text":""...}                    ← รอข้อความ/ปุ่มที่บอกว่าสร้างเสร็จ
phone_ui                                      ← ดูว่ามีปุ่มดาวน์โหลด/แชร์ไหม แล้วค่อยแตะ
...
phone_open  {"url":"https://m.facebook.com/"} + tap/type + phone_wait
```

หลักที่ห้ามละ: **ทุกขั้นต้องมี `phone_wait` หรือ `phone_ui` ยืนยัน** ถ้าไม่เจอ = รายงานว่าไม่สำเร็จ
ไม่ใช่เดาว่าสำเร็จ — และขั้น "โพสต์" ควรให้คนกดเอง (หรือทำระบบ draft → อนุมัติบนบอร์ดก่อน)

## ทดสอบ

```bash
npm run smoke:phone
```

รันกับ adb ปลอม (ไม่แตะมือถือจริง) 23 ข้อ: อ่าน tree, แตะตามชื่อ/index, ปฏิเสธข้อความกำกวม,
แปลงเว้นวรรคเป็น `%s`, ส่งไทยผ่าน ADBKeyboard, ปฏิเสธไทยเมื่อยังไม่มี ADBKeyboard, `wait` เจอ/หมดเวลา,
allowlist URL, keyevent, เก็บภาพ, ls/pull/push (ตรวจไบต์ตรง)

อ่านจอมือถือจริงแบบไม่แตะอะไร:

```bash
PHONE_SERIAL=<serial> node --input-type=module -e '
const { tools } = await import("./extensions/plugins/phone-ui/index.mjs");
console.log(await tools.find(t => t.name === "phone_ui").handler({}));'
```

## คุมเครื่องเดียวกับที่รัน gateway (vivo / Termux)

ทำได้จริงและทดสอบแล้ว: adb บน Termux ต่อเข้าตัวเครื่องเองผ่าน loopback เพราะ adbd ให้สิทธิ์ `shell`
(ไม่ใช่ uid ของแอป) จึงอ่าน `uiautomator` ได้

```bash
pkg install android-tools                      # ครั้งเดียว
# ตั้งค่า → ตัวเลือกนักพัฒนา → การแก้ไขข้อบกพร่องผ่าน Wi-Fi (เปิด)
# แตะ "จับคู่ด้วยรหัสการจับคู่" → ได้รหัส 6 หลัก + IP:พอร์ต (เช่น 192.168.2.51:42197)
adb pair 127.0.0.1:42197 <รหัส6หลัก>
adb connect 127.0.0.1:<พอร์ตที่หน้า Wi-Fi debugging แสดง>   # คนละพอร์ตกับตอน pair
adb devices                                    # ต้องขึ้นสถานะ device
```

จากนั้นตั้ง `PHONE_SERIAL` ให้ตรงกับพอร์ตนั้น:

```bash
PHONE_SERIAL=127.0.0.1:40121 npm run start     # หรือใส่ใน .env
```

ข้อควรรู้: **พอร์ตเปลี่ยนทุกครั้งที่ปิด/เปิด wireless debugging หรือรีบูต** → ต่อใหม่แล้วแก้ `PHONE_SERIAL`
ถ้าเครื่องต่ออยู่ตัวเดียว ปลั๊กอินจะเลือกให้เองโดยไม่ต้องตั้ง `PHONE_SERIAL`

## สถานะที่ทดสอบกับเครื่องจริง (2026-12-02)

**vivo 1906 (Android 11, gateway รันบนเครื่องเดียวกัน, adb ผ่าน 127.0.0.1)** — 15/15 ผ่าน

| ผ่านจริง | หลักฐาน |
| --- | --- |
| `phone_ui` / `phone_screen` | อ่านหน้า Settings/Wi-Fi debugging ได้ 25 node, เก็บ PNG 112 KB |
| `phone_open` (package) | เปิด Settings และแอปโทรออก (`com.android.dialer`) ได้จริง |
| `phone_tap` ตามชื่อ | แตะ `"กดเลขหมาย"` เปิดแป้นพิมพ์ได้ |
| `phone_type` + ตรวจผล | พิมพ์ `12345` → จอแสดง `"1234 5"` → `phone_wait` เจอใน 2.2 วิ |
| `phone_key` | `delete` ลบครบ, `back`/`home` กลับ launcher |
| `phone_ls`/`phone_pull`/`phone_push` | 73,562 ไบต์ ตรงกันทั้งขาไป-กลับ + rescan |
| ทางปฏิเสธ | ไทยไม่มี ADBKeyboard, URL นอก allowlist — ตอบตามจริง |
| `npm run smoke:phone` บน vivo | 23 checks passed |

**Samsung SM-S918B (Mac รัน gateway, wireless debugging)** — 20/20 ผ่านเฉพาะทางที่ทำได้ตอนจอล็อก

`phone_ui`, `phone_screen`, `phone_ls`, `phone_pull`/`phone_push` (97,091 ไบต์ตรง), `phone_key`,
`phone_open` (Settings) และทางปฏิเสธทุกข้อ — **แตะ/พิมพ์ไม่ได้ทดสอบ** เพราะหน้าจอล็อกด้วย PIN
(ห้าม agent ใส่รหัส) และเครื่องยังไม่มี ADBKeyboard

## แก้ปัญหาที่เจอบ่อย

| อาการ | สาเหตุ / ทางแก้ |
| --- | --- |
| `ไม่พบมือถือที่ต่อ adb อยู่` | ยังไม่ `adb connect` / หลุดหลังจอ sleep → connect ใหม่ |
| dump คืน `Permission denied` | เรียกผ่าน Termux uid แทน adb → ใช้ adb |
| `uiautomator dump ไม่คืนข้อมูล` | หน้าจอล็อก / หน้าจอที่ไม่มี accessibility node |
| แตะแล้วไม่มีอะไรเกิดขึ้น | ปุ่มเลื่อนไปแล้ว → `phone_ui` ใหม่, หรือปุ่มไม่ใช่ `clickable` (แตะ node แม่) |
| พิมพ์ไทยไม่ได้ | ยังไม่ติดตั้ง/ยังไม่เลือก ADBKeyboard |
| เปิด URL ไม่ได้ | host ไม่อยู่ใน `allowHosts` → เพิ่มใน `plugin.json` (`config.allowHosts`) |
