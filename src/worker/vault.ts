import { GitHubVault } from './github';
import { R2Vault } from './r2';
import type { Env } from './types';
import { HttpError } from '../shared';
export function openVault(env: Env) {
  if (env.STORAGE_BACKEND === 'r2') return new R2Vault(env);
  if (!env.STORAGE_BACKEND || env.STORAGE_BACKEND === 'github') return new GitHubVault(env);
  throw new HttpError(503, 'Unknown vault storage backend.');
}
