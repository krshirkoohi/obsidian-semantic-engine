import { GitHubVault } from './github';
import { R2Vault } from './r2';
import { DurableVaultClient } from './vault-client';
import type { VaultScope } from './vault-do';
import type { Env } from './types';
import { HttpError } from '../shared';
export function openVault(env: Env, scope?: VaultScope) {
  if (env.STORAGE_BACKEND === 'r2') {
    if (env.VAULT_ENGINE === 'do' && env.VAULT) return new DurableVaultClient(env, scope);
    return new R2Vault(env);
  }
  if (!env.STORAGE_BACKEND || env.STORAGE_BACKEND === 'github') return new GitHubVault(env);
  throw new HttpError(503, 'Unknown vault storage backend.');
}
