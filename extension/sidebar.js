'use strict';

(() => {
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
    handoff: '接管到此窗口', release: '单独解锁', reload: '重载窗口解除…',
    interrupt: '中断任务…', attach: '连回原后台', watch: '观察写锁变化',
    detail: '查看会话详情', copy: '复制会话 ID', dashboard: '打开后台总控', help: '查看占用说明'
  };
  const hints = {
    handoff: '查看如何在本窗口继续此会话。',
    release: '仅解除这条空闲会话的占用，保留其他会话和后台。',
    reload: '重载整个 VS Code 窗口，影响本窗口所有任务。操作前需要确认。',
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
  const list = node('ul', 'sessions');
  const empty = node('div', 'empty');
  const menu = node('div', 'menu');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  let owner;
  let busy = false;
  const items = new Map();

  function closeMenu(restore = false) {
    if (!owner) return;
    const { more, focus } = owner;
    owner = undefined;
    menu.hidden = true;
    menu.replaceChildren();
    more.setAttribute('aria-expanded', 'false');
    if (restore) focus.focus({ preventScroll: true });
  }

  function invoke(action, row) {
    closeMenu(true);
    if (action === 'help' || action === 'dashboard') return api.postMessage({ type: action });
    if (busy && action !== 'copy') return;
    const { id, pid, start } = row;
    api.postMessage({ type: action === 'reload' ? 'release' : action, id, pid, start });
  }

  function command(action, row, cls) {
    const button = node('button', cls + ' ' + action, labels[action]);
    button.title = hints[action];
    button.disabled = busy && !['copy', 'help', 'dashboard'].includes(action);
    button.addEventListener('click', () => invoke(action, row));
    return button;
  }

  function available(row) {
    const options = [];
    if (row.isLocal && row.canRelease) options.push(row.bridge ? 'release' : 'reload');
    if (!row.isLocal && row.canTakeOver) {
      options.push('handoff');
      if (row.attach) options.push('attach');
      if (row.interrupt) options.push('interrupt');
    }
    if (!row.conflict || !options.length) options.unshift('detail');
    if (row.pid > 0) options.push('watch');
    return options.concat('copy', 'dashboard');
  }

  function placeMenu() {
    if (!owner) return;
    const bounds = owner.more.getBoundingClientRect();
    const max = window.innerHeight - menu.offsetHeight - 4;
    const top = bounds.bottom <= max ? bounds.bottom : Math.min(max, bounds.top - menu.offsetHeight);
    menu.style.top = Math.max(4, top) + 'px';
  }

  function showMenu(row, more, focus) {
    const toggle = owner?.more === more;
    closeMenu();
    if (toggle) return;
    owner = { more, focus };
    more.setAttribute('aria-expanded', 'true');
    for (const action of available(row)) {
      const item = command(action, row, 'option');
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

  function session(row) {
    const title = clean(row.title) || row.id;
    const action = available(row)[0];
    const item = node('li', 'session');
    const entry = command(action, row, 'entry');
    entry.replaceChildren();
    const count = row.agentCount > 0 ? row.agentCount + ' 个子任务' : '';
    const pid = row.pid > 0 ? 'PID ' + row.pid : '';
    entry.title = [title, hints[action], clean(row.cwd), row.id, [pid, count].filter(Boolean).join(' · ')]
      .filter(Boolean).join('\n');
    const meta = node('span', 'meta');
    if (row.conflict) meta.append(node('span', 'reported', '已报占用'));
    if (action !== 'detail') meta.append(node('span', 'action', labels[action]));
    else meta.append(node('span', 'id', 'ID ' + row.id.slice(-8)));
    if (count) meta.append(node('span', 'children', count));
    if (pid) meta.append(node('span', 'pid', pid));
    const badges = node('span', 'badges');
    for (const badge of row.badges) {
      const tag = node('span', 'badge ' + (kinds.has(badge.kind) ? badge.kind : ''), clean(badge.text));
      tag.title = clean(badge.title);
      badges.append(tag);
    }
    entry.append(node('span', 'name', title), meta, badges);
    const more = node('button', 'more', '⋯');
    more.title = '更多操作 · 也可以右键此行';
    more.setAttribute('aria-label', '更多操作 · ' + title);
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', () => showMenu(row, more, more));
    item.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      showMenu(row, more, entry.disabled ? more : entry);
    });
    item.addEventListener('keydown', event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        showMenu(row, more, event.target);
      }
    });
    item.append(entry, more);
    return item;
  }

  function update(msg) {
    if (!msg || !['snapshot', 'error'].includes(msg.type)) return;
    const error = msg.type === 'error';
    const rows = new Map((error ? [] : msg.rows).map(row => [row.id, row]));
    busy = !!msg.busy;
    alert.textContent = error ? clean(msg.message) : (msg.warnings || []).map(clean).join('\n');
    empty.hidden = error || rows.size > 0;
    // Reuse unchanged rows so a polling refresh keeps focus, tooltips and menus.
    for (const [id, item] of items) {
      if (rows.has(id)) continue;
      if (item.el.contains(owner?.more)) closeMenu();
      item.el.remove();
      items.delete(id);
    }
    let index = 0;
    for (const [id, row] of rows) {
      const signature = JSON.stringify([busy, row]);
      const old = items.get(id);
      if (old?.signature !== signature) {
        if (old?.el.contains(owner?.more)) closeMenu(true);
        const focus = old?.el.contains(document.activeElement) && document.activeElement;
        const el = session(row);
        old?.el.replaceWith(el);
        items.set(id, { signature, el });
        if (focus) el.querySelector(focus.matches('.more') || busy ? '.more' : '.entry').focus({ preventScroll: true });
      }
      const { el } = items.get(id);
      if (el !== list.children[index]) list.insertBefore(el, list.children[index] || null);
      index++;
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
