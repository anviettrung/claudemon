// Trang Thói quen (#habits): câu hay hỏi lại, cụm từ hay gõ, chuỗi lệnh Claude hay chạy, việc làm tay tự ghi.
// Lấy sự kiện thô từ agent của từng máy (/api/habits/events), gộp và phân tích ngay trong trình duyệt (src/habits-analyze.ts).
// Đánh dấu nhóm và việc làm tay lưu trong library (đồng bộ giữa các máy).
import { analyzeHabits, WEEKS, type HabitGroup, type HabitReport, type HabitUsage, type MachineEvents } from '../src/habits-analyze.ts';
import type { HabitEventsResponse, HabitMarkStatus, Library, LibraryHabitMark } from '../src/protocol.ts';
import { sideToggleButton } from './sidetoggle.ts';
import type { MenuItem } from './menu.ts';


export interface HabitsCtx {
  // Agent đang nối được: tên máy và hàm gọi API của nó.
  agents(): { machine: string; get<T>(path: string): Promise<T>; post<T = any>(path: string, body: unknown): Promise<T> }[];
  // Gọi agent của máy đang phục vụ trang (nơi ghi library).
  post<T = any>(path: string, body: unknown): Promise<T>;
  library(): Library;
  selfMachine(): string;
  appRoot(): string | null;
  el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K];
  button(text: string, cls: string, onClick: () => void): HTMLButtonElement;
  showMenu(anchor: HTMLElement, items: MenuItem[] | (() => MenuItem[]), heading?: string): void;
  askText(label: string, value?: string): Promise<string | null>;
  showMain(hash: string): void;
  back(): void;
  toast(title: string, body: string): void;
  // Mở session mới (máy, thư mục; null = session tự do) với ô nhập điền sẵn.
  newSession(machine: string, cwd: string | null, text: string): void;
  timeAgo(ms: number): string;
  // Mở hộp thoại tạo nút nhanh trên thanh prompt, điền sẵn nhãn và nội dung.
  newQuickAction(label: string, text: string): void;
}

type Tab = 'overview' | 'prompts' | 'phrases' | 'commands' | 'manual' | 'usage';
const TABS: [Tab, string][] = [
  ['overview', 'Tổng quan'],
  ['prompts', 'Câu hỏi'],
  ['phrases', 'Cụm từ'],
  ['commands', 'Lệnh'],
  ['manual', 'Việc tay'],
  ['usage', 'Đã dùng'],
];
const RANGES = [30, 90, 365];
const STATUS_LABEL: Record<HabitMarkStatus, string> = { watch: 'Đang theo dõi', automated: 'Đã tự động hoá', ignored: 'Bỏ qua' };
const KIND_LABEL: Record<string, string> = { prompt: 'Câu hỏi', phrase: 'Cụm từ', command: 'Chuỗi lệnh', manual: 'Việc tay', confirm: 'Xác nhận', approval: 'Duyệt quyền' };

let ctx: HabitsCtx;
// "3 giờ trước" / "vừa xong" / ngày cụ thể.
const ago = (t: number) => {
  const a = ctx.timeAgo(t);
  return /\d/.test(a) && !a.includes('/') ? `${a} trước` : a;
};
let page: HTMLElement;
let view: { tab: Tab; days: number; showIgnored: boolean; open: Set<string> } | null = null;
let data: { days: number; at: number; sources: MachineEvents[]; missing: string[]; scannedAt: Record<string, number> } | null = null;
let loading: Promise<void> | null = null;
let report: HabitReport | null = null;

export function setupHabits(c: HabitsCtx, el: HTMLElement) {
  ctx = c;
  page = el;
}

export const habitsOpen = () => !!view;

export function openHabits(tab: Tab = view?.tab ?? 'overview') {
  view = { tab, days: view?.days ?? loadDays(), showIgnored: view?.showIgnored ?? false, open: view?.open ?? new Set() };
  page.hidden = false;
  ctx.showMain('#habits');
  render();
  void load();
}

export function hideHabits() {
  if (!view) return;
  view = null;
  page.hidden = true;
  page.replaceChildren();
}

