import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncClass } from 'node:sqlite';

// Vite/Vitest 5 还不认识 node:sqlite 这个内置模块，用 createRequire 绕开静态解析；
// 运行时仍然使用 Node 自带的 SQLite，不引入原生扩展依赖。
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as { DatabaseSync: typeof DatabaseSyncClass };

/** 一条落库的聊天消息 */
export interface StoredChatMessage {
  id: number;
  account: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

/** 用于提示词上下文的问答对 */
export interface ChatTurn {
  question: string;
  answer: string;
}

export interface ChatStoreOptions {
  /** 数据库文件路径；`:memory:` 表示仅进程内保存（测试用） */
  path: string;
}

/**
 * AI 对话的 SQLite 持久化。
 *
 * 只保存账号名、角色、正文和时间，不保存任何模型密钥或市场快照；
 * 页面刷新 / 服务重启后可以按账号恢复历史对话。
 */
export class ChatStore {
  private readonly db: DatabaseSyncClass;
  private readonly insertStmt;
  private readonly listStmt;
  private readonly recentStmt;
  private readonly clearStmt;
  private readonly clearAllStmt;

  constructor(options: ChatStoreOptions) {
    const path = options.path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // 文件库开启 WAL，读写并发更稳；内存库忽略即可
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_messages_account_id
        ON chat_messages (account, id);
    `);
    this.insertStmt = this.db.prepare(
      'INSERT INTO chat_messages (account, role, content, created_at) VALUES (?, ?, ?, ?)',
    );
    this.listStmt = this.db.prepare(
      `SELECT id, account, role, content, created_at
         FROM (
           SELECT id, account, role, content, created_at
             FROM chat_messages
            WHERE account = ?
            ORDER BY id DESC
            LIMIT ?
         )
        ORDER BY id ASC`,
    );
    this.recentStmt = this.db.prepare(
      `SELECT role, content
         FROM chat_messages
        WHERE account = ?
        ORDER BY id DESC
        LIMIT ?`,
    );
    this.clearStmt = this.db.prepare('DELETE FROM chat_messages WHERE account = ?');
    this.clearAllStmt = this.db.prepare('DELETE FROM chat_messages');
  }

  add(account: string, role: 'user' | 'assistant', content: string): StoredChatMessage {
    const createdAt = Date.now();
    const result = this.insertStmt.run(account, role, content, createdAt);
    return {
      id: Number(result.lastInsertRowid),
      account,
      role,
      content,
      createdAt: new Date(createdAt).toISOString(),
    };
  }

  /** 按时间正序返回该账号最近的 limit 条消息 */
  list(account: string, limit = 200): StoredChatMessage[] {
    const rows = this.listStmt.all(account, limit) as Array<{
      id: number;
      account: string;
      role: 'user' | 'assistant';
      content: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      account: r.account,
      role: r.role,
      content: r.content,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  /** 最近的 N 轮完整问答（丢弃没有回复的孤立提问） */
  recentTurns(account: string, limit: number): ChatTurn[] {
    const rows = this.recentStmt.all(account, limit * 2) as Array<{ role: 'user' | 'assistant'; content: string }>;
    const ordered = rows.reverse();
    const turns: ChatTurn[] = [];
    let pending: string | null = null;
    for (const row of ordered) {
      if (row.role === 'user') {
        pending = row.content;
      } else if (pending !== null) {
        turns.push({ question: pending, answer: row.content });
        pending = null;
      }
    }
    return turns.slice(-limit);
  }

  clear(account: string): void {
    this.clearStmt.run(account);
  }

  clearAll(): void {
    this.clearAllStmt.run();
  }

  close(): void {
    this.db.close();
  }
}