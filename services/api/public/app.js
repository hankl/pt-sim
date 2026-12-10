/* 电力交易练习台前端（无框架、无构建） */
const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const k of kids) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return n;
};
const yuan = (cents) => (Number(cents) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const price = (p) => (p / 100).toFixed(2);
const p10 = (p) => (p / 10).toFixed(1);
const hhmm = (i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`;

const TOKEN_KEY = 'pt-token';
const getToken = () => localStorage.getItem(TOKEN_KEY);

/** 把 /api/x 解析到 <base href="/ptsim/"> 下，保证反向代理前缀正确 */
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
  if (!res.ok) throw Object.assign(new Error(data.message || 'request failed'), { data });
  return data;
}

if (!getToken()) location.href = 'login.html';

const state = { session: null, block: 2, baseMy: [], daInfo: [], results: null, myTrades: null, myTradesError: null, flipRemain: 0, flipTimer: null, pollTimer: null, bookTimer: null, orderFormBlock: null, polling: false, booting: false };
const AI = {
  open: localStorage.getItem('pt-ai-open') !== '0',
  width: Math.min(640, Math.max(300, Number(localStorage.getItem('pt-ai-width')) || 380)),
  busy: false,
};

/* ───────────── 导航（对齐官方：侧栏 + 多页签条 + 面包屑） ───────────── */
const TABS = {
  base: { label: '集中竞价申报', crumb: '首页 / 中长期交易 / 集中竞价申报', icon: '▤' },
  rolling: { label: '滚动撮合工作台', crumb: '首页 / 中长期交易 / 滚动撮合工作台', icon: '▥' },
  da: { label: '现货申报与结果', crumb: '首页 / 现货交易 / 现货申报与结果', icon: '▦' },
  result: { label: '我的仿真活动与结算', crumb: '首页 / 结算 / 我的仿真活动与结算', icon: '¥' },
};
const opened = new Set(['base']);

function renderStrip(active) {
  const strip = $('#tabstrip');
  strip.innerHTML = '';
  for (const t of opened) {
    const chip = el('div', { class: 'tab-chip' + (t === active ? ' active' : ''), onclick: () => setActive(t) },
      el('span', { class: 'ico' }, TABS[t].icon),
      TABS[t].label,
    );
    if (t !== 'base') {
      chip.append(el('span', { class: 'muted', onclick: (e) => { e.stopPropagation(); opened.delete(t); if (active === t) setActive('base'); else renderStrip(active); } }, ' ✕'));
    }
    strip.append(chip);
  }
}

function setActive(tab) {
  opened.add(tab);
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + tab));
  $('#crumbs').textContent = TABS[tab].crumb;
  renderStrip(tab);
  if (tab === 'rolling') loadBook();
  if (tab === 'da') loadDa();
  if (tab === 'result') loadResults();
}

document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => setActive(b.dataset.tab)));

$('#role').addEventListener('change', async (e) => {
  const target = e.target.value;
  try {
    const r = await api('/api/session', { role: target });
    if (!r.ok) throw Object.assign(new Error(r.violations?.[0]?.message || '切换角色失败'), { data: r });
    await boot();
  } catch (err) {
    alert((err.data?.violations ?? [{ message: err.message }]).map((v) => v.message).join('\n'));
    e.target.value = state.session?.role ?? target;
  }
});
$('#reset').addEventListener('click', async () => {
  if (!confirm('重开一场会清空当前申报、成交与账单，继续？')) return;
  await api('/api/game/reset', {});
  await boot();
});

const PHASE_LABEL = { BASE: '① 基荷', ROLLING: '② 滚动', DA: '③ 日前', DONE: '④ 已出清' };
const PHASE_ORDER = ['BASE', 'ROLLING', 'DA', 'DONE'];
const PHASE_TAB = { ROLLING: 'rolling', DA: 'da', DONE: 'result' };

function renderPhaseBadge(phase) {
  const badge = $('#phase');
  if (!badge) return;
  badge.textContent = PHASE_LABEL[phase] ?? phase;
  badge.classList.toggle('on', phase !== 'BASE');
}

function activeTab() {
  return document.querySelector('.page.active')?.id?.replace(/^tab-/, '') ?? 'base';
}

/** 轻量提示：其他玩家的出清动作把场次推进到下一阶段 */
function toast(msg) {
  const node = el('div', { class: 'toast' }, msg);
  document.body.append(node);
  setTimeout(() => node.remove(), 6000);
}

function renderPending() {
  const s = state.session;
  const el0 = $('#pending');
  if (!el0) return;
  const bits = [];
  if (s.phase === 'BASE' && s.pendingBase?.length) bits.push(`基荷待申报：${s.pendingBase.join('、')}`);
  else if (s.phase !== 'DONE' && s.baseCleared && s.pendingDa?.length) bits.push(`日前待申报（出清现货前）：${s.pendingDa.join('、')}`);
  el0.textContent = bits.join('　|　');
  el0.style.display = bits.length ? '' : 'none';
}

function renderRoleSelect() {
  const sel = $('#role');
  const roles =
    state.session.roles ??
    [{ role: state.session.role, current: true, available: true, teamId: state.session.myTeamId }];
  sel.innerHTML = '';
  for (const r of roles) {
    const side = r.role === 'GEN' ? '发电商' : '售电商';
    const label = r.teamId ? `${side}（${r.teamId}）` : `${side}（无空闲队伍）`;
    sel.append(
      el('option', { value: r.role, ...(r.current ? { selected: '' } : {}), ...(r.available ? {} : { disabled: '' }) }, label),
    );
  }
  sel.value = state.session.role;
}

async function boot() {
  state.booting = true;
  try {
    await bootInner();
  } finally {
    state.booting = false;
  }
}

async function bootInner() {
  state.me = await api('/api/me');
  const prevSession = state.session;
  state.session = await api('/api/session');
  renderRoleSelect();
  const roleChanged = Boolean(prevSession && prevSession.role !== state.session.role);
  if (roleChanged) {
    $('#ai-messages').innerHTML = '';
  }
  $('#session-name').textContent = state.session.name ?? '—';
  $('#user-name').textContent = `${state.me?.user?.name ?? '账号'} · ${state.session.myTeamId}`;
  $('#logout').onclick = async () => {
    await api('/api/logout', {}).catch(() => {});
    localStorage.removeItem(TOKEN_KEY);
    location.href = 'login.html';
  };
  renderPending();
  const params = await api('/api/params');
  $('#side-anchor').innerHTML = '';
  if (params.myCostAnchor?.length) {
    for (const a of params.myCostAnchor) {
      const lo = a.points[0]?.marginal ?? 0;
      const hi = a.points.at(-1)?.marginal ?? 0;
      $('#side-anchor').append(el('div', { class: 'small' }, `${a.resourceId} 边际成本 ${lo} → ${hi} 元/MWh`));
    }
  } else {
    $('#side-anchor').append(el('div', { class: 'muted' }, '负荷实时曲线已冻结，可按 90%~110% 申报'));
  }
  renderPhaseBadge(state.session.phase);
  await loadBase();
  await loadBook();
  state.results = null;
  // 已结算的场次刷新后直接恢复账单，不因 boot 的占位文案被清空
  if (state.session.phase === 'DONE') {
    await loadResults();
  } else {
    $('#result').innerHTML = '<p class="muted">尚未出清。</p>';
  }
  setActive('base');
  await restoreAiHistory();
  if (roleChanged) {
    aiMessage(
      'assistant',
      `已切换到${state.session.role === 'GEN' ? '发电商' : '售电商'}视角（${state.session.myTeamId}），历史对话上下文已重置。当前资源：${state.session.myResources.join('、')}。你可以继续问策略或规则。`,
    );
  }
}

/* ───────────── ① 基荷 ───────────── */
async function loadBase() {
  state.baseMy = await api('/api/base/my');
  const wrap = $('#base-form');
  wrap.innerHTML = '';
  for (const r of state.baseMy) {
    const segs = [...r.declared.segments];
    while (segs.length < 5) segs.push({ qty: 0, priceX10: 0 });
    const rows = segs.map((s, i) =>
      el('tr', {},
        el('td', {}, `第 ${i + 1} 段`),
        el('td', {}, el('input', { value: s.qty, 'data-k': 'qty', 'data-i': i, oninput: () => refreshBaseStatus(r.resourceId) })),
        el('td', {}, el('input', { value: s.priceX10 ? p10(s.priceX10) : '', 'data-k': 'price', 'data-i': i, oninput: () => refreshBaseStatus(r.resourceId) })),
      ),
    );
    wrap.append(
      el('div', { class: 'card' },
        el('div', { class: 'row' },
          el('div', {},
            el('b', {}, r.resourceId),
            el('span', { class: r.side === 'BUY' ? 'buy' : 'sell' }, `　${r.side === 'BUY' ? '购方' : '售方'}`),
            el('span', { class: 'muted' }, `　额度上限 ${r.quota.toLocaleString()} MWh`),
            el('span', { class: `base-status ${r.submitted ? 'ok' : 'muted'}` }, `　${r.submitted ? '已提交' : '未提交'}`),
          ),
          el('button', { class: 'btn ghost', onclick: () => submitBase(r.resourceId) }, '提交本资源'),
        ),
        el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, '段'), el('th', {}, '电量 (MWh)'), el('th', {}, '价格 (元/MWh)'))), el('tbody', {}, ...rows)),
      ),
    );
  }
  $('#base-preview').onclick = previewBase;
  $('#base-run').onclick = runBase;
  $('#base-submit-all').onclick = submitAllBase;
}

function readSegs(card) {
  const inputs = card.querySelectorAll('input');
  const segs = [];
  for (let i = 0; i < 5; i++) {
    const qty = Number(inputs[i * 2].value || 0);
    const pr = Number(inputs[i * 2 + 1].value || 0);
    if (qty > 0) segs.push({ qty, priceX10: Math.round(pr * 10) });
  }
  return segs;
}

const baseCard = (resourceId) =>
  [...document.querySelectorAll('#base-form .card')].find((c) => c.querySelector('b')?.textContent?.trim() === resourceId);

const baseRecord = (resourceId) => state.baseMy.find((r) => r.resourceId === resourceId);

function savedBaseSegments(record) {
  return (record?.declared?.segments ?? []).map((s) => ({ qty: s.qty, priceX10: s.priceX10 }));
}

/** 输入变化时同步卡片状态：已提交 / 未提交 / 有未提交修改 */
function refreshBaseStatus(resourceId) {
  const record = baseRecord(resourceId);
  const card = baseCard(resourceId);
  const status = card?.querySelector('.base-status');
  if (!record || !status) return;
  const dirty = JSON.stringify(readSegs(card)) !== JSON.stringify(savedBaseSegments(record));
  if (dirty) {
    status.className = 'base-status warn';
    status.textContent = '　有未提交修改';
  } else if (record.submitted) {
    status.className = 'base-status ok';
    status.textContent = '　已提交';
  } else {
    status.className = 'base-status muted';
    status.textContent = '　未提交';
  }
}

/** 单资源提交成功后更新本地状态，不重载整页以免丢失其他卡片的输入 */
function markBaseSubmitted(resourceId, segments) {
  const record = baseRecord(resourceId);
  if (record) {
    record.submitted = true;
    record.declared = { ...(record.declared ?? { resourceId }), segments };
  }
  refreshBaseStatus(resourceId);
}

async function submitBase(resourceId) {
  const card = baseCard(resourceId);
  if (!card) return;
  const segments = readSegs(card);
  const r = await api('/api/base/declare', { resourceId, segments });
  if (r.ok) markBaseSubmitted(resourceId, segments);
  const out = $('#base-out');
  out.innerHTML = '';
  out.append(r.ok ? el('p', { class: 'ok' }, `${resourceId} 已提交`) : violationList(r.violations));
}

/** 独立「申报提交」模块：一次性提交所有已填写资源的申报 */
async function submitAllBase() {
  const cards = [...document.querySelectorAll('#base-form .card')];
  const submitted = [];
  const errors = [];
  for (const card of cards) {
    const resourceId = card.querySelector('b')?.textContent?.trim();
    const segments = readSegs(card);
    if (!resourceId || !segments.length) continue;
    const r = await api('/api/base/declare', { resourceId, segments });
    if (r.ok) {
      submitted.push(resourceId);
      markBaseSubmitted(resourceId, segments);
    } else errors.push({ resourceId, violations: r.violations });
  }
  // 全部成功才重载；有失败时保留表单，方便直接修正
  if (!errors.length) await loadBase();
  const out = $('#base-out');
  out.innerHTML = '';
  if (submitted.length) out.append(el('p', { class: 'ok' }, `已提交：${submitted.join('、')}`));
  if (errors.length) {
    for (const e of errors) out.append(el('div', {}, el('b', {}, e.resourceId)), violationList(e.violations));
  }
  if (!submitted.length && !errors.length) out.append(el('p', { class: 'muted' }, '没有填写任何分段，未提交。'));
}

/** 表单里改过但尚未提交的资源 */
function dirtyBaseResources() {
  return state.baseMy
    .filter((r) => {
      const card = baseCard(r.resourceId);
      if (!card) return false;
      return JSON.stringify(readSegs(card)) !== JSON.stringify(savedBaseSegments(r));
    })
    .map((r) => r.resourceId);
}

function violationList(vs) {
  const box = el('div', { class: 'err' });
  for (const v of vs ?? []) box.append(el('div', {}, `[${v.code}] ${v.message}`));
  return box;
}

/* ───────────── 我的成交（基荷 / 滚动 / 现货） ───────────── */
const BLOCK_LABELS = ['00–04', '04–08', '08–12', '12–16', '16–20', '20–24'];
const moneyYuan = (v) => Number(v ?? 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const mwhText = (v) => Number(v ?? 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const tradeSideLabel = (side, resourceId) => {
  const isLoad = String(resourceId).startsWith('负荷');
  if (side === 'BUY') return isLoad ? '买入' : '买回';
  return isLoad ? '转卖' : '卖出';
};
const tradeTable = (headers, rows, foot) =>
  el('table', {},
    el('thead', {}, el('tr', {}, ...headers.map((h) => el('th', {}, h)))),
    el('tbody', {}, ...rows, ...(foot ? [foot] : [])),
  );
const myTradeCard = (title, children) => el('div', { class: 'card' }, el('b', {}, title), ...children);

function baseTradesNode(d) {
  if (!d.base) return el('p', { class: 'muted' }, '基荷尚未出清。');
  if (!d.base.fills.length) return el('p', { class: 'muted' }, '基荷出清完成，本队无成交。');
  return myTradeCard('基荷集中竞价成交', [
    el('p', { class: 'muted' }, `统一出清价 ${price(d.base.priceC ?? 0)} 元/MWh · 合计 ${mwhText(d.base.volumeMwh)} MWh / ${moneyYuan(d.base.amountYuan)} 元`),
    tradeTable(
      ['资源', '成交量 (MWh)', '成交价 (元/MWh)', '成交金额 (元)'],
      d.base.fills.map((f) => el('tr', {}, el('td', {}, f.resourceId), el('td', {}, mwhText(f.qty)), el('td', {}, price(f.priceC)), el('td', {}, moneyYuan(f.amountYuan)))),
    ),
  ]);
}

function rollingTradesNode(d) {
  if (d.phase === 'BASE') return el('p', { class: 'muted' }, '请先完成基荷出清。');
  const ts = d.rolling.trades;
  const live = d.phase === 'ROLLING' ? '撮合中，下单/成交后自动刷新' : '已收盘';
  if (!ts.length) return el('p', { class: 'muted' }, `${live} · 本队暂无滚动成交。`);
  return myTradeCard('滚动撮合成交', [
    el('p', { class: 'muted' }, `${live} · ${ts.length} 笔 / ${mwhText(d.rolling.volumeMwh)} MWh / ${moneyYuan(d.rolling.amountYuan)} 元`),
    tradeTable(
      ['标的', '方向', '我的资源', '对手方', '电量 (MWh)', '成交价 (元/MWh)', '金额 (元)'],
      ts.map((t) => el('tr', {},
        el('td', {}, `范围${t.blockNo + 1} ${BLOCK_LABELS[t.blockNo] ?? ''}`),
        el('td', { class: t.side === 'BUY' ? 'buy' : 'sell' }, tradeSideLabel(t.side, t.resourceId)),
        el('td', {}, t.resourceId),
        el('td', {}, t.counterpartyResourceId),
        el('td', {}, mwhText(t.qty)),
        el('td', {}, price(t.priceC)),
        el('td', {}, moneyYuan(t.amountYuan)),
      )),
    ),
  ]);
}

function spotTradesNode(d) {
  if (!d.spot) return el('p', { class: 'muted' }, '现货尚未出清。');
  const gen = state.session?.role === 'GEN';
  if (!d.spot.rows.length) return el('p', { class: 'muted' }, '现货出清完成，本队无出清电量。');
  return myTradeCard('现货出清成交', [
    el('p', { class: 'muted' },
      `日前 ${mwhText(d.spot.daMwh)} MWh · 实时 ${mwhText(d.spot.rtMwh)} MWh · 电能量金额 ${moneyYuan(d.spot.amountYuan)} 元`),
    tradeTable(
      ['资源', '日前电量 (MWh)', '日前均价', '日前金额 (元)', '实时电量 (MWh)', '实时均价', '实时金额 (元)'],
      d.spot.rows.map((r) => el('tr', {},
        el('td', {}, r.resourceId),
        el('td', {}, mwhText(r.daMwh)),
        el('td', {}, r.daAvgPriceC === null ? '—' : price(r.daAvgPriceC)),
        el('td', {}, moneyYuan(r.daAmountYuan)),
        el('td', {}, mwhText(r.rtMwh)),
        el('td', {}, r.rtAvgPriceC === null ? '—' : price(r.rtAvgPriceC)),
        el('td', {}, moneyYuan(r.rtAmountYuan)),
      )),
      el('tr', {},
        el('td', {}, el('b', {}, gen ? '合计（收入）' : '合计（购电成本）')),
        el('td', {}, el('b', {}, mwhText(d.spot.daMwh))),
        el('td', {}, ''),
        el('td', {}, el('b', {}, moneyYuan(d.spot.rows.reduce((s, r) => s + r.daAmountYuan, 0)))),
        el('td', {}, el('b', {}, mwhText(d.spot.rtMwh))),
        el('td', {}, ''),
        el('td', {}, el('b', {}, moneyYuan(d.spot.rows.reduce((s, r) => s + r.rtAmountYuan, 0)))),
      ),
    ),
  ]);
}

function resultTradesNode(d) {
  const rows = [];
  if (d.base) rows.push(el('tr', {}, el('td', {}, '① 基荷'), el('td', {}, `${mwhText(d.base.volumeMwh)} MWh`), el('td', {}, moneyYuan(d.base.amountYuan)), el('td', {}, `统一价 ${price(d.base.priceC ?? 0)} 元/MWh`)));
  if (d.phase !== 'BASE') rows.push(el('tr', {}, el('td', {}, '② 滚动'), el('td', {}, `${mwhText(d.rolling.volumeMwh)} MWh`), el('td', {}, moneyYuan(d.rolling.amountYuan)), el('td', {}, `${d.rolling.trades.length} 笔`)));
  if (d.spot) rows.push(el('tr', {}, el('td', {}, '③ 现货'), el('td', {}, `日前 ${mwhText(d.spot.daMwh)} / 实时 ${mwhText(d.spot.rtMwh)} MWh`), el('td', {}, moneyYuan(d.spot.amountYuan)), el('td', {}, '日前 / 实时')));
  if (!rows.length) return el('p', { class: 'muted' }, '尚未出清。');
  return el('div', { class: 'card' },
    el('b', {}, '我的成交汇总'),
    tradeTable(['阶段', '成交量', '电能量金额 (元)', '说明'], rows),
    el('p', { class: 'muted small' }, '逐笔明细见 ① 基荷、② 滚动、③ 现货页签。'),
  );
}

async function loadMyTrades() {
  try {
    state.myTrades = await api('/api/my/trades');
    state.myTradesError = null;
  } catch (e) {
    // 成交接口不可用时不能拖垮盘口/账单渲染（典型场景：前端已更新但 API 进程未重启）
    console.warn('[my-trades] 加载失败', e);
    state.myTrades = null;
    state.myTradesError = e;
  }
  renderMyTrades();
}

function renderMyTrades() {
  const d = state.myTrades;
  const put = (sel, node) => {
    const box = $(sel);
    if (!box) return;
    box.innerHTML = '';
    box.append(node);
  };
  if (!d) {
    const msg = state.myTradesError
      ? `成交明细暂不可用：${state.myTradesError.data?.message || state.myTradesError.message}。若刚更新过前端，请重启 API 服务后再刷新。`
      : '成交明细加载中…';
    for (const sel of ['#my-trades-base', '#my-trades-rolling', '#my-trades-spot', '#my-trades-result']) {
      put(sel, el('p', { class: 'muted' }, msg));
    }
    return;
  }
  put('#my-trades-base', baseTradesNode(d));
  put('#my-trades-rolling', rollingTradesNode(d));
  put('#my-trades-spot', spotTradesNode(d));
  put('#my-trades-result', resultTradesNode(d));
}

async function previewBase() {
  const r = await api('/api/base/preview', {});
  const out = $('#base-out');
  out.innerHTML = '';
  out.append(
    el('div', { class: 'card' },
      el('div', { class: 'kv' },
        el('div', {}, '成交总量'), el('div', {}, `${r.volume.toLocaleString()} MWh`),
        el('div', {}, '统一出清价'), el('div', { class: 'big' }, `${price(r.priceC ?? 0)} 元/MWh`),
        el('div', {}, '购方边际价 / 售方边际价'), el('div', {}, `${p10(r.buyMarginalX10 ?? 0)} / ${p10(r.sellMarginalX10 ?? 0)}`),
        el('div', {}, '我的成交'), el('div', {}, r.mine.length ? r.mine.map((m) => `${m.resourceId} ${m.qty.toLocaleString()} MWh`).join('；') : '无'),
      ),
    ),
  );
}

async function runBase() {
  const dirty = dirtyBaseResources();
  const warn = dirty.length ? `⚠ 以下资源有未提交的修改：${dirty.join('、')}。\n\n` : '';
  if (!confirm(`${warn}出清只使用各资源已提交的申报，不会提交当前填写内容。\n未提交的资源不参与出清。继续出清？`)) return;
  try {
    let r = await api('/api/run/base', {});
    if (r.ok === false && r.pending?.length) {
      if (!confirm(`${r.message}\n\n仍要强制出清吗？未申报的资源将不参与出清。`)) return;
      r = await api('/api/run/base', { force: true });
    }
    $('#base-out').innerHTML = '';
    $('#base-out').append(
      el('div', { class: 'card' },
        el('p', {}, `基荷出清完成：${r.volume.toLocaleString()} MWh @ ${price(r.priceC)} 元/MWh`),
        el('p', { class: 'muted' }, r.mine.length ? r.mine.map((m) => `${m.resourceId} 成交 ${m.qty.toLocaleString()} MWh`).join('；') : '本队未成交'),
        el('p', { class: 'muted' }, '已进入② 四小时滚动撮合，机器人盘口已就位。'),
      ),
    );
    await boot();
    setActive('rolling');
  } catch (e) {
    const violations = e.data?.violations ?? [{ message: e.message }];
    // 其他玩家抢先出清：同步到最新阶段并自动进入滚动
    if (violations.some((v) => v.code === 'PHASE_INVALID')) {
      await boot();
      renderPhaseBadge(state.session.phase);
      if (state.session.phase === 'ROLLING') setActive('rolling');
      toast('基荷已由其他玩家出清，已同步到② 滚动撮合');
    } else {
      alert(violations.map((v) => v.message).join('\n'));
    }
  }
}

/* ───────────── ② 滚动 ───────────── */
function renderFlipButton() {
  const btn = $('#roll-flip');
  if (!btn) return;
  const canTrade = state.session?.phase === 'ROLLING';
  const remain = state.flipRemain > 0 ? state.flipRemain : 0;
  btn.disabled = !canTrade || remain > 0;
  btn.textContent = remain > 0 ? `换向冷却 ${remain}s` : '切换买卖方向';
  btn.title = remain > 0 ? `换向冷却中，还需等待 ${remain} 秒` : '换向会撤销本标的原方向挂单（已成交保留）';
}

function startFlipCountdown() {
  if (state.flipTimer) return;
  state.flipTimer = setInterval(() => {
    if (!state.flipRemain) return;
    state.flipRemain = Math.max(0, state.flipRemain - 1);
    renderFlipButton();
  }, 1000);
}

function renderBlocks() {
  const box = $('#block-picker');
  box.innerHTML = '';
  BLOCK_LABELS.forEach((l, i) =>
    box.append(el('button', { class: i === state.block ? 'active' : '', onclick: () => { state.block = i; renderBlocks(); loadBook(); } }, `范围${i + 1} ${l}`)),
  );
}

/** 读取下单区当前草稿；自动刷新时不重建表单，避免输入被重置 */
function readOrderDraft() {
  const resSel = document.getElementById('order-resource');
  const qtyEl = document.getElementById('order-qty');
  const priceEl = document.getElementById('order-price');
  if (!resSel || !qtyEl || !priceEl) return null;
  return {
    blockNo: state.orderFormBlock,
    resourceId: resSel.value,
    qty: qtyEl.value,
    price: priceEl.value,
  };
}

async function loadBook(opts = {}) {
  if (state.bookTimer) {
    clearTimeout(state.bookTimer);
    state.bookTimer = null;
  }
  const draft = opts.silent ? null : readOrderDraft();
  await loadMyTrades();
  if (!state.session || state.session.phase === 'BASE') {
    state.flipRemain = 0;
    renderFlipButton();
    $('#book').innerHTML = '<p class="muted">请先完成基荷出清。</p>';
    const runBtn = $('#roll-run');
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.onclick = null;
    }
    return;
  }
  renderBlocks();
  const d = await api(`/api/rolling/book?block=${state.block}`);
  // 换向冷却由服务端按（队伍, 标的）计时，前端只做秒级倒计时展示
  state.flipRemain = d.flipCooldown?.remainSec ?? 0;
  startFlipCountdown();
  renderFlipButton();
  const depth = d.depth;
  const book = $('#book');
  book.innerHTML = '';
  if (d.botPacing?.pending > 0) {
    book.append(el('p', { class: 'muted', style: 'padding:0 8px' },
      `机器人分批进场中：还有 ${d.botPacing.pending} 个动作待执行，下一批约 ${d.botPacing.nextArrivalSec} 秒后到达。`));
  }
  const maxQ = Math.max(1, ...[...depth.bids, ...depth.asks].map((l) => l.qty));
  const bar = (q, cls) => el('div', { class: cls, style: `height:3px;width:${(q / maxQ) * 100}%;margin-left:auto` });
  book.append(
    el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, '卖盘 价格'), el('th', {}, '数量'), el('th', {}, ''))),
      el('tbody', {}, ...[...depth.asks].reverse().map((l) => el('tr', {}, el('td', { class: 'sell' }, price(l.priceX10 * 10)), el('td', {}, l.qty), el('td', {}, bar(l.qty, 'sell'))))),
    ),
    el('div', { class: 'muted', style: 'padding:6px 8px' }, `价差 ${depth.bestAskX10 && depth.bestBidX10 ? p10(depth.bestAskX10 - depth.bestBidX10) : '—'}`),
    el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, '买盘 价格'), el('th', {}, '数量'), el('th', {}, ''))),
      el('tbody', {}, ...depth.bids.map((l) => el('tr', {}, el('td', { class: 'buy' }, price(l.priceX10 * 10)), el('td', {}, l.qty), el('td', {}, bar(l.qty, 'buy'))))),
    ),
  );

  const canTrade = state.session.phase === 'ROLLING';
  const dir = d.direction === 'FORWARD' ? '顺向' : '反向';
  const side = (id, fwd) => {
    if (id.startsWith('负荷')) return fwd === 'FORWARD' ? '买入' : '转卖';
    return fwd === 'FORWARD' ? '卖出' : '买回';
  };
  // 自动刷新只更新盘口/成交，不重建下单表单；手动刷新也保留用户输入
  if (!opts.silent) {
    const resources = state.session.myResources;
    const sameBlock = draft?.blockNo === state.block;
    const selectedResource = draft && resources.includes(draft.resourceId) ? draft.resourceId : resources[0];
    const isBuy = side(selectedResource, d.direction) === '买入';
    const refPrice = isBuy ? depth.bestAskX10 : depth.bestBidX10;

    $('#order-form').innerHTML = '';
    const resSel = el('select', { id: 'order-resource' }, ...resources.map((id) => el('option', { value: id }, id)));
    resSel.value = selectedResource;
    const qty = el('input', { id: 'order-qty', value: draft ? draft.qty : '20' });
    const pr = el('input', {
      id: 'order-price',
      value: sameBlock && draft ? draft.price : refPrice ? p10(refPrice) : '340',
    });
    state.orderFormBlock = state.block;
    $('#order-form').append(
      el('div', { class: 'card' },
        el('div', {}, `当前方向：`, el('b', {}, `${dir}（${side(selectedResource, d.direction)}）`)),
        el('div', { style: 'margin-top:8px;display:flex;gap:8px;align-items:center' },
          resSel, qty, el('span', { class: 'muted' }, 'MWh'), pr, el('span', { class: 'muted' }, '元/MWh'),
          el('button', {
            class: 'btn primary',
            onclick: async () => {
              try {
                const r = await api('/api/rolling/order', {
                  resourceId: resSel.value, blockNo: state.block, qty: Number(qty.value), priceX10: Math.round(Number(pr.value) * 10),
                });
                if (r.trades.length) alert(`成交 ${r.trades.map((t) => `${t.qty} MWh @ ${price(t.priceC)}`).join('，')}`);
                loadBook();
              } catch (e) {
                alert((e.data?.violations ?? [{ message: e.message }]).map((v) => v.message).join('\n'));
              }
            },
          }, '下单'),
        ),
      ),
    );

    if (!canTrade) {
      $('#order-form').querySelectorAll('button, input, select').forEach((n) => {
        n.disabled = true;
      });
    }
  }

  $('#quota').innerHTML = '';
  $('#quota').append(
    el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, '资源'), el('th', {}, '净仓位'), el('th', {}, '正向可用'), el('th', {}, '反向可用'))),
      el('tbody', {}, ...d.quotas.map((q) => el('tr', {},
        el('td', {}, q.resourceId),
        el('td', {}, (q.netU / 1e6).toFixed(1)),
        el('td', {}, q.maxForwardOrderMwh),
        el('td', {}, q.maxReverseOrderMwh),
      ))),
    ),
  );

  $('#my-orders').innerHTML = '';
  $('#my-orders').append(
    d.mine.length
      ? el('table', {},
          el('thead', {}, el('tr', {}, el('th', {}, '订单'), el('th', {}, '方向'), el('th', {}, '价格'), el('th', {}, '剩余'), el('th', {}, ''))),
          el('tbody', {}, ...d.mine.map((o) => el('tr', {},
            el('td', {}, o.resourceId),
            el('td', { class: o.side === 'BUY' ? 'buy' : 'sell' }, o.side === 'BUY' ? '买' : '卖'),
            el('td', {}, price(o.priceX10 * 10)),
            el('td', {}, o.qty - o.filled),
            el('td', {}, el('button', { class: 'btn ghost', onclick: async () => { await api('/api/rolling/cancel', { orderId: o.id }); loadBook(); } }, '撤单')),
          ))),
        )
      : el('p', { class: 'muted' }, '无挂单'),
  );

  $('#trades').innerHTML = '';
  $('#trades').append(
    d.trades.length
      ? el('table', {},
          el('thead', {}, el('tr', {}, el('th', {}, '买'), el('th', {}, '卖'), el('th', {}, '电量'), el('th', {}, '成交价'))),
          el('tbody', {}, ...d.trades.map((t) => el('tr', {},
            el('td', {}, t.buyResourceId), el('td', {}, t.sellResourceId), el('td', {}, t.qty), el('td', {}, price(t.priceC)),
          ))),
        )
      : el('p', { class: 'muted' }, '暂无成交'),
  );

  $('#roll-flip').onclick = async () => {
    if (state.flipRemain > 0) return;
    if (!confirm('换向后本标的原方向挂单将全部撤销（已成交保留），继续？')) return;
    try {
      await api('/api/rolling/flip', { blockNo: state.block });
      loadBook();
    } catch (e) {
      alert((e.data?.violations ?? [{ message: e.message }]).map((v) => v.message).join('\n'));
      loadBook();
    }
  };
  $('#roll-refresh').onclick = () => loadBook();
  renderFlipButton();
  const runBtn = $('#roll-run');
  if (runBtn) {
    runBtn.disabled = !canTrade;
    runBtn.onclick = runRollingMarket;
  }

  // 机器人仍在分批进场时自动刷新盘口，让玩家能看到挂单陆续到达
  if (canTrade && d.botPacing?.pending > 0 && activeTab() === 'rolling') {
    state.bookTimer = setTimeout(() => {
      state.bookTimer = null;
      if (activeTab() === 'rolling' && state.session?.phase === 'ROLLING') loadBook({ silent: true });
    }, 2000);
  }
}

/** 滚动撮合出清：撤销未成交挂单、收盘并进入日前申报 */
async function runRollingMarket() {
  if (state.session.phase !== 'ROLLING') return;
  if (!confirm('滚动撮合出清后将撤销全部未成交挂单（已成交保留），并进入日前申报。继续？')) return;
  try {
    const r = await api('/api/run/rolling', {});
    await boot();
    setActive('da');
    const myVolume = (r.mine ?? []).reduce((s, t) => s + t.qty, 0);
    alert(`滚动撮合已出清：成交 ${r.tradeCount} 笔 / ${Number(r.volume).toLocaleString()} MWh，撤销挂单 ${r.cancelledOrders} 笔。\n你的成交：${r.mine?.length ?? 0} 笔 / ${myVolume.toLocaleString()} MWh。`);
  } catch (e) {
    alert((e.data?.violations ?? [{ message: e.message }]).map((v) => v.message).join('\n'));
  }
}

/* ───────────── ③ 日前 ───────────── */
async function loadDa() {
  state.daInfo = await api('/api/da/info');
  const wrap = $('#da-form');
  wrap.innerHTML = '';
  for (const r of state.daInfo) {
    if (r.type === 'GEN') {
      const rows = r.bid.segments.map((s, i) =>
        el('tr', {},
          el('td', {}, `第 ${i + 1} 段`),
          el('td', {}, el('input', { value: s.endMw, 'data-k': 'endMw' })),
          el('td', {}, el('input', { value: p10(s.priceX10), 'data-k': 'price' })),
          el('td', { class: 'muted' }, `${Math.round(r.costAnchor[i]?.marginal ?? 0)} 元/MWh 边际成本`),
        ),
      );
      wrap.append(
        el('div', { class: 'card' },
          el('div', { class: 'row' },
            el('div', {}, el('b', {}, r.resourceId), el('span', { class: 'muted' }, `　出力区间 ${r.tech.minMw}~${r.tech.maxMw} MW`)),
            el('button', { class: 'btn ghost', onclick: () => submitGen(r.resourceId) }, '提交报价'),
          ),
          el('table', {},
            el('thead', {}, el('tr', {}, el('th', {}, '段'), el('th', {}, '终点出力 (MW)'), el('th', {}, '报价 (元/MWh)'), el('th', {}, '参考'))),
            el('tbody', {}, ...rows),
          ),
          el('p', { class: 'muted' }, `成本锚：${r.costAnchor.map((c) => `${c.mw}MW→${c.marginal}`).join('  ')} 元/MWh`),
        ),
      );
    } else {
      const frozenTotal = r.frozenRt.reduce((s, v) => s + v, 0);
      const rows = r.declared.map((v, i) => {
        const frozen = r.frozenRt[i] ?? 0;
        const pct = el('span', { class: 'pct muted' }, '—');
        const input = el('input', { value: v.toFixed(1), 'data-i': i });
        const updatePct = () => {
          const val = Number(input.value);
          if (!Number.isFinite(val) || frozen <= 0) {
            pct.textContent = '—';
            pct.className = 'pct muted';
            return;
          }
          const ratio = (val / frozen) * 100;
          pct.textContent = `${ratio.toFixed(0)}%`;
          // 红 = 超出可报区间；绿 = 落在结算免回收区间 95%~105%；黄 = 其余
          pct.className = 'pct ' + (ratio < 90 || ratio > 110 ? 'sell' : ratio >= 95 && ratio <= 105 ? 'buy' : 'warn');
        };
        input.addEventListener('input', (e) => {
          const val = Number(e.target.value);
          const ok = val >= r.lower[i] - 1e-9 && val <= r.upper[i] + 1e-9;
          e.target.classList.toggle('bad', !ok);
          updatePct();
        });
        updatePct();
        return el('label', { title: `冻结实时电量 ${frozen.toFixed(1)} MWh；可报 ${r.lower[i].toFixed(1)}~${r.upper[i].toFixed(1)} MWh` },
          el('span', { class: 'tm' }, hhmm(i)),
          el('span', { class: 'frozen' }, `冻 ${frozen.toFixed(1)}`),
          input,
          pct,
        );
      });
      wrap.append(
        el('div', { class: 'card' },
          el('div', { class: 'row' },
            el('div', {}, el('b', {}, r.resourceId), el('span', { class: 'muted' }, `　96 点日前电量（MWh）· 冻结实时电量合计 ${frozenTotal.toFixed(1)} MWh`)),
            el('div', { class: 'actions' },
              ...[0.9, 0.95, 1.0, 1.05, 1.1].map((f) =>
                el('button', { class: 'btn ghost', onclick: () => fillRatio(r, f) }, `${Math.round(f * 100)}%`),
              ),
              el('button', { class: 'btn ghost', onclick: () => submitLoad(r.resourceId) }, '提交'),
            ),
          ),
          el('p', { class: 'muted' },
            '每个时段旁列出「冻 = 冻结实时电量（MWh）」与本单申报比例：95%~105% 为绿色（结算免回收区间），' +
            '90%~95% 或 105%~110% 为黄色，超出 90%~110% 为红色（不可提交）。' +
            '可报区间 = 冻结实时电量 × 90%~110%。'),
          el('div', { class: 'grid96 scroll' }, ...rows),
        ),
      );
    }
  }
  $('#da-run').onclick = runSpot;
}

function fillRatio(r, f) {
  const inputs = document.querySelectorAll(`#da-form input[data-i]`);
  r.frozenRt.forEach((v, i) => {
    inputs[i].value = (Math.round(v * f * 10) / 10).toFixed(1);
    inputs[i].classList.remove('bad');
    inputs[i].dispatchEvent(new Event('input'));
  });
}

async function submitGen(resourceId) {
  const card = [...document.querySelectorAll('#da-form .card')].find((c) => c.textContent.includes(resourceId));
  const inputs = card.querySelectorAll('input');
  const segments = [];
  for (let i = 0; i < 5; i++) {
    const end = inputs[i * 2];
    const p = inputs[i * 2 + 1];
    if (!end || end.value === '') continue;
    segments.push({ endMw: Number(end.value), priceX10: Math.round(Number(p.value) * 10) });
  }
  const r = await api('/api/da/gen', { resourceId, segments });
  alert(r.ok ? `${resourceId} 报价已提交` : r.violations.map((v) => v.message).join('\n'));
}

async function submitLoad(resourceId) {
  const inputs = [...document.querySelectorAll('#da-form input[data-i]')];
  const points = inputs.map((i) => Number(i.value));
  const r = await api('/api/da/load', { resourceId, points });
  alert(r.ok ? `${resourceId} 日前电量已提交` : r.violations.slice(0, 5).map((v) => v.message).join('\n'));
}

async function runSpot() {
  if (!confirm('将按当前全部申报出清现货并生成日账单，继续？')) return;
  const out = $('#da-out');
  out.innerHTML = '<p class="muted">出清中…</p>';
  let r = await api('/api/run/spot', {});
  if (r.ok === false && r.pending?.length) {
    if (!confirm(`${r.message}\n\n仍要强制出清吗？`)) {
      out.innerHTML = '';
      return;
    }
    r = await api('/api/run/spot', { force: true });
  }
  out.innerHTML = '';
  out.append(
    el('div', { class: 'card' },
      el('div', { class: 'kv' },
        el('div', {}, '日前统一价'), el('div', {}, `${price(r.summary.daUniform[0])} ~ ${price(r.summary.daUniform[1])} 元/MWh`),
        el('div', {}, '实时统一价'), el('div', {}, `${price(r.summary.rtUniform[0])} ~ ${price(r.summary.rtUniform[1])} 元/MWh`),
        el('div', {}, '阻塞时段'), el('div', {}, `${r.summary.congestedIntervals} 个`),
        el('div', {}, '启动机组'), el('div', {}, r.summary.startups.map((s) => s.id).join(', ') || '无'),
        el('div', {}, '账本闭环'), el('div', { class: r.summary.balanced ? 'ok' : 'err' }, r.summary.balanced ? '✅ 平衡' : '❌ 不平衡'),
      ),
      el('p', { class: 'muted' }, '已生成账单，切到 ④ 查看。'),
    ),
  );
  await api('/api/session');
  state.session.phase = 'DONE';
  await loadMyTrades();
  $('#phase').textContent = '④ 已出清';
  $('#phase').classList.add('on');
  document.querySelector('[data-tab="result"]').click();
}

/* ───────────── ④ 结果与账单 ───────────── */
/* 科目名与官方账单一致（取自 119.45.174.200 的「本人费用构成」） */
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

async function loadResults() {
  await loadMyTrades();
  let r;
  try {
    r = await api('/api/results');
  } catch (e) {
    const box = $('#result');
    box.innerHTML = '';
    box.append(el('div', { class: 'err' }, `结算数据加载失败：${e.data?.message || e.message}。`));
    return;
  }
  const box = $('#result');
  box.innerHTML = '';
  if (!r.ready) {
    box.append(el('p', { class: 'muted' }, '尚未出清。请先完成 ① 基荷、② 滚动、③ 日前。'));
    return;
  }
  const s = r.summary;
  const gen = s.my.role === 'GEN';
  const rankList = (gen ? r.ranking?.gens : r.ranking?.loads) ?? [];
  const ph = $('#phase');
  ph.textContent = '④ 已出清';
  ph.classList.add('on');
  const mine = r.bills.reduce((a, b) => a + b.totals.marketNetCents, 0);
  box.append(
    el('div', { class: 'card' },
      el('div', { class: 'row' },
        el('div', {},
          el('div', { class: 'muted' }, `本人资源 ${r.bills.length} 个 · ${gen ? '发电侧' : '负荷侧'}`),
          el('div', { class: 'muted small' }, gen ? '市场净收入（应收 − 应付）' : '净购电费用（应付 − 应收）'),
          el('div', { class: 'big warn', style: 'font-size:26px' }, `${yuan(Math.abs(mine))} 元`),
        ),
        el('div', { style: 'text-align:right' },
          el('div', {}, el('span', { class: 'muted' }, '本轮排名 '), el('b', { style: 'font-size:18px;color:var(--accent)' }, `第 ${s.my.rank ?? '-'} / ${s.my.total ?? rankList.length}`)),
          el('div', { class: 'muted small' }, gen
            ? `经营收益 ${yuan(s.my.teamProfitCents ?? 0)} 元`
            : `综合平均购电成本 ${(s.my.teamAvgPriceYuan ?? 0).toFixed(2)} 元/MWh`),
        ),
      ),
    ),
  );

  for (const b of r.bills) {
    const rows = b.items
      .filter((i) => i.amountCents !== 0)
      .map((i) => el('tr', {}, el('td', {}, CAT_LABEL[i.category] ?? i.category), el('td', {}, yuan(i.amountCents))));
    box.append(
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
              ? el('tr', {}, el('td', {}, `燃料 ${yuan(b.totals.fuelCostCents)} / 启停 ${yuan(b.totals.startupCostCents)}`), el('td', {}, el('b', {}, `经营收益 ${yuan(b.totals.operatingProfitCents)}`)))
              : el('tr', {}, el('td', {}, `净购电费用（实时 ${b.totals.rtDayMwh.toFixed(1)} MWh）`), el('td', {}, el('b', {}, yuan(b.totals.netPurchaseCostCents ?? 0)))),
          ),
        ),
      ),
    );
  }

  const ranking = rankList;
  const rows = ranking.slice(0, 10).map((x) =>
    el('tr', {},
      el('td', {}, x.rank),
      el('td', {}, x.teamId),
      el('td', {}, s.my.role === 'GEN' ? yuan(x.profitCents) : x.avgPriceYuan.toFixed(2)),
    ),
  );
  box.append(
    el('div', { class: 'card' },
      el('h3', { style: 'margin-top:0' }, '排行榜（前 10）'),
      el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, '名次'), el('th', {}, '队伍'), el('th', {}, s.my.role === 'GEN' ? '经营收益 (元)' : '购电成本 (元/MWh)'))),
        el('tbody', {}, ...rows),
      ),
    ),
  );

  const congested = r.news.filter((n) => n.congested);
  if (congested.length) {
    box.append(
      el('div', { class: 'card' },
        el('h3', { style: 'margin-top:0' }, '阻塞时段（节点电价分化）'),
        el('table', {},
          el('thead', {}, el('tr', {}, el('th', {}, '时段'), el('th', {}, '负荷 MW'), el('th', {}, '节点1'), el('th', {}, '节点2'), el('th', {}, '节点3'), el('th', {}, '统一价'))),
          el('tbody', {}, ...congested.slice(0, 12).map((n) =>
            el('tr', {},
              el('td', {}, hhmm(n.index)),
              el('td', {}, n.loadMw.toFixed(0)),
              el('td', {}, price(n.nodePriceC['1'])),
              el('td', {}, price(n.nodePriceC['2'])),
              el('td', {}, price(n.nodePriceC['3'])),
              el('td', {}, price(n.uniformPriceC)),
            ),
          )),
        ),
      ),
    );
  }
}

