import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { taskDate, taskTime, createTask, todayRows, submitKey, scheduledTitle, bindFloat } from './floating.js';
const zone = 'Asia/Taipei',
  now = new Date('2026-12-31T15:48:27Z');
const item = (raw = '聯絡客戶', delay = '30') => createTask(raw, delay, zone, now, 'task1');
test('heading uses workspace day, not the selected date or system timezone', () => {
  assert.equal(taskDate('2026-12-31'), '2026/12/31 (Thur.) 代辦事項');
  assert.equal(taskDate('2027-01-01'), '2027/01/01 (Fri.) 代辦事項');
});
test('one paste preserves the complete body and uses a short, Unicode-safe title', () => {
  const raw = '  交接\n  <文字>  ' + '📂'.repeat(500) + '\n';
  const x = item(raw);
  assert.equal(x.description, raw);
  assert.ok(x.title.startsWith('待排程｜交接 <文字> 📂'));
  assert.ok(x.title.length <= 300 && x.title.isWellFormed());
  assert.deepEqual(x.reminder_minutes, [0]);
  assert.throws(() => item('\n  '));
  assert.throws(() => item('a'.repeat(30001)));
});
test('midnight, selected reminder time and invalid past times', () => {
  assert.equal(item().start_at, '2026-12-31T16:18:00.000Z');
  assert.equal(item('早點', '10').start_at, '2026-12-31T15:58:00.000Z');
  assert.equal(taskTime('23:59', zone, now).toISOString(), '2026-12-31T15:59:00.000Z');
  assert.throws(() => taskTime('05:00', zone, now));
  assert.throws(() => taskTime('', zone, now));
});
test('today includes late-night captures exactly once plus regular events and omits unrelated dates', () => {
  const next = item(),
    same = item('報告', '10');
  same.id = 's';
  const normal = { id: 'other', title: '開會', start_at: same.start_at };
  const unrelated = { ...next, id: 'future', title: '出差' };
  const all = [same, next, normal, unrelated];
  assert.deepEqual(
    todayRows(all, [normal, same], '2026-12-31', zone)
      .map((x) => x.id)
      .sort(),
    ['other', 's', 'task1']
  );
  assert.deepEqual(
    todayRows(all, [next, unrelated], '2027-01-01', zone)
      .map((x) => x.id)
      .sort(),
    ['future', 'task1']
  );
});
test('IME, Shift+Enter and auto-repeat never submit', () => {
  assert.ok(submitKey({ key: 'Enter' }));
  for (const flags of [
    { key: 'a' },
    { keyCode: 229 },
    { isComposing: true },
    { shiftKey: true },
    { repeat: true }
  ])
    assert.ok(!submitKey({ key: 'Enter', ...flags }));
});
test('editing the schedule retires only the pending prefix', () => {
  const e = item();
  assert.equal(scheduledTitle(e, e), e.title);
  assert.equal(scheduledTitle(e, { ...e, start_at: '2027-01-01T08:00:00Z' }), '聯絡客戶');
  assert.equal(scheduledTitle(e, { ...e, title: '正式標題', all_day: true }), '正式標題');
});
test('pending push points back to the actual calendar record without including pasted body', async () => {
  const hooks = {},
    messages = [];
  const self = {
    registration: {
      scope: 'https://example.org/app/',
      showNotification: (title, data) => messages.push({ title, ...data })
    },
    addEventListener: (name, fn) => (hooks[name] = fn)
  };
  vm.runInNewContext(readFileSync(new URL('service-worker.js', import.meta.url), 'utf8'), { self, URL });
  for (const title of [item().title, '一般事項'])
    hooks.push({
      waitUntil() {},
      data: {
        json: () => ({ title, body: '私人內容', url: '?open=event&id=task1', tag: 'calendar-event:w:task1' })
      }
    });
  assert.match(messages[0].body, /行事曆.*排程/);
  assert.doesNotMatch(messages[0].body, /私人內容/);
  assert.equal(messages[0].data.url, '?open=event&id=task1');
  assert.equal(messages[1].body, '私人內容');
});

