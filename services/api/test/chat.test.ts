import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp, createAppState, type AppState } from '../src/app.js';
import { buildChatPrompt, buildMarketSnapshot, type ChatAgent } from '../src/chatContext.js';
import { runBase, runDay } from '../src/game.js';
import type { GameConfig } from '../src/config.js';

const PASSWORD = 'test-pass';

function makeConfig(): GameConfig {
  return {
    totalTeams: 60,
    genTeams: 30,
    retTeams: 30,
    defaultPassword: PASSWORD,
    botAutoReady: true,
    users: [
      { name: 'pc1', role: 'GEN' },
      { name: 'pc2', role: 'RET' },
    ],
  };
}

async function login(app: ReturnType<typeof buildApp>, name = 'pc1'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: name, password: PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return res.json().token as string;
}

function fakeAgent(): ChatAgent & { prompts: Array<{ user: string; prompt: string }>; resets: string[] } {
  const prompts: Array<{ user: string; prompt: string }> = [];
  const resets: string[] = [];
  return {
    prompts,
    resets,
    async ask(user, prompt) {
      prompts.push({ user, prompt });
      return '这是测试回复：建议按边际成本上浮 3%~5% 申报。';
    },
    async reset(user) {
      resets.push(user);
    },
    dispose() {},
  };
}

describe('AI 交易顾问 —— 市场快照', () => {
  it('快照包含当前账号、全部人类账号、60 支队伍与全市场申报数据', () => {
    const state = createAppState(makeConfig());
    const me = state.game.humans.find((h) => h.name === 'pc1')!;
    const snap = buildMarketSnapshot(state.game, me);

    expect(snap.phase).toBe('BASE');
    expect(snap.me.role).toBe('GEN');
    expect(snap.me.teamId).toBe('GEN1');
    expect(snap.me.resources).toEqual(['煤机1', '燃机1']);
    expect(snap.humans).toHaveLength(2);
    expect(snap.humans[1]).toMatchObject({ name: 'pc2', role: 'RET', teamId: 'RET1' });
    expect(snap.teams).toHaveLength(60);
    expect(snap.baseAuction.cleared).toBe(false);
    expect(snap.baseAuction.declarations).toHaveLength(90);
    expect(snap.baseAuction.declarations[0]?.segments.length).toBeGreaterThan(0);
    expect(snap.rollingMarket.blocks).toHaveLength(6);
    expect(snap.rollingMarket.blocks[2]?.bestBidYuan).toBeNull();
    expect(snap.me.rolling.blocks).toHaveLength(6);
    expect(snap.me.base).toHaveLength(2);
    expect(snap.me.base[0]?.segments.length).toBeGreaterThan(0);
    expect(snap.marketParams.resources.COAL.dayQuotaMwh).toBeGreaterThan(0);
  });

  it('基荷/现货出清后，快照包含价格、账单与全市场排名', () => {
    const state = createAppState(makeConfig());
    const me = state.game.humans.find((h) => h.name === 'pc1')!;
    runBase(state.game);
    runDay(state.game);

    const snap = buildMarketSnapshot(state.game, me);
    expect(snap.phase).toBe('DONE');
    expect(snap.baseAuction.cleared).toBe(true);
    expect(snap.baseAuction.priceYuan).toBeGreaterThan(0);
    expect(snap.baseAuction.volumeMwh).toBeGreaterThan(0);
    expect(snap.spot.cleared).toBe(true);
    expect(snap.spot.rankings.gens).toHaveLength(30);
    expect(snap.spot.rankings.loads).toHaveLength(30);
    expect(snap.me.bills.length).toBeGreaterThan(0);
    expect(snap.me.rank).not.toBeNull();
  });

  it('切换角色后快照立刻按新角色生成', () => {
    const state = createAppState(makeConfig());
    const me = state.game.humans.find((h) => h.name === 'pc1')!;
    // 直接改角色状态，验证快照完全由当前 Game 数据驱动
    const ret = state.game.teams.find((t) => t.teamId === 'RET2')!;
    ret.owner = 'pc1';
    delete state.game.teamById.get('GEN1')!.owner;
    state.game.humanByTeam.delete('GEN1');
    state.game.humanByTeam.set('RET2', 'pc1');
    me.teamId = 'RET2';
    me.role = 'RET';
    me.resources = [...ret.resources];

    const snap = buildMarketSnapshot(state.game, me);
    expect(snap.me.role).toBe('RET');
    expect(snap.me.teamId).toBe('RET2');
    expect(snap.me.resources).toEqual(['负荷2']);
    expect(snap.me.base[0]?.side).toBe('BUY');
    expect(snap.me.da[0]?.type).toBe('LOAD');
  });

  it('聊天提示词带实时快照和用户原问题', () => {
    const state = createAppState(makeConfig());
    const me = state.game.humans.find((h) => h.name === 'pc1')!;
    const prompt = buildChatPrompt(state.game, me, '我的煤机基荷应该报多少？');
    expect(prompt).toContain('实时市场快照');
    expect(prompt).toContain('我的煤机基荷应该报多少？');
    expect(prompt).toContain('"phase":"BASE"');
    expect(prompt).toContain('pc1');
    expect(prompt).toContain('煤机1');
  });
});