/* ───────────── AI 交易顾问 ───────────── */
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function renderMarkdown(text) {
  const src = String(text ?? '');
  let html;
  try {
    html = window.marked?.parse ? window.marked.parse(src, { gfm: true, breaks: true }) : escapeHtml(src);
  } catch {
    html = escapeHtml(src);
  }
  try {
    return window.DOMPurify ? window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true } }) : html;
  } catch {
    return escapeHtml(src);
  }
}

function renderMarkdownInto(node, text) {
  node.innerHTML = renderMarkdown(text);
  node.querySelectorAll('a').forEach((a) => {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  });
}

function renderAiGreeting() {
  const box = $('#ai-messages');
  box.append(
    el('div', { class: 'ai-msg assistant' },
      '你好，我是 AI 交易顾问。我能读取当前全部账号与交易主体的申报、盘口、出清与账单数据，帮你解释规则、分析盘面、给出报价建议。',
      el('div', { class: 'ai-quick', id: 'ai-quick' },
        el('button', { 'data-q': '现在这个阶段我应该怎么报价？请给出具体的分段量价和依据。' }, '怎么报价'),
        el('button', { 'data-q': '解释一下基荷集中竞价的统一出清价是怎么形成的。' }, '解释规则'),
        el('button', { 'data-q': '结合当前盘口，滚动撮合应该挂什么价、挂多少量？' }, '看滚动盘口'),
      ),
    ),
  );
}