function floatHarness(usePip = false, prefs = new Map()) {
  const nodes = new Map(),
    storage = new Map(),
    writes = [],
    edits = [],
    ctx = {
      scope: 'A',
      day: '2026-12-31',
      zone,
      writable: true,
      events: [],
      items: () => ctx.events,
      format: () => '15:45',
      hint: ''
    };
  const element = () => ({
    dataset: {},
    children: [],
    value: '',
    hidden: false,
    focus() {},
    setAttribute(k, v) {
      this[k] = v;
    },
    append(...xs) {
      this.children.push(...xs);
    },
    replaceChildren(f) {
      this.children = f?.children || [];
    }
  });
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const panel = get('Panel');
  panel.hidden = true;
  function doc() {
    const d = {
      baseURI: 'https://example.org/calendar/',
      head: element(),
      documentElement: element(),
      body: { append: (p) => (p.ownerDocument = d) },
      createElement: element,
      createDocumentFragment: element,
      querySelector: (q) => (panel.ownerDocument === d ? get(q.slice(6)) : null)
    };
    return d;
  }
  const root = doc();
  panel.ownerDocument = root;
  const child = {
    document: doc(),
    closed: false,
    addEventListener(k, fn) {
      this[k] = fn;
    },
    close() {
      this.closed = true;
      this.pagehide();
    }
  };
  const host = {
    focus() {},
    localStorage: { getItem: (k) => prefs.get(k) ?? null, setItem: (k, v) => prefs.set(k, v) },
    sessionStorage: {
      setItem: (k, v) => storage.set(k, v),
      getItem: (k) => storage.get(k) || null,
      removeItem: (k) => storage.delete(k)
    }
  };
  if (usePip) host.documentPictureInPicture = { requestWindow: async () => child };
  const config = {
    root,
    host,
    now: () => now,
    context: () => ctx,
    commit: async (item, scope) => {
      writes.push({ item, scope });
      ctx.events = [item];
    },
    refresh: async () => {},
    edit: (item) => edits.push(item),
    subscription: async () => ({ permission: 'granted', subscription: {} }),
    onIdle() {},
    explain: (e) => e.message
  };
  if (usePip) prefs.set('https://example.org/calendar/:window-mode', 'pop');
  const api = bindFloat({
    ...config,
    refresh: (...args) => config.refresh(...args),
    commit: (...args) => config.commit(...args)
  });
  return { api, config, ctx, get, root, child, writes, edits, panel, host, storage };
}
test('PiP moves the panel, refreshes in its own document, follows midnight and returns on close', async () => {
  const h = floatHarness(true);
  await h.get('Btn').onclick();
  assert.equal(h.panel.ownerDocument, h.child.document);
  assert.equal(h.get('Date').textContent, taskDate(h.ctx.day));
  h.ctx.day = '2027-01-01';
  h.api.render();
  assert.equal(h.get('Date').textContent, taskDate(h.ctx.day));
  h.child.close();
  assert.equal(h.panel.ownerDocument, h.root);
  assert.equal(h.api.visible, false);
  assert.equal(h.get('Btn')['aria-pressed'], 'false');
});

