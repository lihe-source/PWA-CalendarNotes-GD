import { dateKeyInZone, fromZoned } from './recurrence.js';
import { allDayRange, orderDay } from './planner-ui.js';

// The prefix travels with existing event records, including older clients and backups.
const DEFAULT_WIDTH = 430,
  DEFAULT_HEIGHT = 646;
const PENDING = '待排程｜';
export const waiting = (e) => !!e.title?.startsWith(PENDING);
export const displayTitle = (e) => (waiting(e) ? e.title.slice(PENDING.length) || e.title : e.title);
const summarize = (text) => Array.from(text.trim().replace(/\s+/gu, ' ')).slice(0, 120).join('');

// 輸入與排程後都不重複列出同一段文字；不改寫原始備註。
export function previewBody(item) {
  const body = String(item.description || '');
  if (!body) return '';
  const sample = body.trimStart().slice(0, 320);
  if (summarize(sample) === displayTitle(item)) return '';
  return Array.from(body.slice(0, 201)).slice(0, 100).join('');
}
export const unscheduled = (e) => waiting(e) && !!e.all_day && !e.reminder_minutes?.length;
const validClock = (value) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const validMode = (value) => ['10', '30', '60', 'custom', 'none'].includes(value);
export function taskDate(day) {
  const dow = ['Sun.', 'Mon.', 'Tue.', 'Wed.', 'Thur.', 'Fri.', 'Sat.'][
    new Date(day + 'T12:00:00Z').getUTCDay()
  ];
  return day.replaceAll('-', '/') + ' (' + dow + ') 代辦事項';
}
export function taskTime(choice, zone, now) {
  if (['10', '30', '60'].includes(choice))
    return new Date((Math.floor(now.getTime() / 60000) + Number(choice)) * 60000);
  if (!validClock(choice)) throw new Error('請選擇提醒時間。');
  const [year, month, day] = dateKeyInZone(now, zone).split('-').map(Number);
  const [hour, minute] = choice.split(':').map(Number);
  const target = fromZoned({ year, month, day, hour, minute }, zone);
  if (!target || target <= now) throw new Error('此時間已過或無效。請選今天稍後的時間，或改用「不指定」。');
  return target;
}
export function createTask(raw, choice, zone, now = new Date(), id = crypto.randomUUID()) {
  if (!raw.trim()) throw new Error('請先輸入代辦事項。');
  if (raw.length > 30000) throw new Error('超過 30,000 字元，請分成多筆儲存。');
  const untimed = choice === 'none',
    stamp = now.toISOString();
  let range;
  if (untimed) {
    const day = dateKeyInZone(now, zone);
    range = allDayRange(day, day, zone);
  } else {
    const start = taskTime(choice, zone, now);
    range = { start_at: start.toISOString(), end_at: new Date(+start + 1800000).toISOString() };
  }
  const summary = summarize(raw);
  return {
    id,
    title: PENDING + summary,
    description: raw,
    category: '',
    location: '',
    completed: false,
    ...range,
    reminder_minutes: untimed ? [] : [0],
    repeat_rule: '',
    all_day: untimed,
    attachment_meta: [],
    created_at: stamp,
    updated_at: stamp,
    deleted_at: null,
    revision: 0
  };
}
export function scheduledTitle(before, after) {
  if (!waiting(before) || !waiting(after) || (unscheduled(before) && after.all_day)) return after.title;
  const changed =
    !!before.all_day !== !!after.all_day ||
    ['start_at', 'end_at'].some((k) => Date.parse(before[k]) !== Date.parse(after[k]));
  return changed ? after.title.slice(PENDING.length).trim() || after.title : after.title;
}
export function todayRows(all, dayItems, day, zone) {
  const ids = new Set(dayItems.map((e) => e.id));
  // A late capture may have a provisional reminder after midnight.
  const late = all.filter(
    (e) =>
      !ids.has(e.id) &&
      waiting(e) &&
      Number.isFinite(Date.parse(e.created_at)) &&
      dateKeyInZone(e.created_at, zone) === day
  );
  const rows = [...late, ...orderDay(dayItems, day, zone)];
  const rank = (e) => (e.completed ? 2 : waiting(e) ? 0 : 1);
  return rows.sort(
    (a, b) => rank(a) - rank(b) || (rank(a) === 0 ? Date.parse(b.created_at) - Date.parse(a.created_at) : 0)
  );
}
export const submitKey = (e) =>
  e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !e.repeat;

