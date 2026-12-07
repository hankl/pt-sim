import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Account {
  name: string;
  password: string;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

/** token 用 HMAC 签名，服务重启不掉线（密钥落盘，首次自动生成） */
function loadSecret(): Buffer {
  const p = join(__dirname, '..', '.pt-secret');
  if (existsSync(p)) return readFileSync(p);
  const s = randomBytes(32);
  writeFileSync(p, s, { mode: 0o600 });
  return s;
}

/**
 * 极简口令登录。定位是「局域网内几个人一起练习」，不追求生产级安全：
 * 口令明文比对、token 无过期。部署到公网前请自行加 TTL 与 HTTPS。
 */
export class Auth {
  private readonly accounts = new Map<string, string>();
  private readonly secret = loadSecret();

  constructor(accounts: readonly Account[]) {
    for (const a of accounts) this.accounts.set(a.name, a.password);
  }

  list(): string[] {
    return [...this.accounts.keys()];
  }

  private sign(name: string): string {
    return createHmac('sha256', this.secret).update(name).digest('base64url');
  }

  login(name: string, password: string): string | null {
    const expect = this.accounts.get(name);
    if (!expect || expect !== password) return null;
    return `${encodeURIComponent(name)}.${this.sign(name)}`;
  }

  whoami(token: string | undefined): string | null {
    if (!token) return null;
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return null;
    const name = decodeURIComponent(token.slice(0, dot));
    const given = Buffer.from(token.slice(dot + 1));
    const expect = Buffer.from(this.sign(name));
    if (given.length !== expect.length) return null;
    if (!timingSafeEqual(given, expect)) return null;
    return this.accounts.has(name) ? name : null;
  }

  logout(): void {
    /* 无状态 token，退出由前端清理即可 */
  }
}
