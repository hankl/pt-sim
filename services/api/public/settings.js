/* 比赛设置页：真实用户数量 / 账号与角色 / 默认口令 */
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

const TOKEN_KEY = 'pt-token';
const getToken = () => localStorage.getItem(TOKEN_KEY);
if (!getToken()) location.href = 'login.html';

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

const state = {
  cfg: null,
  me: '',
  /** 本地编辑中的账号列表：{ name, role, password, team } */
  users: [],
};

function phaseLabel(p) {
  return { BASE: '① 基荷申报中', ROLLING: '② 滚动撮合中', DA: '③ 日前申报中', DONE: '④ 已出清' }[p] ?? p;
}

/* ───────────── 渲染 ───────────── */
function render() {
  const cfg = state.cfg;
  $('#gen-cap').textContent = cfg.genTeams;
  $('#ret-cap').textContent = cfg.retTeams;
  const gen = state.users.filter((u) => u.role === 'GEN').length;
  const ret = state.users.filter((u) => u.role === 'RET').length;
  $('#gen-count').textContent = gen;
  $('#ret-count').textContent = ret;
  $('#gen-count').classList.toggle('err', gen > cfg.genTeams);
  $('#ret-count').classList.toggle('err', ret > cfg.retTeams);
  $('#agents').textContent = Math.max(0, cfg.totalTeams - state.users.length);
  $('#real-users').value = state.users.length;
  $('#real-users').max = cfg.totalTeams;
  $('#default-password').textContent = cfg.defaultPassword;
  $('#bot-price-min').value = cfg.botRollingPriceMin;
  $('#bot-price-max').value = cfg.botRollingPriceMax;
  $('#phase').textContent = phaseLabel(cfg.phase);
  $('#side-phase').textContent = `${cfg.sessionName ?? ''} ${phaseLabel(cfg.phase)} · ${state.users.length} 人类 / ${Math.max(0, cfg.totalTeams - state.users.length)} 机器人`;
  $('#user-name').textContent = `${state.me} · 设置`;

  const rows = state.users.map((u, i) => {
    const name = el('input', {
      value: u.name, 'data-k': 'name', 'data-i': i,
      style: 'width:150px;text-align:left',
      oninput: (e) => { state.users[i].name = e.target.value; updateCounts(); },
    });
    const role = el('select', { class: 'select', 'data-i': i, onchange: (e) => { state.users[i].role = e.target.value; render(); } },
      el('option', { value: 'GEN', ...(u.role === 'GEN' ? { selected: '' } : {}) }, '发电商'),
      el('option', { value: 'RET', ...(u.role === 'RET' ? { selected: '' } : {}) }, '售电商'),
    );
    const pwd = el('input', {
      type: 'password', autocomplete: 'new-password', value: typeof u.password === 'string' ? u.password : '',
      placeholder: u.password === null
        ? '恢复默认口令'
        : u.customPassword ? '已自定义（留空保持不变）' : '默认口令（留空即用）',
      'data-k': 'password', 'data-i': i,
      style: 'width:150px;text-align:left',
      oninput: (e) => { state.users[i].password = e.target.value; },
    });
    const pwdCell = el('td', { style: 'text-align:left' }, pwd);
    if (u.customPassword) {
      pwdCell.append(' ', el('button', {
        class: 'btn ghost', style: 'padding:2px 8px;font-size:11px',
        onclick: () => { state.users[i].password = null; render(); },
      }, '恢复默认'));
    }
    const team = el('span', { class: 'muted small' }, u.team ? u.team : '保存后自动分配');
    return el('tr', {},
      el('td', {}, name),
      el('td', { style: 'text-align:left' }, role),
      el('td', { style: 'text-align:left' }, team),
      el('td', { style: 'text-align:left' }, pwdCell),
      el('td', {}, el('button', {
        class: 'btn ghost',
        onclick: () => { state.users.splice(i, 1); render(); },
      }, '删除')),
    );
  });
  $('#user-rows').innerHTML = '';
  $('#user-rows').append(...rows);
  $('#save-msg').textContent = cfg.envOverride ? '⚠ 检测到 PT_USERS 环境变量，重启后以环境变量为准' : '';
  $('#save-msg').className = 'small ' + (cfg.envOverride ? 'sell' : 'muted');
}