// Keep listeners and the persistence pipeline in the owning calendar tab.
export function bindFloat({
  root = document,
  host = window,
  now = () => new Date(),
  context,
  commit,
  refresh,
  edit,
  subscription,
  onIdle,
  onDock,
  explain
}) {
  const el = (id) => root.querySelector('#float' + id);
  const panel = el('Panel'),
    toggle = el('Btn'),
    input = el('Input'),
    list = el('Rows'),
    save = el('Save');
  const heading = el('Date'),
    count = el('Count'),
    miniCount = el('MiniCount'),
    fold = el('Fold');
  const pop = el('Pop'),
    filter = el('Filter'),
    schedule = el('Schedule');
  const home = panel.parentNode || root.body;
  const preferenceKey = new URL('./', root.baseURI).href + ':window-mode';
  let onlyOpen = false,
    windowRequest = 0;
  let mini = false,
    fullSize = null,
    reopenFull = false;
  const delay = el('Delay'),
    clock = el('Clock'),
    status = el('Status');
  let pip = null,
    busy = false,
    opening = false,
    scope = null,
    day = '',
    lastEvents = null,
    zone = '',
    lastId = '',
    notice = '',
    noticeId = '';
  function message(text, error = false) {
    if (status.textContent !== text) status.textContent = text;
    status.dataset.error = String(error);
    if (error) schedule.hidden = true;
  }
  function resetNotice() {
    notice = '';
    noticeId = '';
    schedule.hidden = true;
    status.dataset.error = 'false';
  }
  const storageKey = () => new URL('./', root.baseURI).href + ':floating:' + scope;
  let lastClock = '';
  function preferences() {
    try {
      return JSON.parse(host.localStorage.getItem(storageKey() + ':reminder')) || {};
    } catch {
      return {};
    }
  }
  function remember(mode, value) {
    if (mode === 'custom') lastClock = value;
    else {
      const stored = preferences().clock;
      if (validClock(stored)) lastClock = stored;
    }
    try {
      host.localStorage.setItem(storageKey() + ':reminder', JSON.stringify({ mode, clock: lastClock }));
    } catch {}
    clock.value = lastClock;
    clock.hidden = mode !== 'custom';
  }
  function draft() {
    if (scope === null) return;
    try {
      if (input.value)
        host.sessionStorage.setItem(storageKey(), JSON.stringify([input.value, delay.value, clock.value]));
      else host.sessionStorage.removeItem(storageKey());
    } catch {}
  }
  function restore(next) {
    if (scope === next && (input.value || busy)) return;
    if (scope !== next) onlyOpen = false;
    scope = next;
    lastEvents = null;
    lastId = '';
    resetNotice();
    input.value = '';
    delay.value = '30';
    clock.value = '';
    const prefs = preferences();
    lastClock = validClock(prefs.clock) ? prefs.clock : '';
    clock.value = lastClock;
    if (validMode(prefs.mode)) delay.value = prefs.mode;
    try {
      const saved = JSON.parse(host.sessionStorage.getItem(storageKey()));
      if (Array.isArray(saved) && typeof saved[0] === 'string' && validMode(saved[1])) {
        input.value = saved[0];
        delay.value = saved[1];
        if (validClock(saved[2])) clock.value = saved[2];
        else if (delay.value === 'custom' && saved[2] === '') clock.value = '';
      }
    } catch {}
    clock.hidden = delay.value !== 'custom';
  }
  // 顯示方式與資料獨立。移動同一個 DOM 節點，保留尚未送出的輸入和提醒。
  function setMini(value) {
    mini = value;
    panel.dataset.mini = String(mini);
    fold.title = mini ? '展開代辦小窗' : '縮小代辦小窗';
    fold.setAttribute('aria-label', fold.title);
    fold.setAttribute('aria-expanded', String(!mini));
  }
  fold.onclick = () => {
    if (panel.hidden) return;
    if (!mini) draft();
    setMini(!mini);
    panel.scrollTop = 0;
    if (pip && !pip.closed) {
      // Resize directly in the click handler, accounting for the browser frame.
      const w = pip.outerWidth || DEFAULT_WIDTH,
        h = pip.outerHeight || DEFAULT_HEIGHT;
      if (mini) fullSize = [w, h];
      const frameW = Math.max(0, w - (pip.innerWidth || w)),
        frameH = Math.max(0, h - (pip.innerHeight || h));
      const size = mini ? [Math.min(w, 340 + frameW), Math.min(h, 64 + frameH)] : fullSize;
      try {
        pip.resizeTo(...size);
      } catch {
        /* The in-window compact bar still works. */
      }
    }
    if (!mini && !input.readOnly) input.focus({ preventScroll: true });
  };
  function makeRoom() {
    // 中小型桌面採共用右欄；獨立視窗及三欄桌面不必收合。
    if (panel.hidden || pip || mini || host.matchMedia?.('(min-width: 1560px)').matches) return;
    draft();
    setMini(true);
  }
  function dock() {
    const child = pip;
    pip = null;
    if (panel.ownerDocument !== root) home.append(panel);
    if (child && !child.closed) child.close();
  }
  function close() {
    windowRequest++;
    draft();
    if (pip) reopenFull = mini;
    setMini(false);
    panel.hidden = true;
    toggle.setAttribute('aria-pressed', 'false');
    dock();
    onIdle();
  }
  function syncStyle() {
    if (!pip) return;
    const data = root.documentElement.dataset;
    Object.assign(pip.document.documentElement.dataset, { theme: data.theme, uiStyle: data.uiStyle });
  }
  function renderStatus(ctx) {
    input.readOnly = busy || !ctx.writable;
    save.disabled = delay.disabled = clock.disabled = input.readOnly;
    save.setAttribute('aria-busy', String(busy));
    if (
      noticeId &&
      !busy &&
      (day !== ctx.day || !ctx.events.some((e) => e.id === noticeId && waiting(e) && !e.completed))
    ) {
      resetNotice();
    }
    schedule.hidden = !noticeId || status.dataset.error === 'true' || !ctx.writable || busy;
    if (!ctx.writable) {
      message(ctx.blocked);
      return;
    }
    if (status.dataset.error === 'true') return;
    const tip = delay.value === 'none' ? '今天不提醒，稍後可補時間。' : ctx.hint || '儲存後可點項目調整排程。';
    message(busy ? '儲存中…' : notice || tip);
  }

  function taskRow(doc, item, format) {
    const button = doc.createElement('button');
    const label = doc.createElement('span');
    const time = doc.createElement('small');
    button.type = 'button';
    button.dataset.id = item.id;
    button.title = displayTitle(item) + ' · 點選編輯排程';
    button.className = item.completed ? 'done' : waiting(item) ? 'pending' : '';
    label.textContent = displayTitle(item);
    const date = dateKeyInZone(item.start_at, zone);
    const stamp = item.all_day
      ? '全天'
      : !item.repeat_rule && date < day
        ? '跨日'
        : (!item.repeat_rule && date > day ? '明天 ' : '') + format(item.start_at);
    const prefix = item.completed ? '✓ ' : waiting(item) ? '待排 ' : '';
    time.textContent = unscheduled(item) ? (item.completed ? '✓ ' : '') + '未指定' : prefix + stamp;
    button.append(label, time);
    return button;
  }

  function renderList(ctx) {
    if (day === ctx.day && lastEvents === ctx.events && zone === ctx.zone) return;
    day = ctx.day;
    lastEvents = ctx.events;
    zone = ctx.zone;
    heading.textContent = taskDate(day);
    const items = todayRows(ctx.events, ctx.items(), day, zone);
    const active = items.filter((e) => !e.completed);
    count.textContent = '未完成 ' + active.length + ' / ' + items.length;
    miniCount.textContent = active.length + ' 筆未完成';
    filter.setAttribute('aria-pressed', String(onlyOpen));
    const visible = onlyOpen ? active : items;
    const doc = panel.ownerDocument,
      fragment = doc.createDocumentFragment();
    if (!visible.length) {
      const p = doc.createElement('p');
      p.textContent = items.length ? '今天的事項都完成了' : '今天還沒有紀錄';
      fragment.append(p);
    }
    for (const item of visible) fragment.append(taskRow(doc, item, ctx.format));
    const focusedId = doc.activeElement?.dataset?.id;
    list.replaceChildren(fragment);
    if (lastId !== visible[0]?.id) {
      lastId = visible[0]?.id;
      list.scrollTop = 0;
    }
    if (focusedId)
      Array.from(list.children)
        .find((b) => b.dataset.id === focusedId)
        ?.focus({ preventScroll: true });
  }

  function render() {
    if (panel.hidden) return;
    const ctx = context();
    if (ctx.scope !== scope) {
      close();
      restore(ctx.scope);
      list.replaceChildren();
      return;
    }
    syncStyle();
    renderStatus(ctx);
    renderList(ctx);
  }

  function saveMode(mode) {
    try {
      host.localStorage.setItem(preferenceKey, mode);
    } catch {}
  }
  function preferPop() {
    try {
      return host.localStorage.getItem(preferenceKey) === 'pop';
    } catch {
      return false;
    }
  }
  function windowControls() {
    pop.hidden = !host.documentPictureInPicture?.requestWindow;
    pop.title = pip ? '停駐回行事曆右側' : '開啟獨立置頂視窗';
    pop.setAttribute('aria-label', pop.title);
  }
  function focusComposer() {
    if (panel.hidden || mini) return;
    if (pip) pip.focus?.();
    (input.readOnly ? list : input).focus({ preventScroll: true });
  }
  function copyPanelStyles(doc) {
    // PiP 初始為空白文件。優先沿用主頁已解析的同版本 CSS，避免閃爍或離線缺樣式。
    for (const filename of ['style.css', 'floating.css']) {
      const href = new URL(filename, root.baseURI).href;
      const source = Array.from(root.styleSheets || []).find((sheet) => sheet.href === href);
      if (source) {
        try {
          const style = doc.createElement('style');
          style.textContent = Array.from(source.cssRules, (rule) => rule.cssText).join('\n');
          doc.head.append(style);
          if (style.sheet) continue;
        } catch {
          /* 無法讀取 CSSOM 時，交由正常的同源樣式載入流程。 */
        }
      }
      const link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      doc.head.append(link);
    }
  }

  async function detach() {
    if (opening || pip || panel.hidden || !host.documentPictureInPicture?.requestWindow) return;
    const token = ++windowRequest;
    opening = true;
    pop.disabled = true;
    try {
      const child = await host.documentPictureInPicture.requestWindow({
        width: DEFAULT_WIDTH,
        height: Math.min(DEFAULT_HEIGHT, Math.max(420, (host.screen?.availHeight || 800) - 100)),
        preferInitialWindowPlacement: reopenFull
      });
      if (token !== windowRequest || scope !== context().scope || panel.hidden || mini) {
        child.close();
        return;
      }
      pip = child;
      const doc = child.document;
      doc.documentElement.lang = 'zh-Hant';
      doc.title = '代辦事項';
      doc.body.className = 'float-window';
      copyPanelStyles(doc);
      child.addEventListener(
        'pagehide',
        () => {
          if (child === pip) close();
        },
        { once: true }
      );
      doc.body.append(panel);
      syncStyle();
      saveMode('pop');
      reopenFull = false;
    } catch {
      if (token !== windowRequest) return;
      dock();
      saveMode('dock');
      message('無法開啟獨立視窗，已保留在右側。', true);
    } finally {
      opening = false;
      pop.disabled = false;
      windowControls();
      focusComposer();
      onIdle();
    }
  }
  async function open() {
    if (!panel.hidden || opening) return;
    restore(context().scope);
    panel.hidden = false;
    toggle.setAttribute('aria-pressed', 'true');
    lastEvents = null;
    resetNotice();
    windowControls();
    render();
    if (!pop.hidden && preferPop()) await detach();
    else focusComposer();
  }
  async function capture() {
    if (panel.hidden) return open();
    if (mini) fold.onclick();
    else focusComposer();
  }
  async function submit() {
    if (busy || mini || panel.hidden) return;
    const ctx = context();
    if (scope !== ctx.scope || !ctx.writable) {
      render();
      return;
    }
    let item;
    const mode = delay.value,
      value = clock.value;
    try {
      item = createTask(input.value, mode === 'custom' ? value : mode, ctx.zone, now());
    } catch (e) {
      message(e.message, true);
      return;
    }
    busy = true;
    render();
    try {
      await commit(item, ctx.scope);
      if (scope === ctx.scope && context().scope === ctx.scope) {
        input.value = '';
        draft();
        remember(mode, value);
        const when =
          (dateKeyInZone(item.start_at, ctx.zone) !== ctx.day ? '明天 ' : '') + ctx.format(item.start_at);
        noticeId = item.id;
        notice = mode === 'none' ? '已存入今天，不提醒。' : '已儲存，暫定 ' + when + ' 提醒。' + ctx.hint;
        message(notice);
        if (mode !== 'none')
          subscription()
            .then((info) => {
              if (
                scope === ctx.scope &&
                noticeId === item.id &&
                notice &&
                (!info.subscription || info.permission !== 'granted') &&
                !ctx.hint
              ) {
                notice += '請到設定啟用通知。';
                if (!busy && status.dataset.error !== 'true') message(notice);
              }
            })
            .catch(() => {});
      }
      try {
        await refresh(ctx.scope);
      } catch {
        if (scope === ctx.scope) {
          resetNotice();
          message('已存入本機，清單更新失敗，請重新同步。', true);
        }
      }
    } catch (error) {
      if (scope === ctx.scope) message('未儲存：' + explain(error), true);
    } finally {
      busy = false;
      render();
      if (
        !panel.hidden &&
        !mini &&
        !input.readOnly &&
        [undefined, input, save, panel.ownerDocument.body].includes(panel.ownerDocument.activeElement)
      )
        input.focus();
      onIdle();
    }
  }
  function editById(id) {
    const ctx = context();
    if (!id || busy || scope !== ctx.scope) return;
    const item = ctx.events.find((e) => e.id === id);
    if (!item) {
      lastEvents = null;
      render();
      return;
    }
    if (ctx.dialog) {
      message('請先完成主視窗中的操作。', true);
      host.focus();
      return;
    }
    status.dataset.error = 'false';
    host.focus();
    edit(item);
  }
  list.onclick = (event) => editById(event.target.closest('button[data-id]')?.dataset.id);
  schedule.onclick = () => editById(noticeId);
  filter.onclick = () => {
    onlyOpen = !onlyOpen;
    lastEvents = null;
    list.scrollTop = 0;
    render();
  };
  pop.onclick = () => {
    if (!pip) return detach();
    if (context().dialog) {
      message('請先完成主視窗中的操作。', true);
      host.focus();
      return;
    }
    dock();
    onDock?.();
    saveMode('dock');
    windowControls();
    host.focus();
    focusComposer();
  };
  toggle.onclick = () => (panel.hidden ? open() : close());
  el('Close').onclick = () => {
    close();
    toggle.focus({ preventScroll: true });
  };
  save.onclick = submit;
  function changed() {
    draft();
    resetNotice();
    render();
  }
  delay.onchange = () => {
    clock.hidden = delay.value !== 'custom';
    if (!clock.hidden) {
      if (!clock.value) clock.value = lastClock;
      clock.focus();
    }
    changed();
  };
  clock.oninput = changed;
  input.oninput = () => {
    // 一般鍵入只更新隔離草稿，不逐字查詢行事曆或重建清單。
    if (noticeId || status.dataset.error === 'true') changed();
    else draft();
  };
  input.onkeydown = (e) => {
    if (submitKey(e)) {
      e.preventDefault();
      return submit();
    }
    if (e.key === 'Enter' && e.repeat && !e.isComposing && !e.shiftKey) e.preventDefault();
  };
  panel.onkeydown = (e) => {
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      close();
      toggle.focus();
    }
  };
  return {
    render,
    close,
    syncStyle,
    makeRoom,
    capture,
    get visible() {
      return !panel.hidden;
    },
    get busy() {
      return busy || opening || (!panel.hidden && !!input.value);
    }
  };
}