// Library đổi (đánh dấu, việc tay từ máy khác): phân tích lại trên dữ liệu đã tải.
export function habitsLibraryChanged() {
  if (!view || !data) return;
  report = analyzeHabits(data.sources, ctx.library().habitLog ?? {}, ctx.library().habitMarks ?? {}, data.days);
  render();
}

function loadDays(): number {
  const n = Number(localStorage.getItem('claudemon.habits.days'));
  return RANGES.includes(n) ? n : 90;
}

async function load(force = false) {
  if (!view) return;
  const days = view.days;
  if (!force && data && data.days === days && Date.now() - data.at < 2 * 60_000) return habitsLibraryChanged();
  if (loading) return loading;
  loading = (async () => {
    const since = Date.now() - days * 86_400_000;
    const sources: MachineEvents[] = [];
    const missing: string[] = [];
    const scannedAt: Record<string, number> = {};
    await Promise.all(
      ctx.agents().map(async (a) => {
        try {
          const r = await a.get<HabitEventsResponse>(`/api/habits/events?since=${since}`);
          sources.push({ machine: a.machine, events: r.events });
          scannedAt[a.machine] = r.scannedAt;
        } catch {
          missing.push(a.machine);
        }
      }),
    );
    sources.sort((x, y) => x.machine.localeCompare(y.machine));
    data = { days, at: Date.now(), sources, missing, scannedAt };
    report = analyzeHabits(sources, ctx.library().habitLog ?? {}, ctx.library().habitMarks ?? {}, days);
  })().finally(() => (loading = null));
  render();
  await loading;
  render();
}

// ---------- Vẽ ----------

function render() {
  if (!view) return;
  const { el, button } = ctx;
  const head = el('header', 'topbar tasks-head');
  const back = button('‹', 'icon-btn tasks-back', () => ctx.back());
  back.setAttribute('aria-label', 'Quay lại');
  const wrap = el('div', 'title-wrap');
  const machines = report?.totals.machines.join(', ') ?? '';
  wrap.append(el('div', 'title', 'Thói quen'), el('div', 'subtitle', `Câu hay hỏi lại, việc hay làm tay${machines ? ` · ${machines}` : ''}`));
  const range = document.createElement('select');
  range.className = 'task-status-select';
  for (const d of RANGES) range.append(new Option(`${d} ngày`, String(d)));
  range.value = String(view.days);
  range.onchange = () => {
    view!.days = Number(range.value);
    localStorage.setItem('claudemon.habits.days', range.value);
    void load(true);
  };
  const more = button('⋯', 'icon-btn', () =>
    ctx.showMenu(more, [
      { label: 'Claude phân tích và đề xuất', sub: 'mở session mới, Claude đọc số liệu qua tool habits_report', run: askClaudeAll },
      { label: 'Ghi việc làm tay…', run: () => void quickLog() },
      { label: 'Quét lại lịch sử mọi máy', run: () => void rescan() },
      { label: 'Hiện nhóm đã bỏ qua', on: view!.showIgnored, run: () => ((view!.showIgnored = !view!.showIgnored), render()) },
    ]),
  );
  more.setAttribute('aria-label', 'Thêm');
  head.append(sideToggleButton(), back, wrap, range, more);

  const body = el('div', 'tasks-body habits-body');
  const tabs = el('div', 'view-switch task-tabs habit-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [t, label] of TABS) {
    const b = button(label, view.tab === t ? 'on' : '', () => {
      view!.tab = t;
      render();
    });
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(view.tab === t));
    tabs.append(b);
  }
  body.append(tabs);

  if (!report) body.append(el('p', 'task-empty', loading ? 'Đang đọc lịch sử các máy…' : 'Chưa có dữ liệu.'));
  else {
    if (data?.missing.length) body.append(el('p', 'task-hint habit-warn', `Không lấy được dữ liệu máy ${data.missing.join(', ')} (agent mất kết nối).`));
    if (loading) body.append(el('p', 'task-hint', 'Đang làm mới…'));
    ({ overview, prompts, phrases, commands, manual, usage } as const)[view.tab](body, report);
  }
  page.replaceChildren(head, body);
}