/** 从 SQLite 恢复当前账号的聊天记录（问候语始终置顶） */
async function restoreAiHistory() {
  const box = $('#ai-messages');
  box.innerHTML = '';
  renderAiGreeting();
  const r = await api('/api/chat/history').catch(() => null);
  for (const m of r?.messages ?? []) {
    if (m.role === 'user' || m.role === 'assistant') aiMessage(m.role, m.content);
  }
}

function aiMessage(role, text) {
  const box = $('#ai-messages');
  const node = el('div', { class: `ai-msg ${role}` });
  if (role === 'assistant') renderMarkdownInto(node, text);
  else node.textContent = String(text);
  box.append(node);
  box.scrollTop = box.scrollHeight;
  return node;
}

/** 流式消息：思考过程可折叠，回答单独做 Markdown 渲染 */
function createAiStreamMessage() {
  const box = $('#ai-messages');
  const root = el('div', { class: 'ai-msg assistant ai-stream' });
  const status = el('div', { class: 'ai-status' }, '正在读取实时市场数据并分析…');
  const think = el('details', { class: 'ai-think' });
  const summary = el('summary', {}, '思考过程');
  const thinkBody = el('div', { class: 'ai-think-body' });
  think.append(summary, thinkBody);
  think.style.display = 'none';
  const answer = el('div', { class: 'ai-answer markdown' });
  root.append(status, think, answer);
  box.append(root);
  box.scrollTop = box.scrollHeight;

  let thinkText = '';
  let answerText = '';
  let answerStarted = false;
  let thinkTouched = false;
  let raf = 0;

  const scroll = () => {
    box.scrollTop = box.scrollHeight;
  };
  const setThinkOpen = (open) => {
    think.open = open;
  };
  // 只有用户主动点开/收起，才不再自动折叠思考过程
  summary.addEventListener('click', () => {
    thinkTouched = true;
  });

  const renderAnswer = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      renderMarkdownInto(answer, answerText);
      scroll();
    });
  };

  return {
    appendThinking(delta) {
      thinkText += delta;
      status.remove();
      think.style.display = '';
      if (!answerStarted) setThinkOpen(true);
      summary.textContent = `思考过程 · ${thinkText.length} 字`;
      thinkBody.textContent = thinkText;
      thinkBody.scrollTop = thinkBody.scrollHeight;
      scroll();
    },
    appendAnswer(delta) {
      answerText += delta;
      if (!answerStarted) {
        answerStarted = true;
        status.remove();
        if (!thinkTouched) setThinkOpen(false);
      }
      renderAnswer();
    },
    setAnswer(text) {
      answerText = text;
      renderAnswer();
    },
    finish() {
      status.remove();
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (answerText) {
        renderMarkdownInto(answer, answerText);
        if (!thinkTouched) setThinkOpen(false);
      } else if (!thinkText) {
        answer.textContent = '（AI 未返回内容，请稍后重试）';
      }
      scroll();
    },
    fail(message) {
      status.remove();
      think.remove();
      answer.remove();
      root.classList.remove('assistant');
      root.classList.add('error');
      root.textContent = String(message);
      scroll();
    },
  };
}

