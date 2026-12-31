-- Indexed link resolution: replaces per-link `path LIKE '%/x' OR aliases LIKE '%x%'` full scans.
-- Additive and safe for existing data. Each statement is on one line so it also runs through D1 exec.
-- basename: the last path segment without its .md extension ("Folder/My Note.md" -> "My Note").
-- It is a VIRTUAL generated column, so every existing row is covered without a rewrite; the index build is the backfill.
ALTER TABLE notes ADD COLUMN basename TEXT GENERATED ALWAYS AS (CASE WHEN lower(substr(substr(path, length(rtrim(path, replace(path, '/', ''))) + 1), -3)) = '.md' THEN substr(substr(path, length(rtrim(path, replace(path, '/', ''))) + 1), 1, length(substr(path, length(rtrim(path, replace(path, '/', ''))) + 1)) - 3) ELSE substr(path, length(rtrim(path, replace(path, '/', ''))) + 1) END) VIRTUAL;
CREATE INDEX IF NOT EXISTS notes_basename_idx ON notes(basename);
-- One row per (alias, note). Kept in step with notes by triggers, so every Worker version (old or new) maintains it.
CREATE TABLE IF NOT EXISTS note_aliases (alias TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (alias, path));
CREATE INDEX IF NOT EXISTS note_aliases_path_idx ON note_aliases(path);
-- INSERT OR REPLACE on notes does not fire delete triggers, so the insert trigger clears old rows first.
CREATE TRIGGER IF NOT EXISTS note_aliases_after_insert AFTER INSERT ON notes BEGIN DELETE FROM note_aliases WHERE path = new.path; INSERT OR IGNORE INTO note_aliases(alias, path) SELECT j.value, new.path FROM json_each(CASE WHEN json_valid(new.aliases) THEN new.aliases ELSE '[]' END) AS j WHERE j.type = 'text'; END;
CREATE TRIGGER IF NOT EXISTS note_aliases_after_update AFTER UPDATE OF path, aliases ON notes BEGIN DELETE FROM note_aliases WHERE path = old.path; INSERT OR IGNORE INTO note_aliases(alias, path) SELECT j.value, new.path FROM json_each(CASE WHEN json_valid(new.aliases) THEN new.aliases ELSE '[]' END) AS j WHERE j.type = 'text'; END;
CREATE TRIGGER IF NOT EXISTS note_aliases_after_delete AFTER DELETE ON notes BEGIN DELETE FROM note_aliases WHERE path = old.path; END;
-- Backfill aliases from existing rows.
INSERT OR IGNORE INTO note_aliases(alias, path) SELECT j.value, n.path FROM notes AS n, json_each(CASE WHEN json_valid(n.aliases) THEN n.aliases ELSE '[]' END) AS j WHERE j.type = 'text';
