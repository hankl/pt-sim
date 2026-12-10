import { describe, expect, it } from 'vitest';
import { buildApp, createAppState, type AppState } from '../src/app.js';
import { advanceRollingBots } from '../src/game.js';
import type { GameConfig } from '../src/config.js';

const PASSWORD = 'test-pass';

function makeConfig(over: Partial<GameConfig> = {}): GameConfig {
  return {
    totalTeams: 54,
    genTeams: 27,
    retTeams: 27,
    defaultPassword: PASSWORD,
    botAutoReady: true,
    users: [
      { name: 'pc1', role: 'GEN' },
      { name: 'pc2', role: 'RET' },
    ],
    ...over,
  };
}

async function setup(over: Partial<GameConfig> = {}) {
  const state: AppState = createAppState(makeConfig(over));
  const app = buildApp(state);

  const login = async (name: string): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: name, password: PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    return res.json().token as string;
  };

  const headers = (token: string) => ({ authorization: `Bearer ${token}` });

  const get = async (url: string, token: string) => {
    const res = await app.inject({ method: 'GET', url, headers: headers(token) });
    expect(res.statusCode).toBe(200);
    return res.json();
  };

  const post = async (url: string, payload: unknown, token: string) => {
    const res = await app.inject({ method: 'POST', url, headers: headers(token), payload: payload as object });
    return { status: res.statusCode, body: res.json() };
  };

  return { state, app, login, get, post };
}

describe('角色切换 —— 会话与集中申报视图', () => {
  it('切到售电后，集中申报资源、方向、现货申报类型全部跟着切换', async () => {
    const s = await setup();
    const token = await s.login('pc1');

    const before = await s.get('/api/session', token);
    expect(before.role).toBe('GEN');
    expect(before.myTeamId).toBe('GEN1');
    expect(before.myResources).toEqual(['煤机1', '燃机1']);

    const baseBefore = await s.get('/api/base/my', token);
    expect(baseBefore.map((r: { side: string }) => r.side)).toEqual(['SELL', 'SELL']);

    const daBefore = await s.get('/api/da/info', token);
    expect(daBefore.map((r: { type: string }) => r.type)).toEqual(['GEN', 'GEN']);

    const paramsBefore = await s.get('/api/params', token);
    expect(paramsBefore.myCostAnchor).toHaveLength(2);

    const switched = await s.post('/api/session', { role: 'RET' }, token);
    expect(switched.body.ok).toBe(true);

    const after = await s.get('/api/session', token);
    expect(after.role).toBe('RET');
    expect(after.myTeamId).toMatch(/^RET/);
    expect(after.myTeamId).not.toBe('RET1'); // RET1 属于 pc2
    expect(after.myResources).toHaveLength(1);
    expect(after.myResources[0]).toMatch(/^负荷/);

    const baseAfter = await s.get('/api/base/my', token);
    expect(baseAfter).toHaveLength(1);
    expect(baseAfter[0].side).toBe('BUY');
    expect(baseAfter[0].resourceId).toBe(after.myResources[0]);

    const daAfter = await s.get('/api/da/info', token);
    expect(daAfter).toHaveLength(1);
    expect(daAfter[0].type).toBe('LOAD');
    expect(daAfter[0].declared).toHaveLength(96);

    const paramsAfter = await s.get('/api/params', token);
    expect(paramsAfter.myCostAnchor).toEqual([]);
  });

  it('切回原角色时回到自己原来的队伍，而不是再抢占一支新队伍', async () => {
    const s = await setup();
    const token = await s.login('pc1');

    expect((await s.post('/api/session', { role: 'RET' }, token)).body.ok).toBe(true);
    expect((await s.get('/api/session', token)).myTeamId).not.toBe('GEN1');

    expect((await s.post('/api/session', { role: 'GEN' }, token)).body.ok).toBe(true);
    const back = await s.get('/api/session', token);
    expect(back.role).toBe('GEN');
    expect(back.myTeamId).toBe('GEN1');
    expect(back.myResources).toEqual(['煤机1', '燃机1']);

    // 同一时刻一个账号只占一支队伍，被释放的 RET 队伍重新交给机器人
    const owners = s.state.game.teams.filter((t) => t.owner === 'pc1');
    expect(owners).toHaveLength(1);
    expect(owners[0]!.teamId).toBe('GEN1');
    expect(s.state.game.humanByTeam.get('GEN1')).toBe('pc1');
    expect([...s.state.game.humanByTeam.keys()].filter((id) => s.state.game.teamById.get(id)!.owner === 'pc1')).toEqual([
      'GEN1',
    ]);
  });

  it('切换后待申报名单按新角色的资源重新计算', async () => {
    const s = await setup();
    const token = await s.login('pc1');

    // 先把 pc1 的发电资源都申报掉
    for (const resourceId of ['煤机1', '燃机1']) {
      const r = await s.post('/api/base/declare', { resourceId, segments: [{ qty: 100, priceX10: 3000 }] }, token);
      expect(r.body.ok, JSON.stringify(r.body)).toBe(true);
    }
    expect((await s.get('/api/session', token)).pendingBase).not.toContain('pc1');

    // 切到售电后，新角色的负荷还没申报 → 待申报名单重新出现 pc1
    await s.post('/api/session', { role: 'RET' }, token);
    expect((await s.get('/api/session', token)).pendingBase).toContain('pc1');

    // 切回发电后，原来提交过的资源仍视为已申报
    await s.post('/api/session', { role: 'GEN' }, token);
    expect((await s.get('/api/session', token)).pendingBase).not.toContain('pc1');
  });

  it('没有空闲队伍时拒绝切换，且不会破坏当前角色', async () => {
    const s = await setup();
    const token = await s.login('pc1');

    // 模拟售电侧 27 支队伍都已被其他人类占用（pc2 占 RET1，其余按机器人占位视为不可接管）
    for (const t of s.state.game.teams) {
      if (t.role === 'RET' && t.owner !== 'pc2') t.owner = `bot-${t.teamId}`;
    }

    const r = await s.post('/api/session', { role: 'RET' }, token);
    expect(r.body.ok).toBe(false);
    expect(r.body.violations[0].code).toBe('ROLE_TEAM_FULL');

    const session = await s.get('/api/session', token);
    expect(session.role).toBe('GEN');
    expect(session.myTeamId).toBe('GEN1');
  });

  it('非法角色直接拒绝', async () => {
    const s = await setup();
    const token = await s.login('pc1');
    const r = await s.post('/api/session', { role: 'ADMIN' }, token);
    expect(r.body.ok).toBe(false);
    expect(r.body.violations[0].code).toBe('ROLE_INVALID');
  });
});

