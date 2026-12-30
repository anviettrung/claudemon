// Trang Nhật ký (#worklog, #worklog/<yyyy-mm-dd>): lưới hoạt động cả năm như GitHub và việc đã làm từng ngày,
// chia hai nhóm Cá nhân / Công ty. Số liệu lấy từ agent mọi máy (/api/worklog/stats), nội dung ngày nằm trong library
// (worklog), trợ lý tóm tắt mỗi sáng (src/worklog.ts); người dùng sửa, thêm tay ngay trên trang.
import type { Library, LibraryWorklog, WorkDayStats, WorkGroup, WorklogItem, WorklogStatsResponse } from '../src/protocol.ts';
import { sideToggleButton } from './sidetoggle.ts';
import type { MenuItem } from './menu.ts';

type Filter = 'all' | WorkGroup;
type DayStats = Partial<Record<WorkGroup, WorkDayStats>>;

export interface WorklogCtx {
  agents(): { machine: string; get<T>(path: string): Promise<T>; post<T = any>(path: string, body: unknown): Promise<T> }[];
  post<T = any>(path: string, body: unknown): Promise<T>;
  library(): Library;
  el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K];
  button(text: string, cls: string, onClick: () => void): HTMLButtonElement;
  showMenu(anchor: HTMLElement, items: MenuItem[] | (() => MenuItem[]), heading?: string): void;
  askText(label: string, value?: string): Promise<string | null>;
  showMain(hash: string): void;
  back(): void;
  toast(title: string, body: string): void;
  openSession(machine: string, id: string): void;
  selfMachine(): string;
}

const GROUPS: WorkGroup[] = ['personal', 'work'];
const LABEL: Record<WorkGroup, string> = { personal: 'Cá nhân', work: 'Công ty' };
const FILTER_LABEL: Record<Filter, string> = { all: 'Tất cả', personal: 'Cá nhân', work: 'Công ty' };
const WEEKDAY = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];
const DAY = 86_400_000;
// Mỗi dòng người dùng tự ghi tính như bấy nhiêu câu khi tô màu lưới (ngày chỉ ghi tay vẫn hiện).
const ITEM_WEIGHT = 3;

let ctx: WorklogCtx;
let page: HTMLElement;
let view: { range: 'last' | number; filter: Filter; day: string } | null = null;
// Số liệu sống từ agent các máy, gộp theo ngày.
let live: { since: number; days: Record<string, DayStats>; scopes: Scope[]; missing: string[]; jobs: { machine: string; session: string; dates: string[] }[]; notes: string[] } | null = null;
let loading = false;
// Chữ đang gõ dở trong các ô Thêm việc, theo '<ngày>/<nhóm>': trang vẽ lại định kỳ không được làm mất.
const addText = new Map<string, string>();
let timer: ReturnType<typeof setInterval> | null = null;

interface Scope {
  key: string;
  name: string;
  group: WorkGroup;
  why: 'set' | 'git' | 'default';
  prompts: number;
}

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (t = Date.now()) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const dayStart = (date: string) => new Date(date + 'T00:00:00').getTime();
const addDays = (date: string, n: number) => localDate(dayStart(date) + n * DAY + 12 * 3_600_000);
const dmy = (date: string) => date.split('-').reverse().join('/');
const dayTitle = (date: string) => {
  const today = localDate();
  const d = new Date(date + 'T00:00:00');
  const rel = date === today ? 'Hôm nay, ' : date === addDays(today, -1) ? 'Hôm qua, ' : '';
  return `${rel}${rel ? WEEKDAY[d.getDay()].toLowerCase() : WEEKDAY[d.getDay()]} ${dmy(date)}`;
};
const hm = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const duration = (min: number) => {
  if (min < 60) return `${min} phút`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} giờ ${m}` : `${h} giờ`;
};

export function setupWorklog(c: WorklogCtx, el: HTMLElement) {
  ctx = c;
  page = el;
}

export const worklogOpen = () => !!view;

export function openWorklog(day?: string) {
  const valid = day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= localDate();
  view = { range: view?.range ?? 'last', filter: view?.filter ?? 'all', day: valid ? day : (view?.day ?? localDate()) };
  page.hidden = false;
  ctx.showMain(valid ? `#worklog/${day}` : '#worklog');
  render();
  void load();
  if (!timer) timer = setInterval(() => void load(), 5 * 60_000);
}