describe('AI 交易顾问 —— 接口', () => {
  async function setup() {
    const state: AppState = createAppState(makeConfig());
    const agent = fakeAgent();
    state.chat = agent;
    const app = buildApp(state);
    const token = await login(app);
    return { state, agent, app, token };
  }

  it('需要登录才能使用', async () => {
    const state: AppState = createAppState(makeConfig());
    state.chat = fakeAgent();
    const app = buildApp(state);
    const res = await app.inject({ method: 'POST', url: '/api/chat', payload: { message: '你好' } });
    expect(res.statusCode).toBe(401);
  });

  it('把当前市场快照交给智能引擎并把回复返回给前端', async () => {
    const { app, token, agent } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { authorization: `Bearer ${token}` },
      payload: { message: '现在集中竞价该怎么报？' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.reply).toContain('测试回复');
    expect(agent.prompts).toHaveLength(1);
    expect(agent.prompts[0]!.user).toBe('pc1');
    expect(agent.prompts[0]!.prompt).toContain('现在集中竞价该怎么报？');
    expect(agent.prompts[0]!.prompt).toContain('"teamId":"GEN1"');
  });

  it('空消息不发请求', async () => {
    const { app, token, agent } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { authorization: `Bearer ${token}` },
      payload: { message: '   ' },
    });
    expect(res.json().ok).toBe(false);
    expect(res.json().violations[0].code).toBe('CHAT_EMPTY');
    expect(agent.prompts).toHaveLength(0);
  });

  it('reset 清空该用户的会话', async () => {
    const { app, token, agent } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { authorization: `Bearer ${token}` },
      payload: { reset: true },
    });
    expect(res.json().ok).toBe(true);
    expect(agent.resets).toEqual(['pc1']);
  });

  it('智能引擎异常时返回可读错误，不把内部堆栈抛给前端', async () => {
    const { app, token, state } = await setup();
    state.chat = {
      async ask() {
        throw new Error('provider failed: sk-secret-should-not-leak');
      },
      async reset() {},
      dispose() {},
    };
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { authorization: `Bearer ${token}` },
      payload: { message: '测试' },
    });
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.violations[0].code).toBe('AI_ERROR');
    expect(body.violations[0].message).not.toContain('sk-secret-should-not-leak');
  });
});
describe('AI 交易顾问 —— SSE 流式输出', () => {
  async function streamSetup() {
    const state: AppState = createAppState(makeConfig());
    const calls: Array<{ user: string; question?: string }> = [];
    const agent: ChatAgent = {
      async ask() {
        return '非流式回复';
      },
      async stream(user, _prompt, question, onEvent) {
        calls.push({ user, ...(question ? { question } : {}) });
        onEvent({ type: 'thinking', delta: '先看全市场' });
        onEvent({ type: 'thinking', delta: '再算边际。' });
        onEvent({ type: 'answer', delta: '**建议**：' });
        onEvent({ type: 'answer', delta: '煤机前两段报 340 元/MWh。' });
        return '**建议**：煤机前两段报 340 元/MWh。';
      },
      async reset() {},
      dispose() {},
    };
    state.chat = agent;
    const app = buildApp(state);
    const token = await login(app);
    return { app, token, calls };
  }

  it('把 thinking_delta 和 answer_delta 分成不同 SSE 事件，最后发 done', async () => {
    const { app, token, calls } = await streamSetup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      headers: { authorization: `Bearer ${token}` },
      payload: { message: '基荷怎么报？' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const body = res.body;
    expect(body).toContain('event: thinking');
    expect(body).toContain('"delta":"先看全市场"');
    expect(body).toContain('"delta":"再算边际。"');
    expect(body).toContain('event: answer');
    expect(body).toContain('"delta":"**建议**："');
    expect(body).toContain('event: done');
    expect(body).toContain('"reply":"**建议**：煤机前两段报 340 元/MWh。"');
    expect(calls).toEqual([{ user: 'pc1', question: '基荷怎么报？' }]);
  });

  it('智能引擎不支持流式时退回普通 ask，仍然按 SSE 返回', async () => {
    const state: AppState = createAppState(makeConfig());
    state.chat = {
      async ask() {
        return '普通回复';
      },
      async reset() {},
      dispose() {},
    };
    const app = buildApp(state);
    const token = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      headers: { authorization: `Bearer ${token}` },
      payload: { message: '你好' },
    });
    expect(res.body).toContain('event: answer');
    expect(res.body).toContain('"delta":"普通回复"');
    expect(res.body).toContain('event: done');
  });

  it('流式过程中的异常以 error 事件返回，并脱敏', async () => {
    const state: AppState = createAppState(makeConfig());
    state.chat = {
      async ask() {
        return '';
      },
      async stream() {
        throw new Error('boom sk-should-not-leak');
      },
      async reset() {},
      dispose() {},
    };
    const app = buildApp(state);
    const token = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      headers: { authorization: `Bearer ${token}` },
      payload: { message: '测试' },
    });
    expect(res.body).toContain('event: error');
    expect(res.body).toContain('AI 服务暂时不可用');
    expect(res.body).not.toContain('sk-should-not-leak');
  });

  it('前端已接入 Markdown 渲染库与 SSE 解析', async () => {
    const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    const marked = readFileSync(new URL('../public/vendor/marked.umd.js', import.meta.url), 'utf8');
    const purify = readFileSync(new URL('../public/vendor/purify.min.js', import.meta.url), 'utf8');
    expect(index).toContain('vendor/marked.umd.js');
    expect(index).toContain('vendor/purify.min.js');
    expect(marked.length).toBeGreaterThan(10_000);
    expect(purify.length).toBeGreaterThan(10_000);
    expect(appJs).toContain('renderMarkdown');
    expect(appJs).toContain('/api/chat/stream');
    expect(appJs).toContain('thinking');
    expect(appJs).toContain('getReader');
  });
});

