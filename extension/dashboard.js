'use strict';

// The dashboard sends only an action and the identity of its target. The
// extension host owns confirmation, revalidation and all process operations.
(() => {
  const clean = value => String(value || '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  const locked = t => t.pids.length > 0;
  const states = { active: '运行中', idle: '空闲或已结束', unknown: '状态待确认' };
  const records = {
    inProgress: ['运行中·记录', 'record-active', 'active', '当前后台启动后开始的轮次，进度表仍标为进行中'],
    completed: ['上轮完成', 'completed', 'idle', '最近一轮已完成'],
    interrupted: ['上轮中断', 'interrupted', 'idle', '最近一轮已中断'],
    failed: ['上轮失败', 'failed', 'idle', '最近一轮执行失败'],
    started: ['已记录开始', 'unknown', 'unknown', '仅找到开始记录，无法确认是否仍在执行'],
    unfinished: ['上轮未结束', 'unknown', 'unknown', '开始记录早于当前后台，不能据此判断仍在执行']
  };
  const status = t => t.source === 'app-server' && ['active', 'idle'].includes(t.status) ? t.status : 'unknown';
  const owner = (t, b) => b && b.pid > 0 && t.pids.length === 1 && t.pids[0] === b.pid;
  const protectedOwner = (t, b) => t.current || t.isLocal || b.isLocal || b.protected;
  const external = (t, b) => t.canTakeOver === true && owner(t, b) && !protectedOwner(t, b) &&
    (t.route === 'attach' || t.route === 'wait');
  const conflict = (t, b) => t.conflict === true && (external(t, b) || (owner(t, b) && b.isLocal));

  // Display evidence is separate from status(), which gates destructive actions.
  function groupOf(t) {
    const live = status(t);
    if (live !== 'unknown') return live;
    return records[t.activity?.state]?.[2] || 'unknown';
  }

  function activityBadge(t) {
    const live = status(t);
    if (live !== 'unknown') {
      return { text: live === 'active' ? '运行中' : '空闲', kind: live, title: '由持锁后台实时报告。' };
    }
    if (!locked(t)) return { text: '无写锁', kind: 'unknown', title: '未发现此会话的写锁。' };
    const a = t.activity;
    if (a && Object.hasOwn(records, a.state)) {
      const [text, kind, , description] = records[a.state];
      const when = a.at > 0 ? new Date(a.at * 1000).toLocaleString('zh-CN', { hour12: false }) : '';
      const origin = a.source === 'history' ? '轮次记录' : '会话日志';
      const time = when && ((['inProgress', 'started', 'unfinished'].includes(a.state) ? '开始于 ' : '结束于 ') + when);
      const title = [description, [origin, time].filter(Boolean).join(' · '), '本地记录可能有延迟，未取得实时状态。'].join('\n');
      return { text, kind, title };
    }
    const last = ['rollout', 'history'].includes(t.source) && ({ active: '任务开始', idle: '任务结束' })[t.last_status];
    const title = '已检测到写锁。未获得后台的实时状态。' + (last ? '最近记录为' + last + '。' : '');
    return { text: t.pids.length === 1 && t.pids[0] > 0 ? '持锁中' : '状态未知', kind: 'unknown', title };
  }

  function statusHint(t) { return activityBadge(t).title; }

  const clients = {
    vscode: ['Codex 扩展', '由 VS Code 的 Codex 扩展启动。'],
    cli: ['Codex CLI', '由命令行客户端持有。'],
    desktop: ['Codex 桌面端', '由 Codex 桌面应用启动。'],
    shared: ['共享后台', '多个客户端可以连接同一后台，无法确定当前使用的客户端。'],
    unknown: ['客户端未知', '当前信息不足以识别客户端。']
  };

  function badges(t, b) {
    const verified = owner(t, b);
    const client = t.client || b?.client;
    const type = verified && Object.hasOwn(clients, client) ? client : 'unknown';
    const [text, title] = clients[type];
    const location = !verified
      ? { text: '归属未知', kind: 'unresolved', title: '未核实唯一持锁后台。' }
      : b.isLocal
        ? { text: '当前后台', kind: 'here', title: '当前 VS Code 窗口的 Codex 后台持有写锁。' }
        : { text: '其他后台', kind: 'other', title: '由本窗口以外的后台持锁。无法据此判断是否在另一台设备上。' };
    return [{ text, kind: 'client-' + type, title }, location, activityBadge(t)];
  }

  // Never merge by title. List an ambiguous owner once, outside the PID groups.
  function byBackend(snapshot) {
    const remaining = new Map(snapshot.threads.filter(locked).map(t => [t.id, t]));
    const result = snapshot.backends.map(b => {
      const threads = [];
      for (const id of b.threads) {
        const t = remaining.get(id);
        if (t && owner(t, b)) {
          threads.push(t);
          remaining.delete(id);
        }
      }
      // Verify the complete group before applying search or status filters.
      const complete = threads.length > 0 && threads.length === b.threads.length &&
        threads.every(t => !t.current && !t.agent && t.route !== 'blocked');
      const canStop = complete && b.stoppable === true && threads.every(t => !protectedOwner(t, b));
      const canReleaseBackend = complete && b.canReleaseBackend === true && b.isLocal === true && !b.protected;
      return { key: `${b.pid}-${b.start}`, backend: b, threads, canStop, canReleaseBackend };
    });
    result.push({ key: 'unresolved', backend: null, threads: [...remaining.values()] });
    return result;
  }

  function summarize(snapshot) {
    const counts = { conflict: 0, external: 0, all: snapshot.backends.length, active: 0, idle: 0, unknown: 0 };
    for (const { backend, threads } of byBackend(snapshot)) {
      for (const t of threads) {
        if (external(t, backend)) counts.external++;
        if (conflict(t, backend)) counts.conflict++;
        counts[groupOf(t)]++;
      }
    }
    return counts;
  }

  function groups(snapshot, query, filter = 'conflict') {
    const words = clean(query).toLowerCase().split(' ');
    const matches = text => words.every(w => text.toLowerCase().includes(w));
    const result = [];
    for (const { key, backend, threads, canStop, canReleaseBackend } of byBackend(snapshot)) {
      const label = backend ? `PID ${backend.pid} ${backend.kind} ${backend.transport} ${backend.isLocal ? '当前窗口' : ''}` : '';
      const rows = threads.filter(t => {
        if (filter === 'external' && !external(t, backend)) return false;
        if (filter === 'conflict' && !conflict(t, backend)) return false;
        if (Object.hasOwn(states, filter) && filter !== groupOf(t)) return false;
        return matches([label, t.title, t.cwd, t.id, t.pids.join(' '),
          ...badges(t, backend).map(badge => badge.text)].join(' '));
      });
      if (rows.length || (backend && !threads.length && filter === 'all' && matches(label))) {
        result.push({ key, backend, rows, total: threads.length, canStop, canReleaseBackend });
      }
    }
    return result;
  }

  function actions(t, b) {
    if (t.conflict === true && !t.current && !t.agent && owner(t, b) && b.isLocal && !b.protected &&
        t.route === 'wait' && t.status !== 'active' && t.last_status !== 'active') {
      const ready = t.canRelease === true && b.bridge_pid > 0 && status(t) === 'idle';
      if (ready || (t.needsBridge === true && !b.bridge_pid)) return ['release', 'copy'];
    }
    if (!external(t, b)) return ['copy'];
    const list = ['handoff'];
    if (t.route === 'attach') {
      list.push('attach');
      if (status(t) === 'active' && t.turn) list.push('interrupt');
    }
    return list.concat('copy');
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { summarize, groups, actions, statusHint, badges, activityBadge };
    return;
  }

  const api = acquireVsCodeApi();
  const root = document.getElementById('app');
  const labels = { handoff: '接管到此窗口', attach: '连回原后台', release: '单独解锁', releaseBackend: '解锁整个后台…',
    interrupt: '中断任务', stop: '终止整个后台…', copy: '复制会话 ID' };
  const setupHint = '当前后台未启用单会话解锁。可等待写锁释放，或为下次启动配置。此操作不会重载窗口。';
  const hints = {
    handoff: '等待这条会话释放写锁，再在本窗口打开原会话。',
    attach: '在终端连接原共享后台，让正在执行的任务继续运行。',
    release: '仅释放所选空闲会话，保留后台和其他任务。未启用时可选择等待或为下次启动配置。',
    releaseBackend: '仅在当前后台的 PID 标题栏提供。确认后重载整个 VS Code 窗口，影响全部会话、子任务和其他扩展。检测到运行中的任务或未结束的记录时会取消重载。',
    interrupt: '只请求中断当前一轮，保留后台。写锁仍可能存在。',
    stop: '仅在其他后台的 PID 标题栏提供。终止该 PID 下的所有会话和子任务。请先在旧窗口返回聊天总览。'
  };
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
  refresh.title = '重新检查写锁归属和任务状态。';
  header.append(el('h1', '', '后台总控'), updated, refresh);
  const stats = el('nav', 'stats');
  stats.setAttribute('aria-label', '按状态筛选会话');
  const filters = { conflict: '最近遇到占用', external: '其他客户端占用', all: '全部后台', ...states };
  const guides = {
    conflict: '只显示最近 30 分钟内报过占用、现在仍有写锁的会话。',
    external: '这些会话由其他客户端持有写锁。要在本窗口继续，请选择「接管到此窗口」。',
    all: '按 PID 查看后台持有的主会话。子任务已合并，当前会话受保护。',
    active: '「运行中」由后台实时确认。「运行中·记录」来自已同步的轮次表，可能有延迟。',
    idle: '「空闲」由后台实时确认。上轮完成、中断或失败仅表示最近一次记录的结果。',
    unknown: '已检测到写锁，尚无足够记录判断最近一轮的执行状态。'
  };
  const tabs = {};
  const saved = api.getState() || {};
  let filter = Object.hasOwn(filters, saved.filter) ? saved.filter : 'conflict';
  const folded = new Set(saved.folded || []);
  function save() { api.setState({ filter, search: search.value, folded: [...folded] }); }
  for (const [key, title] of Object.entries(filters)) {
    const tab = button('', 'stat ' + key, key, () => {
      filter = key;
      save();
      draw();
    });
    tab.title = (key === 'all' ? '统计后台数。' : '统计符合条件的主会话数。') + guides[key];
    tabs[key] = el('strong', '', '–');
    tab.append(tabs[key], el('span', '', title));
    stats.append(tab);
  }

  const tools = el('div', 'tools');
  const field = el('label', 'search');
  const search = el('input');
  search.type = 'search';
  search.placeholder = '搜会话、标签、目录、ID 或 PID';
  search.setAttribute('aria-label', search.placeholder);
  search.value = saved.search || '';
  search.addEventListener('input', () => { save(); draw(); });
  field.append(icon('search'), search);
  const note = el('p', 'guide');
  note.setAttribute('aria-live', 'polite');
  const help = el('details');
  const summary = el('summary', '', '操作说明');
  summary.title = '展开或收起按钮用途与状态说明。';
  help.append(summary);
  const descriptions = el('dl');
  for (const [key, hint] of Object.entries(hints)) {
    descriptions.append(el('dt', '', labels[key]), el('dd', '', hint));
  }
  descriptions.append(el('dt', '', '每行标签'), el('dd', '', '从左到右依次为客户端、后台归属和任务状态。「其他后台」可能在同一台机器上。'),
    el('dt', '', 'PID'), el('dd', '', '后台进程编号。同一编号下的主会话和子任务共用一个后台。'),
    el('dt', '', 'CLI 提示占用'), el('dd', '', '任务结束后离开原会话，在持锁窗口的对应会话行选择「单独解锁」。确认释放后再到 CLI 按 R 重试。'),
    el('dt', '', '顶部统计'), el('dd', '', '「全部后台」统计进程数，其余各项统计主会话数。搜索只筛选列表。'),
    el('dt', '', '已报占用'), el('dd', '', '最近 30 分钟内有占用报错。锁图标只表示存在写锁。'),
    el('dt', '', '轮次记录'), el('dd', '', '没有实时状态时优先显示已同步的轮次记录。悬停可查看来源和时间。持锁本身不能说明任务正在执行。'));
  help.append(descriptions);
  const configure = button('配置单会话解锁', 'secondary configure', 'configure', () => api.postMessage({ type: 'configure' }));
  configure.title = '让新启动的 Codex 后台支持单独释放空闲会话。请等本窗口所有任务结束后再重载。';
  tools.append(field, configure, help);
  const alert = el('div', 'warning');
  alert.setAttribute('role', 'alert');
  const list = el('div', 'list');
  root.append(header, stats, note, tools, alert, list);

  let snapshot;
  let busy = false;
  function action(type, key, b, t) {
    const needsSetup = type === 'release' && t.needsBridge;
    const label = labels[type] + (needsSetup ? '…' : '');
    const payload = { type };
    if (b) Object.assign(payload, { pid: b.pid, start: b.start });
    if (t) payload.id = t.id;
    const btn = button(type === 'copy' ? '' : label, 'action ' + type,
      [key, type, t?.id].join(':'), () => api.postMessage(payload));
    const target = t ? clean(t.title) || t.id : 'PID ' + b.pid;
    btn.setAttribute('aria-label', label + ' · ' + target);
    btn.title = type === 'copy' ? label + ' · ' + t.id : needsSetup ? setupHint : hints[type];
    if (type === 'copy') btn.append(icon('copy'));
    btn.disabled = busy && type !== 'copy';
    return btn;
  }

  function row(t, b, key) {
    const item = el('li', 'thread');
    const info = el('div', 'info');
    const title = el('div', 'title', clean(t.title) || t.id);
    title.title = title.textContent + '\n' + t.id;
    title.prepend(icon('lock'));
    const meta = el('div', 'meta');
    if (t.current) meta.append(el('span', 'local', '当前会话'));
    if (t.conflict === true) {
      const marker = el('span', 'reported', '已报占用');
      marker.title = guides.conflict;
      meta.append(marker);
    }
    if (t.agentCount > 0) {
      const agents = el('span', 'agents', `${t.agentCount} 个子任务`);
      agents.title = '子任务归入这条主会话，不单独列出。';
      meta.append(agents);
    }
    const id = el('span', 'id', 'ID ' + t.id.slice(-8));
    id.title = '会话 ID · ' + t.id;
    const path = el('span', 'path', clean(t.cwd));
    path.title = path.textContent;
    id.append(action('copy', key, b, t));
    meta.append(id, path);
    info.append(title, meta);
    const tags = el('div', 'badges');
    for (const { kind, text, title } of badges(t, b)) {
      const tag = el('span', 'badge ' + kind, text);
      tag.title = title;
      tags.append(tag);
    }
    const controls = el('div', 'controls');
    const available = actions(t, b);
    for (const type of available) {
      if (type !== 'copy') controls.append(action(type, key, b, t));
    }
    item.append(info, tags);
    if (controls.childElementCount) item.append(controls);
    else item.classList.add('readonly');
    if (b?.isLocal && conflict(t, b)) {
      const step = !available.includes('release') ? '请等任务完成后离开该会话，再刷新检查写锁。'
        : t.needsBridge ? setupHint : '离开该会话后，选择「单独解锁」。';
      item.append(el('div', 'retry', step + '确认释放后，到 CLI 按 R 重试。'));
    }
    return item;
  }

  function section({ key, backend: b, rows, total, canStop, canReleaseBackend }) {
    const panel = el('section');
    const heading = el('div', 'group');
    const name = b ? 'PID ' + b.pid : '归属未核实';
    const toggle = button('', 'toggle', 'toggle:' + key, () => {
      if (folded.has(key)) folded.delete(key); else folded.add(key);
      save();
      draw();
    });
    const collapsed = folded.has(key) && !search.value.trim();
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.disabled = !rows.length || !!search.value.trim();
    toggle.title = !rows.length ? '此后台未发现主会话写锁。' : search.value.trim() ?
      '搜索时自动展开匹配的会话。' : (collapsed ? '展开这一组会话。' : '收起这一组会话。');
    toggle.append(icon('chevron'), el('strong', '', name));
    if (b) {
      const transport = el('span', 'transport', [b.kind, b.transport].filter((s, i, a) => s && a.indexOf(s) === i).join(' · '));
      transport.title = ({
        stdio: '客户端独立启动的后台。要在别处继续，需先让原客户端释放写锁。',
        unix: '通过本机套接字连接的后台。出现「连回原后台」时可在终端继续同一任务。',
        cli: '命令行客户端持有写锁。请在原终端离开会话。'
      })[b.transport] || '后台的连接方式。';
      toggle.append(transport);
      if (b.isLocal) toggle.append(el('span', 'local', '当前窗口'));
      else if (b.protected) toggle.append(el('span', 'local', '受保护'));
    }
    const count = `共 ${total} 个主会话`;
    const agents = b?.agentCount > 0 ? ` · ${b.agentCount} 个子任务` : '';
    const matched = rows.length < total ? ` · 匹配 ${rows.length}` : '';
    toggle.append(el('span', 'muted', count + agents + matched));
    const title = el('h2');
    title.append(toggle);
    heading.append(title);
    if (canReleaseBackend || canStop) {
      const type = canReleaseBackend ? 'releaseBackend' : 'stop';
      const control = action(type, key, b);
      control.title = `影响全部 ${total} 个主会话${agents}。 ` + hints[type];
      heading.append(control);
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
    configure.disabled = busy;
    if (!snapshot) return;
    const counts = summarize(snapshot);
    for (const [key, n] of Object.entries(tabs)) {
      n.textContent = counts[key];
      n.parentNode.setAttribute('aria-pressed', String(key === filter));
    }
    if (note.textContent !== guides[filter]) note.textContent = guides[filter];
    const panels = groups(snapshot, search.value, filter).map(section);
    if (!panels.length) {
      const empty = {
        conflict: '未检测到近期报错且仍被占用的会话。',
        external: '没有可接管的外部会话。当前窗口的会话可在「全部后台」查看。',
        all: '暂无会话或后台'
      };
      const message = !search.value.trim() && empty[filter];
      const feedback = el('div', 'empty', message || '没有匹配的会话或后台');
      if (filter === 'conflict') {
        const target = counts.external ? 'external' : 'all';
        const go = button('查看' + filters[target], 'secondary', 'show:' + target, () => {
          const tab = tabs[target].parentNode;
          tab.click();
          tab.focus();
        });
        go.title = guides[target];
        feedback.append(el('p', '', 'CLI 仍提示占用时，稍后刷新或按会话 ID 查找持锁后台。返回聊天总览后写锁可能仍会保留。'), go);
      }
      panels.push(feedback);
    }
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