describe('角色切换 —— 出清后的服务端计算视图', () => {
  it('出清后切换角色，账单、排名、滚动额度均按新角色重新计算', async () => {
    const s = await setup();
    const token = await s.login('pc1');

    const base = await s.post('/api/run/base', { force: true }, token);
    expect(base.body.ok).toBe(true);

    // 基荷后进入滚动阶段，先确认发电视角的额度是机组
    const bookGen = await s.get('/api/rolling/book?block=2', token);
    expect(bookGen.quotas.map((q: { resourceId: string }) => q.resourceId)).toEqual(['煤机1', '燃机1']);

    const spot = await s.post('/api/run/spot', { force: true }, token);
    expect(spot.body.ok).toBe(true);

    const resGen = await s.get('/api/results', token);
    expect(resGen.ready).toBe(true);
    expect(resGen.summary.my.role).toBe('GEN');
    expect(resGen.summary.leaderboard.length).toBeGreaterThan(0);
    expect(resGen.bills.length).toBeGreaterThan(0);
    for (const b of resGen.bills) expect(b.resourceId).toMatch(/^(煤机|燃机)/);
    expect(resGen.summary.my.teamProfitCents).not.toBeNull();
    expect(resGen.summary.my.teamAvgPriceYuan).toBeNull();

    const switched = await s.post('/api/session', { role: 'RET' }, token);
    expect(switched.body.ok).toBe(true);

    const resRet = await s.get('/api/results', token);
    expect(resRet.summary.my.role).toBe('RET');
    expect(resRet.bills.length).toBeGreaterThan(0);
    for (const b of resRet.bills) expect(b.resourceId).toMatch(/^负荷/);
    expect(resRet.summary.my.teamProfitCents).toBeNull();
    expect(resRet.summary.my.teamAvgPriceYuan).not.toBeNull();

    // 滚动盘口的「我的挂单 / 额度」也切到负荷资源
    expect(resRet.summary.my.teamId).toBe('RET2');
    const bookRet = await s.get('/api/rolling/book?block=2', token);
    expect(bookRet.quotas.map((q: { resourceId: string }) => q.resourceId)).toEqual(['负荷2']);
    expect(bookRet.quotas.every((q: { resourceId: string }) => q.resourceId.startsWith('负荷'))).toBe(true);
  });
});
describe('滚动出清与结算视图', () => {
  it('滚动出清会关闭盘口并进入日前，结算接口返回本人可见的完整排名', async () => {
    const s = await setup();
    const token = await s.login('pc1');

    // 基荷未出清时不允许滚动出清
    const early = await s.post('/api/run/rolling', {}, token);
    expect(early.status).toBe(400);
    expect(early.body.violations[0].code).toBe('PHASE_INVALID');

    expect((await s.post('/api/run/base', { force: true }, token)).body.ok).toBe(true);
    expect((await s.get('/api/session', token)).phase).toBe('ROLLING');
    advanceRollingBots(s.state.game, Number.MAX_SAFE_INTEGER); // 测试中排空机器人分批进场队列

    const roll = await s.post('/api/run/rolling', {}, token);
    expect(roll.body.ok).toBe(true);
    expect(roll.body.phase).toBe('DA');
    expect(roll.body.tradeCount).toBeGreaterThan(0);
    expect((await s.get('/api/session', token)).phase).toBe('DA');

    // 收盘后不能再下单
    const blocked = await s.post(
      '/api/rolling/order',
      { resourceId: '煤机1', blockNo: 2, priceX10: 4000, qty: 10 },
      token,
    );
    expect(blocked.status).toBe(400);
    expect(blocked.body.violations[0].code).toBe('PHASE_INVALID');

    expect((await s.post('/api/run/spot', { force: true }, token)).body.ok).toBe(true);
    const res = await s.get('/api/results', token);
    expect(res.ready).toBe(true);
    expect(res.ranking.gens).toHaveLength(27);
    expect(res.ranking.loads).toHaveLength(27);
    expect(res.ranking.gens[0].rank).toBe(1);
    expect(res.summary.my.rank).toBeGreaterThan(0);
    expect(res.bills.length).toBeGreaterThan(0);
  });
});

