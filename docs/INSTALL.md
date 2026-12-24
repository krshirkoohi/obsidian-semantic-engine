# Install in Obsidian

Your deployment owner gives you a server URL and **device sync token** through a private channel. The separate owner connection password is for your AI clients. Each person needs their own private vault and deployment.

## Desktop

1. Install via **BRAT** (recommended for macOS and iOS): add `krshirkoohi/obsidian-semantic-engine` in BRAT and check for updates to receive the latest release.
2. Or download the latest `semantic-engine-<version>.zip` from [releases](https://github.com/krshirkoohi/obsidian-semantic-engine/releases) and extract it into `.obsidian/plugins/` inside your vault (`.obsidian/plugins/semantic-engine/main.js`, `manifest.json` and `styles.css`).
3. Enable community plugins in Obsidian, reload the app and enable **Semantic Engine**.
4. Open **Settings → Semantic Engine**. Enter the server URL and device sync token, then click **Test** to confirm connectivity.
5. Review the upload notice and exclusions, then enable sync.
6. Click the **Semantic Engine** status bar item (or run **Semantic Engine: Show sync status**) to monitor indexing and resolve any conflicts in one tap.

## iPhone, iPad and Android

Use BRAT on the device, or copy the plugin directory with the file tools available for the vault. Create a local vault and enter the same server URL and device token. Another sync service is not required.

Use the same vault name across devices for Obsidian deep links. The deployment's `VAULT_NAME` controls those links. Keep Obsidian open until the first sync finishes. Reopen it to receive later changes: mobile operating systems can suspend background apps.

## First sync

Local-only notes upload. Remote-only notes download. Identical notes establish a baseline. Different notes at the same path create a conflict: your local note stays in place, and the remote copy appears under **Semantic Engine Conflicts**.

The default server excludes `Private/` and `Templates/`, hidden folders and conflict copies. Markdown notes sync as notes; supported lightweight attachments up to 10 MiB sync through Obsidian with filename and type searchable only. Decide exclusions before the first upload. Back up your real vault and start with a non-sensitive test folder or a separate test vault before using real notes. Excluding a previously uploaded note does not erase stored revision history.

## Device acceptance check

Create a harmless note on device A. Sync and confirm it arrives unchanged on B. Edit on B and check A. Edit the same note differently on both and confirm a conflict without loss of either copy. Test a folder rename and a deletion. These checks remain necessary because automated tests cannot reproduce every native Obsidian and operating-system behaviour.
