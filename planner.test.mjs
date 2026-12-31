import { bindFloat, scheduledTitle, unscheduled, displayTitle, waiting, previewBody } from './floating.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import vm from 'node:vm';
import {
  allDayRange,
  agendaGroups,
  draftKey,
  editorBase,
  filterNotes,
  makeDayIndex,
  matchesSearch,
  shiftDay,
  compileSearch,
  calendarRange,
  stepPeriod,
  monthAt,
  orderDay
} from './planner-ui.js';
import { dateKeyInZone, occurrenceAt, occursOn, zonedParts, fromZoned, validTimezone } from './recurrence.js';
import { getTaiwanHoliday, TAIWAN_HOLIDAY_OFFICIAL_YEARS } from './holidays.js';
const read = (f) => readFileSync(new URL('./' + f, import.meta.url), 'utf8');
const strip = (s) => s.replace(/^import [^;]+;\n/gm, '').replace(/\bexport /g, '');
test('calendar excludes an exclusive midnight end, indexes cross-day and weekly entries', () => {
  const index = makeDayIndex(
    [
      { id: 'late', start_at: '2026-11-29T15:00:00Z', end_at: '2026-11-30T17:00:00Z' },
      { id: 'midnight', start_at: '2026-11-29T10:00:00Z', end_at: '2026-11-29T16:00:00Z' },
      { id: 'weekly', start_at: '2026-11-29T02:00:00Z', repeat_rule: 'weekly' },
      { id: 'bad', start_at: 'invalid' }
    ],
    'Asia/Taipei'
  );
  assert.deepEqual(
    index('2026-11-29').map((x) => x.id),
    ['late', 'midnight', 'weekly']
  );
  assert.deepEqual(
    index('2026-11-30').map((x) => x.id),
    ['late']
  );
  assert.deepEqual(
    index('2026-12-01').map((x) => x.id),
    ['late']
  );
  assert.deepEqual(index('2026-12-02'), []);
  assert.deepEqual(
    index('2026-12-06').map((x) => x.id),
    ['weekly']
  );
  assert.equal(index('2026-11-30'), index('2026-11-30'));
});
test('agenda includes selected day, next 13 days and year transition; all-day first', () => {
  const e = (id, start_at, all_day = false) => ({ id, start_at, all_day });
  const start = '2026-12-25',
    index = (k) =>
      k === start
        ? [e('time', '2026-12-25T02:00:00Z'), e('all', '2026-12-25T12:00:00Z', true)]
        : k >= '2027-01-07'
          ? [e('future', k + 'T00:00:00Z')]
          : [];
  const result = agendaGroups(start, index);
  assert.deepEqual(
    result.map((g) => g.day),
    ['2026-12-25', '2027-01-07']
  );
  assert.deepEqual(
    result[0].events.map((e) => e.id),
    ['all', 'time']
  );
  assert.equal(shiftDay('2028-02-28', 2), '2028-03-01');
});
test('notes compose search, category and status; retain pinned priority for all sorts', () => {
  const notes = [
    {
      id: 'a',
      title: '工單10',
      category: '工作',
      content: 'ＡＢＣ',
      tags: ['量測'],
      updated_at: '2026-11-28',
      pinned: true
    },
    { id: 'b', title: '工單2', category: '工作', content: 'abc', tags: ['量測'], updated_at: '2026-11-29' },
    {
      id: 'c',
      title: '工單1',
      category: '生活',
      content: 'abc',
      tags: 'legacy-invalid',
      updated_at: 'bad',
      completed: true
    }
  ];
  assert.ok(matchesSearch('　ABC 量測', notes[0].content, notes[0].tags.join(' ')));
  assert.deepEqual(
    filterNotes(notes, { query: 'abc 量測', category: '工作', filter: 'open' }).map((n) => n.id),
    ['a', 'b']
  );
  assert.deepEqual(
    filterNotes(notes, { query: 'abc', sort: 'title' }).map((n) => n.id),
    ['a', 'c', 'b']
  );
  assert.deepEqual(
    filterNotes(notes, { filter: 'completed' }).map((n) => n.id),
    ['c']
  );
  assert.deepEqual(
    filterNotes(notes, { sort: 'oldest' }).map((n) => n.id),
    ['a', 'c', 'b']
  );
});
function authEnv(legacy = true) {
  let now = 100000,
    access = '',
    session = '',
    checks = 0;
  const profile = { sub: 'a', email: 'a@example.invalid' };
  const meta = legacy
    ? { googleSession: { token: 'old', expiresAt: 101000, profile } }
    : { serverSession: { token: 'session', profile } };
  const google = {
    accounts: {
      oauth2: {
        initTokenClient: (c) => ({
          requestAccessToken() {
            checks++;
            queueMicrotask(() => c.error_callback({ type: 'popup_failed_to_open' }));
          }
        })
      }
    }
  };
  const box = vm.createContext({
    window: { APP_CONFIG: { API_BASE_URL: 'https://example.invalid' }, google },
    google,
    document: { querySelector: () => true },
    navigator: { onLine: true },
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    setTimeout,
    clearTimeout,
    AbortSignal,
    Error,
    getMeta: async (k, d) => meta[k] ?? d,
    setMeta: async (k, v) => (meta[k] = v),
    getAccessToken: () => access,
    setAccessToken: (t) => (access = t),
    getSessionToken: () => session,
    setSessionToken: (t) => (session = t),
    setRefreshHook: () => {},
    fetch: async () => Response.json({ accessToken: 'new', profile, expiresIn: 3600, persistent: true })
  });
  vm.runInContext(strip(read('auth.js')), box);
  return {
    box,
    expire: () => {
      now += 3000;
    },
    checks: () => checks,
    access: () => access
  };
}
test('expired legacy login resumes once; does not recurse; concurrent resumes share request', async () => {
  const t = authEnv();
  await t.box.restoreSession();
  assert.equal(vm.runInContext('isAuthenticated()', t.box), true);
  t.expire();
  assert.equal(vm.runInContext('isAuthenticated()', t.box), false);
  const result = await Promise.allSettled([t.box.resumeAuthentication(), t.box.resumeAuthentication()]);
  assert.ok(result.every((x) => x.status === 'rejected' && x.reason.message === 'GOOGLE_SILENT_LOGIN_BLOCKED'));
  assert.equal(t.checks(), 1);
  assert.equal(t.access(), '');
});
test('persistent session restores without prompting Google', async () => {
  const t = authEnv(false);
  await t.box.restoreSession();
  await t.box.resumeAuthentication();
  assert.equal(t.access(), 'new');
  assert.equal(t.checks(), 0);
});
function dbHarness(initial) {
  const records = new Map(initial.map((x) => [x.id, x])),
    queue = new Map();
  let scope = 'a:x';
  const box = vm.createContext({
    crypto: webcrypto,
    Error,
    records,
    queue,
    getScope: () => scope,
    transaction: async (_db, _stores, _mode, fn) => {
      let pending = 0,
        value,
        resolve;
      const result = new Promise((r) => (resolve = r));
      const get = (map, k) => {
        const job = {};
        pending++;
        queueMicrotask(() => {
          job.onsuccess({ target: { result: map.get(k) } });
          if (!--pending) resolve(value);
        });
        return job;
      };
      const tx = {
        objectStore: (n) => {
          const map = n === 'queue' ? queue : records;
          return { get: (k) => get(map, k), put: (v) => map.set(v.qid || v.id, v) };
        }
      };
      fn(tx, (v) => {
        value = v;
      });
      if (!pending) resolve(value);
      return result;
    },
    dataName: () => scope
  });
  Object.defineProperty(box, 'activeScope', { get: () => scope });
  vm.runInContext(
    strip(
      read('db.js').slice(
        read('db.js').indexOf('export async function stage('),
        read('db.js').indexOf('export async function acknowledge(')
      )
    ),
    box
  );
  return { box, records, queue, setScope: (x) => (scope = x) };
}
test('local guarded save cannot overwrite a newer record or cross workspace', async () => {
  const first = { id: 'id', title: 'first', revision: 1, updated_at: 'one' };
  const newest = { ...first, revision: 2, title: 'winner', updated_at: 'two' };
  const t = dbHarness([newest]);
  await assert.rejects(
    t.box.stage('notes', first, 'put', { scope: 'a:x', base: editorBase(first) }),
    /EDITOR_CONFLICT/
  );
  assert.equal(t.records.get('id').title, 'winner');
  assert.equal(t.queue.size, 0);
  await assert.rejects(
    t.box.stage('notes', newest, 'put', { scope: 'b:x', base: editorBase(newest) }),
    /ACCOUNT_CHANGED/
  );
  const result = await t.box.stage('notes', { ...newest, title: 'mine', updated_at: 'three' }, 'put', {
    scope: 'a:x',
    base: editorBase(newest)
  });
  assert.equal(result.title, 'mine');
  assert.equal(t.queue.size, 1);
  await assert.rejects(
    t.box.stage('notes', { ...newest, id: 'gone' }, 'put', { scope: 'a:x', base: editorBase(newest) }),
    /EDITOR_CONFLICT/
  );
});
function appHarness() {
  class Element {
    constructor() {
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.scrollTop = 0;
      this.value = '';
      this.innerHTML = '';
      this.open = false;
    }
    get classList() {
      const set = new Set((this.className || '').split(' '));
      return {
        contains: (k) => set.has(k),
        add: (k) => {
          set.add(k);
          this.className = [...set].join(' ');
        },
        remove: (k) => {
          set.delete(k);
          this.className = [...set].join(' ');
        },
        toggle: (k, on) => {
          if (on) set.add(k);
          else set.delete(k);
          this.className = [...set].join(' ');
        }
      };
    }
    setAttribute(k, v) {
      this.attributes.set(k, v);
    }
    focus() {
      document.activeElement = this;
    }
    dispatchEvent(e) {
      this.handlers?.[e.type]?.(e);
    }
    addEventListener(k, fn) {
      (this.handlers ??= {})[k] = fn;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
    }
    reportValidity() {
      return true;
    }
    closest() {
      return this;
    }
    contains(x) {
      return this.children.includes(x);
    }
    append(x) {
      this.children.push(x);
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    replaceChildren(fragment) {
      this.children = fragment?.children || [];
    }
  }
  const nodes = new Map(),
    fields = [],
    meta = new Map(),
    session = new Map(),
    actions = [];
  const get = (s) => {
    if (!nodes.has(s)) nodes.set(s, new Element());
    return nodes.get(s);
  };
  get('#floatPanel').hidden = true;
  const document = {
    baseURI: 'https://example.org/calendar/',
    body: new Element(),
    addEventListener() {},
    activeElement: null,
    querySelector: get,
    querySelectorAll: () => fields,
    createDocumentFragment: () => new Element(),
    createElement: () => new Element()
  };
  const defs = {
    allDayRange,
    displayTitle,
    waiting,
    previewBody,
    unscheduled,
    bindFloat,
    scheduledTitle,
    subscriptionState: async () => ({}),
    getTaiwanHoliday,
    TAIWAN_HOLIDAY_OFFICIAL_YEARS,
    dateKeyInZone,
    occurrenceAt,
    zonedParts,
    fromZoned,
    validTimezone,
    agendaGroups,
    draftKey,
    editorBase,
    filterNotes,
    makeDayIndex,
    matchesSearch,
    shiftDay,
    compileSearch,
    calendarRange,
    stepPeriod,
    monthAt,
    orderDay,
    tagsOf: (note) => note.tags || [],
    normalizeSearch: (v) => v.trim().toLowerCase()
  };
  const box = vm.createContext({
    ...defs,
    window: { APP_CONFIG: { DEFAULT_TIMEZONE: 'Asia/Taipei' } },
    document,
    isAuthenticated: () => false,
    getAuthState: () => ({}),
    matchMedia: () => ({ matches: false }),
    Event,
    setTimeout,
    clearTimeout,
    Date,
    Error,
    DOMException,
    crypto: webcrypto,
    console,
    addEventListener: () => {},
    cancelAnimationFrame: () => {},
    requestAnimationFrame: () => 1,
    getScope: () => 'a:x',
    setMeta: async (k, v) => meta.set(k, v),
    sessionStorage: {
      getItem: (k) => session.get(k),
      setItem: (k, v) => session.set(k, v),
      removeItem: (k) => session.delete(k)
    },
    location: { reload: () => actions.push('reload') }
  });
  vm.runInContext(strip(read('app.js')).split('// 啟動應用程式')[0], box);
  return { box, document, get, fields, meta, actions, run: (s) => vm.runInContext(s, box) };
}
test('selecting within a month preserves day-cell DOM and selected ARIA status', () => {
  const t = appHarness();
  t.run("state.year=2026;state.month=11;state.selected='2026-11-29';renderCalendar()");
  const old = t.get('#monthGrid').children;
  assert.equal(old.length, 35);
  t.document.activeElement = old[3];
  t.run("selectDate('2026-11-28')");
  assert.equal(t.get('#monthGrid').children, old);
  assert.equal(old.find((x) => x.dataset.date === '2026-11-28').attributes.get('aria-pressed'), 'true');
  assert.equal(t.get('#selectedDateLabel').textContent, '11/28 星期六');
});
test('raw drafts preserve incomplete fields and separate new and existing records', async () => {
  const t = appHarness();
  t.fields.push(
    { id: 'fStartDate', type: 'date', value: '' },
    { id: 'fTitle', type: 'text', value: '未完成草稿' }
  );
  t.run(
    "state.editing={kind:'events',scope:'a:x',dirty:true,existing:true,key:draftKey('events','record'),base:'initial',timezone:'Asia/Taipei'}"
  );
  await t.box.persistDraft();
  const value = t.meta.get(draftKey('events', 'record'));
  assert.equal(value.fields[0][1], '');
  assert.equal(value.fields[1][1], '未完成草稿');
  assert.ok(!t.meta.has(draftKey('events')));
  assert.notEqual(draftKey('events', 'record'), draftKey('notes', 'record'));
});
test('background worker change waits for editing and download-bearing dialog to close', () => {
  const t = appHarness();
  t.get('#quickDialog').open = true;
  t.run('reloadPending=true;activateReadyUpdate()');
  assert.equal(t.actions.length, 0);
  t.get('#quickDialog').open = false;
  t.run('state.editing={};activateReadyUpdate()');
  assert.equal(t.actions.length, 0);
  t.run('state.editing=null;activateReadyUpdate();activateReadyUpdate()');
  assert.deepEqual(t.actions, ['reload']);
});
test('offline manifest precaches all 24 correct files and rejects a modified resource', async () => {
  const version = JSON.parse(read('version.json'));
  assert.equal(version.build, 401);
  assert.equal(version.version, 'V3_9_1');
  assert.equal(Object.keys(version.assets).length, 24);
  for (const [path, hash] of Object.entries(version.assets)) {
    const bytes = readFileSync(new URL(path === './' ? './index.html' : path, import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
  }
  const hooks = {},
    writes = [];
  let broken = false;
  const ctx = vm.createContext({
    self: {
      registration: { scope: 'https://example.invalid/app/' },
      addEventListener: (event, fn) => (hooks[event] = fn)
    },
    URL,
    crypto: webcrypto,
    Uint8Array,
    Array,
    Request: class {
      constructor(p) {
        this.path = p;
      }
    },
    caches: { open: async () => ({ put: async (p) => writes.push(p) }) },
    fetch: async (r) => {
      if (typeof r === 'string') return Response.json(version);
      const path = r.path === './' ? './index.html' : r.path;
      return new Response(
        broken && path === './planner-ui.js' ? 'bad' : readFileSync(new URL(path, import.meta.url))
      );
    }
  });
  vm.runInContext(read('service-worker.js'), ctx);
  const install = () =>
    new Promise((resolve, reject) => hooks.install({ waitUntil: (p) => p.then(resolve, reject) }));
  await install();
  assert.deepEqual(writes, Object.keys(version.assets));
  broken = true;
  await assert.rejects(install(), /Asset version mismatch/);
});

test('month layout uses exactly 4, 5 or 6 weeks, Sunday first, including across years', () => {
  for (const [date, start, weeks] of [
    ['2026-02-16', '2026-02-01', 4],
    ['2026-11-29', '2026-11-01', 5],
    ['2026-08-31', '2026-07-26', 6],
    ['2027-01-01', '2026-12-27', 6]
  ]) {
    assert.deepEqual(calendarRange(date), { start, weeks });
  }
  assert.deepEqual(calendarRange('2027-01-02', 'week'), { start: '2026-12-27', weeks: 1 });
  for (let y = 2000; y <= 2040; y++)
    for (let m = 1; m <= 12; m++) {
      const key = monthAt(y, m, 1),
        end = monthAt(y, m, 31);
      const { start, weeks } = calendarRange(key);
      assert.ok(weeks >= 4 && weeks <= 6 && start <= key && shiftDay(start, weeks * 7 - 1) >= end);
      assert.equal(new Date(start).getUTCDay(), 0);
    }
});
test('navigation remembers preferred day, selects adjacent month and moves by visible period', () => {
  const t = appHarness();
  t.run("selectDate('2028-01-31');changeMonth(1)");
  assert.equal(t.run('state.selected'), '2028-02-29');
  t.run('changeMonth(1)');
  assert.equal(t.run('state.selected'), '2028-03-31');
  t.run("selectDate('2028-04-02');changeMonth(1)");
  assert.equal(t.run('state.selected'), '2028-05-02');
  t.run("state.mode='week';selectDate('2026-12-28');changeMonth(1)");
  assert.equal(t.run('state.selected'), '2027-01-04');
  assert.equal(t.get('#monthGrid').children.length, 7);
  assert.equal(t.get('#monthGrid').children.filter((c) => c.tabIndex === 0).length, 1);
  t.run("state.mode='agenda';changeMonth(-1)");
  assert.equal(t.run('state.selected'), '2026-12-21');
  assert.match(t.get('#daySummary').textContent, /14 天/);
  t.run('selectToday()');
  assert.equal(t.run('state.selected'), dateKeyInZone(new Date(), 'Asia/Taipei'));
});
test('a month and week with the same first Sunday must not share stale cells', () => {
  const t = appHarness();
  t.run("selectDate('2026-02-02');state.mode='week';renderCalendar()");
  const cells = t.get('#monthGrid').children;
  t.run("selectDate('2026-02-06')");
  assert.equal(cells, t.get('#monthGrid').children);
  t.run("state.mode='month';renderCalendar()");
  assert.equal(t.get('#monthGrid').children.length, 28);
  const last = t.get('#monthGrid').children.at(-1);
  last.onclick();
  assert.equal(t.run('state.selected'), '2026-02-28');
  t.run("selectDate('2026-08-01')");
  t.get('#monthGrid').children[0].onclick();
  assert.equal(t.run('state.month'), 7);
  assert.equal(t.run('state.selected'), '2026-07-26');
});
test('recurrence index matches shared rule for missing dates, exact midnight, overnights, leap day and DST', () => {
  const events = [
    ['weekly', '2026-01-31T15:00:00Z', 2],
    ['daily', '2026-01-31T15:00:00Z', 1],
    ['monthly', '2026-01-31T12:00:00Z', 12],
    ['yearly', '2024-02-29T04:00:00Z', 30],
    ['weekly', '2026-03-01T07:30:00Z', 1],
    ['monthly', '2026-02-01T14:00:00Z', 2]
  ].map(([repeat_rule, start_at, h], i) => ({
    id: i,
    repeat_rule,
    start_at,
    end_at: new Date(Date.parse(start_at) + h * 3600000).toISOString()
  }));
  for (const tz of ['Asia/Taipei', 'America/New_York', 'UTC']) {
    const pick = makeDayIndex(events, tz);
    for (const base of ['2026-01-30', '2026-02-26', '2026-03-05', '2026-03-29', '2026-10-30', '2028-02-26']) {
      for (let i = 0; i < 7; i++) {
        const day = shiftDay(base, i);
        const expected = events.filter((e) => occursOn(e, day, tz)).map((e) => e.id);
        assert.deepEqual(
          pick(day).map((e) => e.id),
          expected,
          tz + ' ' + day
        );
      }
    }
  }
});
test('all-day inclusive inputs store exclusive midnight, including short daylight-saving day', () => {
  const t = appHarness();
  const p = t.box.allDayRange('2026-12-31', '2027-01-01', 'Asia/Taipei');
  assert.equal(p.start_at, '2026-12-30T16:00:00.000Z');
  assert.equal(p.end_at, '2027-01-01T16:00:00.000Z');
  const d = t.box.allDayRange('2026-03-08', '2026-03-08', 'America/New_York');
  assert.equal(Date.parse(d.end_at) - Date.parse(d.start_at), 23 * 3600000);
  assert.throws(() => t.box.allDayRange('2026-12-25', '2026-12-24', 'Asia/Taipei'), /結束日期/);
});
test('daily agenda orders all-day, ongoing and timed events by local time rather than original year', () => {
  const items = [
    { id: 'late', repeat_rule: 'daily', start_at: '2024-11-30T09:00:00Z' },
    { id: 'early', start_at: '2026-12-24T01:00:00Z' },
    { id: 'ongoing', start_at: '2026-12-23T11:00:00Z', end_at: '2026-12-24T11:00:00Z' },
    { id: 'all', start_at: '2026-12-23T16:00:00Z', all_day: true }
  ];
  assert.deepEqual(
    orderDay(items, '2026-12-24').map((e) => e.id),
    ['all', 'ongoing', 'early', 'late']
  );
});

test('main navigation, period controls, month picker, search and preference sections are wired', () => {
  const t = appHarness(),
    nodes = (key, items) =>
      items.map((value) => {
        const b = t.get(key + value);
        b.dataset[key] = value;
        return b;
      });
  const nav = nodes('view', ['calendar', 'notes', 'settings']),
    modes = nodes('mode', ['month', 'week', 'agenda']);
  const settings = nodes('settings', ['account', 'personal', 'version']),
    sections = nodes('section', ['account', 'personal', 'version']);
  const selectors = {
    '.nav-btn[data-view]': nav,
    'button[data-mode]': modes,
    '[data-settings]': settings,
    '[data-section]': sections
  };
  t.document.querySelectorAll = (s) => selectors[s] || [];
  t.run("bindUi();selectDate('2026-12-31')");
  modes[1].onclick();
  assert.equal(t.get('#monthGrid').children.length, 7);
  t.get('#nextMonthBtn').onclick();
  assert.equal(t.run('state.selected'), '2027-01-07');
  modes[2].onclick();
  t.get('#prevMonthBtn').onclick();
  assert.equal(t.run('state.selected'), '2026-12-24');
  t.get('#eventSearch').value = '無資料';
  t.run('showResults()');
  assert.match(t.get('#dayEvents').innerHTML, /找不到符合/);
  t.get('#clearEvents').onclick();
  assert.match(t.get('#daySummary').textContent, /14 天/);
  modes[0].onclick();
  t.get('#jumpBtn').onclick();
  assert.ok(t.get('#jumpDialog').open);
  t.get('#nextYear').onclick();
  t.get('#jumpMonths').onclick({ target: nodes('month', ['2'])[0] });
  assert.equal(t.run('state.selected'), '2027-02-24');
  assert.equal(t.get('#jumpDialog').open, false);
  nav[1].onclick();
  assert.equal(t.document.body.dataset.view, 'notes');
  nav[0].onclick();
  assert.equal(t.run('state.selected'), '2027-02-24');
  settings[2].onclick();
  assert.deepEqual(
    sections.map((el) => el.hidden),
    [true, true, false]
  );
});
test('calendar search pages beyond 100 results, escapes text, and returns to selected date', () => {
  const t = appHarness();
  t.run(
    "state.events=Array.from({length:121},(_,i)=>({id:String(i),title:'<行程> '+i,location:'ＡＢ',start_at:'2026-12-24T02:00:00Z'}));selectDate('2026-12-25')"
  );
  t.get('#eventSearch').value = 'ab 行程';
  t.run('showResults()');
  assert.match(t.get('#daySummary').textContent, /121/);
  const list = t.get('#dayEvents');
  assert.equal(list.innerHTML.match(/data-open-event/g).length, 60);
  assert.ok(list.innerHTML.includes('&lt;行程&gt;'));
  assert.ok(!list.innerHTML.includes('<行程>'));
  t.run('eventLimit+=PAGE_SIZE*2;renderDay()');
  assert.equal(list.innerHTML.match(/data-open-event/g).length, 121);
  assert.ok(!list.innerHTML.includes('data-more-events'));
  t.run("selectDate('2026-12-24')");
  assert.equal(t.get('#eventSearch').value, '');
});
test('note paging, list layout, empty results and filter reset retain sort order', () => {
  const t = appHarness();
  t.get('#noteSort').value = 'title';
  t.run(
    "state.notes=Array.from({length:68},(_,i)=>({id:String(i),title:'備註 '+i,category:'會議',pinned:i===4}));state.compactNotes=true;renderNotes()"
  );
  const list = t.get('#notesList');
  assert.ok(list.classList.contains('rows'));
  assert.match(list.innerHTML, /還有 8 則/);
  t.get('#noteSearch').value = '不存在';
  t.run("state.filter='completed';refreshNotes()");
  assert.match(list.innerHTML, /data-reset-notes/);
  t.run('resetNotes()');
  assert.equal(t.get('#noteSearch').value, '');
  assert.equal(t.get('#noteSort').value, 'title');
  assert.equal(t.run('state.filter'), 'all');
  assert.match(t.get('#notesSummary').textContent, /68 \/ 68/);
});
test('unchanged events survive a note-only sync, but edited events replace the calendar index', async () => {
  const t = appHarness();
  const data = { events: [{ id: 'a', title: 'before', start_at: '2026-12-24T01:00:00Z' }], notes: [] };
  t.box.all = async (key) => structuredClone(data[key]);
  t.box.getMeta = async (_key, fallback) => fallback;
  await t.box.loadLocal();
  const events = t.run('state.events');
  data.notes.push({ id: 'n', title: 'Note' });
  await t.box.loadLocal();
  assert.equal(t.run('state.events'), events);
  data.events[0].title = 'after';
  await t.box.loadLocal();
  assert.notEqual(t.run('state.events'), events);
  assert.equal(t.run("eventsOn('2026-12-24')[0].title"), 'after');
});
test('manual update refreshes displayed version and both actions become usable again', async () => {
  const t = appHarness();
  Object.assign(t.box.window.APP_CONFIG, { VERSION: 'V3_9_1', BUILD: 401 });
  t.box.AbortSignal = AbortSignal;
  t.box.fetch = async () => Response.json({ version: 'V3_9_1', build: 401 });
  await t.box.checkUpdate(true);
  assert.equal(t.get('#latestVersion').textContent, 'V3_9_1');
  assert.equal(t.get('#checkUpdateBtn').disabled, false);
  assert.equal(t.get('#forceUpdateBtn').disabled, false);
  t.get('#jumpDialog').open = true;
  assert.ok(t.run('updateBusy()'));
});

test('quick duration crosses midnight, follows a changed start and stops on manual end input', () => {
  const t = appHarness();
  t.run(
    "setDateTime('fStart','2026-12-24T15:30:00Z');setDateTime('fEnd','2026-12-24T16:30:00Z');bindEventTime(true)"
  );
  const quick = t.get('quick');
  quick.dataset.minutes = '90';
  t.get('#duration').onclick({ target: quick });
  assert.equal(t.run("readDateTime('fEnd')"), '2026-12-24T17:00:00.000Z');
  assert.equal(t.get('#fEndDate').value, '2026-12-25');
  t.get('#fStartHour').value = 10;
  t.get('#fStartHour').handlers.change();
  assert.equal(t.run("readDateTime('fEnd')"), '2026-12-24T04:00:00.000Z');
  t.get('#fEndHour').value = 20;
  t.get('#fEndHour').handlers.change();
  t.get('#fStartHour').value = 11;
  t.get('#fStartHour').handlers.change();
  assert.equal(t.get('#fEndHour').value, 20);
  const checkbox = t.get('#fAllDay');
  checkbox.checked = true;
  checkbox.onchange();
  assert.equal(t.get('#duration').hidden, true);
  assert.equal(t.get('#fStartHour').disabled, true);
});
test('fit uses a single grid measurement, hides partial chips, and handles compact, tablet and desktop sizes', () => {
  const t = appHarness(),
    grid = t.get('#monthGrid');
  const chips = Array.from({ length: 6 }, () => ({})),
    holiday = {},
    badge = {},
    cell = t.get('cell');
  cell.dataset.total = 8;
  cell.querySelector = (s) => (s === '.holiday-chip' ? holiday : badge);
  cell.querySelectorAll = () => chips;
  grid.dataset.weeks = '6';
  grid.children = [cell];
  for (const [w, h, count, more] of [
    [345, 300, 0, null],
    [446, 780, 0, null],
    [640, 420, 0, 8],
    [1010, 660, 2, 6],
    [842, 1070, 5, 3]
  ]) {
    grid.clientHeight = h;
    grid.clientWidth = w;
    t.box.fitCells();
    assert.equal(chips.filter((c) => !c.hidden).length, count);
    if (more == null) {
      assert.ok(badge.hidden);
      assert.ok(holiday.hidden);
    } else {
      assert.ok(!holiday.hidden);
      assert.equal(badge.textContent, '+' + more);
    }
  }
});
test('keyboard actions ignore typing, IME composition, busy dialogs and modifier shortcuts', () => {
  const t = appHarness();
  t.run("selectDate('2026-12-31')");
  t.document.querySelector = (s) => (s === 'dialog[open]' ? null : t.get(s));
  const arrow = { key: 'ArrowRight', preventDefault() {}, target: { closest: () => null } };
  for (const change of [{ isComposing: true }, { ctrlKey: true }, { target: { closest: () => true } }])
    t.box.handleKeys({ ...arrow, ...change });
  assert.equal(t.run('state.selected'), '2026-12-31');
  t.get('#editorDialog').open = true;
  t.box.handleKeys(arrow);
  assert.equal(t.run('state.selected'), '2026-12-31');
  t.get('#editorDialog').open = false;
  t.box.handleKeys(arrow);
  assert.equal(t.run('state.selected'), '2027-01-01');
});
test('updated shell references unique controls, local symbols and standalone assets', () => {
  const html = read('index.html'),
    css = read('style.css'),
    app = read('app.js');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const m of html.matchAll(/(?:href="#|for=")([^"]+)"/g)) assert.ok(ids.includes(m[1]), m[1]);
  for (const m of app.matchAll(/\$\('#(\w+)'\)/g)) {
    assert.ok(
      ids.includes(m[1]) ||
        app.includes('id="' + m[1] + '"') ||
        /^f(Start|End|ReminderAt)(Hour|Minute|Date)$/.test(m[1]),
      m[1]
    );
  }
  assert.match(css,/\.calendar-grid-shell\[data-weeks=["']4["']\]/);
  assert.equal(css.split('{').length, css.split('}').length);
  assert.match(css, /\.search-keyboard/);
  assert.match(css, /prefers-reduced-motion/);
});

test('quick actions remain outside the open button, reflect completion and respect viewer role', () => {
  const t = appHarness(),
    e = { id: 'e1', title: '<會議>', start_at: '2026-12-28T00:30:00Z', completed: true };
  const html = t.box.eventRow(e);
  assert.match(html, /event-done/);
  assert.match(html, /取消完成/);
  assert.match(html, /data-event-action="delete"/);
  assert.doesNotMatch(html, /<會議>/);
  assert.ok(html.indexOf('</button>') < html.indexOf('data-event-action'));
  t.run("state.workspace={role:'viewer'}");
  assert.doesNotMatch(t.box.eventRow(e), /data-event-action/);
});
test('delete queues a tombstone immediately; undo only matches this exact pending deletion', async () => {
  const item = { id: 'e', title: 'A', revision: 2, updated_at: 'v1' },
    scope = 'a:x',
    until = Date.now() + 10000;
  const t = dbHarness([item]);
  const removed = await t.box.stage('events', { ...item, deleted_at: 'deleted' }, 'delete', {
    scope,
    base: editorBase(item),
    deferUntil: until,
    undoToken: 'key'
  });
  assert.ok(removed.deleted_at);
  assert.equal(t.queue.get('events:e').deferUntil, until);
  await assert.rejects(t.box.stage('events', item, 'put', { scope, undoToken: 'other' }), /EDITOR_CONFLICT/);
  await assert.rejects(
    t.box.stage('events', item, 'put', { scope: 'b:x', undoToken: 'key' }),
    /ACCOUNT_CHANGED/
  );
  await t.box.stage('events', item, 'put', { scope, undoToken: 'key' });
  assert.equal(t.queue.get('events:e').action, 'put');
  assert.equal(t.records.get('e').deleted_at, undefined);
  await assert.rejects(t.box.stage('events', item, 'put', { scope, undoToken: 'key' }), /EDITOR_CONFLICT/);
});
test('desktop completion toggles, guards repeat series and retains metadata', async () => {
  const t = appHarness();
  const item = {
    id: '1',
    title: '會議',
    start_at: '2026-12-28T01:00:00Z',
    attachment_meta: [{ id: 'a' }],
    revision: 3
  };
  t.box.sample = item;
  t.run('state.events=[sample]');
  const writes = [];
  t.box.saveRemote = async (kind, item, guard) => {
    writes.push({ kind, item, guard });
    return item;
  };
  t.box.loadLocal = async () => {};
  t.box.updateQueueStatus = async () => {};
  t.box.renderAll = () => {};
  await t.box.quickEventAction(item, 'toggle');
  assert.equal(writes[0].item.completed, true);
  assert.equal(writes[0].guard.base, editorBase(item));
  assert.deepEqual(writes[0].item.attachment_meta, item.attachment_meta);
  await t.box.quickEventAction(writes[0].item, 'toggle');
  assert.equal(writes[1].item.completed, false);
  t.box.confirm = () => false;
  await t.box.quickEventAction({ ...item, repeat_rule: 'daily' }, 'delete');
  t.run("state.workspace={role:'viewer'}");
  await t.box.quickEventAction(item, 'toggle');
  assert.equal(writes.length, 2);
});

test('a sync during undo window skips only deferred deletes, then delivers on expiry', async () => {
  let now = 1000;
  const posted = [];
  const queue = [
    {
      qid: 'events:one',
      scope: 'a',
      queued_at: '1',
      kind: 'events',
      action: 'delete',
      undoToken: 'k',
      deferUntil: 11000,
      item: { id: 'one' }
    },
    { qid: 'events:two', scope: 'a', queued_at: '2', kind: 'events', action: 'delete', item: { id: 'two' } }
  ];
  const box = vm.createContext({
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    navigator: { onLine: true },
    accessToken: 'mock',
    getScope: () => 'a',
    listQueue: async () => [...queue],
    api: async (path, opts) => {
      posted.push([path, opts.method]);
      return { ok: true, item: {} };
    },
    acknowledge: async (op) => queue.splice(queue.indexOf(op), 1)
  });
  vm.runInContext(read('api.js').slice(read('api.js').indexOf('async function flush(){')), box);
  await box.flush();
  assert.deepEqual(posted, [['/api/events/two', 'DELETE']]);
  now = 10999;
  await box.flush();
  assert.equal(posted.length, 1);
  now = 11001;
  await box.flush();
  assert.deepEqual(posted[1], ['/api/events/one', 'DELETE']);
  assert.equal(queue.length, 0);
});
test('two direct deletes each undo in reverse order and block reloading until resolved', async () => {
  const t = appHarness(),
    a = { id: 'a', title: 'A' },
    b = { id: 'b', title: 'B' },
    restored = [];
  t.box.loadLocal = async () => {};
  t.box.renderAll = () => {};
  t.box.updateQueueStatus = async () => {};
  t.box.deleteRemote = async (_kind, item, guard) => {
    assert.ok(guard.undoToken);
    assert.equal(guard.base, editorBase(item));
  };
  t.box.saveRemote = async (_kind, item, guard) => {
    assert.ok(guard.undoToken);
    restored.push(item.id);
  };
  await t.box.quickEventAction(a, 'delete');
  await t.box.quickEventAction(b, 'delete');
  assert.equal(t.run('undoStack.length'), 2);
  assert.equal(t.run('updateBusy()'), true);
  for (let i = 0; i < 2; i++) {
    const entry = t.run('undoStack.at(-1)');
    await t.box.quickEventAction(entry.item, 'undo', entry);
  }
  assert.deepEqual(restored, ['b', 'a']);
  assert.equal(t.run('updateBusy()'), false);
  assert.ok(t.get('#undoBar').hidden);
});
test('wallpaper button previews a full month regardless of week and active search, and uses the chosen size', () => {
  const t = appHarness(),
    calls = [];
  t.document.documentElement = { dataset: { theme: 'light' } };
  t.box.drawWallpaper = (_canvas, data) => {
    calls.push(data);
    return { overflow: 0 };
  };
  t.get('#wallpaperSize').value = '1920x1200';
  t.run("state.mode='week';selectDate('2026-12-28');bindWallpaper()");
  t.get('#eventSearch').value = 'zzz';
  t.get('#wallpaperBtn').onclick();
  assert.ok(t.get('#wallpaperDialog').open);
  assert.equal(t.run('updateBusy()'), true);
  assert.equal(calls[0].month, '2026-12');
  assert.equal(calls[0].size, '1920x1200');
  assert.equal(calls[0].theme, 'light');
  t.get('#wallpaperSize').value = '1920x1080';
  t.get('#wallpaperSize').onchange();
  assert.equal(calls[1].size, '1920x1080');
});

function editorHarness() {
  const t = appHarness();
  Object.assign(t.box, {
    structuredClone,
    getMeta: async (key) => t.meta.get(key),
    setupViewport: () => {},
    renderSettings: () => {}
  });
  t.run("state.selected='2026-12-29'");
  t.document.querySelectorAll = (sel) => (sel.includes('#editorFields textarea') ? t.fields : []);
  t.fields.push(Object.assign(t.get('#fDescription'), { id: 'fDescription', type: 'textarea' }));
  return t;
}
test('event note is visible once between category and reminders; saved text and existing descriptions are preserved', async () => {
  const t = editorHarness();
  const old = {
    id: 'evt',
    title: '交接',
    start_at: '2026-12-29T01:00:00Z',
    end_at: '2026-12-29T02:00:00Z',
    description: '\n第一行\n</textarea><img src=x>'
  };
  await t.box.openEditor('events', old);
  const html = t.get('#editorFields').innerHTML;
  assert.ok(html.indexOf('id="fCategory"') < html.indexOf('for="fDescription">備註'));
  assert.ok(html.indexOf('id="fDescription"') < html.indexOf('<label>提醒</label>'));
  assert.equal(html.match(/id="fDescription"/g)?.length, 1);
  assert.doesNotMatch(html, /重複、地點與說明|<img src=x>|<details[^>]* open/);
  assert.equal(t.get('#fDescription').value, old.description);
  t.get('#fTitle').value = old.title;
  t.box.setDateTime('fStart', old.start_at);
  t.box.setDateTime('fEnd', old.end_at);
  t.get('#fDescription').value = '新備註\n第二行 📌';
  assert.equal(t.box.readEditor().description, '新備註\n第二行 📌');
  t.get('#fDescription').value = '';
  assert.equal(t.box.readEditor().description, '');
});
test('event draft overrides the saved note; standalone notes retain their own content field', async () => {
  const t = editorHarness();
  await t.box.openEditor('events');
  t.get('#fDescription').value = '未儲存\n第二行';
  t.run('state.editing.dirty=true');
  await t.box.persistDraft();
  t.run('state.editing=null');
  t.get('#fDescription').value = '';
  await t.box.openEditor('events');
  assert.equal(t.get('#fDescription').value, '未儲存\n第二行');
  const note = editorHarness();
  await note.box.openEditor('notes');
  assert.match(note.get('#editorFields').innerHTML, /id="fContent"/);
  assert.doesNotMatch(note.get('#editorFields').innerHTML, /event-datetime|fDescription/);
});
test('start and end have separate compact desktop rows with accessible controls and no format badges', async () => {
  const t = editorHarness();
  await t.box.openEditor('events');
  const html = t.get('#editorFields').innerHTML;
  assert.doesNotMatch(html, /24 小時制/);
  assert.equal(html.match(/class="dt24-block event-datetime"/g)?.length, 2);
  for (const p of ['fStart', 'fEnd']) {
    for (const field of ['Date', 'Hour', 'Minute']) assert.ok(html.includes('id="' + p + field + '"'));
    for (const [part, count] of [
      ['Hour', 24],
      ['Minute', 60]
    ]) {
      const select = html.split('id="' + p + part + '"')[1].split('</select>')[0];
      assert.match(select, /aria-label=/);
      assert.equal(select.match(/<option /g).length, count);
    }
  }
  const css = read('style.css').replace(/\s/g, '');
  assert.match(
    css,
    /@media\(min-width:761px\)and\(min-height:521px\)\{\.event-datetime\{[^}]*grid-template-columns:/
  );
});

test('float staging uses the calendar queue once, rejects wrong workspace and viewer edits', async () => {
  const t = appHarness(),
    db = dbHarness([]);
  t.run("loadedScope='a:x'");
  t.box.saveRemote = (kind, item, guard) => db.box.stage(kind, item, 'put', guard);
  const event = {
    id: 'capture',
    title: '待排程｜會議',
    description: '會議\n地點 A',
    start_at: '2026-12-31T07:00:00Z',
    reminder_minutes: [0]
  };
  await t.box.commitFloat(event, 'a:x');
  assert.equal(db.records.get('capture').description, event.description);
  assert.equal(db.queue.size, 1);
  assert.equal([...db.queue.values()][0].kind, 'events');
  await assert.rejects(t.box.commitFloat({ ...event, id: 'other' }, 'b:y'), /ACCOUNT_CHANGED/);
  t.run("state.workspace={role:'viewer'}");
  await assert.rejects(t.box.commitFloat({ ...event, id: 'other' }, 'a:x'));
  assert.equal(db.queue.size, 1);
});

test('editing a no-time capture retains the ID, allows scheduling, and does not opt into notifications', async () => {
  const t = editorHarness(),
    event = {
      id: 'original',
      title: '待排程｜交接',
      description: '交接細節',
      all_day: true,
      reminder_minutes: [],
      ...allDayRange('2026-12-31', '2026-12-31', 'Asia/Taipei')
    };
  await t.box.openEditor('events', event);
  assert.match(t.get('#editorFields').innerHTML, /不指定時間/);
  assert.match(t.box.eventRow(event), /未指定/);
  t.get('#fTitle').value = event.title;
  t.box.setDateTime('fStart', event.start_at);
  t.get('#fEndDate').value = '2026-12-31';
  const flag = t.get('#fAllDay');
  flag.checked = true;
  flag.onchange();
  assert.equal(t.box.readEditor().title, event.title);
  flag.checked = false;
  flag.onchange();
  t.get('#fStartHour').value = 14;
  t.get('#fStartHour').handlers.change();
  const result = t.box.readEditor();
  assert.equal(result.id, event.id);
  assert.equal(result.title, '交接');
  assert.equal(result.start_at, '2026-12-31T06:00:00.000Z');
  assert.equal(result.end_at, '2026-12-31T07:00:00.000Z');
  assert.equal(result.reminder_minutes.length, 0);
  assert.equal(result.description, event.description);
});

test('quick capture shows a readable title once and keeps the original details for editing', () => {
  const t = appHarness();
  const task = {
    id: 't',
    title: '待排程｜明天 <交接> 計畫',
    description: '明天 <交接>\n計畫',
    start_at: '2026-12-31T09:15:00Z'
  };
  const html = t.box.eventRow(task);
  assert.doesNotMatch(html, /待排程｜|<交接>/);
  assert.equal(html.replace(/<[^>]+>/g, '').split('&lt;交接&gt;').length, 2);
  assert.ok(html.includes('待排程'));
  assert.equal(task.description, '明天 <交接>\n計畫');
  task.description = '額外詳細資料';
  assert.match(t.box.eventRow(task), /額外詳細資料/);
});