describe('基荷出清只采用显式提交的申报', () => {
  it('只提交煤机1 时，燃机1 不参与出清，提交状态也会更新', async () => {
    const s = await setup();
    const token = await s.login('pc1');

    const my = await s.get('/api/base/my', token);
    const coal = my.find((r: { resourceId: string }) => r.resourceId === '煤机1');
    const gas = my.find((r: { resourceId: string }) => r.resourceId === '燃机1');
    expect(coal.submitted).toBe(false);
    expect(gas.submitted).toBe(false);

    const declared = await s.post(
      '/api/base/declare',
      { resourceId: '煤机1', segments: coal.declared.segments },
      token,
    );
    expect(declared.body.ok).toBe(true);

    const after = await s.get('/api/base/my', token);
    expect(after.find((r: { resourceId: string }) => r.resourceId === '煤机1').submitted).toBe(true);
    expect(after.find((r: { resourceId: string }) => r.resourceId === '燃机1').submitted).toBe(false);

    const preview = await s.post('/api/base/preview', {}, token);
    expect(preview.body.mine.some((m: { resourceId: string }) => m.resourceId === '燃机1')).toBe(false);

    const cleared = await s.post('/api/run/base', { force: true }, token);
    expect(cleared.body.ok).toBe(true);
    expect(s.state.game.baseResult!.fills.some((f) => f.resourceId === '燃机1')).toBe(false);
    expect(cleared.body.mine.some((m: { resourceId: string }) => m.resourceId === '燃机1')).toBe(false);
  });
});