function updateCounts() {
  const cfg = state.cfg;
  const gen = state.users.filter((u) => u.role === 'GEN').length;
  const ret = state.users.filter((u) => u.role === 'RET').length;
  $('#gen-count').textContent = gen;
  $('#ret-count').textContent = ret;
}

function nextName() {
  const taken = new Set(state.users.map((u) => u.name));
  for (let i = 1; i < 1000; i++) {
    const n = `pc${i}`;
    if (!taken.has(n)) return n;
  }
  return `user${Date.now()}`;
}

function addUser() {
  const cfg = state.cfg;
  if (state.users.length >= cfg.totalTeams) return;
  const gen = state.users.filter((u) => u.role === 'GEN').length;
  const ret = state.users.filter((u) => u.role === 'RET').length;
  // 角色自动补到空位更多的一侧（发电商优先）
  const role = gen >= cfg.genTeams || (ret < cfg.retTeams && gen > ret) ? 'RET' : 'GEN';
  state.users.push({ name: nextName(), role, password: '', team: '', customPassword: false });
  render();
}

function setCount(n) {
  const cfg = state.cfg;
  const target = Math.max(1, Math.min(cfg.totalTeams, Math.floor(Number(n) || 1)));
  if (target > state.users.length) {
    for (let i = state.users.length; i < target; i++) {
      const gen = state.users.filter((u) => u.role === 'GEN').length;
      const ret = state.users.filter((u) => u.role === 'RET').length;
      const role = gen >= cfg.genTeams || (ret < cfg.retTeams && gen > ret) ? 'RET' : 'GEN';
      state.users.push({ name: nextName(), role, password: '', team: '', customPassword: false });
    }
  } else if (target < state.users.length) {
    state.users = state.users.slice(0, target);
  }
  render();
}

/* ───────────── 事件 ───────────── */
$('#real-users').addEventListener('change', (e) => setCount(e.target.value));
$('#add-user').addEventListener('click', addUser);
$('#reset-view').addEventListener('click', () => boot());
$('#logout').addEventListener('click', async () => {
  await api('/api/logout', {}).catch(() => {});
  localStorage.removeItem(TOKEN_KEY);
  location.href = 'login.html';
});

$('#save').addEventListener('click', async () => {
  const msg = $('#save-msg');
  const box = $('#violations');
  box.innerHTML = '';
  const names = state.users.map((u) => u.name.trim());
  if (!confirm('保存将重开一场（清空当前申报/成交/账单），继续？')) return;

  const payload = {
    defaultPassword: $('#default-password-input').value.trim() || state.cfg.defaultPassword,
    botRollingPriceMin: Number($('#bot-price-min').value),
    botRollingPriceMax: Number($('#bot-price-max').value),
    users: state.users.map((u) => ({
      name: u.name.trim(),
      role: u.role,
      ...(u.password && u.password.trim() ? { password: u.password.trim() } : {}),
    })),
  };
  $('#save').disabled = true;
  msg.textContent = '保存中…';
  msg.className = 'small muted';
  try {
    const r = await api('/api/settings', payload, 'PUT');
    if (!r.ok) {
      msg.textContent = '';
      const ul = el('div', { class: 'err' });
      for (const v of r.violations ?? []) ul.append(el('div', {}, `[${v.code}] ${v.message}`));
      box.append(ul);
      return;
    }
    state.cfg = r;
    state.users = r.users.map((u) => ({ name: u.name, role: u.role, password: '', team: u.team, customPassword: u.customPassword }));
    $('#default-password-input').value = '';
    render();
    msg.textContent = `✅ 已保存并重开场次：${r.realUsers} 个真实用户 / ${r.agents} 个机器人`;
    msg.className = 'small ok';
  } catch (e) {
    msg.textContent = e.message;
    msg.className = 'small err';
  } finally {
    $('#save').disabled = false;
  }
});

/* ───────────── 启动 ───────────── */
async function boot() {
  const me = await api('/api/me');
  state.me = me?.user?.name ?? '账号';
  const cfg = await api('/api/settings');
  state.cfg = cfg;
  state.users = cfg.users.map((u) => ({ name: u.name, role: u.role, password: '', team: u.team, customPassword: u.customPassword }));
  $('#default-password-input').value = '';
  render();
}

boot();