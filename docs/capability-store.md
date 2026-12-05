# Capability Store

หน้า **🧩 ร้านความสามารถ** ในบอร์ด ทำให้ผู้ใช้เพิ่มความสามารถให้ agent ได้เอง
โดยไม่ต้องเปิด Terminal, ไม่แก้ JSON, ไม่ต้อง SSH และไม่ต้องถาม agent ว่าติดตั้งสำเร็จหรือยัง

งานนี้ **ไม่ได้สร้าง framework ใหม่** — ใช้ของเดิมทั้งหมด:

| ของเดิม | ใช้ทำอะไรในหน้านี้ |
|---|---|
| `src/extensions/index.ts` (`ExtensionManager`) | โหลด/รีโหลด skill, plugin, MCP และเป็นแหล่งความจริงว่าอะไรทำงานอยู่ |
| `src/extensions/hub.ts` (`HubClient`) | ค้นหา/ติดตั้งจาก registry, ถอน, เขียน `SKILL.md` ที่วางเข้ามา |
| `src/extensions/clawhub.ts` | ตรวจลิงก์ ClawHub, ตรวจเจ้าของ/เวอร์ชัน/checksum/ผลสแกน |
| `src/extensions/catalog.ts` (`CapabilityCatalog`) | รวม skills center + MCP registry + registry ต่าง ๆ เป็นลิสเดียวสำหรับแท็บค้นหา |
| `src/extensions/approvals.ts` + `approval-service.ts` | ทุกการติดตั้ง/ถอนต้องผ่านการอนุมัติเหมือนเดิม |
| `src/agents.ts` (`AgentRegistry`) | มอบสิทธิ์ราย agent (`skills` / `plugins` / `mcp`) |
| `src/gateway/server.ts` | WebSocket ที่ลงชื่อด้วย token เดิม + broadcast ให้ทุกจอเห็นตรงกัน |
| `board/` (drawer, sheet, agent avatar) | UI เดิม ไม่มี runtime ใหม่ |

ไฟล์ที่เพิ่ม: `src/extensions/catalog.ts` (แหล่งรวมรายการ), `src/extensions/store.ts` (อ่าน/เขียนผ่านของเดิม), `scripts/smoke-capability-store.mjs` (หลักฐาน)

## ขั้นตอนใช้งาน

1. เปิดเมนู ☰ → **🧩 ร้านความสามารถ**
2. แท็บ **ค้นหา** — มีรายการให้เลือกจากทุกแหล่งที่ตั้งไว้ (ไม่ต้องหาลิงก์มาเอง) พิมพ์คำค้นเพื่อกรอง แล้วกด **ติดตั้ง** ที่รายการนั้น
3. ถ้ามีลิงก์อยู่แล้ว ใช้แท็บ **นำเข้า** วางลิงก์ ClawHub / ชื่อใน registry / เนื้อหา `SKILL.md`
4. กด **ตรวจสอบ** — ระบบบอกประเภท ชื่อ เวอร์ชัน คำอธิบาย และเหตุผลถ้ายังติดตั้งไม่ได้
5. กด **ติดตั้ง** — ยังไม่มีอะไรถูกเขียนลงเครื่อง คำขอจะไปอยู่ในหน้าต่าง **รออนุมัติ**
6. กด **อนุมัติ** → ระบบติดตั้ง + รีโหลดทันที (ไม่ต้องรีสตาร์ท gateway)
7. ในการ์ดที่ติดตั้งแล้ว กด **รูป agent** เพื่อให้/ถอนสิทธิ์เฉพาะตัวนั้น
8. กด **ทดสอบ** → ถ้าผ่านจริง สถานะจะเปลี่ยนเป็น `READY`

## รายการในแท็บค้นหา (แหล่งรวม)

แท็บค้นหาไม่ได้อ่านจากที่เดียวอีกแล้ว — `src/extensions/catalog.ts` รวมทุกแหล่งเป็นลิสเดียว
และแสดงเฉพาะรายการที่ติดตั้งได้จริง (รายการที่โหลดไฟล์ไม่ครบ หรือ MCP ที่เป็น remote HTTP จะไม่โชว์)

| แหล่ง | ค่าเริ่มต้น | ตั้งค่าด้วย |
|---|---|---|
| clawhub registry | index ของโปรเจกต์ | `CLAWHUB_URL` |
| registry เพิ่มเติม (รูปแบบ clawhub index เดียวกัน) | ไม่มี | `EXTENSION_INDEX_URLS` (คั่นด้วย `,`) |
| skills center (รายการโฟลเดอร์สกิลที่มี `SKILL.md`) | `anthropics/skills` | `SKILLS_CENTER_URL` |
| MCP registry (เฉพาะแพ็กเกจ stdio npm/pypi) | `registry.modelcontextprotocol.io` | `MCP_CENTER_URL` |