test('minimizing during save commits once and keeps the summary open without focus theft', async () => {
  const h = floatHarness();
  await h.get('Btn').onclick();
  let finish,
    focus = 0;
  const input = h.get('Input');
  input.focus = () => focus++;
  input.value = '排程一';
  const commit = h.config.commit;
  h.config.commit = async (...args) => {
    await new Promise((resolve) => {
      finish = resolve;
    });
    await commit(...args);
  };
  const pending = h.get('Save').onclick();
  h.get('Fold').onclick();
  finish();
  await pending;
  assert.equal(h.writes.length, 1);
  assert.equal(focus, 0);
  assert.equal(h.panel.dataset.mini, 'true');
  assert.equal(h.get('MiniCount').textContent, '1 筆未完成');
  h.get('Fold').onclick();
  assert.equal(focus, 1);
  assert.equal(input.value, '');
});
test('compact view exposes a separate restore button, hides only details and keeps close available', () => {
  const html = readFileSync(new URL('index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('floating.css', import.meta.url), 'utf8').replace(/["']/g, '');
  assert.match(
    html,
    /id="floatFold"[^>]*aria-expanded="true"[^>]*aria-controls="floatSummary floatRows floatCompose"/
  );
  for (const id of ['floatClose', 'floatMiniCount', 'floatSummary', 'floatRows', 'floatCompose'])
    assert.ok(html.includes('id="' + id + '"'));
  assert.match(css.replace(/\s/g, ''), /#floatPanel\[data-mini=true\]>:not\(\.float-head\)\{display:none;?\}/);
  assert.ok(css.includes('body[data-view=calendar] #floatPanel[data-mini=true]'));
});
test('blocked PiP falls back; Enter persists once, shows the item and opens that same event', async () => {
  const h = floatHarness(true);
  h.host.documentPictureInPicture.requestWindow = async () => {
    throw new Error('not supported');
  };
  await h.get('Btn').onclick();
  assert.equal(h.panel.ownerDocument, h.root);
  assert.ok(h.api.visible);
  const input = h.get('Input');
  input.value = '需處理\n下一行';
  input.oninput();
  assert.ok(h.api.busy);
  await Promise.all([input.onkeydown({ key: 'Enter', preventDefault() {} }), h.get('Save').onclick()]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].item.description, '需處理\n下一行');
  assert.equal(input.value, '');
  assert.equal(h.storage.size, 0);
  assert.equal(h.api.busy, false);
  const row = h.get('Rows').children[0];
  assert.equal(row.children[0].textContent, '需處理 下一行');
  h.get('Rows').onclick({ target: { closest: () => row } });
  assert.equal(h.edits[0].id, h.writes[0].item.id);
  await h.get('Btn').onclick();
  assert.ok(h.panel.hidden);
});
test('failure keeps text; draft is isolated by workspace; viewer cannot submit', async () => {
  const h = floatHarness();
  await h.get('Btn').onclick();
  h.config.commit = async () => {
    throw new Error('寫入失敗');
  };
  const input = h.get('Input');
  input.value = 'A專用';
  input.oninput();
  await h.get('Save').onclick();
  assert.match(h.get('Status').textContent, /寫入失敗/);
  assert.equal(input.value, 'A專用');
  h.ctx.scope = 'B';
  h.api.render();
  assert.equal(input.value, '');
  assert.ok(h.panel.hidden);
  await h.get('Btn').onclick();
  assert.equal(input.value, '');
  h.ctx.scope = 'A';
  h.api.render();
  h.ctx.writable = false;
  h.ctx.blocked = '唯讀';
  await h.get('Btn').onclick();
  assert.equal(input.value, 'A專用');
  assert.equal(h.get('Save').disabled, true);
  await h.get('Save').onclick();
  assert.equal(h.get('Status').textContent, '唯讀');
});