export function hideWorklog() {
  if (!view) return;
  view = null;
  page.hidden = true;
  page.replaceChildren();
  if (timer) clearInterval(timer);
  timer = null;
}

export function worklogLibraryChanged() {
  if (view) render(true);
}

// ---------- Dữ liệu ----------

function rangeDates(): { from: string; to: string } {
  const today = localDate();
  if (!view || view.range === 'last') {
    // 53 cột tuần, cột cuối chứa hôm nay; tuần bắt đầu thứ hai.
    const wd = (new Date(today + 'T00:00:00').getDay() + 6) % 7;
    return { from: addDays(today, -wd - 52 * 7), to: today };
  }
  const y = view.range;
  return { from: `${y}-01-01`, to: y === new Date().getFullYear() ? today : `${y}-12-31` };
}

async function load() {
  if (!view || loading) return;
  loading = true;
  const since = dayStart(rangeDates().from);
  const parts: WorklogStatsResponse[] = [];
  const missing: string[] = [];
  const agents = ctx.agents();
  await Promise.all(
    agents.map(async (a) => {
      try {
        parts.push(await a.get<WorklogStatsResponse>(`/api/worklog/stats?since=${since}`));
      } catch {
        missing.push(a.machine);
      }
    }),
  );
  loading = false;
  const days: Record<string, DayStats> = {};
  const scopes = new Map<string, Scope>();
  for (const p of parts) {
    for (const [date, s] of Object.entries(p.days)) {
      const day = (days[date] ??= {});
      for (const g of GROUPS) {
        const x = s[g];
        if (!x) continue;
        const cur = (day[g] ??= { prompts: 0, sessions: 0, minutes: 0 });
        cur.prompts += x.prompts;
        cur.sessions += x.sessions;
        cur.minutes += x.minutes;
      }
    }
    for (const s of p.scopes) {
      const cur = scopes.get(s.key);
      if (!cur) scopes.set(s.key, { ...s });
      else {
        cur.prompts += s.prompts;
        if (cur.why === 'default' && s.why !== 'default') Object.assign(cur, { group: s.group, why: s.why });
      }
    }
  }
  live = {
    since,
    days,
    scopes: [...scopes.values()].sort((a, b) => b.prompts - a.prompts),
    missing,
    jobs: parts.filter((p) => p.job).map((p) => ({ machine: p.machine, ...p.job! })),
    notes: parts.filter((p) => p.lastError).map((p) => `Máy ${p.machine}: ${p.lastError}`),
  };
  if (view) render(true);
}

// Số liệu một ngày: số sống từ các máy đang nối (đã theo nhóm hiện tại); ngày không còn trong lịch sử thói quen
// (quá 400 ngày, hoặc máy tắt) thì dùng số chụp lúc tóm tắt.
function statsOf(date: string): DayStats {
  return live?.days[date] ?? ctx.library().worklog?.[date]?.stats ?? {};
}

function dayLog(date: string): LibraryWorklog | undefined {
  const w = ctx.library().worklog?.[date];
  return w && !w.deleted ? w : undefined;
}

// Việc gắn sao lên đầu nhóm, còn lại giữ thứ tự ghi.
const starredFirst = (items: WorklogItem[]) => [...items.filter((i) => i.star), ...items.filter((i) => !i.star)];

const inFilter = (g: WorkGroup) => !view || view.filter === 'all' || view.filter === g;

function score(date: string): number {
  const s = statsOf(date);
  let n = 0;
  for (const g of GROUPS) if (inFilter(g)) n += s[g]?.prompts ?? 0;
  for (const i of dayLog(date)?.items ?? []) if (inFilter(i.group) && i.by === 'user') n += ITEM_WEIGHT;
  // Ngày cũ chỉ còn dòng Claude ghi (không còn số liệu): vẫn hiện mức thấp nhất.
  if (!n && dayLog(date)?.items.some((i) => inFilter(i.group))) n = 1;
  return n;
}

// Ngưỡng 4 mức màu theo phân vị các ngày có làm việc trong khoảng đang xem (giống GitHub).
function levels(scores: number[]): (n: number) => number {
  const nz = scores.filter((n) => n > 0).sort((a, b) => a - b);
  if (!nz.length) return () => 0;
  const q = (p: number) => nz[Math.min(nz.length - 1, Math.floor(p * nz.length))];
  const [a, b, c] = [q(0.25), q(0.5), q(0.75)];
  return (n) => (n <= 0 ? 0 : n <= a ? 1 : n <= b ? 2 : n <= c ? 3 : 4);
}

