import { DatabaseSync, backup } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Actor, Event } from '../../core/src/types.ts';

const schema = `
CREATE TABLE projects (id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)));
CREATE TABLE scopes (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  parent_id TEXT REFERENCES scopes(id), body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE INDEX scopes_project ON scopes(project_id);
CREATE TABLE sources (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE TABLE atoms (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  scope_id TEXT NOT NULL REFERENCES scopes(id), body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE INDEX atoms_scope ON atoms(scope_id);
CREATE UNIQUE INDEX active_atom_key ON atoms(scope_id, json_extract(body, '$.key'))
  WHERE json_extract(body, '$.status') = 'active';
CREATE TABLE atom_versions (
  atom_id TEXT NOT NULL REFERENCES atoms(id), version INTEGER NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)), PRIMARY KEY(atom_id, version)
);
CREATE TABLE edges (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  from_id TEXT NOT NULL REFERENCES atoms(id), to_id TEXT NOT NULL REFERENCES atoms(id),
  body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE TABLE proposals (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  scope_id TEXT NOT NULL REFERENCES scopes(id), body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE TABLE receipts (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  scope_id TEXT NOT NULL REFERENCES scopes(id), body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  scope_id TEXT NOT NULL REFERENCES scopes(id), receipt_id TEXT NOT NULL REFERENCES receipts(id),
  previous_id TEXT UNIQUE REFERENCES sessions(id), body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
  body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE TABLE events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, aggregate_id TEXT NOT NULL,
  actor TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE outbox (
  sequence INTEGER PRIMARY KEY REFERENCES events(sequence), status TEXT NOT NULL DEFAULT 'pending'
);
PRAGMA user_version = 1;
`;

export type Table = 'projects' | 'scopes' | 'sources' | 'atoms' | 'edges' | 'proposals' | 'receipts' | 'sessions' | 'messages' | 'profiles' | 'scope_settings' | 'runs' | 'maintenance_jobs' | 'scope_teams' | 'coordination_jobs';
export const id = (prefix: string): string => `${prefix}_${randomUUID()}`;
export const now = (): string => new Date().toISOString();