test('unspecified stays on today only, creates no reminder and handles DST', () => {
  const e = item('下週討論', 'none');
  assert.equal(e.all_day, true);
  assert.deepEqual(e.reminder_minutes, []);
  assert.equal(e.start_at, '2026-12-30T16:00:00.000Z');
  assert.equal(e.end_at, '2026-12-31T16:00:00.000Z');
  const ny = createTask('備料', 'none', 'America/New_York', new Date('2026-03-08T16:00:00Z'), 'dst');
  assert.equal(Date.parse(ny.end_at) - Date.parse(ny.start_at), 23 * 3600000);
  assert.equal(scheduledTitle(e, { ...e, all_day: false }), '下週討論');
});
test('custom HH:mm survives consecutive captures, restart and a successful switch to none', async () => {
  const prefs = new Map(),
    h = floatHarness(false, prefs);
  await h.get('Btn').onclick();
  const mode = h.get('Delay'),
    clock = h.get('Clock');
  mode.value = 'custom';
  mode.onchange();
  clock.value = '23:56';
  clock.oninput();
  for (const text of ['第一次', '第二次']) {
    h.get('Input').value = text;
    await h.get('Save').onclick();
    assert.equal(mode.value, 'custom');
    assert.equal(clock.value, '23:56');
    assert.equal(clock.hidden, false);
    assert.equal(h.writes.at(-1).item.start_at, '2026-12-31T15:56:00.000Z');
  }
  const reloaded = floatHarness(false, prefs);
  await reloaded.get('Btn').onclick();
  assert.equal(reloaded.get('Delay').value, 'custom');
  assert.equal(reloaded.get('Clock').value, '23:56');
  mode.value = 'none';
  mode.onchange();
  assert.ok(clock.hidden);
  h.get('Input').value = '暫時不排';
  await h.get('Save').onclick();
  assert.deepEqual(h.writes.at(-1).item.reminder_minutes, []);
  assert.match(h.get('Status').textContent, /不提醒/);
  assert.match(h.get('Rows').children[0].children[1].textContent, /未指定/);
  const back = floatHarness(false, prefs);
  await back.get('Btn').onclick();
  assert.equal(back.get('Delay').value, 'none');
  back.get('Delay').value = 'custom';
  back.get('Delay').onchange();
  assert.equal(back.get('Clock').value, '23:56');
  back.ctx.scope = 'another';
  back.api.render();
  await back.get('Btn').onclick();
  assert.equal(back.get('Clock').value, '');
  assert.equal(back.get('Delay').value, '30');
});
test('expired times keep the text, failed changes never replace saved preferences', async () => {
  const prefs = new Map(),
    h = floatHarness(false, prefs);
  await h.get('Btn').onclick();
  const mode = h.get('Delay'),
    clock = h.get('Clock');
  mode.value = 'custom';
  mode.onchange();
  clock.value = '08:00';
  clock.oninput();
  h.get('Input').value = '貼上的文字';
  await h.get('Save').onclick();
  assert.equal(h.writes.length, 0);
  assert.equal(h.get('Input').value, '貼上的文字');
  assert.match(h.get('Status').textContent, /不指定/);
  mode.value = 'none';
  mode.onchange();
  await h.get('Save').onclick();
  mode.value = 'custom';
  mode.onchange();
  clock.value = '23:59';
  clock.oninput();
  h.config.commit = async () => {
    throw Error('失敗');
  };
  h.get('Input').value = '另一筆';
  await h.get('Save').onclick();
  const next = floatHarness(false, prefs);
  await next.get('Btn').onclick();
  assert.equal(next.get('Delay').value, 'none');
  assert.equal(next.get('Clock').value, '');
});

test('an unscheduled entry does not create any server push even when moved to tomorrow', () => {
  const code = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const src =
    code.match(/function normalizeMinutes[^\n]+/)[0] +
    '\n' +
    code.slice(code.indexOf('function remindersFor('), code.indexOf('function reminderStatements('));
  const reminders = vm.runInNewContext(src + '\nremindersFor');
  const e = item('待處理', 'none');
  const moved = { ...e, start_at: '2026-12-31T16:00:00Z', end_at: '2027-01-01T16:00:00Z' };
  assert.equal(reminders('events', moved, 'test', 'test', zone).length, 0);
  assert.equal(scheduledTitle(e, moved), e.title);
});
test('a saved custom clock applies to the new day, never the previous date', async () => {
  const prefs = new Map(),
    h = floatHarness(false, prefs);
  await h.get('Btn').onclick();
  h.get('Delay').value = 'custom';
  h.get('Delay').onchange();
  h.get('Clock').value = '23:57';
  h.get('Input').value = '第一筆';
  await h.get('Save').onclick();
  h.api.close();
  const next = floatHarness(false, prefs);
  next.ctx.day = '2027-01-01';
  const api = bindFloat({ ...next.config, now: () => new Date('2027-01-01T00:00:00Z') });
  await next.get('Btn').onclick();
  next.get('Input').value = '第二筆';
  await next.get('Save').onclick();
  assert.equal(next.writes[0].item.start_at, '2027-01-01T15:57:00.000Z');
  api.close();
});