function parseSseBlock(block, onEvent) {
  let event = 'message';
  const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return;
  try {
    onEvent(event, JSON.parse(data.join('\n')));
  } catch {
    /* 忽略无法解析的心跳/半包 */
  }
}

function applyAiLayout() {
  document.documentElement.style.setProperty('--ai-width', `${AI.width}px`);
  $('#ai-panel').classList.toggle('collapsed', !AI.open);
  $('#ai-open').classList.toggle('show', !AI.open);
  localStorage.setItem('pt-ai-width', String(AI.width));
  localStorage.setItem('pt-ai-open', AI.open ? '1' : '0');
}

async function sendAi(preset) {
  const input = $('#ai-text');
  const text = String(preset ?? input.value ?? '').trim();
  if (!text || AI.busy) return;
  const hadFocus = document.activeElement === input;
  AI.busy = true;
  $('#ai-send').disabled = true;
  aiMessage('user', text);
  input.value = '';
  const stream = createAiStreamMessage();
  let failed = false;
  let doneReply = null;
  try {
    const res = await fetch(resolveUrl('/api/chat/stream'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}),
      },
      body: JSON.stringify({ message: text }),
    });
    if (res.status === 401) {
      localStorage.removeItem(TOKEN_KEY);
      location.href = 'login.html';
      throw new Error('unauthorized');
    }
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      throw Object.assign(new Error(data.violations?.[0]?.message || data.message || '请求失败'), { data });
    }

    const handle = (event, data) => {
      if (event === 'thinking') stream.appendThinking(data.delta || '');
      else if (event === 'answer') stream.appendAnswer(data.delta || '');
      else if (event === 'done') doneReply = data.reply ?? '';
      else if (event === 'error') {
        failed = true;
        stream.fail(data.message || 'AI 服务暂时不可用');
      }
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        parseSseBlock(block, handle);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) parseSseBlock(buffer, handle);

    if (!failed) {
      if (doneReply !== null) stream.setAnswer(doneReply);
      stream.finish();
    }
  } catch (e) {
    if (!failed) stream.fail((e.data?.violations ?? [{ message: e.message }]).map((v) => v.message).join('\n'));
  } finally {
    AI.busy = false;
    $('#ai-send').disabled = false;
    if (hadFocus) input.focus();
  }
}