const visible = (gs: HabitGroup[]) => gs.filter((g) => view!.showIgnored || g.mark?.status !== 'ignored');

function overview(body: HTMLElement, r: HabitReport) {
  const { el, button } = ctx;
  const kpi = el('div', 'habit-kpis');
  const add = (n: number, label: string) => {
    const b = el('div', 'habit-kpi');
    b.append(el('b', '', n.toLocaleString('vi-VN')), el('span', '', label));
    kpi.append(b);
  };
  add(r.totals.prompts, 'câu đã gõ');
  add(r.totals.sessions, 'session');
  add(r.totals.commands, 'lệnh Claude chạy');
  add(r.totals.manual, 'việc tay đã ghi');
  body.append(kpi);

  const intro = el('p', 'task-hint');
  intro.textContent =
    'Các nhóm dưới đây lặp lại ở nhiều session. Mỗi nhóm là ứng viên để gói thành skill, lệnh tắt, hook hoặc script. ' +
    'Đánh dấu "Đã tự động hoá" để theo dõi tần suất có giảm thật không.';
  body.append(intro);
  const ask = button('Claude phân tích và đề xuất', 'primary-btn habit-ask', askClaudeAll);
  body.append(ask);

  const open = (gs: HabitGroup[]) => gs.filter((g) => !g.mark || g.mark.status === 'watch');
  const section = (title: string, hint: string, gs: HabitGroup[], more: Tab) => {
    if (!gs.length) return;
    body.append(el('h3', 'cl-section', title));
    if (hint) body.append(el('p', 'task-hint', hint));
    const list = el('div', 'habit-list');
    for (const g of gs) list.append(card(g, true));
    body.append(list, button(`Xem tất cả ›`, 'link-btn habit-toggle', () => ((view!.tab = more), render())));
  };
  // Câu bạn gõ (câu hỏi + cụm từ) quan trọng nhất; chuỗi lệnh là việc Claude làm, xếp sau.
  const typed = open([...r.prompts, ...r.phrases]).sort((a, b) => b.score - a.score).slice(0, 6);
  section('Bạn hay gõ lại', 'Câu và cụm từ lặp ở nhiều session: ứng viên cho skill hoặc lệnh tắt.', typed, 'prompts');
  section('Việc tay đã ghi', '', open(r.manual).slice(0, 3), 'manual');
  section('Claude hay chạy lặp lại', 'Chuỗi lệnh có thể gói thành script để Claude gọi một lần.', open(r.commands).slice(0, 3), 'commands');
  if (!typed.length && !r.manual.length && !r.commands.length) body.append(el('p', 'task-empty', 'Chưa thấy nhóm nào lặp lại đủ nhiều.'));

  if (r.confirms && r.confirms.count >= 3) {
    body.append(el('h3', 'cl-section', 'Trả lời xác nhận ngắn'));
    const p = el('p', 'task-hint');
    p.textContent = `Bạn đã gõ "ok / tiếp tục / yes" ${r.confirms.count} lần ở ${r.confirms.sessions} session. Nếu nhiều, có thể thêm luật để Claude bớt hỏi lại trước khi làm.`;
    body.append(p);
  }
  const userSlash = r.slash.filter((u) => u.by?.includes('user') || u.by?.includes('claude'));
  if (userSlash.length) {
    body.append(el('h3', 'cl-section', 'Tự động hoá đang dùng'));
    body.append(usageTable(userSlash.slice(0, 8), (u) => `/${u.name}`));
  }
  const done = [...r.prompts, ...r.phrases, ...r.commands, ...r.manual].filter((g) => g.mark?.status === 'automated');
  if (done.length) {
    body.append(el('h3', 'cl-section', 'Đã tự động hoá'));
    const l = el('div', 'habit-list');
    for (const g of done) l.append(card(g));
    body.append(l);
  }
}

