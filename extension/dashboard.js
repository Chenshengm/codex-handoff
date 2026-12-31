'use strict';

// The dashboard sends only an action and the identity of its target. The
// extension host owns confirmation, revalidation and all process operations.
(() => {
  const clean = value => String(value || '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  const locked = t => t.pids.length > 0;
  const status = t => ['active', 'idle'].includes(t.status) ? t.status : 'unknown';
  const estimated = t => locked(t) && status(t) !== 'unknown' && t.source !== 'app-server';
  const states = { active: '运行中', idle: '空闲', unknown: '状态未知' };

  function summarize(snapshot) {
    const counts = { all: snapshot.backends.length, locked: 0, active: 0, idle: 0, unknown: 0, estimated: 0 };
    for (const t of snapshot.threads.filter(locked)) {
      counts.locked++;
      counts[status(t)]++;
      if (estimated(t)) counts.estimated++;
    }
    return counts;
  }

  function groups(snapshot, query, filter) {
    const words = clean(query).toLowerCase().split(' ');
    const byId = new Map(snapshot.threads.map(t => [t.id, t]));
    const seen = new Set();
    const result = [];
    function add(key, backend, threads) {
      const label = backend ? `PID ${backend.pid} ${backend.kind} ${backend.transport} ${backend.isLocal ? '当前窗口' : ''}` : '';
      const matches = text => words.every(w => text.toLowerCase().includes(w));
      const rows = threads.filter(t =>
        (filter === 'all' || (locked(t) && (filter === 'locked' || filter === status(t)))) &&
        matches([label, t.title, t.cwd, t.id, t.pids.join(' ')].join(' ')));
      if (rows.length || (backend && !threads.length && filter === 'all' && matches(label))) {
        result.push({ key, backend, rows, total: threads.length });
      }
    }
    for (const b of snapshot.backends) {
      const threads = b.threads.map(id => byId.get(id)).filter(Boolean);
      threads.forEach(t => seen.add(t.id));
      add(`${b.pid}-${b.start}`, b, threads);
    }
    add('unresolved', null, snapshot.threads.filter(t => locked(t) && !seen.has(t.id)));
    add('history', null, snapshot.threads.filter(t => !locked(t)));
    return result;
  }

  function actions(t, b) {
    if (t.route === 'blocked') return ['copy'];
    if (!locked(t)) return t.route === 'resume' ? ['open', 'copy'] : ['copy'];
    if (!b || t.pids.length !== 1 || t.pids[0] !== b.pid) return ['copy'];
    const list = [b.isLocal || t.current ? 'open' : 'handoff'];
    if (t.route === 'attach') list.push('attach');
    if (!t.current && !(t.status === 'idle' && t.source === 'app-server')) list.push('interrupt');
    return list.concat('copy');
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { summarize, groups, actions };
    return;
  }

  const api = acquireVsCodeApi();
  const root = document.getElementById('app');
  const labels = { open: '在 Codex 打开', handoff: '接管到此窗口', attach: '连回原后台',
    interrupt: '中断任务', stop: '终止后台', copy: '复制会话 ID' };
  const icons = {
    refresh: 'M20 10a8 8 0 1 0-2 8 M20 4v6h-6',
    copy: 'M8 8h12v13H8z M4 16V3h11',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15l6 6',
    chevron: 'M6 9l6 6 6-6',
    lock: 'M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3 M12 14v3'
  };
  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', icons[name]);
    svg.append(path);
    return svg;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function button(label, cls, key, handler) {
    const n = el('button', cls, label);
    n.type = 'button';
    n.dataset.key = key;
    n.addEventListener('click', handler);
    return n;
  }

  const header = el('header');
  const updated = el('span', 'muted', '正在读取…');
  const refresh = button('刷新', 'secondary', 'refresh', () => api.postMessage({ type: 'refresh' }));
  refresh.prepend(icon('refresh'));
  header.append(el('h1', '', '后台总控'), updated, refresh);
  const stats = el('nav', 'stats');
  stats.setAttribute('aria-label', '按状态筛选会话');
  const filters = { all: '全部后台', locked: '持锁会话', ...states };
  const tabs = {};
  const saved = api.getState() || {};
  let filter = Object.hasOwn(filters, saved.filter) ? saved.filter : 'all';
  const folded = new Set(saved.folded || ['history']);
  function save() { api.setState({ filter, search: search.value, folded: [...folded] }); }
  for (const [key, title] of Object.entries(filters)) {
    const tab = button('', 'stat ' + key, key, () => {
      filter = key;
      save();
      draw();
    });
    tabs[key] = el('strong', '', '–');
    tab.append(tabs[key], el('span', '', title));
    stats.append(tab);
  }

  const tools = el('div', 'tools');
  const field = el('label', 'search');
  const search = el('input');
  search.type = 'search';
  search.placeholder = '搜索会话、目录、ID 或 PID';
  search.setAttribute('aria-label', search.placeholder);
  search.value = saved.search || '';
  search.addEventListener('input', () => { save(); draw(); });
  field.append(icon('search'), search);
  const note = el('span', 'muted');
  tools.append(field, note);
  const alert = el('div', 'warning');
  alert.setAttribute('role', 'alert');
  const list = el('div', 'list');
  root.append(header, stats, tools, alert, list);

  let snapshot;
  let busy = false;
  function action(type, key, b, t) {
    const label = labels[type];
    const payload = { type };
    if (b) Object.assign(payload, { pid: b.pid, start: b.start });
    if (t) payload.id = t.id;
    const btn = button(type === 'copy' ? '' : label, 'action ' + type,
      [key, type, t?.id].join(':'), () => api.postMessage(payload));
    const target = t ? clean(t.title) || t.id : 'PID ' + b.pid;
    btn.setAttribute('aria-label', label + ' · ' + target);
    btn.title = type === 'copy' ? label + ' · ' + t.id : label;
    if (type === 'copy') btn.append(icon('copy'));
    btn.disabled = busy && type !== 'copy';
    return btn;
  }

  function row(t, b, key) {
    const item = el('li', 'thread');
    const info = el('div', 'info');
    const title = el('div', 'title', clean(t.title) || t.id);
    title.title = title.textContent + '\n' + t.id;
    if (locked(t)) title.prepend(icon('lock'));
    const path = el('div', 'path', clean(t.cwd) || t.id);
    path.title = path.textContent;
    info.append(title, path);
    const state = locked(t) ? status(t) : 'free';
    const badge = el('span', 'state ' + state, states[state] || '未持锁');
    if (estimated(t)) badge.append(' · 推测');
    const controls = el('div', 'controls');
    for (const type of actions(t, b)) controls.append(action(type, key, b, t));
    item.append(info, badge, controls);
    return item;
  }

  function section({ key, backend: b, rows, total }) {
    const panel = el('section');
    const heading = el('div', 'group');
    const name = b ? 'PID ' + b.pid : key === 'history' ? '未发现写锁的会话' : '归属未核实';
    const toggle = button('', 'toggle', 'toggle:' + key, () => {
      if (folded.has(key)) folded.delete(key); else folded.add(key);
      save();
      draw();
    });
    const collapsed = folded.has(key) && !search.value.trim();
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.disabled = !rows.length || !!search.value.trim();
    toggle.append(icon('chevron'), el('strong', '', name));
    if (b) {
      toggle.append(el('span', 'transport', [b.kind, b.transport].filter((s, i, a) => s && a.indexOf(s) === i).join(' · ')));
      if (b.isLocal) toggle.append(el('span', 'local', '当前窗口'));
      else if (b.protected) toggle.append(el('span', 'local', '受保护'));
    }
    const count = b && total > 1 ? `${total} 个会话共享` : `${total} 个会话`;
    toggle.append(el('span', 'muted', rows.length < total ? `${count} · 匹配 ${rows.length}` : count));
    const title = el('h2');
    title.append(toggle);
    heading.append(title);
    if (b) {
      const stop = action('stop', key, b);
      if (b.isLocal || b.protected || !b.stoppable || !b.threads.length) {
        stop.disabled = true;
        stop.title = b.isLocal ? '当前窗口后台受保护' : '无持锁会话、后台受保护或无法确认全部影响范围';
      }
      heading.append(stop);
    }
    panel.append(heading);
    if (!collapsed && rows.length) {
      const ul = el('ul');
      for (const t of rows) ul.append(row(t, b, key));
      panel.append(ul);
    }
    return panel;
  }

  function draw() {
    if (!snapshot) return;
    const counts = summarize(snapshot);
    for (const [key, n] of Object.entries(tabs)) {
      n.textContent = counts[key];
      n.parentNode.setAttribute('aria-pressed', String(key === filter));
    }
    note.textContent = counts.estimated ? `${counts.estimated} 个会话的状态根据记录推测` : '';
    const panels = groups(snapshot, search.value, filter).map(section);
    if (!panels.length) panels.push(el('p', 'empty', search.value || filter !== 'all' ? '没有匹配的会话或后台' : '暂无会话或后台'));
    const y = window.scrollY;
    const focus = list.contains(document.activeElement) && document.activeElement.dataset.key;
    list.replaceChildren(...panels);
    if (focus) [...list.querySelectorAll('button')].find(b => b.dataset.key === focus)?.focus({ preventScroll: true });
    window.scrollTo(0, y);
  }

  window.addEventListener('message', event => {
    const msg = event.data;
    if (msg?.type === 'error') {
      alert.textContent = msg.message;
      updated.textContent = '刷新失败';
      refresh.disabled = false;
      busy = true;
      draw();
    } else if (msg?.type === 'snapshot') {
      snapshot = msg.snapshot;
      busy = !!msg.busy;
      refresh.disabled = busy;
      const time = new Date(msg.time || Date.now()).toLocaleTimeString();
      updated.textContent = busy ? '操作中…' : time + ' 更新';
      alert.textContent = (snapshot.warnings || []).join('\n');
      draw();
    }
  });
  api.postMessage({ type: 'ready' });
})();