- ใส่ `off` ในตัวแปรใดเพื่อปิดแหล่งนั้น (เช่น `MCP_CENTER_URL=off` ถ้าไม่ต้องการ MCP)
- ทุกแหล่งมีแคช 5 นาที และถ้าแหล่งใดล่ม รายการจากแหล่งอื่นยังขึ้นตามปกติ (ป้ายบอกเหตุผล)
- รายการที่เลือกจะติดตั้ง “ตัวที่เห็นบนจอ” พอดี: สกิลใช้ `SKILL.md` ที่โหลดมา, MCP ใช้คำสั่ง spawn ที่แสดงในหมายเหตุ
- การติดตั้งยังผ่านคิวอนุมัติเดิมทุกครั้ง — ไม่มีการติดตั้งเงียบ ๆ

## แหล่งที่มารองรับ

| รูปแบบ | สถานะ |
|---|---|
| `https://clawhub.ai/<owner>/skills/<name>` | รองรับ — ตรวจเจ้าของ เวอร์ชัน checksum และผลสแกนความปลอดภัยก่อนติดตั้ง |
| ชื่อใน registry (`clock`, `web-research`) | รองรับ — อ่านจาก `CLAWHUB_URL` |
| รายการในแท็บค้นหา (`skills:pdf`, `mcp:filesystem`, `clawhub:clock`) | รองรับ — มาจากแหล่งรวมด้านบน ติดตั้งผ่านคิวอนุมัติเดิม |
| เนื้อหา `SKILL.md` ที่วางเข้ามา | รองรับ — เขียนไฟล์ในเครื่อง ไม่ต่อเน็ต |
| GitHub URL | **ยังไม่รองรับ** — หน้าจอแจ้งเหตุผล (ระบบไม่รันสคริปต์ติดตั้งจากภายนอก) |
| ไฟล์ ZIP / TAR | **ยังไม่รองรับ** — แจ้งเหตุผล ไม่แตกแพ็กเกจพร้อมสคริปต์ |
| MCP configuration | ติดตั้งผ่าน registry (`kind: "mcp"`) ได้; หน้า Settings สำหรับกรอก secret ยังไม่มี |

ข้อกำหนด: ชื่อต้องเป็น `a-z0-9._-` ไม่เกิน 64 ตัว, `SKILL.md` ไม่เกิน 512 KB, หนึ่งแพ็กเกจไม่เกิน 40 ไฟล์
และจะไม่เขียนทับโฟลเดอร์ที่ติดตั้งอยู่แล้ว (ต้องถอนก่อน)

## สถานะ (อ่านจากระบบจริงเท่านั้น)

| สถานะ | ความหมาย |
|---|---|
| `WAITING APPROVAL` | มีคำขอในคิว ยังไม่มีไฟล์ถูกเขียน |
| `INSTALLING` | กำลังติดตั้ง/รีโหลดระหว่างที่คำขอถูกอนุมัติ |
| `INSTALLED` | ติดตั้งแล้วและโหลดขึ้น แต่ยังไม่ได้ทดสอบ |
| `READY` | ทดสอบผ่านกับระบบที่รันอยู่ (สกิลอยู่ใน prompt จริง / เครื่องมือลงทะเบียนจริง) |
| `NEED CONFIG` | ต้องตั้งค่าเพิ่ม เช่น MCP ที่ยังไม่ทำงาน (ดู `extensions/mcp.json`) |
| `ERROR` | โหลดไม่สำเร็จ พร้อมเหตุผลจาก loader |
| `DISABLED` | ผู้ใช้ปิดไว้ — เครื่องมือถูกถอนออกจาก registry และสกิลไม่ถูกใส่ prompt |

`NOT INSTALLED` ใช้กับรายการที่ยังไม่ได้ติดตั้ง (เช่นในหน้าค้นหา)

## การมอบสิทธิ์

- สิทธิ์ผูกกับ agent ทีละตัว (`skills` / `plugins` / `mcp` ใน `data/agents.json`)
- agent ที่ตั้งเป็น "ใช้ทั้งหมด" (`null`) จะได้ของใหม่ทุกชิ้นอัตโนมัติ; การกดถอนจะแปลงเป็นรายการชัดเจนของชิ้นอื่น ๆ เท่านั้น
- การให้/ถอนของ agent หนึ่ง **ไม่แตะ** agent อื่น (มีเทสต์ยืนยัน)
- การถอน extension จะลบชื่อนั้นออกจาก allowlist แบบระบุชัดของทุก agent (สิทธิ์แบบ "ทั้งหมด" ไม่ถูกแก้)

## Secret และการตั้งค่า