function groupList(body: HTMLElement, title: string, hint: string, groups: HabitGroup[]) {
  const { el } = ctx;
  if (title) body.append(el('h3', 'cl-section', title));
  if (hint) body.append(el('p', 'task-hint', hint));
  const gs = visible(groups);
  if (!gs.length) body.append(el('p', 'task-empty', 'Chưa có nhóm nào.'));
  const list = el('div', 'habit-list');
  for (const g of gs) list.append(card(g));
  body.append(list);
}

function prompts(body: HTMLElement, r: HabitReport) {
  groupList(body, '', 'Câu gần giống nhau (sau khi bỏ dấu, số, đường dẫn) gõ ở ít nhất 2 session.', r.prompts);
  if (r.confirms) groupList(body, 'Trả lời xác nhận ngắn', 'Gõ nhiều nghĩa là Claude đang hỏi lại nhiều.', [r.confirms]);
}

function phrases(body: HTMLElement, r: HabitReport) {
  groupList(body, '', 'Cụm 4–7 tiếng lặp ở ít nhất 3 session, kể cả khi nằm trong yêu cầu dài khác nhau. Thường là một bước làm tay (vd "về dev, tạo branch mới").', r.phrases);
}

function commands(body: HTMLElement, r: HabitReport) {
  groupList(
    body,
    '',
    'Lệnh Bash Claude chạy liền nhau trong một lượt, lặp ở ít nhất 3 session (bỏ lệnh chỉ đọc như ls, cat, git status). Chuỗi nhiều bước đáng gói thành script hoặc skill.',
    r.commands,
  );
  const { el } = ctx;
  body.append(el('h3', 'cl-section', 'Duyệt quyền bằng tay'));
  if (!r.approvals.length) body.append(el('p', 'task-empty', 'Không có lần nào.'));
  else {
    body.append(el('p', 'task-hint', 'Tool bạn phải bấm Cho phép nhiều lần: cân nhắc thêm vào danh sách cho phép sẵn.'));
    body.append(usageTable(r.approvals.map((g) => ({ name: g.label, count: g.count, sessions: g.sessions, lastAt: g.lastAt })), (u) => u.name));
  }
}

function manual(body: HTMLElement, r: HabitReport) {
  const { el, button } = ctx;
  body.append(el('p', 'task-hint', 'Việc làm tay ngoài Claude (build, gửi file, cập nhật bảng…). Ghi nhanh mỗi lần làm, kể cả từ điện thoại, để biết việc nào đáng tự động hoá.'));
  const form = el('form', 'habit-log-form');
  const text = Object.assign(el('input', 'task-input'), { placeholder: 'Vừa làm tay việc gì?', maxLength: 300 });
  const mins = Object.assign(el('input', 'task-input habit-mins'), { placeholder: 'phút', inputMode: 'numeric', type: 'number', min: '0', max: '600' });
  const ok = Object.assign(el('button', 'primary-btn', 'Ghi'), { type: 'submit' });
  form.append(text, mins, ok);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!text.value.trim()) return;
    ok.disabled = true;
    try {
      await ctx.post('/api/library/habit-log', { text: text.value.trim(), minutes: Number(mins.value) || undefined, machine: ctx.selfMachine() });
      text.value = '';
      mins.value = '';
    } catch (err) {
      ctx.toast('Không ghi được', (err as Error).message);
    } finally {
      ok.disabled = false;
    }
  };
  body.append(form);
  groupList(body, 'Nhóm việc tay', '', r.manual);

  const recent = Object.entries(ctx.library().habitLog ?? {})
    .filter(([, l]) => !l.deleted)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 30);
  if (recent.length) {
    body.append(el('h3', 'cl-section', 'Gần đây'));
    const list = el('div', 'habit-list');
    for (const [id, l] of recent) {
      const row = el('div', 'habit-log-row');
      row.append(el('span', 'habit-log-text', l.text), el('span', 'task-date', `${l.minutes ? `${l.minutes} phút · ` : ''}${ago(l.at)} · ${l.machine}`));
      const del = button('×', 'icon-btn', () => {
        if (confirm(`Xoá "${l.text}"?`)) void ctx.post('/api/library/habit-log', { id, deleted: true }).catch((e) => ctx.toast('Không xoá được', e.message));
      });
      del.setAttribute('aria-label', 'Xoá');
      row.append(del);
      list.append(row);
    }
    body.append(list);
  }
}