describe('AI 交易顾问 —— SQLite 聊天持久化', () => {
  async function chatOnce(app: ReturnType<typeof buildApp>, token: string, message: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { authorization: `Bearer ${token}` },
      payload: { message },
    });
    expect(res.json().ok).toBe(true);
  }

  it('问答写入 SQLite，刷新页面后可从 history 恢复', async () => {
    const state = createAppState(makeConfig());
    state.chat = fakeAgent();
    const app = buildApp(state);
    const token = await login(app);

    await chatOnce(app, token, '现在怎么报价？');
    const res = await app.inject({
      method: 'GET',
      url: '/api/chat/history',
      headers: { authorization: `Bearer ${token}` },
    });
    const messages = res.json().messages as Array<{ role: string; content: string }>;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[0]!.content).toBe('现在怎么报价？');
    expect(messages[1]!.content).toContain('测试回复');
  });

  it('清空对话会同时删除落库记录', async () => {
    const state = createAppState(makeConfig());
    state.chat = fakeAgent();
    const app = buildApp(state);
    const token = await login(app);
    await chatOnce(app, token, '你好');

    await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { authorization: `Bearer ${token}` },
      payload: { reset: true },
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/chat/history',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.json().messages).toEqual([]);
  });

  it('服务重启后仍能读到同一个数据库里的历史', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { ChatStore } = await import('../src/chatStore.js');

    const dir = mkdtempSync(join(tmpdir(), 'pt-chat-'));
    const dbPath = join(dir, 'chat.sqlite');
    try {
      const store1 = new ChatStore({ path: dbPath });
      const state1 = createAppState(makeConfig(), { chatStore: store1 });
      state1.chat = fakeAgent();
      const app1 = buildApp(state1);
      const token1 = await login(app1);
      await chatOnce(app1, token1, '重启前的提问');
      store1.close();

      const store2 = new ChatStore({ path: dbPath });
      const app2 = buildApp(createAppState(makeConfig(), { chatStore: store2 }));
      const token2 = await login(app2);
      const res = await app2.inject({
        method: 'GET',
        url: '/api/chat/history',
        headers: { authorization: `Bearer ${token2}` },
      });
      const messages = res.json().messages as Array<{ role: string; content: string }>;
      expect(messages).toHaveLength(2);
      expect(messages[0]!.content).toBe('重启前的提问');
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('前端已接入历史恢复，且基荷页的提交与出清已分离', async () => {
    const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(index).not.toContain('id="base-run" class="btn primary">提交并出清');
    expect(index).toContain('id="base-run" class="btn primary">出清');
    expect(index).toContain('id="base-submit-all"');
    expect(appJs).toContain('/api/chat/history');
    expect(appJs).toContain('restoreAiHistory');
    expect(appJs).toContain('submitAllBase');
    expect(appJs).toContain('refreshBaseStatus');
    expect(appJs).toContain('未提交的资源不参与出清');
    expect(index).toContain('id="roll-run" class="btn primary" disabled>出清');
    expect(index).toContain('id="da-run" class="btn primary">出清');
    expect(index).not.toContain('提交并出清现货');
    expect(appJs).toContain('/api/run/rolling');
    expect(appJs).toContain('runRollingMarket');
    expect(appJs).toContain('r.ranking?.gens');
  });
});
