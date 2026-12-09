import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncClass } from 'node:sqlite';
import type { SessionSnapshot } from './sessionSnapshot.js';

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as { DatabaseSync: typeof DatabaseSyncClass };

export interface StoredSession {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  phase: string;
  snapshot: SessionSnapshot;
}

export interface SessionStoreOptions {
  path: string;
}

/** JSON 不能直接序列化 bigint；历史账单金额按“分”转成普通数字保存。 */
function serialize(snapshot: SessionSnapshot): string {
  return JSON.stringify(snapshot, (_key, value) => (typeof value === 'bigint' ? Number(value) : value));
}

const BIGINT_TAG = '__bigint';

/** 实时场次里含 bigint（账单金额），JSON 需要显式打标才能无损往返 */
const liveReplacer = (_key: string, value: unknown): unknown =>
  typeof value === 'bigint' ? { [BIGINT_TAG]: value.toString() } : value;

const liveReviver = (_key: string, value: unknown): unknown => {
  if (value && typeof value === 'object' && BIGINT_TAG in (value as Record<string, unknown>)) {
    return BigInt((value as Record<string, string>)[BIGINT_TAG]!);
  }
  return value;
};

/** 场次历史快照的 SQLite 持久化。
 *
 * 同一场次按 id 覆盖保存（申报/出清/结算推进时刷新快照），
 * 查询页按创建时间倒序展示历史场次。
 */
export class SessionStore {
  private readonly db: DatabaseSyncClass;
  private readonly upsertStmt;
  private readonly listStmt;
  private readonly getStmt;
  private readonly saveLiveStmt;
  private readonly loadLiveStmt;

  constructor(options: SessionStoreOptions) {
    const path = options.path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS game_sessions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        phase TEXT NOT NULL,
        snapshot TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_game_sessions_created
        ON game_sessions (created_at DESC);
      CREATE TABLE IF NOT EXISTS live_game (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        updated_at INTEGER NOT NULL,
        state TEXT NOT NULL
      );
    `);
    this.upsertStmt = this.db.prepare(`
      INSERT INTO game_sessions (id, name, created_at, updated_at, phase, snapshot)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        updated_at = excluded.updated_at,
        phase = excluded.phase,
        snapshot = excluded.snapshot
    `);
    this.listStmt = this.db.prepare(
      `SELECT id, name, created_at, updated_at, phase, snapshot
         FROM game_sessions
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?`,
    );
    this.getStmt = this.db.prepare(
      `SELECT id, name, created_at, updated_at, phase, snapshot
         FROM game_sessions
        WHERE id = ?`,
    );
    this.saveLiveStmt = this.db.prepare(`
      INSERT INTO live_game (id, updated_at, state)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        updated_at = excluded.updated_at,
        state = excluded.state
    `);
    this.loadLiveStmt = this.db.prepare('SELECT state FROM live_game WHERE id = 1');
  }

  save(snapshot: SessionSnapshot): void {
    this.upsertStmt.run(
      snapshot.id,
      snapshot.name,
      snapshot.createdAt,
      snapshot.updatedAt,
      snapshot.phase,
      serialize(snapshot),
    );
  }

  list(limit = 100): StoredSession[] {
    return (this.listStmt.all(limit) as unknown as SessionRow[]).map(toRecord);
  }

  get(id: string): StoredSession | null {
    const row = this.getStmt.get(id) as unknown as SessionRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** 保存「当前正在进行的场次」完整状态（单行覆盖） */
  saveLive(state: unknown, updatedAt = Date.now()): void {
    this.saveLiveStmt.run(updatedAt, JSON.stringify(state, liveReplacer));
  }

  /** 读取当前场次完整状态；没有则返回 null */
  loadLive<T = unknown>(): T | null {
    const row = this.loadLiveStmt.get() as { state: string } | undefined;
    return row ? (JSON.parse(row.state, liveReviver) as T) : null;
  }

  close(): void {
    this.db.close();
  }
}

interface SessionRow {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  phase: string;
  snapshot: string;
}

function toRecord(row: SessionRow): StoredSession {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    phase: row.phase,
    snapshot: JSON.parse(row.snapshot) as SessionSnapshot,
  };
}