function usage(body: HTMLElement, r: HabitReport) {
  const { el } = ctx;
  body.append(el('h3', 'cl-section', 'Lệnh / và skill'), el('p', 'task-hint', 'user = bạn gõ, claude = Claude tự gọi skill.'));
  body.append(r.slash.length ? usageTable(r.slash.slice(0, 30), (u) => `/${u.name}`, true) : el('p', 'task-empty', 'Chưa dùng.'));
  body.append(el('h3', 'cl-section', 'Tool MCP Claude gọi'));
  body.append(r.mcp.length ? usageTable(r.mcp.slice(0, 20), (u) => u.name) : el('p', 'task-empty', 'Chưa có.'));
  body.append(el('h3', 'cl-section', 'Theo dự án'));
  const t = el('table', 'habit-table');
  t.innerHTML = '<thead><tr><th>Dự án</th><th>Câu gõ</th><th>Session</th><th>Ngắt lượt</th></tr></thead>';
  const tb = el('tbody');
  for (const p of r.projects.slice(0, 25)) {
    const tr = el('tr');
    for (const v of [p.name, p.prompts, p.sessions, p.interrupts]) tr.append(el('td', '', String(v)));
    tb.append(tr);
  }
  t.append(tb);
  body.append(t);
}

function usageTable(rows: HabitUsage[], name: (u: HabitUsage) => string, by = false) {
  const { el } = ctx;
  const t = el('table', 'habit-table');
  t.innerHTML = `<thead><tr><th>Tên</th><th>Lần</th><th>Session</th>${by ? '<th>Ai gọi</th>' : ''}<th>Lần cuối</th></tr></thead>`;
  const tb = el('tbody');
  for (const u of rows) {
    const tr = el('tr');
    tr.append(el('td', 'habit-name', name(u)), el('td', '', String(u.count)), el('td', '', String(u.sessions)));
    if (by) tr.append(el('td', '', u.by ?? ''));
    tr.append(el('td', 'task-date', ago(u.lastAt)));
    tb.append(tr);
  }
  t.append(tb);
  return t;
}

function spark(weeks: number[]) {
  const box = ctx.el('div', 'habit-spark');
  box.title = `Số lần theo tuần, ${WEEKS} tuần gần nhất`;
  const max = Math.max(1, ...weeks);
  for (const n of weeks) {
    const b = ctx.el('i');
    b.style.height = `${n ? Math.max(12, (n / max) * 100) : 0}%`;
    if (n) b.title = `${n} lần`;
    box.append(b);
  }
  return box;
}

