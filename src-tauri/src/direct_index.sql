PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA cache_size=-16384;
PRAGMA temp_store=MEMORY;
PRAGMA secure_delete=OFF;

CREATE TABLE IF NOT EXISTS scans (
    project INTEGER NOT NULL,
    parent TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY(project, parent)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS records (
    id INTEGER PRIMARY KEY,
    project INTEGER NOT NULL,
    parent TEXT NOT NULL,
    iid INTEGER NOT NULL,
    note INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    thread TEXT,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    updated TEXT NOT NULL,
    seen TEXT NOT NULL DEFAULT '',
    stamp TEXT NOT NULL DEFAULT '',
    note_count INTEGER,
    pending INTEGER NOT NULL DEFAULT 0,
    issue TEXT,
    UNIQUE(project, parent, iid, note)
);
CREATE INDEX IF NOT EXISTS records_ref ON records(parent, iid) WHERE note=0;
CREATE INDEX IF NOT EXISTS records_update ON records(updated DESC, project, iid) WHERE issue IS NOT NULL;
CREATE INDEX IF NOT EXISTS records_project_update ON records(project, updated DESC, iid) WHERE issue IS NOT NULL;
CREATE INDEX IF NOT EXISTS notes_pending ON records(updated DESC, project, parent, iid) WHERE note=0 AND pending=1;
CREATE INDEX IF NOT EXISTS private_issues ON records(project,iid) WHERE parent='issue' AND note=0 AND issue IS NOT NULL AND json_extract(issue,'$.confidential')=1;

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(title, content, content='records', content_rowid='id', tokenize='unicode61 remove_diacritics 2', prefix='2 3');
CREATE VIRTUAL TABLE IF NOT EXISTS vocabulary USING fts5vocab(search_fts, row);
CREATE TRIGGER IF NOT EXISTS search_add AFTER INSERT ON records BEGIN
    INSERT INTO search_fts(rowid, title, content) VALUES(new.id, new.title, new.content);
END;
CREATE TRIGGER IF NOT EXISTS search_remove AFTER DELETE ON records BEGIN
    INSERT INTO search_fts(search_fts, rowid, title, content) VALUES('delete', old.id, old.title, old.content);
END;
CREATE TRIGGER IF NOT EXISTS search_change AFTER UPDATE OF title, content ON records
WHEN old.title<>new.title OR old.content<>new.content BEGIN
    INSERT INTO search_fts(search_fts, rowid, title, content) VALUES('delete', old.id, old.title, old.content);
    INSERT INTO search_fts(rowid, title, content) VALUES(new.id, new.title, new.content);
END;
