'use strict';

(() => {
  // Keep the host's conflict-first order and distinguish recycled PIDs.
  function groups(rows, backends = []) {
    const owners = new Map(backends.map(b => [b.pid, b]));
    const result = new Map();
    for (const row of new Map(rows.map(r => [r.id, r])).values()) {
      const b = owners.get(row.pid);
      const backend = b && b.start === row.start && b.threads.includes(row.id) ? b : null;
      const key = backend ? `${b.pid}-${b.start}` : 'unresolved';
      if (!result.has(key)) result.set(key, { key, backend, rows: [] });
      result.get(key).rows.push(row);
    }
    return [...result.values()];
  }

  function backendActions(backend, count = backend?.threads.length) {
    const options = [];
    if (backend && !backend.protected && count > 0 && count === backend.threads.length) {
      if (backend.isLocal && backend.canReleaseBackend) options.push('releaseBackend');
      if (!backend.isLocal && backend.stoppable) options.push('stop');
    }
    return options.concat('dashboard', 'help');
  }

  function sessionActions(row) {
    const options = [];
    if (row.isLocal && (row.canRelease || row.needsBridge)) options.push('release');
    if (!row.isLocal && row.canTakeOver) {
      options.push('handoff');
      if (row.attach) options.push('attach');
      if (row.interrupt) options.push('interrupt');
    }
    if (!row.conflict || !options.length) options.unshift('detail');
    if (row.pid > 0) options.push('watch');
    return options.concat('copy', 'dashboard');
  }

  function message(action, target) {
    if (action === 'help' || action === 'dashboard') return { type: action };
    const { id, pid, start } = target;
    if (id && sessionActions(target).includes(action)) return { type: action, id, pid, start };
    if (!id && backendActions(target).includes(action)) return { type: action, pid, start };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { groups, backendActions, sessionActions, message };
    return;
  }

  const api = acquireVsCodeApi();
  const root = document.getElementById('app');
  const clean = text => String(text ?? '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  const node = (tag, cls, text) => {
    const item = document.createElement(tag);
    item.className = cls;
    if (text) item.textContent = text;
    return item;
  };

  const labels = {
    handoff: '接管到此窗口', release: '单独解锁', releaseBackend: '解锁整个后台…', stop: '终止整个后台…',
    interrupt: '中断任务…', attach: '连回原后台', watch: '观察写锁变化',
    detail: '查看会话详情', copy: '复制会话 ID', dashboard: '打开后台总控', help: '查看占用说明'
  };
  const hints = {
    handoff: '查看如何在本窗口继续此会话。',
    release: '仅解除这条空闲会话的占用，保留其他会话和后台。',
    releaseBackend: '重载整个 VS Code 窗口，影响本窗口所有任务。操作前需要确认。',
    stop: '终止这个 PID 下的全部会话和子任务，操作前需要确认。',
    interrupt: '中断正在执行的这一轮，保留原后台。',
    attach: '通过终端连接原共享后台，继续跟进任务。',
    watch: '在终端查看写锁是否释放。',
    detail: '查看持锁后台、任务状态来源和时间。',
    copy: '复制完整的会话 ID。',
    dashboard: '查看其他客户端占用的会话和全部后台。',
    help: '查看 CLI 重试步骤和各操作的用途。'
  };
  const kinds = new Set(['client-vscode', 'client-cli', 'client-desktop', 'client-shared',
    'client-unknown', 'here', 'other', 'unresolved', 'active', 'idle', 'unknown', 'record-active', 'completed', 'interrupted', 'failed']);

  const alert = node('div', 'warning');
  alert.setAttribute('role', 'alert');
  const list = node('div', 'backends');
  const folded = new Set(api.getState()?.folded || []);
  const empty = node('div', 'empty');
  const menu = node('div', 'menu');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  let owner;
  let busy = false;
  const sections = new Map();

  function closeMenu(restore = false) {
    if (!owner) return;
    const { more, focus } = owner;
    owner = undefined;
    menu.hidden = true;
    menu.replaceChildren();
    more.setAttribute('aria-expanded', 'false');
    if (restore) focus.focus({ preventScroll: true });
  }

  function command(action, target, cls) {
    const setup = action === 'release' && target.needsBridge;
    const button = node('button', cls + ' ' + action, setup ? '单独解锁…' : labels[action]);
    button.title = setup ? '此后台未启用单会话解锁。可等待释放或为下次启动配置，不会重载窗口。' : hints[action];
    button.disabled = busy && !['copy', 'help', 'dashboard'].includes(action);
    button.addEventListener('click', () => {
      closeMenu(true);
      if (button.disabled) return;
      const payload = message(action, target);
      if (payload) api.postMessage(payload);
    });
    return button;
  }

  function placeMenu() {
    if (!owner) return;
    const bounds = owner.more.getBoundingClientRect();
    const max = window.innerHeight - menu.offsetHeight - 4;
    const top = bounds.bottom <= max ? bounds.bottom : Math.min(max, bounds.top - menu.offsetHeight);
    menu.style.top = Math.max(4, top) + 'px';
  }

  function showMenu(target, actions, more, focus) {
    const toggle = owner?.more === more;
    closeMenu();
    if (toggle) return;
    owner = { more, focus };
    more.setAttribute('aria-expanded', 'true');
    for (const action of actions) {
      const item = command(action, target, 'option');
      if (action === 'releaseBackend') item.append(node('span', 'scope', '重载整个窗口'));
      item.setAttribute('role', 'menuitem');
      menu.append(item);
    }
    menu.hidden = false;
    placeMenu();
    menu.querySelector(':enabled').focus({ preventScroll: true });
  }

  menu.addEventListener('keydown', event => {
    if (event.key === 'Tab') return closeMenu(true);
    const options = [...menu.querySelectorAll(':enabled')];
    const index = options.indexOf(document.activeElement);
    const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: options.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    options[(next + options.length) % options.length].focus();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && owner) { event.preventDefault(); closeMenu(true); }
  });
  document.addEventListener('pointerdown', event => {
    if (owner && !menu.contains(event.target) && !owner.more.contains(event.target)) closeMenu();
  });
  window.addEventListener('blur', () => closeMenu());
  window.addEventListener('resize', placeMenu);
  window.addEventListener('scroll', placeMenu);

  function addMenu(item, entry, title, target, actions) {
    const more = node('button', 'more', '⋯');
    more.title = title + ' · 也可以右键此行';
    more.setAttribute('aria-label', title);
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', () => showMenu(target, actions, more, more));
    item.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      showMenu(target, actions, more, entry.disabled ? more : entry);
    });
    item.addEventListener('keydown', event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        showMenu(target, actions, more, event.target);
      }
    });
    item.append(entry, more);
  }

  function session(row) {
    const title = clean(row.title) || row.id;
    const actions = sessionActions(row);
    const action = actions[0];
    const item = node('li', 'session');
    item.dataset.id = row.id;
    const entry = command(action, row, 'entry');
    const label = entry.textContent;
    entry.replaceChildren();
    const count = row.agentCount > 0 ? row.agentCount + ' 个子任务' : '';
    const pid = row.pid > 0 ? 'PID ' + row.pid : '';
    entry.title = [title, entry.title, clean(row.cwd), row.id, [pid, count].filter(Boolean).join(' · ')]
      .filter(Boolean).join('\n');
    const meta = node('span', 'meta');
    if (row.conflict) meta.append(node('span', 'reported', '已报占用'));
    if (action !== 'detail') meta.append(node('span', 'action', row.needsBridge ? '单独解锁需配置' : label));
    meta.append(node('span', 'id', 'ID ' + row.id.slice(-8)));
    if (count) meta.append(node('span', 'children', count));
    const badges = node('span', 'badges');
    for (const badge of row.badges) {
      const tag = node('span', 'badge ' + (kinds.has(badge.kind) ? badge.kind : ''), clean(badge.text));
      tag.title = clean(badge.title);
      badges.append(tag);
    }
    entry.append(node('span', 'name', title), meta, badges);
    addMenu(item, entry, '会话操作 · ' + title, row, actions);
    return item;
  }

  function section({ key, backend, rows }) {
    const panel = node('section', 'backend');
    const header = node('div', 'heading');
    const title = backend ? 'PID ' + backend.pid : '归属待确认';
    const toggle = node('button', 'toggle');
    const count = rows.length + ' 个主会话';
    const agents = backend?.agentCount ? ' · ' + backend.agentCount + ' 个子任务' : '';
    toggle.append(node('strong', '', title), node('span', 'count', count));
    const sessions = node('ul', 'sessions');
    const expand = open => {
      sessions.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.title = (open ? '折叠' : '展开') + ' ' + title + ' · ' + count + agents;
    };
    expand(!folded.has(key));
    toggle.addEventListener('click', () => {
      if (folded.has(key)) folded.delete(key); else folded.add(key);
      expand(!folded.has(key));
      api.setState({ folded: [...folded] });
    });
    addMenu(header, toggle, '后台操作 · ' + title, backend, backendActions(backend, rows.length));
    panel.append(header, sessions);
    for (const row of rows) sessions.append(session(row));
    return panel;
  }

  function update(msg) {
    if (!msg || !['snapshot', 'error'].includes(msg.type)) return;
    const error = msg.type === 'error';
    const next = error ? [] : groups(msg.rows, msg.backends);
    busy = !!msg.busy;
    alert.textContent = error ? clean(msg.message) : (msg.warnings || []).map(clean).join('\n');
    empty.hidden = error || next.length > 0;
    const keys = new Set(next.map(g => g.key));
    for (const [key, item] of sections) {
      if (keys.has(key)) continue;
      if (item.el.contains(owner?.more)) closeMenu();
      item.el.remove();
      sections.delete(key);
    }
    // Polling reuses unchanged groups, preserving open menus and keyboard focus.
    for (const [index, group] of next.entries()) {
      const { key } = group;
      const signature = JSON.stringify([busy, group]);
      const old = sections.get(key);
      if (old?.signature !== signature) {
        if (old?.el.contains(owner?.more)) closeMenu(true);
        const focus = old?.el.contains(document.activeElement) && document.activeElement;
        const el = section(group);
        old?.el.replaceWith(el);
        sections.set(key, { signature, el });
        if (focus) {
          const id = focus.closest('.session')?.dataset.id;
          const row = [...el.querySelectorAll('.session')].find(r => r.dataset.id === id);
          const target = row || el.querySelector('.heading');
          target.querySelector(focus.matches('.more') || busy ? '.more' : 'button').focus({ preventScroll: true });
        }
      }
      const { el } = sections.get(key);
      if (el !== list.children[index]) list.insertBefore(el, list.children[index] || null);
    }
    placeMenu();
  }

  empty.append(node('p', '', '当前未检测到后台持有的主会话。'),
    command('dashboard', null, 'link'), command('help', null, 'link'));
  empty.hidden = true;
  root.append(alert, empty, list, menu);
  window.addEventListener('message', event => update(event.data));
  api.postMessage({ type: 'ready' });
})();
