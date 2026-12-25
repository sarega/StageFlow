# StageFlow — Concert Run-of-Show Organizer & Live Cue Player (`v2.0.0`)

เว็บแอปจัดคิวคอนเสิร์ตและรันคิวโชว์หน้างานแบบ 100% Static Web App (ไม่ต้องติดตั้งไลบรารี ไม่ต้องมีเซิร์ฟเวอร์ โฮสต์ฟรีบน GitHub Pages ได้ทันที)

- 🌐 **Live App:** https://sarega.github.io/StageFlow/
- 📖 **คู่มือการใช้งาน (ฉบับผู้เริ่มต้น):** อ่านวิธีใช้ทุกส่วนแบบละเอียดใน [USER_GUIDE.md](./USER_GUIDE.md)
- 📋 **Version History:** ดูรายละเอียดการอัปเดตทั้งหมดใน [CHANGELOG.md](./CHANGELOG.md)

## ฟีเจอร์หลัก (Key Features)

### 1. ตารางคิวโชว์แบบมืออาชีพ (Production Cue-Sheet Table)
- มองจากซ้ายไปขวา แยกคอลัมน์ชัดเจน: **ลำดับ/เวลา** | **เพลง/รายการ** | **ศิลปิน/นักร้อง** | **ดนตรี/วง** | **เทคนิค/ไมค์** | **BKT/ลิงก์** | **เวลา** | **โน้ต/สคริปต์**
- **คลังวัตถุดิบ (Asset Pool)** แถบซ้าย (พับซ่อนได้เพื่อให้ตารางเต็มจอ 100%) พร้อมค้นหาในคลังและค้นหาในตารางคิว
- **แปะรายชื่อเพลง 40–50 เพลงทีเดียว (Bulk Paste):** ระบบตัดเลขนำหน้าและดึงเวลาท้ายบรรทัดให้อัตโนมัติ
- **ลากผูกข้อมูล (Drag-to-Assign):** ลากแท็กศิลปิน ดนตรี หรือสเปกมาวางบนแถวเพลง ระบบไฮไลต์คอลัมน์ที่ตรงประเภทและจับลงช่องให้อัตโนมัติ (1 เพลงมีศิลปินหลายชุดคอมไบน์กันได้)
- **เลือกเป็นก้อนแล้วย้ายพร้อมกัน (Multi-Select Block Move):** ติ๊กหลายแถว (รองรับ `Shift + คลิก`) แล้วลากย้ายทั้งก้อนข้าม Section โดยข้อมูลไม่พังและรันเลขลำดับใหม่ทันที
- **ช่วง MC & เปลี่ยนฉาก + คำนวณเวลาแบบไม่บังคับ (Optional Duration Rollup):** เพลงไหนยังไม่รู้เวลาปล่อยว่างไว้ได้ ถ้าใส่เวลา ระบบคำนวณเวลารวมแต่ละ Section, เวลารวมทั้งคอนเสิร์ต และเวลาคาดว่าจบให้อัตโนมัติ

### 2. โหมดรันโชว์ & เครื่องเล่น Backing Track พร้อม DSP ในตัว (Show Mode + Dual-Deck Audio Player)
- **Dual-Deck Web Audio Engine:** เฟดเสียงนุ่มๆ ตั้งระยะเวลา Fade Out ได้, มี **VU Output Meter** แบบ Real-time และรองรับ **เลือก Audio Output Device** (`setSinkId`)
- **4-Band Parametric EQ แยกแต่ละเพลง:** ปรับแต่งย่าน `LOW / LO-MID / HI-MID / HIGH` พร้อมกราฟ EQ Curve และพรีเซ็ต
- **เชื่อมโฟลเดอร์ Backing Track ในเครื่อง (File System Access API):** อ่านไฟล์ `.wav` / `.mp3` / `.m4a` แบบ Offline 100% พร้อมปุ่มจับคู่ชื่อไฟล์อัตโนมัติ และ **Preflight Check** แจ้งเตือนเพลงที่ยังไม่มีไฟล์เสียง
- **แนบไฟล์เดี่ยว (IndexedDB v3):** แยกเก็บ metadata เพื่อความเร็ว รองรับการทำสำเนาโปรเจกต์พร้อมไฟล์เสียงและเก็บกวาดไฟล์ตกค้างอัตโนมัติ
- **Show Runner Mode (`รันโชว์`):** ล็อกการแก้ไขและลากสลับ, **Safe GO Lock**, **Screen Wake Lock** (กันจอดับกลางโชว์), นาฬิกาเวลาจริง, กล่อง **ON AIR**, **STANDBY / NEXT**, และ **Auto-Stop** เมื่อจบเพลง

### 3. ระบบพิมพ์ / Export & จัดการหลายโปรเจกต์
- **Dedicated Print / PDF Engine:** สร้างตารางพิมพ์สะอาดตาไม่ตัดข้อความ เลือกแนวตั้ง/แนวนอน (Portrait / Landscape) และเลือกคอลัมน์ที่จะพิมพ์ได้อิสระ พิมพ์เป็นพื้นขาวตัวอักษรดำเสมอแม้เปิด Dark Theme
- **Export ครบทุกฝ่าย:** PDF, Excel CSV (UTF-8 BOM รองรับภาษาไทย), รายการคิว Backing Track สำหรับ Playback Operator, ข้อความสรุปส่ง LINE และไฟล์ `.json`
- **Project Quick-Switcher & Project Manager:** สลับโปรเจกต์จากแถบด้านบนได้ทันที บันทึกอัตโนมัติใน IndexedDB พร้อม Save/Open ไฟล์ `.json`
- **2 ภาษา (TH / EN)** + **Light / Dark Theme** + **Undo / Redo**

## วิธีเปิดใช้งานในเครื่อง (Local Preview / PWA / Mac Desktop App)

### 1. ติดตั้งเป็น Mac App ผ่านเบราว์เซอร์ (PWA — Offline 100%)
- เปิด https://sarega.github.io/StageFlow/ บน **Chrome** หรือ **Edge** → กดไอคอน **Install StageFlow** บนแถบ Address Bar เพื่อติดตั้งไว้บน Dock / Launchpad

### 2. Build เป็น Native macOS App ด้วย Tauri v2 (`.app` / `.dmg`)
```bash
npm install
npm run tauri:dev    # เปิดทดสอบโหมดพัฒนา
npm run tauri:build  # สร้าง StageFlow.app และ StageFlow_2.0.0_aarch64.dmg
```
- ในเวอร์ชัน Tauri บน Mac ระบบใช้ **Native macOS Folder Picker** จำโฟลเดอร์ไฟล์เพลง Backing Track ถาวร (ไม่ต้องกดอนุญาตใหม่ทุกครั้งที่เปิดแอป)

### 3. เปิดดูผ่าน Local Web Server
```bash
python3 -m http.server 8080
```
จากนั้นเปิดเบราว์เซอร์ไปที่ `http://localhost:8080`