function card(g: HabitGroup, showKind = false) {
  const { el, button } = ctx;
  const c = el('div', `habit-card${g.mark ? ` is-${g.mark.status}` : ''}`);
  const top = el('div', 'habit-top');
  const title = el('div', 'habit-label');
  if (showKind) title.append(el('span', 'habit-kind', KIND_LABEL[g.kind] ?? g.kind));
  if (g.mark?.label) title.append(el('b', 'habit-mark-label', g.mark.label + ' · '));
  title.append(document.createTextNode(g.label));
  const menu = button('⋯', 'icon-btn', () => ctx.showMenu(menu, groupMenu(g), KIND_LABEL[g.kind]));
  menu.setAttribute('aria-label', 'Đánh dấu, nhờ Claude');
  top.append(title, menu);
  c.append(top);

  const meta = el('div', 'habit-meta');
  const bits = [`${g.count} lần`, `${g.sessions} session`, `${g.days} ngày`, `lần cuối ${ago(g.lastAt)}`];
  if (g.minutes) bits.push(`${g.minutes} phút`);
  if (g.machines.length > 1 || (report && report.totals.machines.length > 1)) bits.push(g.machines.join(', '));
  bits.push(g.projects.slice(0, 3).join(', ') + (g.projects.length > 3 ? ` +${g.projects.length - 3}` : ''));
  meta.append(el('span', '', bits.join(' · ')), spark(g.weeks));
  c.append(meta);

  if (g.mark) {
    const m = el('div', `habit-mark ${g.mark.status}`);
    const trend = g.perWeekBefore !== undefined ? ` · trước ${g.perWeekBefore}/tuần → sau ${g.perWeekAfter}/tuần` : '';
    m.textContent = `${STATUS_LABEL[g.mark.status]}${g.mark.by === 'claude' ? ' (Claude)' : ''}${g.mark.note ? `: ${g.mark.note}` : ''}${trend}`;
    c.append(m);
  }

  const open = view!.open.has(g.key);
  const toggle = button(open ? '▾ Ẩn câu mẫu' : `▸ Câu mẫu (${g.examples.length})`, 'link-btn habit-toggle', () => {
    if (open) view!.open.delete(g.key);
    else view!.open.add(g.key);
    render();
  });
  c.append(toggle);
  if (open) {
    const ul = el('ul', 'habit-examples');
    for (const x of g.examples) {
      const li = el('li');
      li.append(el('span', 'task-date', `${new Date(x.t).toLocaleDateString('vi-VN')} · ${x.machine} · `), document.createTextNode(x.x.length > 500 ? x.x.slice(0, 499) + '…' : x.x));
      ul.append(li);
    }
    c.append(ul);
  }
  return c;
}

// ---------- Đánh dấu, nhờ Claude ----------

const markKind = (g: HabitGroup): LibraryHabitMark['kind'] | null =>
  g.kind === 'prompt' || g.kind === 'phrase' || g.kind === 'command' || g.kind === 'manual' ? g.kind : null;

function groupMenu(g: HabitGroup): MenuItem[] {
  const kind = markKind(g);
  const items: MenuItem[] = [{ label: 'Nhờ Claude đề xuất cách tự động hoá', sub: 'mở session mới', run: () => askClaudeGroup(g) }];
  if (g.kind === 'prompt' || g.kind === 'phrase')
    items.push({ label: 'Tạo nút nhanh trên thanh prompt…', sub: 'bấm là điền / gửi câu này', run: () => ctx.newQuickAction(g.label.slice(0, 40), g.label) });
  if (!kind) return items;
  const st = g.mark?.status;
  items.push(
    'Đánh dấu',
    { label: STATUS_LABEL.watch, sub: 'định tự động hoá', on: st === 'watch', run: () => void mark(g, kind, 'watch') },
    { label: `${STATUS_LABEL.automated}…`, sub: 'ghi bằng gì, vd skill /review', on: st === 'automated', run: () => void mark(g, kind, 'automated', true) },
    { label: STATUS_LABEL.ignored, sub: 'không đáng, hoặc do máy sinh', on: st === 'ignored', run: () => void mark(g, kind, 'ignored') },
  );
  if (g.mark) {
    items.push({ label: 'Sửa ghi chú…', run: () => void mark(g, kind, g.mark!.status, true) });
    items.push({ label: 'Bỏ đánh dấu', danger: true, run: () => void post({ id: g.mark!.id, kind, pattern: g.mark!.pattern, status: g.mark!.status, deleted: true }) });
  }
  return items;
}

async function mark(g: HabitGroup, kind: LibraryHabitMark['kind'], status: HabitMarkStatus, askNote = false) {
  let note = g.mark?.note;
  if (askNote) {
    const v = await ctx.askText(status === 'automated' ? 'Đã tự động hoá bằng gì? (vd skill /review, hook…)' : 'Ghi chú', note ?? '');
    if (v === null) return;
    note = v;
  }
  await post({ id: g.mark?.id, kind, pattern: g.mark?.pattern ?? g.pattern, status, note: note ?? '' });
}

const post = (b: Record<string, unknown>) => ctx.post('/api/library/habit-mark', b).catch((e) => ctx.toast('Không lưu được', (e as Error).message));