// ---------- Vẽ ----------

function render(keepScroll = false) {
  if (!view) return;
  const { el, button } = ctx;
  const oldBody = page.querySelector('.tasks-body');
  const top = keepScroll ? (oldBody?.scrollTop ?? 0) : 0;
  const gridLeft = keepScroll ? (page.querySelector('.wl-scroll')?.scrollLeft ?? null) : null;

  const typing = document.activeElement instanceof HTMLInputElement && page.contains(document.activeElement) ? document.activeElement : null;
  const caret = typing?.dataset.add ? { key: typing.dataset.add, from: typing.selectionStart, to: typing.selectionEnd } : null;

  const head = el('header', 'topbar tasks-head');
  const back = button('‹', 'icon-btn tasks-back', () => ctx.back());
  back.setAttribute('aria-label', 'Quay lại');
  const wrap = el('div', 'title-wrap');
  wrap.append(el('div', 'title', 'Nhật ký'), el('div', 'subtitle', 'Việc đã làm mỗi ngày, cá nhân và công ty'));
  const more = button('⋯', 'icon-btn', () =>
    ctx.showMenu(more, [
      { label: 'Tóm tắt các ngày còn thiếu', sub: 'ngày có làm việc trong 14 ngày qua mà chưa có nhật ký', run: () => void backfill() },
      { label: 'Tóm tắt hôm nay tới giờ', sub: 'sáng mai trợ lý tự tóm tắt lại cho đủ', run: () => void summarize([localDate()]) },
      { label: 'Tải lại số liệu', run: () => void load() },
    ]),
  );
  more.setAttribute('aria-label', 'Thêm');
  head.append(sideToggleButton(), back, wrap, more);

  const body = el('div', 'tasks-body as-body wl-body');
  body.append(controls(), heatmap(), dayCard(), groupsCard());
  page.replaceChildren(head, body);
  body.scrollTop = top;
  const sc = page.querySelector<HTMLElement>('.wl-scroll');
  if (sc) sc.scrollLeft = gridLeft ?? sc.scrollWidth;
  const again = caret && page.querySelector<HTMLInputElement>(`.wl-add[data-add="${caret.key}"]`);
  if (again) {
    again.focus({ preventScroll: true });
    again.setSelectionRange(caret.from, caret.to);
  }
}

function controls(): HTMLElement {
  const { el, button } = ctx;
  const row = el('div', 'wl-controls');
  const seg = el('div', 'wl-seg');
  seg.setAttribute('role', 'tablist');
  seg.setAttribute('aria-label', 'Nhóm việc');
  for (const f of ['all', 'personal', 'work'] as Filter[]) {
    const b = button(FILTER_LABEL[f], `wl-seg-btn wl-f-${f}`, () => ((view!.filter = f), render(true)));
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(view!.filter === f));
    seg.append(b);
  }
  const years = new Set<number>([new Date().getFullYear()]);
  for (const d of Object.keys(ctx.library().worklog ?? {})) years.add(Number(d.slice(0, 4)));
  for (const d of Object.keys(live?.days ?? {})) years.add(Number(d.slice(0, 4)));
  const sel = el('select', 'wl-range');
  sel.setAttribute('aria-label', 'Khoảng thời gian');
  const opts: [string, string][] = [['last', '12 tháng qua'], ...[...years].sort((a, b) => b - a).map((y) => [String(y), `Năm ${y}`] as [string, string])];
  for (const [v, t] of opts) {
    const o = el('option', '', t);
    o.value = v;
    o.selected = String(view!.range) === v;
    sel.append(o);
  }
  sel.onchange = () => {
    view!.range = sel.value === 'last' ? 'last' : Number(sel.value);
    render();
    void load();
  };
  row.append(seg, sel);
  return row;
}

