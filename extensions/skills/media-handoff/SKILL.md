---
name: media-handoff
description: Move a picture from the operator's storage into a chat or app on the phone, then bring the result back to the gateway — a way of working, not a fixed script.
---

# Media handoff — picture in, picture out

The phone tools are primitives on purpose. Nothing about this routine is fixed:
the app, the storage provider and the menus change per device, so **read the
screen, choose one action, verify, repeat** instead of following a memorised list.

Three outcomes matter, in this order:

1. the intended image is attached in the chat (not a look-alike),
2. the result exists on the gateway with a real, checked path,
3. the operator can see what happened (paths + screen evidence), without surprises.

## Before acting

- `phone_ui` once to learn where you are. Note the package name and the labels you
  expect to use. If a label you expect is missing, the screen is not what you think.
- Keep a short plan: source → transport → destination. Revise it when a read
  contradicts it; do not keep pushing the same action.

## Getting the picture in

Ask the phone first, it is cheaper than guessing:

- `phone_ls` on the download and picture folders (a Drive/File app usually saves
  under `/sdcard/Download`, sometimes `/sdcard/Download/Drive`). If the file is
  already there, you are done with the fetch step.
- If the picture lives on the gateway, `phone_push` puts it into
  `/sdcard/Pictures` and rescans media, so attach pickers can see it.
- If it is only in cloud storage, open that app with `phone_open {package}` and
  drive it by labels: search or browse → the file → its download/save action →
  `phone_ls` to confirm the new file appeared.
- Attach it: tap the chat's attach control (labels vary: attach, clip, plus,
  "แนบ"), then the photo entry, then the specific image. `phone_wait` for a
  preview, a thumbnail or a file name in the composer before sending.

If the chat is a web page in a browser and its content is not exposed to
`phone_ui`, prefer the native app for that chat, or the browser's own file picker.
Say which route you took — the operator needs to know the difference.

## Getting the result out

- Find where it landed: `phone_ls` on the usual save folders, including
  app-specific ones (`/sdcard/Pictures/<App>`, `/sdcard/DCIM/<App>`). Newest first.
- `phone_pull` and read the reported byte count. A tiny file (a few KB for a
  picture, or 0 bytes) is a failure, not a picture: check the extension and size.
- If the app has no save action, look for share → save to files, or long-press the
  image for a download entry. If neither exists, stop and report the blocker with
  what was on screen — a path you cannot produce is not a success.

## Judgement calls

- Two failed attempts at the same UI action = stop. Take `phone_screen`, re-read,
  and tell the operator what is actually on screen.
- Never type account passwords or payment details. Sign-in walls are a hand-back.
- Do not claim success from a tap alone; only from a wait that matched, or a file
  that exists with a plausible size.
- Anything that leaves the phone (post, publish, send, pay) is the operator's
  decision: prepare it, show it, wait for their go-ahead.

## Report shape

Say the route (which app, which folder), the local path you produced, its size,
and anything you could not confirm. One short paragraph beats a fake checklist.