async function quickLog() {
  const text = await ctx.askText('Vừa làm tay việc gì? (thêm "· 15p" ở cuối nếu muốn ghi số phút)');
  if (!text?.trim()) return;
  const m = text.match(/^(.*?)(?:\s*[·,-]\s*(\d{1,3})\s*(?:p|ph|phút|m|min)?)?\s*$/i);
  try {
    await ctx.post('/api/library/habit-log', { text: (m?.[1] ?? text).trim(), minutes: m?.[2] ? Number(m[2]) : undefined, machine: ctx.selfMachine() });
    ctx.toast('Đã ghi việc làm tay', text.trim());
  } catch (e) {
    ctx.toast('Không ghi được', (e as Error).message);
  }
}
export { quickLog as quickLogHabit };

async function rescan() {
  await Promise.all(ctx.agents().map((a) => a.post('/api/habits/rescan', {}).catch(() => null)));
  await load(true);
}

function askClaudeAll() {
  const days = view?.days ?? 90;
  ctx.newSession(
    ctx.selfMachine(),
    ctx.appRoot(),
    [
      `Phân tích thói quen làm việc của tôi với Claude trong ${days} ngày gần nhất: gọi tool habits_report (days: ${days}).`,
      'Mục tiêu: tìm câu tôi hay hỏi đi hỏi lại và việc tôi hay làm tay lặp đi lặp lại, để cải tiến quy trình, tự động hoá tốt hơn.',
      '',
      'Với mỗi đề xuất ghi: nhóm nào (dẫn số lần, số session), cách làm (skill, lệnh tắt, hook, script, luật trong CLAUDE.md, quyền cho phép sẵn,',
      'hay tính năng ClaudeMon), công sức ước tính, lợi ích. Xếp theo lợi ích trên công sức, gọn trong 5–10 đề xuất.',
      'Đối chiếu với skill, hook và luật đang có (~/.claude/skills, hooks trong ~/.claude/settings.json, ~/.claude/CLAUDE.md) để không đề xuất trùng;',
      'nhóm đã có công cụ mà tôi vẫn gõ tay thì nói rõ (có thể do khó nhớ, thiếu tham số…). Bỏ qua nhóm đã đánh dấu ignored.',
      'Ghi từng đề xuất vào ClaudeMon bằng habits_mark (status: watch, note: đề xuất ngắn). Chưa sửa gì cho tới khi tôi chọn đề xuất nào làm.',
    ].join('\n'),
  );
}

function askClaudeGroup(g: HabitGroup) {
  const kind = markKind(g);
  const ex = g.examples.slice(0, 5).map((x) => `- [${new Date(x.t).toLocaleDateString('vi-VN')} · ${x.machine} · ${x.c}] ${x.x.replace(/\s+/g, ' ').slice(0, 400)}`);
  ctx.newSession(
    ctx.selfMachine(),
    ctx.appRoot(),
    [
      `Trong trang Thói quen của ClaudeMon, nhóm ${KIND_LABEL[g.kind].toLowerCase()} sau lặp lại ${g.count} lần ở ${g.sessions} session, ${g.days} ngày (dự án: ${g.projects.join(', ')}):`,
      '',
      g.label,
      '',
      'Câu / lệnh mẫu:',
      ...ex,
      '',
      'Đề xuất cách tự động hoá hợp nhất (skill, lệnh tắt, hook, script, luật CLAUDE.md, quyền cho phép sẵn…). Xem skill và luật đang có trong',
      '~/.claude (skills, settings.json, CLAUDE.md) trước; nếu đã có công cụ làm việc này thì giải thích vì sao tôi vẫn làm tay và nên sửa gì. Gọi habits_report nếu cần thêm số liệu.',
      'Chưa sửa gì, chỉ đề xuất.' +
        (kind ? ` Khi tôi đồng ý và làm xong thì gọi habits_mark (kind: ${kind}, pattern: ${JSON.stringify(g.mark?.pattern ?? g.pattern)}, status: automated, note: làm bằng gì).` : ''),
    ].join('\n'),
  );
}