- ค่า secret ทั้งหมดอยู่ฝั่ง backend (`.env` / `extensions/mcp.json`) ไม่เคยถูกส่งให้เบราว์เซอร์
- หน้านี้ยังไม่มีฟอร์มกรอก API key: MCP ที่ขาดค่า env จะขึ้น `NEED CONFIG` พร้อมบอกไฟล์ที่ต้องแก้
  (การเพิ่ม secret store เป็นงานถัดไป ไม่ใช่การแกล้งทำเป็นตั้งค่าได้)

## Agent เลือกใช้เอง

`src/agent.ts` และ `ExtensionManager.promptSections()` ส่งสกิล/ปลั๊กอินที่ agent ได้รับอนุญาตให้โมเดล
พร้อมคำอธิบาย “เมื่อไหร่ควรใช้” และกฎให้เลือกใช้เองโดยไม่ต้องรอให้ผู้ใช้ระบุชื่อเครื่องมือ
(แก้ไขจาก PR #2 คงไว้ทั้งหมด) การรันบนเครื่องที่ gateway อยู่ใช้ local tool โดยตรง ไม่ SSH วนกลับ

## เฟรม WebSocket ที่เพิ่ม

| เฟรม (client → server) | ผลลัพธ์ |
|---|---|
| `extensions.cards` | `capabilities.state` |
| `extensions.catalog` `{query}` | `extensions.catalog` `{entries, error}` |
| `extensions.preview` `{source}` | `extensions.preview` `{preview}` |
| `extensions.install` `{source}` | `extensions.install.queued` + `approvals.state` |
| `extensions.remove` `{id}` | คำขอถอน (ต้องอนุมัติ) |
| `extensions.assign` `{id, agentId, granted}` | `extensions.result` + `agents.state` |
| `extensions.toggle` `{id, enabled}` | `extensions.result` + `tools` ที่เปลี่ยนจริง |
| `extensions.test` `{id, agentId?}` | `extensions.test` `{ok, status, message}` |

`extensions.install.request` เดิมยังใช้ได้ (ไม่ทำให้ของเดิมพัง)

## หลักฐานการทดสอบ

`npm run smoke:store` — รัน gateway จริงบน `127.0.0.1` แบบ authenticated WebSocket กับ registry ท้องถิ่น,
skills center ท้องถิ่น และ MCP registry ท้องถิ่น (ไม่ต่อเน็ต):

```
PASS fresh gateway reports an empty capability list
PASS discover merges registry, skills center and MCP registry into one list
PASS search filters the merged list
PASS unsupported source is refused with a reason, not a fake success
PASS import queues an approval and touches no file before it
PASS approval installs the skill and the card reflects real disk state
PASS test verifies the skill reaches a real agent prompt and marks READY
PASS assign/revoke changes only the chosen agent's grants
PASS plugin install registers its tool and passes the runtime test
PASS disabling removes the tool for real and survives a persisted state file
PASS pasted SKILL.md installs through the same approval path
PASS uninstall is approval-gated and disappears from real state
PASS a skills-center item installs its SKILL.md through the approval path
PASS an MCP-registry item writes its spawn command into extensions/mcp.json
```

รันควบกับของเดิม: `npm run typecheck`, `npm run build`, `npm run smoke`, `npm run smoke:ext`,
`node scripts/smoke-extension-routing.mjs`

## ภาพหน้าจอ (ทดสอบจริงบน gateway ท้องถิ่น)

![Capability Store: clock plugin ติดตั้งแล้วและทดสอบผ่าน READY](capability-store.png)

การ์ดแสดงสถานะจากระบบจริง: `clock` ถูกติดตั้ง + ทดสอบผ่าน → `READY`, tools ขึ้นในรายการ tool ของ gateway

## ข้อจำกัดที่รู้อยู่

- ยังไม่ได้ทดสอบบนมือถือ/Termux จริงในรอบนี้ (ทำได้เฉพาะบนเครื่องที่รัน gateway)
- ไม่รองรับ ZIP/GitHub และไม่มีฟอร์มกรอก secret (ตามตารางด้านบน — แจ้งเหตุผลในหน้าจอ)
- การทดสอบสกิลยืนยันว่าเนื้อหาถูกใส่ใน prompt ของ agent จริง แต่การที่โมเดลจะเลือกใช้หรือไม่ยังขึ้นกับโมเดล
  (สกิลคือคำแนะนำ ไม่ใช่เครื่องมือ)
- สถานะ `READY` ของสกิลคือ "โหลดและเข้าถึง prompt ได้" ไม่ได้ยืนยันคุณภาพคำตอบ
- MCP จาก registry ที่เป็น remote HTTP (streamable-http) ยังไม่ถูกแสดงในลิส เพราะ client ในเครื่องเป็นแบบ stdio