test('in-page minimization keeps text, reminder, list and update guard intact without submitting', async () => {
  const h = floatHarness();
  await h.get('Btn').onclick();
  const fold = h.get('Fold'),
    input = h.get('Input');
  input.value = '尚未送出\n保留換行';
  input.oninput();
  h.get('Delay').value = 'custom';
  h.get('Delay').onchange();
  h.get('Clock').value = '23:58';
  h.get('Clock').oninput();
  fold.onclick();
  assert.equal(h.panel.dataset.mini, 'true');
  assert.equal(fold['aria-expanded'], 'false');
  assert.equal(h.get('Btn')['aria-pressed'], 'true');
  assert.ok(h.api.visible && h.api.busy);
  assert.equal(h.writes.length, 0);
  h.ctx.day = '2027-01-01';
  h.ctx.events = [item(), { ...item(), id: 'done', completed: true }];
  h.api.render();
  assert.equal(h.get('Date').textContent, taskDate(h.ctx.day));
  assert.equal(h.get('MiniCount').textContent, '1 筆未完成');
  fold.onclick();
  assert.equal(h.panel.dataset.mini, 'false');
  assert.equal(fold['aria-expanded'], 'true');
  assert.equal(input.value, '尚未送出\n保留換行');
  assert.equal(h.get('Clock').value, '23:58');
  assert.equal(h.get('Clock').hidden, false);
  assert.equal(h.writes.length, 0);
});
test('independent window shrinks and restores its actual user-resized size', async () => {
  const h = floatHarness(true),
    calls = [];
  Object.assign(h.child, {
    outerWidth: 446,
    outerHeight: 650,
    innerWidth: 440,
    innerHeight: 610,
    resizeTo: (w, h) => calls.push([w, h])
  });
  await h.get('Btn').onclick();
  const fold = h.get('Fold');
  fold.onclick();
  assert.equal(h.child.closed, false);
  assert.equal(h.panel.ownerDocument, h.child.document);
  assert.ok(calls[0][0] < 446 && calls[0][1] < 650);
  fold.onclick();
  assert.deepEqual(calls[1], [446, 650]);
  fold.onclick();
  h.child.close();
  assert.ok(h.panel.hidden);
  assert.equal(h.panel.dataset.mini, 'false');
  assert.equal(h.panel.ownerDocument, h.root);
});
test('refusing window resizing still allows compact UI, restore and close', async () => {
  const h = floatHarness(true);
  h.child.resizeTo = () => {
    throw new Error('resize rejected');
  };
  await h.get('Btn').onclick();
  const fold = h.get('Fold');
  fold.onclick();
  assert.equal(h.panel.dataset.mini, 'true');
  assert.match(fold['aria-label'], /展開/);
  fold.onclick();
  assert.match(fold['aria-label'], /縮小/);
  fold.onclick();
  h.get('Close').onclick();
  assert.equal(h.api.visible, false);
  assert.equal(h.get('Btn')['aria-pressed'], 'false');
});

