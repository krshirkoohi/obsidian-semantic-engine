-- Phase 3: Additive tenant/vault scope columns and incremental link-resolution index.
-- Backward-compatible with existing single-owner D1 databases (all defaults = 'default').
ALTER TABLE notes ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE notes ADD COLUMN vault_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE chunks ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE chunks ADD COLUMN vault_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE links ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE links ADD COLUMN vault_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE raw_links ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE raw_links ADD COLUMN vault_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE index_errors ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE index_errors ADD COLUMN vault_id TEXT NOT NULL DEFAULT 'default';

CREATE INDEX IF NOT EXISTS notes_scope_active_idx ON notes(tenant_id, vault_id, active);
CREATE INDEX IF NOT EXISTS raw_links_target_idx ON raw_links(target);
