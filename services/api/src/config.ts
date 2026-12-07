import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface UserConfig {
  name: string;
  /** 不上密码时用 defaultPassword */
  password?: string;
  /** 指定队伍（GEN1..GEN30 / RET1..RET30）；缺省自动分配 */
  team?: string;
  role?: 'GEN' | 'RET';
}

export interface GameConfig {
  totalTeams: number;
  genTeams: number;
  retTeams: number;
  defaultPassword: string;
  users: UserConfig[];
  /** 机器人是否自动视为「已申报」（默认 true） */
  botAutoReady: boolean;
}

function readConfigFile(): Partial<GameConfig> {
  try {
    const raw = readFileSync(join(__dirname, '..', 'config', 'game.json'), 'utf8');
    return JSON.parse(raw) as Partial<GameConfig>;
  } catch {
    return {};
  }
}

/**
 * 配置优先级：环境变量 > config/game.json > 内置默认。
 *
 *   PT_USERS=pc1,pc2,pc3        人类账号（缺省用配置文件）
 *   PT_PASSWORD=Jsf@2026        统一密码
 *   PT_USER_TEAMS=GEN1,GEN2,RET1  逐一对应用户的队伍（可省略，自动分配）
 *   PT_TOTAL_TEAMS=60
 */
export function loadGameConfig(): GameConfig {
  const file = readConfigFile();
  const cfg: GameConfig = {
    totalTeams: Number(process.env.PT_TOTAL_TEAMS ?? file.totalTeams ?? 60),
    genTeams: file.genTeams ?? 30,
    retTeams: file.retTeams ?? 30,
    defaultPassword: process.env.PT_PASSWORD ?? file.defaultPassword ?? 'Jsf@2026',
    users: file.users ?? [{ name: 'pc1' }, { name: 'pc2' }, { name: 'pc3' }],
    botAutoReady: file.botAutoReady ?? true,
  };

  const envUsers = process.env.PT_USERS?.trim();
  if (envUsers) {
    const names = envUsers.split(',').map((s) => s.trim()).filter(Boolean);
    const teams = (process.env.PT_USER_TEAMS ?? '').split(',').map((s) => s.trim());
    cfg.users = names.map((name, i) => ({ name, ...(teams[i] ? { team: teams[i] } : {}) }));
  } else if (process.env.PT_USER_TEAMS) {
    const teams = process.env.PT_USER_TEAMS.split(',').map((s) => s.trim());
    cfg.users = cfg.users.map((u, i) => (teams[i] ? { ...u, team: teams[i] } : u));
  }

  return cfg;
}

/** 把人类账号分配到具体队伍：显式指定优先，其余按 GEN 优先、再 RET 的顺序填空 */
export function assignTeams(cfg: GameConfig): Array<UserConfig & { team: string; role: 'GEN' | 'RET' }> {
  const genPool = Array.from({ length: cfg.genTeams }, (_, i) => `GEN${i + 1}`);
  const retPool = Array.from({ length: cfg.retTeams }, (_, i) => `RET${i + 1}`);
  const used = new Set<string>();
  const out: Array<UserConfig & { team: string; role: 'GEN' | 'RET' }> = [];

  for (const u of cfg.users) {
    if (u.team) {
      const role: 'GEN' | 'RET' = u.role ?? (u.team.startsWith('GEN') ? 'GEN' : 'RET');
      used.add(u.team);
      out.push({ ...u, team: u.team, role });
    }
  }
  // 自动分配：优先 GEN，GEN 满了再 RET
  for (const u of cfg.users) {
    if (u.team) continue;
    const pool = genPool.find((t) => !used.has(t)) ? genPool : retPool;
    const team = pool.find((t) => !used.has(t));
    if (!team) throw new Error('人类账号数量超过队伍总数');
    used.add(team);
    out.push({ ...u, team, role: team.startsWith('GEN') ? 'GEN' : 'RET' });
  }
  return out;
}
