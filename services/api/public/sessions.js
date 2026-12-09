/* 场次查询：读取 SQLite 中保存的历史场次快照 */
const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const k of kids) {
    if (k == null || k === false) continue;
    n.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return n;
};

const TOKEN_KEY = 'pt-token';
const getToken = () => localStorage.getItem(TOKEN_KEY);
if (!getToken()) location.href = 'login.html';

const resolveUrl = (path) => new URL(String(path).replace(/^\/+/, ''), document.baseURI).toString();

async function api(path, body, method) {
  const res = await fetch(resolveUrl(path), {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) {
    localStorage.removeItem(TOKEN_KEY);
    location.href = 'login.html';
    throw new Error('unauthorized');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data.message || data.error || `request failed (HTTP ${res.status})`), {
      status: res.status,
      data,
    });
  }
  return data;
}

const yuan = (cents) => (Number(cents) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const price = (c) => (c == null ? '—' : (Number(c) / 100).toFixed(2));
const hhmm = (i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`;
const time = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—');
const phaseLabel = (p) =>
  ({ BASE: '① 基荷申报中', ROLLING: '② 滚动撮合中', DA: '③ 日前申报中', DONE: '④ 已出清' })[p] ?? p ?? '—';

const CAT_LABEL = {
  CONTRACT_ENERGY: '中长期原价合同电费',
  NODE_SPREAD: '中长期节点价差电费',
  DA_DEVIATION: '日前偏差电能量金额',
  RT_DEVIATION: '实时偏差电能量金额',
  COAL_K_DIRECT: '燃煤机组 k 机制（直接回收/返还）',
  COAL_K_ALLOC: '燃煤机组 k 机制（剩余分摊）',
  GEN_MIDTERM_RECYCLE: '发电侧中长期超额收益回收',
  LOAD_MIDTERM_RECYCLE: '用电侧中长期超额收益回收',
  LOAD_DA_DEVIATION_RECYCLE: '用电侧日前申报偏差收益回收',
  RECYCLE_RETURN: '回收池返还',
  STARTUP_COMPENSATION: '启动补偿',
  STARTUP_COMPENSATION_ALLOC: '启动补偿分摊',
  STRUCTURAL_DEVIATION: '结构性偏差分配',
  VOLUME_PRICE_IMBALANCE: '市场量价不平衡分配',
};

const state = { me: '账号', sessions: [], selectedId: null, detail: null, search: '' };

function myHuman(session) {
  return session.humans.find((h) => h.name === state.me) ?? null;
}

/* ───────────── 场次列表 ───────────── */
function renderList() {
  const box = $('#session-list');
  box.innerHTML = '';
  const q = state.search.trim().toLowerCase();
  const list = state.sessions.filter(
    (s) => !q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
  );
  if (!list.length) {
    box.append(el('p', { class: 'muted' }, state.sessions.length ? '没有匹配的场次。' : '暂无历史场次。'));
    return;
  }
  const rows = list.map((s) => {
    const selected = s.id === state.selectedId;
    return el(
      'tr',
      {
        style: selected ? 'background:rgba(102,223,210,.09);cursor:pointer' : 'cursor:pointer',
        onclick: () => selectSession(s.id),
      },
      el('td', { style: 'text-align:left' },
        el('b', {}, s.name),
        s.current ? el('span', { class: 'ok small' }, '　当前场次') : null,
        el('div', { class: 'muted small' }, s.id),
      ),
      el('td', {}, time(s.createdAt)),
      el('td', {}, phaseLabel(s.phase)),
      el('td', {}, `${s.humans} 人 / ${s.teams} 主体`),
      el('td', {}, s.base ? `${price(s.base.priceC)} 元/MWh · ${Number(s.base.volume).toLocaleString()} MWh` : '—'),
      el('td', {}, s.spot?.daUniformC ? `${price(s.spot.daUniformC[0])} ~ ${price(s.spot.daUniformC[1])}` : '—'),
      el('td', {}, el('button', { class: 'btn ghost', onclick: (e) => { e.stopPropagation(); selectSession(s.id); } }, '查看')),
    );
  });
  box.append(
    el('table', {},
      el('thead', {}, el('tr', {},
        el('th', { style: 'text-align:left' }, '场次'),
        el('th', {}, '创建时间'),
        el('th', {}, '状态'),
        el('th', {}, '规模'),
        el('th', {}, '基荷出清'),
        el('th', {}, '日前统一价'),
        el('th', {}, ''),
      )),
      el('tbody', {}, ...rows),
    ),
  );
}

async function selectSession(id) {
  state.selectedId = id;
  renderList();
  const box = $('#session-detail');
  box.innerHTML = '<p class="muted">读取场次数据中…</p>';
  try {
    state.detail = await api(`/api/sessions/${encodeURIComponent(id)}`);
    renderDetail();
  } catch (e) {
    box.innerHTML = '';
    box.append(el('p', { class: 'err' }, e.message));
  }
}

/* ───────────── 场次详情 ───────────── */
function kv(rows) {
  return el('div', { class: 'kv' }, ...rows.flatMap(([k, v]) => [el('div', {}, k), el('div', {}, v)]));
}

function renderDetail() {
  const box = $('#session-detail');
  box.innerHTML = '';
  const { current, session } = state.detail;
  const me = myHuman(session);
  const myTeam = me?.teamId ?? null;

  box.append(
    el('div', { class: 'card' },
      el('div', { class: 'row' },
        el('div', {},
          el('b', { style: 'font-size:16px' }, session.name),
          current ? el('span', { class: 'ok small' }, '　当前场次') : null,
          el('div', { class: 'muted small' }, session.id),
        ),
        el('div', { class: 'muted small' }, `最后更新 ${time(new Date(session.updatedAt).toISOString())}`),
      ),
      el('div', { style: 'margin-top:12px' },
        kv([
          ['创建时间', time(new Date(session.createdAt).toISOString())],
          ['场次状态', phaseLabel(session.phase)],
          ['参与规模', `${session.humans.length} 个真实用户 / ${session.teams} 个主体`],
          ['我的队伍', me ? `${me.teamId}（${me.role === 'GEN' ? '发电商' : '售电商'}）` : '未参与该场次'],
        ]),
      ),
    ),
  );

  box.append(baseCard(session, me));
  box.append(spotCard(session, me, myTeam));
  box.append(rankingCard(session, myTeam));
}

function baseCard(session, me) {
  const card = el('div', { class: 'card' }, el('div', { class: 'row' }, el('b', {}, '基荷集中竞价')));
  if (!session.base) {
    card.append(el('p', { class: 'muted' }, '该场次尚未完成基荷出清。'));
    return card;
  }
  const b = session.base;
  card.append(
    el('div', { style: 'margin-top:10px' },
      kv([
        ['成交总量', `${Number(b.volume).toLocaleString()} MWh`],
        ['统一出清价', `${price(b.priceC)} 元/MWh`],
        ['购方 / 售方边际价', `${b.buyMarginalX10 == null ? '—' : (b.buyMarginalX10 / 10).toFixed(1)} / ${b.sellMarginalX10 == null ? '—' : (b.sellMarginalX10 / 10).toFixed(1)} 元/MWh`],
        ['未成交申报', b.unmatched ? `购方 ${Number(b.unmatched.buy).toLocaleString()} MWh / 售方 ${Number(b.unmatched.sell).toLocaleString()} MWh` : '—'],
      ]),
    ),
  );
  const myResources = new Set(me?.resources ?? []);
  const mine = b.fills.filter((f) => myResources.has(f.resourceId));
  card.append(
    el('div', { class: 'sub-title' }, '我的基荷成交'),
    mine.length
      ? el('table', {},
          el('thead', {}, el('tr', {}, el('th', {}, '资源'), el('th', {}, '类型'), el('th', {}, '成交电量 (MWh)'), el('th', {}, '成交价 (元/MWh)'))),
          el('tbody', {}, ...mine.map((f) => el('tr', {},
            el('td', {}, f.resourceId),
            el('td', {}, f.kind),
            el('td', {}, Number(f.qty).toLocaleString()),
            el('td', {}, price(f.priceC)),
          ))),
        )
      : el('p', { class: 'muted' }, '本场你的资源没有基荷成交。'),
  );
  return card;
}

function spotCard(session, me, myTeam) {
  const card = el('div', { class: 'card' }, el('div', { class: 'row' }, el('b', {}, '日前 / 实时现货与结算')));
  if (!session.spot) {
    card.append(el('p', { class: 'muted' }, '该场次尚未完成现货出清。'));
    return card;
  }
  const s = session.spot;
  const myBills = myTeam ? s.bills.filter((b) => b.teamId === myTeam) : [];
  card.append(
    el('div', { style: 'margin-top:10px' },
      kv([
        ['日前统一价', s.daUniformC ? `${price(s.daUniformC[0])} ~ ${price(s.daUniformC[1])} 元/MWh` : '—'],
        ['实时统一价', s.rtUniformC ? `${price(s.rtUniformC[0])} ~ ${price(s.rtUniformC[1])} 元/MWh` : '—'],
        ['阻塞时段', `${s.congestedIntervals} 个`],
        ['启动机组', s.startups.length ? s.startups.map((x) => `${x.id}×${x.count}`).join('、') : '无'],
        ['账本闭环', s.balanced ? '✅ 平衡' : '❌ 不平衡'],
      ]),
    ),
  );

  card.append(el('div', { class: 'sub-title' }, '本人账单'));
  if (!myBills.length) {
    card.append(el('p', { class: 'muted' }, '本场你没有结算账单。'));
  } else {
    for (const b of myBills) {
      const rows = b.items
        .filter((i) => Number(i.amountCents) !== 0)
        .map((i) => el('tr', {}, el('td', {}, CAT_LABEL[i.category] ?? i.category), el('td', {}, yuan(i.amountCents))));
      card.append(
        el('div', { class: 'card' },
          el('div', { class: 'row' },
            el('div', {}, el('b', {}, b.resourceId), el('span', { class: 'muted' }, `　${b.kind}`)),
            el('div', {},
              el('span', { class: 'muted' }, '应收 '), el('span', { class: 'buy' }, yuan(b.totals.receivableCents)),
              el('span', { class: 'muted' }, '　应付 '), el('span', { class: 'sell' }, yuan(b.totals.payableCents)),
            ),
          ),
          el('table', {},
            el('thead', {}, el('tr', {}, el('th', {}, '科目'), el('th', {}, '金额 (元)'))),
            el('tbody', {},
              ...rows,
              el('tr', {}, el('td', {}, el('b', {}, '市场净额')), el('td', {}, el('b', {}, yuan(b.totals.marketNetCents)))),
              b.totals.operatingProfitCents !== null
                ? el('tr', {}, el('td', {}, `经营收益（燃料 ${yuan(b.totals.fuelCostCents)} / 启停 ${yuan(b.totals.startupCostCents)}）`), el('td', {}, el('b', {}, yuan(b.totals.operatingProfitCents))))
                : el('tr', {}, el('td', {}, `净购电费用（实时 ${Number(b.totals.rtDayMwh).toFixed(1)} MWh）`), el('td', {}, el('b', {}, yuan(b.totals.netPurchaseCostCents ?? 0)))),
            ),
          ),
        ),
      );
    }
  }

  const congested = s.intervals.filter((iv) => iv.congested);
  if (congested.length) {
    card.append(
      el('div', { class: 'sub-title' }, '阻塞时段（节点电价分化）'),
      el('div', { class: 'scroll' },
        el('table', {},
          el('thead', {}, el('tr', {}, el('th', {}, '时段'), el('th', {}, '负荷 MW'), el('th', {}, '节点1'), el('th', {}, '节点2'), el('th', {}, '节点3'), el('th', {}, '统一价'))),
          el('tbody', {}, ...congested.slice(0, 24).map((iv) => el('tr', {},
            el('td', {}, hhmm(iv.index)),
            el('td', {}, Number(iv.loadMw).toFixed(0)),
            el('td', {}, price(iv.nodePriceC['1'])),
            el('td', {}, price(iv.nodePriceC['2'])),
            el('td', {}, price(iv.nodePriceC['3'])),
            el('td', {}, price(iv.uniformPriceC)),
          ))),
        ),
      ),
    );
  }
  return card;
}

function rankingCard(session, myTeam) {
  const card = el('div', { class: 'card' }, el('div', { class: 'row' }, el('b', {}, '历史排名前十')));
  const spot = session.spot;
  if (!spot) {
    card.append(el('p', { class: 'muted' }, '该场次尚未生成排名。'));
    return card;
  }
  const rankTable = (list, valueOf, valueTitle) =>
    el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, '名次'), el('th', {}, '队伍'), el('th', {}, '账号'), el('th', {}, valueTitle))),
      el('tbody', {}, ...list.slice(0, 10).map((x) =>
        el('tr', { style: x.teamId === myTeam ? 'background:rgba(102,223,210,.09)' : '' },
          el('td', {}, x.rank),
          el('td', {}, x.teamId),
          el('td', {}, x.owner ?? '机器人'),
          el('td', {}, valueOf(x)),
        ),
      )),
    );

  card.append(
    el('div', { class: 'cols' },
      el('div', { class: 'col' },
        el('div', { class: 'sub-title' }, '发电商 · 经营收益'),
        rankTable(spot.ranking.gens, (x) => `${yuan(x.profitCents)} 元`, '经营收益 (元)'),
      ),
      el('div', { class: 'col' },
        el('div', { class: 'sub-title' }, '售电商 · 购电成本'),
        rankTable(spot.ranking.loads, (x) => `${Number(x.avgPriceYuan).toFixed(2)} 元`, '购电成本 (元/MWh)'),
      ),
    ),
  );
  return card;
}

/* ───────────── 事件与启动 ───────────── */
$('#search').addEventListener('input', (e) => {
  state.search = e.target.value;
  renderList();
});
$('#reload').addEventListener('click', () => boot());
$('#logout').addEventListener('click', async () => {
  await api('/api/logout', {}).catch(() => {});
  localStorage.removeItem(TOKEN_KEY);
  location.href = 'login.html';
});

async function boot() {
  try {
    const me = await api('/api/me');
    state.me = me?.user?.name ?? '账号';
    $('#user-name').textContent = `${state.me} · 场次查询`;
    const data = await api('/api/sessions?limit=200');
    state.sessions = data.sessions ?? [];
    const current = state.sessions.find((s) => s.current);
    $('#phase').textContent = current ? phaseLabel(current.phase) : '—';
    $('#side-count').textContent = `${state.sessions.length} 个历史场次`;
    renderList();
    const target = state.sessions.find((s) => s.id === state.selectedId) ?? state.sessions[0];
    if (target) await selectSession(target.id);
    else {
      state.selectedId = null;
      $('#session-detail').innerHTML = '<p class="muted">暂无历史场次。</p>';
    }
  } catch (e) {
    const missingRoute = e.status === 404 && /not found/i.test(e.message);
    const msg = missingRoute
      ? `场次接口不可用（${e.message}）：当前 API 进程可能还是旧版本。请重启 API 服务（pnpm api）后再刷新；静态页面会立即更新，但新增接口需要重启进程。`
      : e.message;
    $('#session-detail').innerHTML = '';
    $('#session-detail').append(
      el('p', { class: 'err' }, msg),
      el('button', { class: 'btn ghost', onclick: () => boot() }, '重试'),
    );
  }
}

boot();