# Guided Setup (For Non-Technical Users)

Set up your own private Obsidian Semantic Engine on your own Cloudflare account, install the Obsidian plugin, pair your iPhone with a QR code and connect ChatGPT or Claude.

Everything runs on your computer and deploys directly to your own Cloudflare account. Your notes never pass through any third-party service.

## What you need

1. **Node.js 22 or newer** (https://nodejs.org).
2. A **Cloudflare account** with **R2** enabled (free up to 10 GB/month; Cloudflare asks for a payment card on file to activate R2).
3. **Obsidian** installed on your computer (and optionally on iPhone or iPad).

## Option A: Local Web Wizard (easiest)

- **macOS:** Double-click `Install Semantic Engine.command` in this folder.
- **Any OS (terminal):** Run:

  ```sh
  npm ci
  npm run setup
  ```

Your browser opens a local 4-step page (`http://127.0.0.1:...`):

1. **Sign in to Cloudflare:** Click **Sign in with Cloudflare** and approve in your browser.
2. **Choose your vault:** Pick your Obsidian vault from the list (auto-detected) and choose a private server name.
3. **Deploy & install:** Click **Deploy & Install Plugin**. The wizard creates your private R2 bucket, D1 index, KV store and Vectorize index, deploys your Worker and installs the plugin into your vault.
4. **Connect your devices & AI:**
   - **Mac / desktop:** Reload Obsidian, then click **Open in Obsidian to pair** and confirm.
   - **iPhone / iPad:** Install **BRAT** in Obsidian, add `krshirkoohi/obsidian-semantic-engine` (Latest version), then scan the QR code shown in the wizard with your camera.
   - **ChatGPT / Claude:** Copy the MCP URL and Owner Connection Password from Step 4.

Your deployment config and credentials are stored privately on your computer under `~/.obsidian-semantic-engine/<your-server-name>/` (`0600` permissions), separate from this repository.

## Option B: Guided Setup MCP Server (AI-assisted)

If you prefer an AI assistant (such as Claude Desktop, Codex or Google Antigravity) to walk you through setup conversationally, register the local stdio Setup MCP server:

```json
{
  "mcpServers": {
    "obsidian-semantic-engine-setup": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/obsidian-semantic-engine/dist/setup-mcp.mjs"]
    }
  }
}
```

Run `npm ci && npm run build` once first. Then ask your AI assistant: *"Help me set up Obsidian Semantic Engine on my Cloudflare account."*

The Setup MCP server checks prerequisites, guides Cloudflare sign-in, provisions isolated resources, installs the plugin and verifies live health. It never prints raw secrets into AI chat transcripts; open `npm run setup` locally whenever you want the 1-tap pairing button or iPhone QR code.
