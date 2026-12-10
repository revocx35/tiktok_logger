import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type DB = Database.Database;

/**
 * Migrations are append-only. Never edit a migration that has shipped; add a new one.
 * Columns suffixed `_enc` hold AES-256-GCM field blobs (see crypto/keyring.ts).
 */
const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: 'initial',
    sql: `
      CREATE TABLE owner (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT NOT NULL,
        pw_salt BLOB NOT NULL,
        pw_auth_hash BLOB NOT NULL,
        public_key BLOB NOT NULL,
        privkey_pw BLOB NOT NULL,
        privkey_recovery BLOB NOT NULL,
        recovery_salt BLOB NOT NULL,
        recovery_auth_hash BLOB NOT NULL,
        totp_secret_enc BLOB,
        totp_enabled INTEGER NOT NULL DEFAULT 0,
        totp_last_step INTEGER,
        failed_logins INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        created_at INTEGER NOT NULL,
        password_changed_at INTEGER NOT NULL
      );

      CREATE TABLE sessions (
        id_hash BLOB PRIMARY KEY,
        privkey_enc BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        ip TEXT,
        user_agent TEXT
      );

      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        event TEXT NOT NULL,
        ip TEXT,
        detail TEXT
      );
      CREATE INDEX audit_log_ts ON audit_log (ts);

      CREATE TABLE app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE data_keys (
        id INTEGER PRIMARY KEY,
        eph_pub BLOB NOT NULL,
        wrapped BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE media (
        id INTEGER PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        key_id INTEGER NOT NULL REFERENCES data_keys (id),
        mime_enc BLOB,
        filename_enc BLOB,
        size INTEGER NOT NULL,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE chats (
        id TEXT PRIMARY KEY,                 -- TikTok thread id (thread_fbid)
        kind TEXT NOT NULL,                  -- user | group
        thread_id TEXT,                      -- TikTok's long thread id (needed to unsend / mark seen)
        peer_id TEXT,                        -- one-to-one chats: the other person's messaging id
        name_enc BLOB,
        last_ts INTEGER,
        folder TEXT,                         -- NULL = inbox; otherwise TikTok's folder name (e.g. message requests)
        pinned INTEGER NOT NULL DEFAULT 0,
        muted INTEGER NOT NULL DEFAULT 0,
        removed_at INTEGER,
        avatar_media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
        avatar_checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX chats_last_ts ON chats (last_ts);

      CREATE TABLE contacts (
        id TEXT PRIMARY KEY,                 -- TikTok user id (the uid in messages)
        user_id TEXT,                        -- TikTok user id, when it differs from the messaging id
        username_enc BLOB,
        name_enc BLOB,
        is_me INTEGER NOT NULL DEFAULT 0,
        is_verified INTEGER NOT NULL DEFAULT 0,
        avatar_media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
        avatar_checked_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,                 -- TikTok message id; album parts get "~<n>" appended
        alt_id TEXT,                         -- TikTok's id for a message first stored under a synthetic id
        dedupe_key TEXT,                     -- content identity: merges the DOM's and the network's view
        chat_id TEXT NOT NULL,
        sender_id TEXT,
        from_me INTEGER NOT NULL DEFAULT 0,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        body_enc BLOB,
        meta_enc BLOB,
        quoted_id TEXT,
        media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
        media_status TEXT NOT NULL DEFAULT 'none',
        media_attempts INTEGER NOT NULL DEFAULT 0,
        media_size INTEGER,
        media_w INTEGER,
        media_h INTEGER,
        media_duration INTEGER,
        album_index INTEGER,
        album_count INTEGER,
        is_view_once INTEGER NOT NULL DEFAULT 0,
        is_forwarded INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER,
        ack INTEGER,
        deleted_at INTEGER,
        deleted_by TEXT,
        edited_at INTEGER,
        last_edit_key TEXT,
        source TEXT NOT NULL,
        captured_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX messages_chat_ts ON messages (chat_id, ts);
      CREATE INDEX messages_deleted ON messages (deleted_at) WHERE deleted_at IS NOT NULL;
      CREATE INDEX messages_media_pending ON messages (media_status) WHERE media_status = 'pending';
      CREATE INDEX messages_media_id ON messages (media_id) WHERE media_id IS NOT NULL;
      CREATE INDEX messages_alt_id ON messages (alt_id) WHERE alt_id IS NOT NULL;
      CREATE INDEX messages_dedupe ON messages (dedupe_key) WHERE dedupe_key IS NOT NULL;

      CREATE TABLE message_edits (
        id INTEGER PRIMARY KEY,
        message_id TEXT NOT NULL,
        body_enc BLOB,
        captured_at INTEGER NOT NULL
      );
      CREATE INDEX message_edits_msg ON message_edits (message_id);

      CREATE TABLE reactions (
        message_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        emoji_enc BLOB,
        ts INTEGER NOT NULL,
        removed_at INTEGER,
        PRIMARY KEY (message_id, sender_id)
      );
    `,
  },
  {
    id: 2,
    name: 'pending_claim',
    // Multi-user: an account the admin created (mode 'new', no owner row yet) or whose password the admin reset
    // (mode 'reset', owner row kept). The user proves the temporary password and sets their own.
    sql: `
      CREATE TABLE pending_claim (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('new', 'reset')),
        salt BLOB NOT NULL,
        auth_hash BLOB NOT NULL,
        failed_logins INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        created_at INTEGER NOT NULL
      );
    `,
  },
  {
    id: 3,
    name: 'stories',
    // Story logging (off by default, see tt/stories.ts): the authors seen in TikTok's stories bar and every story
    // item captured for them. Media is an ordinary encrypted media file; deleting a story keeps its file reference
    // only until the retention sweep removes both.
    sql: `
      CREATE TABLE story_users (
        id TEXT PRIMARY KEY,                 -- TikTok user id
        username_enc BLOB,
        name_enc BLOB,
        avatar_url TEXT,                     -- signed CDN link (refreshed on every pass)
        avatar_media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
        avatar_checked_at INTEGER,
        last_story_at INTEGER,               -- newest story time (ms) captured for this author
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE stories (
        id TEXT PRIMARY KEY,                 -- TikTok story item id
        user_id TEXT NOT NULL,
        type TEXT NOT NULL,                  -- image | video
        taken_at INTEGER NOT NULL,
        expires_at INTEGER,
        media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
        mime_enc BLOB,
        likes INTEGER,
        plays INTEGER,
        status TEXT NOT NULL,                -- pending | downloaded | failed | too_large
        attempts INTEGER NOT NULL DEFAULT 0,
        captured_at INTEGER NOT NULL
      );
      CREATE INDEX stories_taken ON stories (taken_at);
      CREATE INDEX stories_user ON stories (user_id, taken_at);
      CREATE INDEX stories_status ON stories (status);
    `,
  },
  {
    id: 4,
    name: 'auto_messages',
    // Auto messages / streak keeper (tt/autoMessages.ts). The worker must read the texts with nobody logged in, so
    // payload_enc (name + texts) is sealed with the tenant's auto-message key file (automsg.key next to the DB), not
    // with the owner's public key. Runs keep no text, only status per conversation.
    sql: `
      CREATE TABLE auto_messages (
        id TEXT PRIMARY KEY,                 -- random hex
        payload_enc BLOB NOT NULL,           -- AES-256-GCM(automsg.key): {"name","messages"}
        chat_ids TEXT NOT NULL,              -- JSON array of chat ids
        config TEXT NOT NULL,                -- JSON: schedule, timeZone, jitterSeconds, skipIfSentToday
        enabled INTEGER NOT NULL DEFAULT 1,
        next_base_at INTEGER,                -- the scheduled time of the next run (without the random delay)
        next_run_at INTEGER,                 -- next_base_at + random delay
        last_run_at INTEGER,
        last_status TEXT,
        last_detail TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE auto_message_runs (
        id INTEGER PRIMARY KEY,
        job_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        chat_id TEXT NOT NULL,
        status TEXT NOT NULL,                -- sent | skipped | failed
        detail TEXT
      );
      CREATE INDEX auto_message_runs_at ON auto_message_runs (at);
    `,
  },
];

export function openDb(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
  // Overwrite deleted content with zeros (matters for wipe / recovery-key rotation).
  db.pragma('secure_delete = ON');
  migrate(db);
  if (file !== ':memory:') {
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      try {
        fs.chmodSync(f, 0o600);
      } catch {
        /* may not exist yet */
      }
    }
  }
  return db;
}

export function migrate(db: DB): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
  const applied = new Set(
    (db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[]).map((r) => r.id),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(m.id, m.name, Date.now());
    })();
  }
}