function heatmap(): HTMLElement {
  const { el } = ctx;
  const { from, to } = rangeDates();
  const today = localDate();
  const box = el('section', `as-card wl-card wl-tone-${view!.filter}`);

  // Ngày trong khoảng và điểm của từng ngày.
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const scores = new Map(dates.map((d) => [d, score(d)]));
  const level = levels([...scores.values()]);

  // Tóm tắt khoảng: tổng câu, ngày có làm, chuỗi.
  let prompts = 0;
  let minutes = 0;
  const per: Record<WorkGroup, number> = { personal: 0, work: 0 };
  for (const d of dates) {
    const s = statsOf(d);
    for (const g of GROUPS) {
      if (!inFilter(g)) continue;
      prompts += s[g]?.prompts ?? 0;
      minutes += s[g]?.minutes ?? 0;
      per[g] += s[g]?.prompts ?? 0;
    }
  }
  const active = dates.filter((d) => (scores.get(d) ?? 0) > 0);
  let best = 0;
  let run = 0;
  for (const d of dates) {
    run = (scores.get(d) ?? 0) > 0 ? run + 1 : 0;
    best = Math.max(best, run);
  }
  let cur = 0;
  // Chuỗi hiện tại: hôm nay chưa làm thì tính tới hôm qua.
  for (let d = (scores.get(today) ?? 0) > 0 ? today : addDays(today, -1); d >= from && (scores.get(d) ?? 0) > 0; d = addDays(d, -1)) cur++;

  const sum = el('div', 'wl-summary');
  const stat = (n: string, label: string) => {
    const s = el('div', 'wl-stat');
    s.append(el('b', '', n), el('span', '', label));
    return s;
  };
  sum.append(
    stat(String(active.length), 'ngày có làm việc'),
    stat(prompts.toLocaleString('vi-VN'), 'câu cho Claude'),
    stat(`${Math.round(minutes / 60).toLocaleString('vi-VN')} giờ`, 'hoạt động (ước tính)'),
    stat(`${cur}`, `ngày liên tiếp (dài nhất ${best})`),
  );
  box.append(sum);
  if (view!.filter === 'all' && per.personal + per.work) {
    const split = el('div', 'wl-split');
    const total = per.personal + per.work;
    const bar = el('div', 'wl-split-bar');
    for (const g of GROUPS) {
      const seg = el('span', `wl-split-${g}`);
      seg.style.width = `${(per[g] / total) * 100}%`;
      bar.append(seg);
    }
    const legend = el('div', 'wl-split-legend');
    for (const g of GROUPS) {
      const it = el('span', `wl-key wl-key-${g}`);
      it.append(el('i'), document.createTextNode(`${LABEL[g]} ${Math.round((per[g] / total) * 100)}% · ${per[g].toLocaleString('vi-VN')} câu`));
      legend.append(it);
    }
    split.append(bar, legend);
    box.append(split);
  }

  // Lưới: cột = tuần (thứ hai → chủ nhật), hàng = thứ.
  const sc = el('div', 'wl-scroll');
  const grid = el('div', 'wl-grid');
  const start = addDays(from, -((new Date(from + 'T00:00:00').getDay() + 6) % 7));
  const weeks = Math.ceil((dayStart(to) - dayStart(start)) / DAY / 7 + 1 / 7);
  grid.style.setProperty('--weeks', String(weeks));
  const months = el('div', 'wl-months');
  months.style.setProperty('--weeks', String(weeks));
  let lastMonth = -1;
  for (let w = 0; w < weeks; w++) {
    const first = addDays(start, w * 7);
    // Nhãn tháng ở tuần chứa ngày 1 (hoặc tuần đầu tiên).
    const days7 = Array.from({ length: 7 }, (_, i) => addDays(first, i));
    // Tuần đầu chỉ có nhãn khi tháng sau còn cách ít nhất 3 tuần (không thì hai nhãn chồng nhau).
    const firstLabel = w === 0 && !Array.from({ length: 21 }, (_, i) => addDays(first, 7 + i)).some((d) => d.endsWith('-01'));
    const d1 = days7.find((d) => d.endsWith('-01') && d >= from && d <= to) ?? (firstLabel ? (from > first ? from : first) : undefined);
    if (d1) {
      const m = Number(d1.slice(5, 7));
      if (m !== lastMonth) {
        const lab = el('span', '', `Th${m}`);
        lab.style.gridColumn = String(w + 1);
        months.append(lab);
        lastMonth = m;
      }
    }
  }
  const rows = el('div', 'wl-rows');
  ['T2', '', 'T4', '', 'T6', '', ''].forEach((t) => rows.append(el('span', '', t)));
  for (let w = 0; w < weeks; w++)
    for (let i = 0; i < 7; i++) {
      const d = addDays(start, w * 7 + i);
      if (d < from || d > to) {
        grid.append(el('span', 'wl-cell wl-out'));
        continue;
      }
      const n = scores.get(d) ?? 0;
      const b = el('button', `wl-cell wl-l${level(n)}${d === view!.day ? ' wl-sel' : ''}${d === today ? ' wl-today' : ''}`);
      b.type = 'button';
      b.dataset.date = d;
      const tip = cellTip(d);
      b.title = tip;
      b.setAttribute('aria-label', tip);
      grid.append(b);
    }
  grid.onclick = (e) => {
    const d = (e.target as HTMLElement).closest<HTMLElement>('.wl-cell')?.dataset.date;
    if (d) selectDay(d, true);
  };
  const inner = el('div', 'wl-inner');
  inner.append(months, rows, grid);
  sc.append(inner);
  box.append(sc);

  const foot = el('div', 'wl-foot');
  const note = el('span', 'wl-note');
  const bits: string[] = [];
  if (!live) bits.push('Đang tải số liệu các máy…');
  else if (live.missing.length) bits.push(`Thiếu số liệu máy ${live.missing.join(', ')} (mất kết nối)`);
  note.textContent = bits.join(' · ');
  const legend = el('span', 'wl-legend');
  legend.append(el('span', '', 'Ít'));
  for (let i = 0; i <= 4; i++) legend.append(el('i', `wl-cell wl-l${i}`));
  legend.append(el('span', '', 'Nhiều'));
  foot.append(note, legend);
  box.append(foot);
  return box;
}