test('docked tasks: unfinished filter changes display, never the saved data or mini total', async () => {
  const h = floatHarness();
  h.ctx.events = [item(), { ...item('完成'), completed: true, id: 'done' }];
  await h.get('Btn').onclick();
  const rows = h.get('Rows'),
    filter = h.get('Filter');
  assert.equal(rows.children.length, 2);
  filter.onclick();
  assert.equal(rows.children.length, 1);
  assert.equal(filter['aria-pressed'], 'true');
  assert.equal(h.ctx.events.length, 2);
  assert.equal(h.get('MiniCount').textContent, '1 筆未完成');
  filter.onclick();
  assert.equal(rows.children.length, 2);
  h.api.makeRoom();
  assert.equal(h.panel.dataset.mini, 'true');
  await h.api.capture();
  assert.equal(h.panel.dataset.mini, 'false');
});
test('edit saved task uses the exact id, clears on next input and refuses stale links', async () => {
  const h = floatHarness();
  await h.get('Btn').onclick();
  const input = h.get('Input'),
    link = h.get('Schedule');
  input.value = '甲';
  await h.get('Save').onclick();
  assert.equal(link.hidden, false);
  link.onclick();
  assert.equal(h.edits[0].id, h.writes[0].item.id);
  input.value = '乙';
  input.oninput();
  assert.equal(link.hidden, true);
  await h.get('Save').onclick();
  h.ctx.events = [];
  h.api.render();
  assert.equal(link.hidden, true);
  link.onclick();
  assert.equal(h.edits.length, 1);
});
test('moving between dock and PiP preserves custom time, filter, draft and mode preference', async () => {
  const h = floatHarness(true);
  h.host.localStorage.setItem('https://example.org/calendar/:window-mode', 'dock');
  await h.get('Btn').onclick();
  assert.equal(h.panel.ownerDocument, h.root);
  h.get('Input').value = '草稿';
  h.get('Delay').value = 'custom';
  h.get('Delay').onchange();
  h.get('Clock').value = '23:46';
  h.get('Clock').oninput();
  h.get('Filter').onclick();
  await h.get('Pop').onclick();
  assert.equal(h.panel.ownerDocument, h.child.document);
  assert.equal(h.host.localStorage.getItem('https://example.org/calendar/:window-mode'), 'pop');
  h.api.makeRoom();
  assert.notEqual(h.panel.dataset.mini, 'true');
  await h.get('Pop').onclick();
  assert.equal(h.panel.ownerDocument, h.root);
  assert.equal(h.child.closed, true);
  assert.equal(h.get('Clock').value, '23:46');
  assert.equal(h.get('Input').value, '草稿');
  assert.equal(h.get('Filter')['aria-pressed'], 'true');
  assert.equal(h.api.visible, true);
  assert.equal(h.host.localStorage.getItem('https://example.org/calendar/:window-mode'), 'dock');
});

test('PiP adopts only local calendar and floating sheets without waiting for a second download', async () => {
  const h = floatHarness(true);
  h.root.styleSheets = ['style.css', 'desktop.css', 'floating.css', 'unrelated.css'].map((name) => ({
    href: 'https://example.org/calendar/' + name,
    cssRules: [{ cssText: '/* ' + name + ' */' }]
  }));
  const factory = h.child.document.createElement;
  h.child.document.createElement = (tag) => Object.assign(factory(), tag === 'style' ? { sheet: {} } : {});
  await h.get('Btn').onclick();
  assert.deepEqual(
    h.child.document.head.children.map((x) => x.textContent),
    ['/* style.css */', '/* floating.css */']
  );
});
test('a failed list refresh after a local commit never invites a duplicate save', async () => {
  const h = floatHarness();
  await h.get('Btn').onclick();
  h.config.refresh = async () => {
    h.ctx.events = [];
    throw Error('failed refresh');
  };
  h.get('Input').value = '已經存入';
  await h.get('Save').onclick();
  assert.equal(h.writes.length, 1);
  assert.equal(h.get('Input').value, '');
  assert.equal(h.get('Schedule').hidden, true);
  assert.match(h.get('Status').textContent, /已存入本機.*更新失敗/);
});
test('typing a draft leaves list nodes intact and does not re-query the calendar', async () => {
  const h = floatHarness();
  let reads = 0;
  h.config.context = () => {
    reads++;
    return h.ctx;
  };
  bindFloat(h.config);
  await h.get('Btn').onclick();
  reads = 0;
  const original = h.get('Rows').children;
  for (const c of '一份多行的草稿') {
    h.get('Input').value += c;
    h.get('Input').oninput();
  }
  assert.equal(reads, 0);
  assert.equal(h.get('Rows').children, original);
  assert.equal(h.storage.size, 1);
});
