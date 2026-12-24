# Everyday Use Guide

This guide covers what you need to know for daily note-taking, mobile voice dictation and commuting across flaky connections.

## 1. Golden rules for worry-free notes

- **Just write or dictate as normal.** Offline edits on your phone or laptop save locally first and sync automatically as soon as your connection returns.
- **Use one sync system per vault.** Do not turn on iCloud Drive, Dropbox or Obsidian Sync on the same vault folder at the same time.
- **Keep mobile Obsidian open briefly after heavy edits.** On iPhone and iPad, iOS pauses apps in the background. Glance at the status bar for `Synced` before locking your phone if you want an edit available on another device immediately.
- **Voice dictation to ChatGPT works even when every device is offline.** Notes dictated to ChatGPT save straight to your private cloud vault and download to your phone and computer the next time you open Obsidian.

## 2. What the status bar means

- **`Synced`**: Everything on this device matches your cloud vault.
- **`Waiting for connection (saved locally)`** or **`Offline or needs attention`**: You are offline, in a tunnel or on a Wi-Fi sign-in network. Keep working; your notes are safe on your device and will upload automatically when signal returns.
- **`1 notes need attention`**: You edited the same note in two places before syncing (for example, offline on your phone and through ChatGPT at the same time). Neither version is lost.

## 3. Fixing a conflict in two taps

When two devices change the same note offline, your local note stays untouched and the other copy is saved safely in the `Semantic Engine Conflicts` folder.

1. Tap **`Semantic Engine: 1 notes need attention`** (or run **Semantic Engine: Show sync status** from the Command Palette).
2. Tap **Open** to glance at your note, then pick **Keep this device** or **Use cloud copy**. Every choice keeps a safety copy first so you cannot overwrite something by mistake.

## 4. Simple habits for voice dictation

- **Appending is safest on the move.** Ask ChatGPT to *"add this to my Daily note"* or *"create a new note in Inbox"* rather than rewriting a long existing document over patchy signal.
- **If a call drops mid-sentence, just ask *"did that save?"*** Every AI write is tracked, so ChatGPT can check whether your note saved without duplicating your paragraph.
- **Search takes a few seconds to catch up.** Newly dictated notes can be read directly right away, while meaning-based search updates within a few seconds in the background.

## 5. Good things to know (limits)

- **Lightweight attachments sync across devices (up to 10 MB per file):** Photos, receipts, PDFs, short voice notes and Canvas files are stored in your private R2 vault and sync between Mac and iPhone. Only their filename and file type (for example *"Boiler receipt (PDF)"*) are indexed for search; their binary contents are never read or sent to AI.
- **Keep videos and large archives out of your vault:** Video files are intentionally excluded so your vault stays fast and comfortably inside Cloudflare's free 10 GB tier. Keep videos and large media libraries in Apple Photos or cloud drive instead.
- **Excluded folders stay local:** Anything inside `Private`, `Templates`, `.obsidian` or `Semantic Engine Conflicts` stays strictly on your device.
- **Note size:** Keep individual Markdown notes under 256 KiB (roughly 40,000 words).
- **Frontmatter properties:** If you use `---` properties at the top of a note and include a colon inside a title (for example `title: Monday: Actions`), wrap the value in quotes (`title: "Monday: Actions"`) so Obsidian and cloud search can index it cleanly.
