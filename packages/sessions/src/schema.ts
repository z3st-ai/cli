/**
 * Versioned migrations, applied in order inside a transaction. `PRAGMA
 * user_version` records the applied version. Never edit a released
 * migration; add a new one.
 */
export const MIGRATIONS: readonly string[] = [
  // 1: initial schema
  `
  CREATE TABLE sessions (
    id             TEXT PRIMARY KEY,
    title          TEXT,
    status         TEXT NOT NULL CHECK (status IN ('active', 'idle', 'interrupted', 'completed', 'failed')),
    mode           TEXT NOT NULL CHECK (mode IN ('agent', 'pipeline')),
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    model_config   TEXT NOT NULL,
    project_context TEXT,
    usage          TEXT NOT NULL DEFAULT '{}',
    context_epoch  INTEGER NOT NULL DEFAULT 0,
    owner_pid      INTEGER,
    owner_host     TEXT,
    heartbeat_at   INTEGER
  );
  CREATE INDEX sessions_updated ON sessions (updated_at DESC);

  CREATE TABLE messages (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    seq           INTEGER NOT NULL,
    epoch         INTEGER NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('message', 'summary', 'recovery')),
    role          TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content       TEXT NOT NULL,
    provider_state TEXT,
    model         TEXT,
    usage         TEXT,
    stop_reason   TEXT,
    created_at    INTEGER NOT NULL,
    UNIQUE (session_id, seq)
  );
  CREATE INDEX messages_context ON messages (session_id, epoch, seq);

  CREATE TABLE tool_calls (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    call_id     TEXT NOT NULL,
    name        TEXT NOT NULL,
    input       TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'denied', 'interrupted')),
    output      TEXT,
    error       TEXT,
    permission  TEXT,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    UNIQUE (session_id, call_id)
  );
  CREATE INDEX tool_calls_session ON tool_calls (session_id, id);

  CREATE TABLE artifacts (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,
    path        TEXT,
    description TEXT,
    metadata    TEXT NOT NULL DEFAULT '{}',
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX artifacts_session ON artifacts (session_id, created_at);

  CREATE TABLE evaluations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    iteration   INTEGER NOT NULL,
    source      TEXT NOT NULL CHECK (source IN ('diagnostics', 'critique', 'comparison', 'acceptance')),
    target      TEXT NOT NULL,
    viewport    TEXT,
    passed      INTEGER,
    findings    TEXT NOT NULL,
    summary     TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX evaluations_session ON evaluations (session_id, iteration);

  CREATE TABLE iterations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    number      INTEGER NOT NULL,
    phase       TEXT NOT NULL,
    summary     TEXT NOT NULL,
    data        TEXT NOT NULL DEFAULT '{}',
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX iterations_session ON iterations (session_id, number);

  CREATE TABLE decisions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    decision    TEXT NOT NULL,
    rationale   TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX decisions_session ON decisions (session_id, id);
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;
