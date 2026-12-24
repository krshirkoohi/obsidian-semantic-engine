import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { APP_VERSION } from '../shared';
import {
  checkCloudflareAuth,
  discoverObsidianVaults,
  installObsidianPlugin,
  listLocalDeployments,
  provisionAndDeploy,
  readDeploymentCredentials,
  startCloudflareLogin,
  validateWorkerName,
  verifyDeployment,
} from './core';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const mutating = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

export function createSetupMcpServer(rootDir?: string) {
  const server = new McpServer(
    { name: 'obsidian-semantic-engine-setup', version: APP_VERSION },
    {
      instructions:
        'Guide the user step by step to deploy their own private Obsidian Semantic Engine on Cloudflare and connect Obsidian (macOS/iOS) and AI clients. ' +
        'Start with check_setup_status. Always confirm the Worker name, vault path and write preference before calling deploy_semantic_engine. ' +
        'Never ask the user to paste secrets into chat; direct them to the local Web Wizard (npm run setup) for 1-tap pairing and iPhone QR codes.',
    },
  );

  const register = (name: string, description: string, schema: z.ZodType<any>, annotations: typeof readOnly, fn: (args: any) => Promise<unknown>) => {
    server.registerTool(name, { description, inputSchema: schema as any, annotations }, async (args: any) => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify(await fn(args), null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: e instanceof Error ? e.message : 'Setup step failed.' }] };
      }
    });
  };

  register(
    'check_setup_status',
    'Inspect local prerequisites: Node.js version, Cloudflare login status, detected workers.dev subdomain, discovered Obsidian vaults and existing local deployments.',
    z.object({}),
    readOnly,
    async () => {
      const [cloudflare, vaults, deployments] = await Promise.all([
        checkCloudflareAuth(),
        discoverObsidianVaults(),
        listLocalDeployments(rootDir),
      ]);
      return {
        version: APP_VERSION,
        node: process.version,
        cloudflare,
        vaults,
        deployments,
      };
    },
  );

  register(
    'start_cloudflare_login',
    'Open the browser for Cloudflare OAuth sign-in via Wrangler and return the resulting login status.',
    z.object({}),
    mutating,
    async () => {
      await startCloudflareLogin();
      return { cloudflare: await checkCloudflareAuth() };
    },
  );

  register(
    'deploy_semantic_engine',
    'Provision isolated Cloudflare R2, D1, KV and Vectorize resources and deploy the Semantic Engine Worker for a named deployment. Credentials are saved locally with 0600 permissions and never returned in chat.',
    z.object({
      worker_name: z.string().min(2).max(49),
      vault_name: z.string().min(1).max(200).default('My Vault'),
      public_url: z.string().url().optional(),
      enable_writes: z.boolean().default(false),
      excluded_prefixes: z.string().max(2000).optional(),
    }),
    mutating,
    async ({ worker_name, vault_name, public_url, enable_writes, excluded_prefixes }) => {
      const logs: string[] = [];
      const result = await provisionAndDeploy(
        {
          workerName: validateWorkerName(worker_name),
          vaultName: vault_name,
          publicUrl: public_url,
          enableWrites: enable_writes,
          excludedPrefixes: excluded_prefixes,
          rootDir,
        },
        line => logs.push(line),
      );
      return { ...result, logs, next_step: 'Run install_plugin_to_vault for the local Obsidian vault, or run "npm run setup" for 1-tap Mac pairing and the iPhone QR code.' };
    },
  );

  register(
    'install_plugin_to_vault',
    'Install the Semantic Engine plugin files into a local Obsidian vault, configure the server URL and enable it in community-plugins.json.',
    z.object({
      vault_path: z.string().min(1).max(1000),
      server_url: z.string().url(),
    }),
    mutating,
    async ({ vault_path, server_url }) => {
      const result = await installObsidianPlugin({ vaultPath: vault_path, serverUrl: server_url });
      return {
        ...result,
        next_step: 'Reload Obsidian. Run "npm run setup" to open the local Web Wizard for 1-tap pairing on Mac and QR-code pairing on iPhone/iPad.',
      };
    },
  );

  register(
    'verify_deployment',
    'Run read-only live checks (/health, /api/config and /api/status) against a local deployment.',
    z.object({ worker_name: z.string().min(2).max(49) }),
    readOnly,
    async ({ worker_name }) => {
      const creds = await readDeploymentCredentials(worker_name, rootDir);
      return verifyDeployment(creds.server, creds.deviceSyncToken);
    },
  );

  register(
    'get_connection_guide',
    'Return non-secret connection instructions (MCP URL, iOS BRAT setup, credentials file path and local Web Wizard command) for a deployed instance.',
    z.object({ worker_name: z.string().min(2).max(49) }),
    readOnly,
    async ({ worker_name }) => {
      const list = await listLocalDeployments(rootDir);
      const item = list.find(d => d.workerName === worker_name);
      if (!item) throw new Error(`No local deployment named "${worker_name}" was found.`);
      return {
        ...item,
        ios_brat_repo: 'krshirkoohi/obsidian-semantic-engine',
        local_wizard_command: 'npm run setup',
        note: 'Secrets stay in credentials.json on this computer. Open the local Web Wizard (npm run setup) to pair Mac with one click or scan the iPhone QR code.',
      };
    },
  );

  return server;
}

export async function runSetupMcp() {
  const server = createSetupMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runSetupMcp();
}
