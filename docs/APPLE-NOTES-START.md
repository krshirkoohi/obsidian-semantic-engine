# Moving from Apple Notes (10-Minute Beginner Guide)

You do **not** need a terminal, coding knowledge, or an existing Cloudflare account.

## First: what is Cloudflare?

Think of **Cloudflare** as a private cloud locker (like iCloud) that belongs solely to you. Your notes, photos and PDFs sit in your own Cloudflare account so nobody else (not even the creator of this tool) can read them, and ChatGPT can search them securely when you ask.

---

## Option A (Easiest): Let an AI agent set it up for you

If you use an AI assistant that can click through websites (such as **Muse**, **Hark Pro**, **ChatGPT Agent** or **Claude Computer Use**), paste this prompt and sit back. It will only pause when you need to type your email, password or card-on-file:

```text
Please set up Obsidian Semantic Engine for me from scratch. I am coming from Apple Notes, I am not a developer, and I do not want to use a terminal. Explain each pause simply in plain English.

1. If I do not already have a free GitHub account (github.com) and a free Cloudflare account (dash.cloudflare.com), open their sign-up pages and pause so I can create them. Remind me that Cloudflare's free tier is £0/$0 for a personal vault (they only ask for a card on file to activate free 10 GB R2 storage).
2. Open https://deploy.workers.cloudflare.com/?url=https://github.com/krshirkoohi/obsidian-semantic-engine
3. Let me choose a simple name for my private vault (for example "my-private-notes") and click "Create and Deploy". Do not rename any bindings manually; wait for the live https://...workers.dev link.
4. Open that live link (it opens /setup automatically). Pause so I can copy the generated Private Password into Apple Passwords, then click "Seal & Activate Private Vault".
5. Walk me through exporting my Apple Notes (using the free Exporter app or Obsidian Importer) and uploading my notes, photos and PDFs in Step 2 of /setup (skipping videos, which stay in Apple Photos).
6. Help me install Obsidian (obsidian.md) with a fresh empty vault (iCloud Drive OFF), install the plugin, and pair my computer using the one-tap button and my iPhone using the QR code on /setup.
7. Help me paste the ChatGPT address from Step 4 of /setup into ChatGPT Settings -> Apps / Connectors -> Add custom connector, sign in with my Private Password, and ask one test question over my imported notes.
```

---

## Option B: Do it yourself in 4 simple steps (~10 minutes)

### Step 1: Create your two free accounts (~2 minutes)
1. Create a free **GitHub** account at [github.com/signup](https://github.com/signup) (this holds your personal copy of the app so one-click updates work).
2. Create a free **Cloudflare** account at [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up).
   - *Note:* Cloudflare asks for a payment card on file to unlock the free 10 GB R2 storage tier. Normal personal note vaults stay at £0/$0 per month.

### Step 2: Click "Deploy to Cloudflare" (~2 minutes)
1. Click the **Deploy to Cloudflare** button in [README.md](../README.md).
2. Sign in with Cloudflare and GitHub when asked, give your locker a simple name (for example `my-notes`), and click **Create and Deploy**.
3. Wait 1 to 2 minutes for your green `https://...workers.dev` link.

### Step 3: Lock your vault, bring Apple Notes & pair your phone (~4 minutes)
Click your new `https://...workers.dev` link. Your browser opens **`/setup`**:
1. **Seal your vault:** Copy the generated **Private Password** into Apple Passwords and click **Seal & Activate Private Vault**.
2. **Bring Apple Notes & photos:** Export from Apple Notes using the free **Exporter** app (Mac App Store), then drop the exported notes, photos and PDFs into Step 2 of `/setup`.
3. **Pair Mac & iPhone:** Install **Obsidian** ([obsidian.md](https://obsidian.md)) with a fresh empty vault (**do not** store it in iCloud Drive), install the plugin from GitHub Releases (or BRAT on iPhone), then tap **Pair Mac / Windows in One Tap** or scan the QR code with your iPhone camera.

### Step 4: Connect ChatGPT (~2 minutes)
1. In Step 4 of `/setup`, click **Copy ChatGPT Address**.
2. Open ChatGPT -> **Settings -> Apps / Connectors -> Add custom connector**, paste the address, and sign in with your **Private Password**.
3. Ask ChatGPT a question about one of your notes or PDFs.

---

## Honest limitations (read before relying on this daily)

- **Photos, receipts and PDFs are protected (up to 10 MB each):** Images, PDFs, short voice memos and Canvas files sync safely between your devices. ChatGPT can find them by filename and file type (for example *"Boiler Receipt (PDF)"*) and give you a link to open them in Obsidian, without ever reading their binary contents.
- **Keep videos in Apple Photos:** Video files (`.mp4`, `.mov`) are intentionally excluded so your vault stays fast and inside Cloudflare's free 10 GB storage allowance.
- **Use only one sync system:** Never turn on iCloud Drive, Dropbox, OneDrive or Obsidian Sync on the same vault folder.
- **iPhone sync runs while Obsidian is open:** Dictating a note to ChatGPT works even while your phone is locked. After editing inside mobile Obsidian, keep the app open for a few seconds until the status says `Synced` (Obsidian also shows a live progress bar during large syncs).
- **Large first-day imports and Cloudflare Free Tier:** Normal daily use stays free. Importing thousands of notes in a single day can temporarily hit Cloudflare's daily Free Tier write limit (`code 7500`), which resets at midnight UTC or is lifted immediately with Cloudflare's optional $5/month Workers Paid plan.
- **Privacy guarantee:** Zero note content is ever sent as telemetry, and nobody else has access to your vault unless you explicitly turn on temporary, revocable **Support Mode** (which still shares zero note titles, paths or content).