function cellTip(d: string): string {
  const s = statsOf(d);
  const items = (dayLog(d)?.items ?? []).filter((i) => inFilter(i.group)).length;
  let p = 0;
  let m = 0;
  for (const g of GROUPS) if (inFilter(g)) ((p += s[g]?.prompts ?? 0), (m += s[g]?.minutes ?? 0));
  const bits = [p ? `${p} câu` : '', m ? `~${duration(m)}` : '', items ? `${items} việc` : ''].filter(Boolean);
  return `${dayTitle(d)}: ${bits.join(' · ') || 'không có hoạt động'}`;
}

function selectDay(d: string, scroll = false) {
  if (!view) return;
  view.day = d;
  history.replaceState(history.state, '', `#worklog/${d}`);
  render(true);
  if (scroll) requestAnimationFrame(() => page.querySelector('.wl-day')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
}

function statLine(s: DayStats, g: WorkGroup): string {
  const x = s[g];
  if (!x) return '';
  return [`${x.prompts} câu`, `${x.sessions} session`, x.minutes ? `~${duration(x.minutes)}` : ''].filter(Boolean).join(' · ');
}

function dayCard(): HTMLElement {
  const { el, button } = ctx;
  const d = view!.day;
  const today = localDate();
  const w = dayLog(d);
  const s = statsOf(d);
  const box = el('section', 'as-card wl-day');
  const top = el('div', 'as-card-head');
  top.append(el('h3', 'cl-section', dayTitle(d)));
  const prev = button('‹', 'icon-btn', () => selectDay(addDays(d, -1)));
  prev.setAttribute('aria-label', 'Ngày trước');
  const next = button('›', 'icon-btn', () => selectDay(addDays(d, 1)));
  next.disabled = d >= today;
  next.setAttribute('aria-label', 'Ngày sau');
  top.append(prev, next);
  box.append(top);

  const job = live?.jobs.find((j) => j.dates.includes(d));
  for (const g of GROUPS) {
    if (!inFilter(g)) continue;
    const sec = el('div', `wl-group wl-group-${g}`);
    const h = el('div', 'wl-group-head');
    const k = el('span', `wl-key wl-key-${g}`);
    k.append(el('i'), el('h4', '', LABEL[g]));
    h.append(k, el('span', 'wl-group-stat', statLine(s, g)));
    sec.append(h);
    const items = starredFirst((w?.items ?? []).filter((i) => i.group === g));
    const ul = el('ul', 'wl-items');
    for (const i of items) ul.append(itemRow(d, i));
    if (items.length) sec.append(ul);
    else sec.append(el('p', 'task-hint', s[g] ? (job ? 'Đang tóm tắt…' : 'Chưa tóm tắt.') : 'Không có.'));
    const add = el('input', 'task-input wl-add');
    add.placeholder = `Thêm việc ${LABEL[g].toLowerCase()} đã làm…`;
    add.setAttribute('aria-label', `Thêm việc ${LABEL[g].toLowerCase()}`);
    const key = `${d}/${g}`;
    add.dataset.add = key;
    add.value = addText.get(key) ?? '';
    add.oninput = () => void addText.set(key, add.value);
    add.onkeydown = (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      const text = add.value.trim();
      if (!text) return;
      add.value = '';
      addText.delete(key);
      void saveItems(d, [...(dayLog(d)?.items ?? []), { id: '', group: g, text, by: 'user' }]);
    };
    sec.append(add);
    box.append(sec);
  }

  const foot = el('div', 'as-meta');
  if (job) {
    foot.append(el('span', '', `Claude đang tóm tắt (máy ${job.machine})`));
    foot.append(button('Mở session', 'link-btn', () => ctx.openSession(job.machine, job.session)));
  } else {
    if (w?.summarizedAt) foot.append(el('span', '', `Tóm tắt lúc ${localDate(w.summarizedAt) === d ? hm(w.summarizedAt) : `${hm(w.summarizedAt)} ${dmy(localDate(w.summarizedAt)).slice(0, 5)}`}${w.machine ? ` · máy ${w.machine}` : ''}`));
    if (w?.session && w.machine) foot.append(button('Mở session', 'link-btn', () => ctx.openSession(w.machine!, w.session!)));
    const has = GROUPS.some((g) => s[g]);
    if (has) foot.append(button(w?.summarizedAt ? 'Tóm tắt lại bằng Claude' : 'Tóm tắt bằng Claude', 'link-btn', () => void summarize([d])));
  }
  if (foot.childElementCount) box.append(foot);
  return box;
}

function doingChip(i: WorklogItem): HTMLElement {
  const c = ctx.el('span', 'wl-chip wl-doing', 'đang làm');
  if (i.next) c.title = `Còn: ${i.next}`;
  return c;
}

function itemRow(d: string, i: WorklogItem): HTMLElement {
  const { el, button } = ctx;
  const li = el('li', `wl-item${i.star ? ' wl-starred' : ''}`);
  const star = button(i.star ? '★' : '☆', `icon-btn wl-star${i.star ? ' on' : ''}`, () => void patchItem(d, i.id, { star: !i.star }));
  star.setAttribute('aria-pressed', String(!!i.star));
  star.setAttribute('aria-label', i.star ? 'Bỏ sao' : 'Gắn sao: việc nổi bật trong ngày');
  star.title = i.star ? 'Bỏ sao' : 'Gắn sao: việc nổi bật, lên đầu nhóm';
  const text = el('span', 'wl-item-text', i.text);
  li.append(star, text);
  if (i.doing) li.append(doingChip(i));
  if (i.project) li.append(el('span', 'wl-chip', i.project));
  if (i.by === 'user') li.append(el('span', 'wl-by', 'tự ghi'));
  const other: WorkGroup = i.group === 'work' ? 'personal' : 'work';
  const more = button('⋯', 'icon-btn wl-item-more', () =>
    ctx.showMenu(more, [
      { label: i.star ? 'Bỏ sao' : 'Gắn sao (việc nổi bật)', run: () => void patchItem(d, i.id, { star: !i.star }) },
      { label: i.doing ? 'Đã xong' : 'Đánh dấu đang làm dở', sub: i.doing ? i.next : 'trợ lý sẽ nhắc trong bản tin sáng', run: () => void patchItem(d, i.id, { doing: !i.doing }) },
      { label: 'Sửa…', run: () => void editItem(d, i) },
      { label: `Chuyển sang ${LABEL[other]}`, run: () => void patchItem(d, i.id, { group: other }) },
      { label: 'Xoá', danger: true, run: () => void saveItems(d, (dayLog(d)?.items ?? []).filter((x) => x.id !== i.id)) },
    ]),
  );
  more.setAttribute('aria-label', 'Tuỳ chọn');
  li.append(more);
  return li;
}

async function editItem(d: string, i: WorklogItem) {
  const text = await ctx.askText('Sửa việc', i.text);
  if (text === null) return;
  if (!text.trim()) return saveItems(d, (dayLog(d)?.items ?? []).filter((x) => x.id !== i.id));
  // Sửa dòng Claude ghi thì thành dòng của mình: lần tóm tắt sau không thay mất.
  await patchItem(d, i.id, { text: text.trim(), by: 'user' });
}

function patchItem(d: string, id: string, p: Partial<WorklogItem>) {
  return saveItems(d, (dayLog(d)?.items ?? []).map((x) => (x.id === id ? { ...x, ...p } : x)).map(({ star, ...x }) => (star ? { ...x, star } : x)));
}

async function saveItems(date: string, items: WorklogItem[]) {
  try {
    await ctx.post('/api/library/worklog', { date, items });
  } catch (e) {
    ctx.toast('Không lưu được', (e as Error).message);
  }
}

const WHY: Record<Scope['why'], string> = { set: 'bạn đã đặt', git: 'tự nhận: kho git của công ty', default: 'mặc định' };

function groupsCard(): HTMLElement {
  const { el, button } = ctx;
  const box = el('details', 'as-card wl-scopes');
  const sm = el('summary', '', 'Phân nhóm dự án');
  box.append(sm);
  box.append(
    el('p', 'task-hint', 'Câu gõ cho Claude được tính vào nhóm của dự án / thư mục. Kho git có remote khớp worklog.workRemotes (machines.json) tự vào Công ty, còn lại mặc định Cá nhân. Đổi ở đây thì lưới tính lại ngay; tóm tắt lần sau theo nhóm mới.'),
  );
  const list = live?.scopes ?? [];
  if (!list.length) box.append(el('p', 'task-hint', live ? 'Chưa thấy dự án nào trong khoảng này.' : 'Đang tải…'));
  for (const s of list) {
    const row = el('div', 'wl-scope');
    const name = el('div', 'wl-scope-name');
    name.append(el('b', '', s.name), el('span', '', `${s.prompts.toLocaleString('vi-VN')} câu · ${WHY[s.why]}`));
    const seg = el('div', 'wl-seg wl-seg-sm');
    for (const g of GROUPS) {
      const b = button(LABEL[g], `wl-seg-btn wl-f-${g}`, () => void setGroup(s.key, g));
      b.setAttribute('aria-pressed', String(s.group === g));
      seg.append(b);
    }
    row.append(name, seg);
    if (s.why === 'set') {
      const reset = button('↺', 'icon-btn', () => void setGroup(s.key, null));
      reset.title = 'Về tự nhận';
      reset.setAttribute('aria-label', `Bỏ nhóm đã đặt cho ${s.name}`);
      row.append(reset);
    }
    box.append(row);
  }
  if (sessionStorage.getItem('wl-scopes-open') === '1') box.open = true;
  box.ontoggle = () => sessionStorage.setItem('wl-scopes-open', box.open ? '1' : '0');
  return box;
}

async function setGroup(key: string, group: WorkGroup | null) {
  try {
    await ctx.post('/api/library/worklog-group', { key, group });
    await load();
  } catch (e) {
    ctx.toast('Không lưu được', (e as Error).message);
  }
}

// ---------- Nhờ Claude tóm tắt ----------

async function summarize(dates: string[]) {
  try {
    const r = await ctx.post<{ session: string }>('/api/worklog/trigger', { dates });
    ctx.toast('Claude đang tóm tắt', dates.length === 1 ? `Nhật ký ${dayTitle(dates[0]).toLowerCase()}, xong sẽ tự hiện ở đây.` : `${dates.length} ngày, xong ngày nào hiện ngày đó.`);
    if (live) live.jobs = [{ machine: ctx.selfMachine(), session: r.session, dates }];
    render(true);
  } catch (e) {
    ctx.toast('Không tóm tắt được', (e as Error).message);
  }
}

async function backfill() {
  if (!live) await load();
  const today = localDate();
  const dates: string[] = [];
  for (let i = 14; i >= 1; i--) {
    const d = addDays(today, -i);
    const s = statsOf(d);
    if (!GROUPS.some((g) => s[g]?.prompts)) continue;
    const w = dayLog(d);
    if (w?.summarizedAt && w.summarizedAt >= dayStart(d) + DAY) continue;
    dates.push(d);
  }
  if (!dates.length) return ctx.toast('Không còn ngày nào thiếu', 'Mọi ngày có làm việc trong 14 ngày qua đã có nhật ký.');
  await summarize(dates);
}