function initAi() {
  applyAiLayout();
  $('#ai-send').onclick = () => sendAi();
  $('#ai-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendAi();
    }
  });
  $('#ai-messages').addEventListener('click', (e) => {
    const q = e.target.closest('#ai-quick button');
    if (q) sendAi(q.dataset.q);
  });
  $('#ai-clear').onclick = async () => {
    if (!confirm('清空 AI 对话上下文？')) return;
    await api('/api/chat', { reset: true }).catch(() => {});
    $('#ai-messages').innerHTML = '';
    renderAiGreeting();
  };
  $('#ai-collapse').onclick = () => {
    AI.open = false;
    applyAiLayout();
  };
  $('#ai-open').onclick = () => {
    AI.open = true;
    applyAiLayout();
    $('#ai-text').focus();
  };
  $('#ai-resizer').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = AI.width;
    const move = (ev) => {
      AI.width = Math.min(640, Math.max(300, startWidth + (startX - ev.clientX)));
      applyAiLayout();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('ai-resizing');
    };
    document.body.classList.add('ai-resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

/* ───────────── 场次轮询：别人出清后自动进入下一阶段 ───────────── */
async function pollSession() {
  if (document.hidden || state.booting || state.polling) return;
  state.polling = true;
  try {
    const s = await api('/api/session');
    const prev = state.session;
    if (!prev) {
      state.session = s;
      renderPhaseBadge(s.phase);
      return;
    }
    // 场次被重开 / 设置页改了账号：整页重新初始化
    if (s.name !== prev.name || s.createdAt !== prev.createdAt) {
      await boot();
      toast('场次已重开，已同步最新状态');
      return;
    }

    const phaseChanged = s.phase !== prev.phase;
    const rolesChanged = JSON.stringify(s.roles ?? null) !== JSON.stringify(prev.roles ?? null);
    state.session = s;
    renderPending();
    renderPhaseBadge(s.phase);
    if (rolesChanged) renderRoleSelect();
    if (!phaseChanged) return;

    const from = PHASE_ORDER.indexOf(prev.phase);
    const to = PHASE_ORDER.indexOf(s.phase);
    if (to <= from) {
      await boot();
      return;
    }

    const ahead = {
      ROLLING: '其他玩家已完成基荷出清，进入② 滚动撮合',
      DA: '其他玩家已结束滚动撮合，进入③ 日前申报',
      DONE: '其他玩家已完成现货出清，进入④ 结算',
    }[s.phase] ?? `场次已推进到 ${s.phase}`;
    toast(ahead);
    const target = PHASE_TAB[s.phase];
    if (target) setActive(target);
  } catch (e) {
    if (e?.status !== 401 && e?.message !== 'unauthorized') console.warn('[poll] 场次轮询失败', e);
  } finally {
    state.polling = false;
  }
}

function startSessionPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(pollSession, 3000);
  // 切回标签页时立即补一次，不用等到下一个 3 秒
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollSession();
  });
}

initAi();
boot().then(startSessionPolling).catch((e) => {
  console.error('[boot] 初始化失败', e);
  const msg = e?.data?.message || e?.message || '未知错误';
  for (const sel of ['#result', '#base-out']) {
    const box = $(sel);
    if (!box) continue;
    box.innerHTML = '';
    box.append(el('div', { class: 'err' }, `页面初始化失败：${msg}。若刚更新过前端代码，请重启 API 服务后刷新。`));
  }
});