// SQL identifiers are internal literals; user values always use bound parameters.
export class Store {
  #db: DatabaseSync;
  constructor(path = ':memory:') {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    const version = this.#db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (version.user_version > 4) { this.#db.close(); throw new Error('Database schema is newer than this application'); }
    if (version.user_version >= 1 && version.user_version < 4 && path !== ':memory:') this.#db.prepare('VACUUM INTO ?').run(`${path}.pre-v4-${Date.now()}.db`);
    if (version.user_version === 0) this.transaction(() => this.#db.exec(schema));
    if (version.user_version < 2) this.transaction(() => this.#db.exec(`
      CREATE TABLE profiles(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)));
      CREATE TABLE scope_settings(id TEXT PRIMARY KEY REFERENCES scopes(id), body TEXT NOT NULL CHECK(json_valid(body)));
      CREATE TABLE runs(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), scope_id TEXT NOT NULL REFERENCES scopes(id), session_id TEXT NOT NULL REFERENCES sessions(id), body TEXT NOT NULL CHECK(json_valid(body)));
      CREATE INDEX runs_scope ON runs(scope_id);
      CREATE TABLE run_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), type TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE VIRTUAL TABLE atom_search USING fts5(atom_id UNINDEXED, project_id UNINDEXED, scope_id UNINDEXED, content, tokenize='unicode61');
      PRAGMA user_version = 2;
    `));
    if (version.user_version < 3) this.transaction(() => this.#db.exec(`
      CREATE TABLE maintenance_jobs(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), scope_id TEXT NOT NULL REFERENCES scopes(id), body TEXT NOT NULL CHECK(json_valid(body)));
      CREATE INDEX maintenance_jobs_scope ON maintenance_jobs(scope_id);
      PRAGMA user_version = 3;
    `));
    if (version.user_version < 4) this.transaction(() => this.#db.exec(`
      CREATE TABLE scope_teams(id TEXT PRIMARY KEY REFERENCES scopes(id), body TEXT NOT NULL CHECK(json_valid(body)));
      CREATE TABLE coordination_jobs(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), scope_id TEXT NOT NULL REFERENCES scopes(id), body TEXT NOT NULL CHECK(json_valid(body)));
      CREATE INDEX coordination_jobs_scope ON coordination_jobs(scope_id);
      PRAGMA user_version = 4;
    `));
  }
  close(): void { this.#db.close(); }
  transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  get<T>(table: Table, key: string): T {
    const row = this.#db.prepare(`SELECT body FROM ${table} WHERE id = ?`).get(key) as { body: string } | undefined;
    if (!row) throw new Error(`${table}: ${key} not found`);
    return JSON.parse(row.body) as T;
  }
  all<T>(table: Table, field?: 'project_id' | 'scope_id' | 'session_id', value?: string): T[] {
    const query = this.#db.prepare(`SELECT body FROM ${table}${field ? ` WHERE ${field} = ?` : ''} ORDER BY rowid`);
    const rows = field ? query.all(value!) : query.all();
    return rows.map(row => JSON.parse(row.body as string) as T);
  }
  insert<T extends { id: string }>(table: Table, body: T, refs: Record<string, string | null> = {}): void {
    const columns = ['id', ...Object.keys(refs), 'body'];
    this.#db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(body.id, ...Object.values(refs), JSON.stringify(body));
  }
  update<T extends { id: string }>(table: Table, body: T): void {
    const result = this.#db.prepare(`UPDATE ${table} SET body = ? WHERE id = ?`).run(JSON.stringify(body), body.id);
    if (result.changes !== 1) throw new Error(`${table}: missing update target`);
  }
  removeEdge(edgeId: string): void { this.#db.prepare('DELETE FROM edges WHERE id = ?').run(edgeId); }
  version(atom: { id: string; version: number }): void {
    this.#db.prepare('INSERT INTO atom_versions(atom_id, version, body) VALUES (?, ?, ?)')
      .run(atom.id, atom.version, JSON.stringify(atom));
  }
  history<T>(atomId: string): T[] {
    return this.#db.prepare('SELECT body FROM atom_versions WHERE atom_id = ? ORDER BY version').all(atomId)
      .map(row => JSON.parse(row.body as string) as T);
  }
  event(type: string, aggregateId: string, actor: Actor, data: unknown): void {
    const result = this.#db.prepare('INSERT INTO events(type, aggregate_id, actor, data, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(type, aggregateId, JSON.stringify(actor), JSON.stringify(data), now());
    this.#db.prepare('INSERT INTO outbox(sequence) VALUES (?)').run(result.lastInsertRowid);
  }
  events(): Event[] {
    return this.#db.prepare('SELECT * FROM events ORDER BY sequence').all().map(row => ({
      sequence: Number(row.sequence), type: String(row.type), aggregateId: String(row.aggregate_id),
      actor: JSON.parse(String(row.actor)) as Actor, data: JSON.parse(String(row.data)), createdAt: String(row.created_at),
    }));
  }
  pendingEvents(): number {
    return Number(this.#db.prepare("SELECT count(*) AS count FROM outbox WHERE status = 'pending'").get()!.count);
  }
  runEvent(runId: string, type: string, text: string): void {
    this.#db.prepare('INSERT INTO run_events(run_id,type,text,created_at) VALUES (?,?,?,?)').run(runId,type,text,now());
  }
  runEvents(runId: string) {
    return this.#db.prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY sequence').all(runId).map(row => ({
      sequence: Number(row.sequence), runId: String(row.run_id), type: String(row.type), text: String(row.text), createdAt: String(row.created_at),
    }));
  }
  projectIndex(): number {
    if (!this.pendingEvents()) return 0;
    return this.transaction(() => {
      this.#db.exec("DELETE FROM atom_search; INSERT INTO atom_search SELECT id, project_id, scope_id, json_extract(body,'$.content') FROM atoms WHERE json_extract(body,'$.status') = 'active';");
      return Number(this.#db.prepare("UPDATE outbox SET status = 'done' WHERE status = 'pending'").run().changes);
    });
  }
  search(projectId: string, query: string): string[] {
    const terms = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 20) ?? [];
    if (!terms.length) return [];
    const expression = terms.map(term => `"${term}"*`).join(' OR ');
    return this.#db.prepare('SELECT atom_id FROM atom_search WHERE atom_search MATCH ? AND project_id = ? ORDER BY rank LIMIT 100').all(expression, projectId).map(row => String(row.atom_id));
  }
  async backup(path: string): Promise<void> { await backup(this.#db, path); }
}
