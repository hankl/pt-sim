import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOT_ROLLING_PRICE_MAX, BOT_ROLLING_PRICE_MIN } from './botStrategy.js';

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
  /** 机器人滚动挂单报价下限（元/MWh），缺省 100 */
  botRollingPriceMin?: number;
  /** 机器人滚动挂单报价上限（元/MWh），缺省 900 */
  botRollingPriceMax?: number;
}

/** 取生效的机器人滚动报价区间（未配置时用默认值） */
export function botRollingPriceRange(cfg: GameConfig): { min: number; max: number } {
  return {
    min: cfg.botRollingPriceMin ?? BOT_ROLLING_PRICE_MIN,
    max: cfg.botRollingPriceMax ?? BOT_ROLLING_PRICE_MAX,
  };
}

/** 校验并规整机器人滚动报价区间（元/MWh，保留 1 位小数） */
export function checkBotRollingPriceRange(
  minRaw: unknown,
  maxRaw: unknown,
): { min: number; max: number; violations: Array<{ code: string; message: string }> } {
  const min = Number(minRaw);
  const max = Number(maxRaw);
  const violations: Array<{ code: string; message: string }> = [];
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    violations.push({ code: 'BOT_PRICE_INVALID', message: '机器人滚动报价区间须为数字' });
  } else {
    if (min < BOT_ROLLING_PRICE_MIN || max > BOT_ROLLING_PRICE_MAX) {
      violations.push({
        code: 'BOT_PRICE_RANGE',
        message: `机器人滚动报价区间须在 ${BOT_ROLLING_PRICE_MIN}~${BOT_ROLLING_PRICE_MAX} 元/MWh 之内`,
      });
    }
    if (min > max) violations.push({ code: 'BOT_PRICE_ORDER', message: '机器人滚动报价下限不能大于上限' });
  }
  return { min: Math.round(min * 10) / 10, max: Math.round(max * 10) / 10, violations };
}

/** 运行时配置（含口令），默认路径 config/game.json；该文件已 gitignore，不进仓库 */
function configPath(): string {
  return process.env.PT_GAME_CONFIG?.trim() || join(__dirname, '..', 'config', 'game.json');
}

/** 仓库内的无口令模板，运行时配置不存在时回退到这里 */
function examplePath(): string {
  return join(__dirname, '..', 'config', 'game.example.json');
}

function readJsonFile(path: string): Partial<GameConfig> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Partial<GameConfig>;
  } catch {
    return null;
  }
}

function readConfigFile(): Partial<GameConfig> {
  return readJsonFile(configPath()) ?? readJsonFile(examplePath()) ?? {};
}

/** 首次运行时生成一个随机统一口令（12 位），只落在本地运行时配置里 */
function randomPassword(): string {
  return randomBytes(9).toString('base64url');
}

function persistDefaultPassword(password: string): void {
  const raw = readConfigFile();
  writeFileSync(configPath(), JSON.stringify({ ...raw, defaultPassword: password }, null, 2) + '\n');
}

/** 把账号列表与场次参数写回 config/game.json（设置页保存用；文件已 gitignore） */
export function saveGameConfig(cfg: GameConfig): void {
  const body: Record<string, unknown> = {
    totalTeams: cfg.totalTeams,
    genTeams: cfg.genTeams,
    retTeams: cfg.retTeams,
    defaultPassword: cfg.defaultPassword,
    botAutoReady: cfg.botAutoReady,
    botRollingPriceMin: cfg.botRollingPriceMin ?? BOT_ROLLING_PRICE_MIN,
    botRollingPriceMax: cfg.botRollingPriceMax ?? BOT_ROLLING_PRICE_MAX,
    users: cfg.users.map((u) => ({
      name: u.name,
      ...(u.team ? { team: u.team } : {}),
      ...(u.role ? { role: u.role } : {}),
      ...(u.password ? { password: u.password } : {}),
    })),
  };
  writeFileSync(configPath(), JSON.stringify(body, null, 2) + '\n');
}

/**
 * 配置优先级：环境变量 > config/game.json > 内置默认。
 *
 *   PT_USERS=pc1,pc2,pc3        人类账号（缺省用配置文件）
 *   PT_PASSWORD=<统一口令>      统一密码（缺省时读配置文件，都没有则随机生成）
 *   PT_USER_TEAMS=GEN1,GEN2,RET1  逐一对应用户的队伍（可省略，自动分配）
 *   PT_TOTAL_TEAMS=60
 */
export function loadGameConfig(): GameConfig {
  const file = readConfigFile();
  const cfg: GameConfig = {
    totalTeams: Number(process.env.PT_TOTAL_TEAMS ?? file.totalTeams ?? 60),
    genTeams: file.genTeams ?? 30,
    retTeams: file.retTeams ?? 30,
    defaultPassword: process.env.PT_PASSWORD?.trim() || file.defaultPassword || '',
    users: file.users ?? [{ name: 'pc1' }, { name: 'pc2' }, { name: 'pc3' }],
    botAutoReady: file.botAutoReady ?? true,
    botRollingPriceMin: file.botRollingPriceMin ?? BOT_ROLLING_PRICE_MIN,
    botRollingPriceMax: file.botRollingPriceMax ?? BOT_ROLLING_PRICE_MAX,
  };

  if (!cfg.defaultPassword) {
    cfg.defaultPassword = randomPassword();
    persistDefaultPassword(cfg.defaultPassword);
    console.log(`未配置统一口令，已生成随机口令并写入 ${configPath()}：${cfg.defaultPassword}`);
  }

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
  // 显式指定的队伍先占位，避免自动分配把别人的位置抢走
  const used = new Set<string>();
  for (const u of cfg.users) if (u.team) used.add(u.team);

  const genCount = cfg.users.filter((u) => u.role === 'GEN').length;
  const retCount = cfg.users.filter((u) => u.role === 'RET').length;
  if (genCount > cfg.genTeams) throw new Error(`发电商账号 ${genCount} 个，超过 ${cfg.genTeams} 支队伍`);
  if (retCount > cfg.retTeams) throw new Error(`售电商账号 ${retCount} 个，超过 ${cfg.retTeams} 支队伍`);

  return cfg.users.map((u) => {
    if (u.team) {
      const role: 'GEN' | 'RET' = u.role ?? (u.team.startsWith('GEN') ? 'GEN' : 'RET');
      return { ...u, team: u.team, role };
    }
    // 自动分配：按账号声明的角色优先取对应侧队伍，一侧满了再取另一侧
    const order = u.role === 'RET' ? [retPool, genPool] : u.role === 'GEN' ? [genPool, retPool] : [genPool, retPool];
    let team: string | undefined;
    for (const pool of order) {
      team = pool.find((t) => !used.has(t));
      if (team) break;
    }
    if (!team) throw new Error('人类账号数量超过队伍总数');
    used.add(team);
    return { ...u, team, role: team.startsWith('GEN') ? 'GEN' : 'RET' } as UserConfig & { team: string; role: 'GEN' | 'RET' };
  });
}
