// Trang Trợ lý (#assistant): bản tin sáng, lượt tự làm chờ duyệt, việc cá nhân cần làm.
// Dữ liệu nằm trong library (todos, briefs, runs), đồng bộ giữa các máy; lịch chạy ở src/assistant.ts trên máy trợ lý.
import type { AssistantStatus, Library, LibraryRun, LibraryTodo, RunReview, TaskPriority, TodoAuto, TodoQuestion } from '../src/protocol.ts';
import { sideToggleButton } from './sidetoggle.ts';
import type { MenuItem } from './menu.ts';


export interface AssistantCtx {
  agents(): { machine: string; get<T>(path: string): Promise<T>; post<T = any>(path: string, body: unknown): Promise<T> }[];
  // Gọi agent của máy đang phục vụ trang (nơi ghi library).
  post<T = any>(path: string, body: unknown): Promise<T>;
  library(): Library;
  el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K];
  button(text: string, cls: string, onClick: () => void): HTMLButtonElement;
  showMenu(anchor: HTMLElement, items: MenuItem[] | (() => MenuItem[]), heading?: string): void;
  askText(label: string, value?: string, type?: 'text' | 'date' | 'datetime-local'): Promise<string | null>;
  showMain(hash: string): void;
  back(): void;
  toast(title: string, body: string): void;
  md(text: string): string;
  openSession(machine: string, id: string): void;
  // Máy đang phục vụ trang.
  selfMachine(): string;
  // Mở session mới (cwd null = session tự do) và gửi luôn text; trả sessionId, lỗi thì ném.
  startSession(machine: string, cwd: string | null, text: string): Promise<string>;
  // Mở màn session mới với text điền sẵn trong ô nhập để người dùng sửa rồi tự gửi.
  newSession(machine: string, cwd: string | null, text: string): void;
}

const PRIORITY_LABEL: Record<TaskPriority, string> = { urgent: 'Gấp', high: 'Cao', medium: 'Vừa', low: 'Thấp' };
const PRIORITY_ORDER: Record<TaskPriority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
// [nhãn ngắn, giải thích]
const AUTO_LABEL: Record<TodoAuto, [string, string]> = {
  auto: ['Tự quyết', 'Trợ lý tự quyết có làm lúc bạn vắng hay không'],
  yes: ['Nên làm', 'Trợ lý nên tự làm lúc bạn vắng'],
  no: ['Chỉ nhắc', 'Chỉ nhắc, trợ lý không tự làm'],
};
const RUN_LABEL: Record<LibraryRun['status'], string> = {
  running: 'Đang làm',
  done: 'Xong',
  partial: 'Xong một phần',
  blocked: 'Cần bạn',
  skipped: 'Không tự làm',
  failed: 'Lỗi',
};

let ctx: AssistantCtx;
let page: HTMLElement;
let view: { brief?: string; showDone: boolean; focus?: string } | null = null;
let busy = false;
let statuses: AssistantStatus[] = [];
let statusTimer: ReturnType<typeof setInterval> | null = null;
// Việc đang gõ dở trong ô thêm việc (rời trang rồi quay lại vẫn còn).
let addText = '';

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (t = Date.now()) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const hm = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const dm = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
};
const when = (t: number) => (localDate(t) === localDate() ? hm(t) : `${dm(t)} ${hm(t)}`);
const dateLabel = (date: string) => {
  const today = localDate();
  const y = localDate(Date.now() - 86_400_000);
  const [yy, mm, dd] = date.split('-');
  return date === today ? 'hôm nay' : date === y ? 'hôm qua' : `${dd}/${mm}/${yy}`;
};

export function setupAssistant(c: AssistantCtx, el: HTMLElement) {
  ctx = c;
  page = el;
}

export const assistantOpen = () => !!view;

// act 'do': mở luôn hộp "Xử lí" của việc focus (link "Xử lí" trong tin Discord: #assistant/<id>/do).
export function openAssistant(focus?: string, act?: string) {
  view = { brief: view?.brief, showDone: view?.showDone ?? false, focus };
  page.hidden = false;
  ctx.showMain(focus ? `#assistant/${focus}` : '#assistant');
  render();
  void loadStatus();
  if (!statusTimer) statusTimer = setInterval(() => void loadStatus(), 60_000);
  if (focus) requestAnimationFrame(() => document.getElementById(`todo-${focus}`)?.scrollIntoView({ block: 'center' }));
  if (focus && act === 'do') {
    const t = ctx.library().todos?.[focus];
    if (t && !t.deleted) handleTodo(focus);
    else ctx.toast('Không thấy việc này', 'Việc có thể đã bị xoá, hoặc library chưa đồng bộ kịp.');
  }
}

export function hideAssistant() {
  if (!view) return;
  view = null;
  page.hidden = true;
  page.replaceChildren();
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = null;
}

export function assistantLibraryChanged() {
  if (view) render();
}

// Số việc cần bạn để mắt: lượt chờ duyệt + gợi ý chưa nhận + việc quá hạn / tới hạn hôm nay.
export function assistantBadge(lib: Library): number {
  const today = localDate();
  const runs = Object.values(lib.runs ?? {}).filter((r) => !r.deleted && r.status !== 'running' && !r.review).length;
  const todos = Object.values(lib.todos ?? {}).filter(
    (t) => !t.deleted && (t.status === 'suggested' || (t.status === 'open' && t.due && t.due <= today)),
  ).length;
  return runs + todos;
}

async function loadStatus() {
  const out: AssistantStatus[] = [];
  await Promise.all(
    ctx.agents().map(async (a) => {
      try {
        out.push(await a.get<AssistantStatus>('/api/assistant/status'));
      } catch {}
    }),
  );
  statuses = out;
  if (view) render();
}

const leaderStatus = () => statuses.find((s) => s.leader);

// Agent của máy trợ lý (để chạy ngay); không biết thì máy đang phục vụ trang.
function leaderAgent() {
  const name = leaderStatus()?.machine;
  return ctx.agents().find((a) => a.machine === name);
}

async function saveTodo(body: Record<string, unknown>) {
  try {
    return await ctx.post<{ id: string }>('/api/library/todo', body);
  } catch (e) {
    ctx.toast('Không lưu được', (e as Error).message);
    return null;
  }
}

async function review(id: string, body: Record<string, unknown>) {
  try {
    await ctx.post('/api/library/run-review', { id, ...body });
  } catch (e) {
    ctx.toast('Không lưu được', (e as Error).message);
  }
}

// ---------- Vẽ ----------

function render() {
  if (!view) return;
  const { el, button } = ctx;
  const lib = ctx.library();
  const head = el('header', 'topbar tasks-head');
  const back = button('‹', 'icon-btn tasks-back', () => ctx.back());
  back.setAttribute('aria-label', 'Quay lại');
  const wrap = el('div', 'title-wrap');
  wrap.append(el('div', 'title', 'Trợ lý'), el('div', 'subtitle', statusLine()));
  const more = button('⋯', 'icon-btn', () =>
    ctx.showMenu(more, () => [
      { label: 'Soạn bản tin hôm nay', icon: 'edit', run: () => void trigger({ what: 'brief' }, 'Đang soạn bản tin') },
      { label: 'Giờ trống trợ lý học được', icon: 'repeat', run: showIdleHours },
      { label: 'Hiện việc đã xong', icon: 'select', toggle: !!view?.showDone, run: () => view && ((view.showDone = !view.showDone), render()) },
      {
        label: 'Discord',
        icon: 'bell',
        sub: discordState(),
        buttons: [
          ...(statuses.some((s) => s.discord) ? [{ label: 'Thử', title: 'Gửi tin thử lên Discord', run: () => void testDiscord() }] : []),
          { label: statuses.some((s) => s.discord) ? 'Đổi…' : 'Nối…', title: 'Đặt URL webhook: bản tin sáng, nhắc việc, kết quả tự làm', run: () => void setDiscord() },
        ],
      },
    ]),
  );
  more.setAttribute('aria-label', 'Thêm');
  head.append(sideToggleButton(), back, wrap, more);

  const body = el('div', 'tasks-body as-body');
  briefSection(body, lib);
  reviewSection(body, lib);
  todoSection(body, lib);
  // Trang tự vẽ lại mỗi phút và mỗi khi library đổi: chỉ thay phần trên, giữ nguyên ô nhập để không mất chữ và focus.
  const oldBody = page.querySelector<HTMLElement>(':scope > .tasks-body');
  const oldHead = page.querySelector(':scope > .tasks-head');
  if (oldHead && oldBody) {
    const top = oldBody.scrollTop;
    oldHead.replaceWith(head);
    oldBody.replaceWith(body);
    body.scrollTop = top;
  } else {
    const form = addForm();
    page.replaceChildren(head, body, form);
    fitAdd(form.querySelector('textarea')!);
  }
}

function statusLine(): string {
  const s = leaderStatus();
  if (!statuses.length) return 'Việc cần làm, bản tin sáng, tự làm lúc bạn vắng';
  if (!s) return statuses.some((x) => !x.enabled) ? 'Trợ lý đang tắt' : 'Chưa xác định máy trợ lý';
  const parts = [`Máy ${s.machine}`, `bản tin ${s.briefAt}`];
  if (s.running.length) parts.push('đang tự làm một việc');
  else if (s.waitReason) parts.push(`chờ: ${s.waitReason}`);
  parts.push(`${s.runsToday}/${s.maxRunsPerDay} lượt hôm nay`);
  return parts.join(' · ');
}

function discordState(): string {
  const on = statuses.filter((s) => s.discord).map((s) => s.machine);
  if (!on.length) return 'chưa nối';
  return on.length === statuses.length ? 'đã nối' : `mới có máy ${on.join(', ')}`;
}

// Ghi URL webhook vào mọi máy đang nối (mỗi máy lưu ở discord.json riêng), để máy dự phòng cũng gửi được.
async function setDiscord() {
  const v = await ctx.askText('URL webhook Discord (Cài đặt kênh → Tích hợp → Webhook → Sao chép URL). Để trống = tắt', '');
  if (v === null) return;
  const agents = ctx.agents();
  const res = await Promise.all(
    agents.map((a) =>
      a.post('/api/assistant/discord', { webhook: v.trim() || null }).then(
        () => null,
        (e) => `máy ${a.machine}: ${(e as Error).message}`,
      ),
    ),
  );
  const errs = res.filter(Boolean);
  if (errs.length) ctx.toast('Chưa lưu được', errs.join(' · '));
  else if (v.trim()) {
    ctx.toast('Đã nối Discord', `Lưu trên máy ${agents.map((a) => a.machine).join(', ')}. Đang gửi tin thử…`);
    await loadStatus();
    await testDiscord();
  } else ctx.toast('Đã tắt Discord', `Trên máy ${agents.map((a) => a.machine).join(', ')}.`);
  await loadStatus();
}

async function testDiscord() {
  const a = leaderAgent() ?? ctx.agents().find((x) => statuses.find((s) => s.machine === x.machine)?.discord);
  if (!a) return ctx.toast('Không gửi được', 'Không nối được máy trợ lý.');
  try {
    await a.post('/api/assistant/discord', { test: true });
    ctx.toast('Đã gửi tin thử', `Từ máy ${a.machine}, xem kênh Discord.`);
  } catch (e) {
    ctx.toast('Không gửi được', (e as Error).message);
  }
}

function showIdleHours() {
  const s = leaderStatus();
  if (!s) return ctx.toast('Chưa có số liệu', 'Không nối được máy trợ lý.');
  const ranges = (hs: number[]) => {
    if (!hs.length) return 'không có';
    const out: string[] = [];
    let a = hs[0];
    let b = hs[0];
    for (const h of [...hs.slice(1), -1]) {
      if (h === b + 1) b = h;
      else {
        out.push(`${a}h–${b + 1}h`);
        a = b = h;
      }
    }
    return out.join(', ');
  };
  ctx.toast('Giờ trống', `Ngày thường: ${ranges(s.idleHours.weekday)}. Cuối tuần: ${ranges(s.idleHours.weekend)}. Trợ lý chỉ tự làm trong giờ này, khi bạn đã im ít nhất một lúc và hạn mức còn trong ngân sách.`);
}

async function trigger(body: Record<string, unknown>, ok: string) {
  const a = leaderAgent();
  if (!a) return ctx.toast('Không chạy được', 'Không nối được máy trợ lý.');
  try {
    await a.post('/api/assistant/trigger', body);
    ctx.toast(ok, `Trên máy ${a.machine}. Session hiện trong danh sách bên trái (nhãn trợ-lý).`);
    setTimeout(() => void loadStatus(), 3000);
  } catch (e) {
    ctx.toast('Không chạy được', (e as Error).message);
  }
}

function fitAdd(t: HTMLTextAreaElement) {
  t.style.height = 'auto';
  t.style.height = `${Math.min(160, t.scrollHeight)}px`;
}

async function refine(body: Record<string, unknown>) {
  try {
    return await ctx.post<{ id: string }>('/api/library/todo-refine', body);
  } catch (e) {
    ctx.toast('Không lưu được', (e as Error).message);
    return null;
  }
}

// Ô thêm việc ở đáy trang, cùng kiểu ô nhập của khung chat. Gõ tự do: việc được lưu ngay, Claude soạn lại ở nền
// (src/refine.ts) và hỏi thêm nếu thiếu. Enter = thêm, Shift+Enter = xuống dòng.
function addForm(): HTMLElement {
  const { el } = ctx;
  const form = el('form', 'composer as-composer');
  const box = el('div', 'composer-box');
  const input = el('textarea', 'as-add-input');
  input.rows = 1;
  input.maxLength = 4000;
  input.placeholder = 'Thêm việc, cứ gõ tự do…';
  input.setAttribute('aria-label', 'Việc cần làm mới');
  input.autocomplete = 'off';
  input.enterKeyHint = 'send';
  input.value = addText;
  const add = el('button', 'send-btn');
  add.type = 'submit';
  add.title = 'Thêm việc';
  add.setAttribute('aria-label', 'Thêm việc');
  add.innerHTML = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>';
  box.append(input, add);
  form.append(box);
  const set = (v: string) => {
    input.value = addText = v;
    fitAdd(input);
  };
  input.oninput = () => {
    addText = input.value;
    fitAdd(input);
  };
  input.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    form.requestSubmit();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    set('');
    input.focus();
    const r = await refine({ text });
    if (r) document.getElementById(`todo-${r.id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    else if (!input.value) set(text);
  };
  return form;
}

// ---------- Bản tin ----------

function briefSection(body: HTMLElement, lib: Library) {
  const { el, button } = ctx;
  const dates = Object.values(lib.briefs ?? {})
    .filter((b) => !b.deleted && b.text)
    .map((b) => b.date)
    .sort()
    .reverse();
  const today = localDate();
  let date = view!.brief && dates.includes(view!.brief) ? view!.brief : dates[0];
  if (date && date !== today && !view!.brief) date = dates[0];
  const box = el('section', 'as-card as-brief');
  const top = el('div', 'as-card-head');
  top.append(el('h3', 'cl-section', date ? `Bản tin ${dateLabel(date)}` : 'Bản tin sáng'));
  if (dates.length > 1 && date) {
    const i = dates.indexOf(date);
    const prev = button('‹', 'icon-btn', () => ((view!.brief = dates[i + 1]), render()));
    prev.disabled = i >= dates.length - 1;
    prev.setAttribute('aria-label', 'Bản tin trước');
    const next = button('›', 'icon-btn', () => ((view!.brief = dates[i - 1]), render()));
    next.disabled = i <= 0;
    next.setAttribute('aria-label', 'Bản tin sau');
    top.append(prev, next);
  }
  box.append(top);
  const b = date ? lib.briefs[date] : undefined;
  if (!b || date !== today) {
    const s = leaderStatus();
    const hint = el('p', 'task-hint', `Chưa có bản tin hôm nay${s ? `, trợ lý soạn lúc ${s.briefAt}` : ''}.`);
    const now = button('Soạn ngay', 'ghost-btn', () => void trigger({ what: 'brief' }, 'Đang soạn bản tin'));
    const row = el('div', 'as-row');
    row.append(hint, now);
    box.append(row);
  }
  if (b) {
    const text = el('div', 'msg-assistant as-brief-text');
    text.innerHTML = ctx.md(b.text);
    box.append(text);
    const foot = el('div', 'as-meta');
    foot.append(el('span', '', `Soạn lúc ${when(b.createdAt)} · máy ${b.machine}`));
    foot.append(button('Nhật ký hôm qua', 'link-btn', () => void (location.hash = `#worklog/${localDate(new Date(date + 'T00:00:00').getTime() - 43_200_000)}`)));
    if (b.session) foot.append(button('Mở session', 'link-btn', () => ctx.openSession(b.machine, b.session!)));
    box.append(foot);
  }
  body.append(box);
}

// ---------- Lượt tự làm ----------

function reviewSection(body: HTMLElement, lib: Library) {
  const { el } = ctx;
  const runs = Object.entries(lib.runs ?? {}).filter(([, r]) => !r.deleted);
  const running = runs.filter(([, r]) => r.status === 'running');
  const waiting = runs.filter(([, r]) => r.status !== 'running' && !r.review).sort((a, b) => b[1].startedAt - a[1].startedAt);
  if (!running.length && !waiting.length) return;
  if (waiting.length) {
    body.append(el('h3', 'cl-section', `Trợ lý đã làm, chờ bạn duyệt (${waiting.length})`));
    const list = el('div', 'habit-list');
    for (const [id, r] of waiting) list.append(runCard(id, r, lib));
    body.append(list);
  }
  if (running.length) {
    body.append(el('h3', 'cl-section', 'Đang tự làm'));
    const list = el('div', 'habit-list');
    for (const [id, r] of running) list.append(runCard(id, r, lib));
    body.append(list);
  }
}

function runCard(id: string, r: LibraryRun, lib: Library): HTMLElement {
  const { el, button } = ctx;
  const t = lib.todos?.[r.todo];
  const card = el('article', `habit-card as-run is-${r.status}`);
  const head = el('div', 'as-card-head');
  head.append(el('b', 'as-run-title', t?.text ?? '(việc đã xoá)'), el('span', `habit-mark as-st-${r.status}`, RUN_LABEL[r.status]));
  card.append(head);
  const took = r.endedAt ? ` · ${Math.max(1, Math.round((r.endedAt - r.startedAt) / 60_000))} phút` : '';
  card.append(el('div', 'as-meta', `${when(r.startedAt)} · máy ${r.machine}${took}${r.prev ? ' · làm lại' : ''}`));
  if (r.summary) {
    const s = el('div', 'msg-assistant as-run-text');
    s.innerHTML = ctx.md(r.summary);
    card.append(s);
  }
  if (r.output) card.append(el('div', 'as-meta as-output', `Kết quả: ${r.output}`));
  const actions = el('div', 'as-actions');
  if (r.status !== 'running') {
    const stars = el('div', 'as-stars');
    stars.setAttribute('role', 'radiogroup');
    stars.setAttribute('aria-label', 'Chấm điểm');
    for (let i = 1; i <= 5; i++) {
      const s = button(i <= (r.rating ?? 0) ? '★' : '☆', 'as-star', () => void review(id, { rating: r.rating === i ? 0 : i }));
      s.setAttribute('role', 'radio');
      s.setAttribute('aria-checked', String(r.rating === i));
      s.setAttribute('aria-label', `${i} sao`);
      stars.append(s);
    }
    actions.append(stars);
    const verdict = (v: RunReview, feedback?: string) => void review(id, { review: v, ...(feedback !== undefined ? { feedback } : {}) });
    actions.append(
      button(r.status === 'done' ? 'Duyệt, xong việc' : 'Đã xem', 'primary-btn', () => verdict('approved')),
      button('Làm lại…', 'ghost-btn', async () => {
        const fb = await ctx.askText('Góp ý để trợ lý làm lại (lượt sau chạy tiếp đúng session này)', r.feedback ?? '');
        if (fb !== null) verdict('redo', fb);
      }),
      button('Bỏ', 'ghost-btn', () => verdict('rejected')),
    );
  }
  actions.append(button('Mở session', 'link-btn', () => ctx.openSession(r.machine, r.session)));
  card.append(actions);
  return card;
}

// ---------- Việc cần làm ----------

function sortTodos(a: LibraryTodo, b: LibraryTodo): number {
  const today = localDate();
  const late = (t: LibraryTodo) => (t.due && t.due <= today ? 0 : 1);
  return (
    late(a) - late(b) ||
    (a.rank || 999) - (b.rank || 999) ||
    PRIORITY_ORDER[a.priority ?? 'medium'] - PRIORITY_ORDER[b.priority ?? 'medium'] ||
    (a.due ?? '9999').localeCompare(b.due ?? '9999') ||
    a.createdAt - b.createdAt
  );
}

function todoSection(body: HTMLElement, lib: Library) {
  const { el, button } = ctx;
  const all = Object.entries(lib.todos ?? {}).filter(([, t]) => !t.deleted);
  const suggested = all.filter(([, t]) => t.status === 'suggested').sort((a, b) => b[1].createdAt - a[1].createdAt);
  const open = all.filter(([, t]) => t.status === 'open').sort((a, b) => sortTodos(a[1], b[1]));
  const done = all.filter(([, t]) => t.status === 'done' || t.status === 'dropped').sort((a, b) => (b[1].doneAt ?? 0) - (a[1].doneAt ?? 0));

  if (suggested.length) {
    body.append(el('h3', 'cl-section', `Gợi ý (${suggested.length})`));
    body.append(el('p', 'task-hint', 'Rút từ việc đang làm dở trong Nhật ký. Không nhận thì tự ẩn sau 3 ngày.'));
    const list = el('div', 'habit-list');
    for (const [id, t] of suggested) {
      const card = el('article', 'habit-card as-suggest');
      card.id = `todo-${id}`;
      card.append(el('b', '', t.text));
      if (t.why) card.append(el('div', 'as-meta', t.why));
      const row = el('div', 'as-actions');
      row.append(
        button('Nhận', 'primary-btn', () => void saveTodo({ id, status: 'open' })),
        button('Xử lí…', 'ghost-btn', () => handleTodo(id)),
        button('Bỏ', 'ghost-btn', () => void saveTodo({ id, status: 'dropped' })),
      );
      card.append(row);
      list.append(card);
    }
    body.append(list);
  }

  body.append(el('h3', 'cl-section', `Việc cần làm (${open.length})`));
  if (!open.length) body.append(el('p', 'task-empty', 'Chưa có việc nào. Gõ vào ô dưới, hoặc nói với Claude ở bất kỳ session nào: "nhắc tôi…".'));
  else {
    body.append(el('p', 'task-hint', 'Thứ tự do trợ lý xếp mỗi sáng. Việc không cấm tự làm sẽ được trợ lý làm thử vào giờ trống, theo thứ tự này.'));
    const list = el('div', 'as-todos');
    for (const [id, t] of open) list.append(todoRow(id, t, lib));
    body.append(list);
  }
  if (done.length) {
    const toggle = button(view!.showDone ? `Ẩn việc đã xong (${done.length})` : `Việc đã xong (${done.length}) ›`, 'link-btn habit-toggle', () => ((view!.showDone = !view!.showDone), render()));
    body.append(toggle);
    if (view!.showDone) {
      const list = el('div', 'as-todos');
      for (const [id, t] of done.slice(0, 50)) list.append(todoRow(id, t, lib));
      body.append(list);
    }
  }
}

function lastRun(lib: Library, todo: string): LibraryRun | undefined {
  return Object.values(lib.runs ?? {})
    .filter((r) => !r.deleted && r.todo === todo)
    .sort((a, b) => b.startedAt - a.startedAt)[0];
}

function todoRow(id: string, t: LibraryTodo, lib: Library): HTMLElement {
  const { el, button } = ctx;
  const row = el('div', `as-todo${t.status === 'done' || t.status === 'dropped' ? ' is-done' : ''}${view?.focus === id ? ' is-focus' : ''}`);
  row.id = `todo-${id}`;
  const check = el('input', 'as-check');
  check.type = 'checkbox';
  check.checked = t.status === 'done';
  check.setAttribute('aria-label', `Xong: ${t.text}`);
  check.onchange = () => void saveTodo({ id, status: check.checked ? 'done' : 'open' });
  const main = el('div', 'as-todo-main');
  main.append(el('div', 'as-todo-text', t.text));
  const chips = el('div', 'as-chips');
  const chip = (text: string, cls = '') => chips.append(el('span', `as-chip ${cls}`, text));
  const today = localDate();
  if (t.rank) chip(`#${t.rank}`, 'rank');
  if (t.due) chip(t.due < today ? `quá hạn ${dateLabel(t.due)}` : `hạn ${dateLabel(t.due)}`, t.due <= today ? 'late' : '');
  if (t.priority && t.priority !== 'medium') chip(PRIORITY_LABEL[t.priority], `p-${t.priority}`);
  if (t.auto === 'yes') chip('nên tự làm', 'auto');
  if (t.auto === 'no') chip('chỉ nhắc');
  if (t.project) chip(lib.projectDefs?.[t.project]?.name ?? 'dự án');
  if (t.remindAt && (!t.reminded || t.reminded < t.remindAt)) chip(`nhắc ${when(t.remindAt)}`);
  const run = lastRun(lib, id);
  if (run) chip(`trợ lý: ${RUN_LABEL[run.status].toLowerCase()}${run.review === 'redo' ? ', chờ làm lại' : ''}`, `run-${run.status}`);
  if (t.source === 'claude') chip('Claude thêm');
  if (t.sessions?.length) chip(`${t.sessions.length} session đã mở`);
  if (chips.childElementCount) main.append(chips);
  if (t.doneWhy) main.append(el('div', 'as-meta', `Tự đóng${t.doneLog ? ` theo Nhật ký ${dateLabel(t.doneLog)}` : ''}: ${t.doneWhy}`));
  if (t.refine) main.append(refineBox(id, t));
  if (t.notes) {
    const n = el('div', 'msg-assistant as-notes');
    n.innerHTML = ctx.md(t.notes);
    main.append(n);
  }
  const more = button('⋯', 'icon-btn', () => ctx.showMenu(more, () => todoMenu(id), clip(t.text, 40)));
  more.setAttribute('aria-label', 'Tuỳ chọn');
  if (t.status === 'open') {
    const go = button('Xử lí', 'ghost-btn as-do', () => handleTodo(id));
    go.title = 'Mở session mới để xử lí việc này';
    row.append(check, main, go, more);
  } else row.append(check, main, more);
  return row;
}

// Claude đang soạn lại / cần hỏi thêm / soạn lỗi. Một câu có sẵn lựa chọn thì trả lời ngay tại dòng việc.
function refineBox(id: string, t: LibraryTodo): HTMLElement {
  const { el, button } = ctx;
  const f = t.refine!;
  const box = el('div', `as-refine is-${f.state}`);
  // Agent tắt giữa chừng thì trạng thái "đang soạn" kẹt lại: quá 3 phút coi như lỗi.
  if (f.state === 'running' && Date.now() - f.at < 3 * 60_000) {
    box.append(el('span', 'as-meta', 'Claude đang soạn lại…'));
    return box;
  }
  if (f.state === 'ask' && f.questions?.length) {
    const qs = f.questions;
    for (const x of qs) box.append(el('div', 'as-q', x.q));
    const row = el('div', 'as-actions');
    const quick = qs.length === 1 ? qs[0].options : [];
    for (const o of quick) row.append(button(o, 'ghost-btn as-opt', () => void refine({ id, answers: [{ q: qs[0].q, a: o }] })));
    row.append(button(quick.length ? 'Khác…' : 'Trả lời…', quick.length ? 'ghost-btn as-opt' : 'primary-btn', () => answerDialog(id, t, qs)));
    row.append(button('Bỏ qua', 'link-btn', () => void refine({ id, skip: true })));
    box.append(row);
    return box;
  }
  const row = el('div', 'as-actions');
  const why = el('span', 'as-meta', 'Chưa soạn lại được, đang giữ nguyên câu bạn gõ.');
  if (f.error) why.title = f.error;
  row.append(why, button('Thử lại', 'link-btn', () => void refine({ id })), button('Để nguyên', 'link-btn', () => void refine({ id, skip: true })));
  box.append(row);
  return box;
}

// Khung hộp thoại dùng chung của trang: tiêu đề, nội dung, Huỷ / nút chính; chạm ra ngoài hoặc Esc thì đóng.
function formDialog(title: string, okLabel: string, submit: () => Promise<boolean>) {
  const { el, button } = ctx;
  const dlg = el('dialog', 'ask-text as-do-dlg');
  const form = el('form');
  form.method = 'dialog';
  const body = el('div', 'as-fields');
  const ok = el('button', 'primary-btn', okLabel);
  ok.type = 'submit';
  const actions = el('div', 'ask-text-actions');
  actions.append(button('Huỷ', 'ghost-btn', () => dlg.close()), ok);
  form.append(el('div', 'ask-text-label', title), body, actions);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (ok.disabled) return;
    ok.disabled = true;
    if (await submit()) dlg.close();
    ok.disabled = false;
  };
  form.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
  };
  dlg.onclick = (e) => {
    if (e.target === dlg) dlg.close();
  };
  dlg.onclose = () => dlg.remove();
  dlg.append(form);
  document.body.append(dlg);
  dlg.showModal();
  return body;
}

function field(label: string, input: HTMLElement): HTMLElement {
  const f = ctx.el('label', 'as-field');
  f.append(ctx.el('span', 'as-meta', label), input);
  return f;
}

// Trả lời câu hỏi của Claude: bấm lựa chọn là điền vào ô, sửa thêm được.
function answerDialog(id: string, t: LibraryTodo, qs: TodoQuestion[]) {
  const { el, button } = ctx;
  const inputs = qs.map(() => {
    const i = el('textarea', 'as-do-extra as-answer');
    i.rows = 2;
    return i;
  });
  const body = formDialog(clip(t.text, 80), 'Gửi', async () => {
    const answers = qs.map((x, i) => ({ q: x.q, a: inputs[i].value.trim() })).filter((x) => x.a);
    if (!answers.length) {
      inputs[0].focus();
      return false;
    }
    return !!(await refine({ id, answers }));
  });
  qs.forEach((x, i) => {
    const opts = el('div', 'as-actions');
    for (const o of x.options) opts.append(button(o, 'ghost-btn as-opt', () => ((inputs[i].value = o), inputs[i].focus())));
    inputs[i].setAttribute('aria-label', x.q);
    body.append(el('div', 'as-q', x.q), ...(x.options.length ? [opts] : []), inputs[i]);
  });
  inputs[0].focus();
}

// Sửa mọi thứ của một việc trong một hộp.
const toInput = (at: number) => `${localDate(at)}T${hm(at)}`;
function editTodo(id: string) {
  const t = ctx.library().todos?.[id];
  if (!t) return;
  const { el } = ctx;
  const text = el('textarea', 'as-do-extra as-edit-text');
  text.rows = 2;
  text.maxLength = 300;
  text.value = t.text;
  const notes = el('textarea', 'as-do-extra');
  notes.rows = 5;
  notes.maxLength = 4000;
  notes.placeholder = 'Yêu cầu chi tiết cho trợ lý, link…';
  notes.value = t.notes ?? '';
  const input = (type: string, value: string) => Object.assign(el('input'), { type, value });
  const select = (opts: [string, string][], value: string) => {
    const s = el('select', 'as-do-place');
    for (const [v, l] of opts) s.append(new Option(l, v));
    s.value = value;
    return s;
  };
  const due = input('date', t.due ?? '');
  const remind = input('datetime-local', t.remindAt ? toInput(t.remindAt) : '');
  const prio = select(PRIORITIES.map((p) => [p, PRIORITY_LABEL[p]]), t.priority ?? 'medium');
  const auto = select(AUTOS.map((a) => [a, AUTO_LABEL[a][0]]), t.auto);
  const project = select(projectOptions(ctx.library()).map((o) => [o.value, o.label]), t.project ?? '');
  const body = formDialog('Sửa việc', 'Lưu', async () => {
    if (!text.value.trim()) {
      text.focus();
      return false;
    }
    // Chỉ gửi trường đã đổi: lưu lại giờ nhắc cũ sẽ làm nó kêu lần nữa.
    const b: Record<string, unknown> = {};
    if (text.value !== t.text) b.text = text.value;
    if (notes.value !== (t.notes ?? '')) b.notes = notes.value;
    if (due.value !== (t.due ?? '')) b.due = due.value;
    if (remind.value !== (t.remindAt ? toInput(t.remindAt) : '')) b.remindAt = remind.value;
    if (prio.value !== (t.priority ?? 'medium')) b.priority = prio.value;
    if (auto.value !== t.auto) b.auto = auto.value;
    if (project.value !== (t.project ?? '')) b.project = project.value;
    return !Object.keys(b).length || !!(await saveTodo({ id, ...b }));
  });
  const grid = el('div', 'as-field-grid');
  grid.append(field('Hạn', due), field('Nhắc lúc', remind), field('Ưu tiên', prio), field('Trợ lý tự làm', auto), field('Làm ở dự án', project));
  body.append(field('Việc cần làm', text), field('Ghi chú', notes), grid);
  if (t.raw && t.raw !== t.text) {
    const d = el('details', 'as-do-preview');
    d.append(el('summary', '', 'Câu bạn đã gõ'), el('pre', '', t.raw));
    body.append(d);
  }
  text.focus();
}

const PRIORITIES: TaskPriority[] = ['urgent', 'high', 'medium', 'low'];
const AUTOS: TodoAuto[] = ['auto', 'yes', 'no'];
const projectOptions = (lib: Library) => [
  { value: '', label: 'Không gắn' },
  ...Object.entries(lib.projectDefs ?? {})
    .filter(([, p]) => !p.deleted)
    .sort((a, b) => a[1].order - b[1].order)
    .map(([value, p]) => ({ value, label: p.name })),
];

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function atTime(daysFromNow: number, h: number, m = 0) {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + daysFromNow, h, m).getTime();
}

// Vẽ lại sau mỗi lần chỉnh nên luôn đọc việc từ library.
function todoMenu(id: string): MenuItem[] {
  const lib = ctx.library();
  const t = lib.todos?.[id];
  if (!t || t.deleted) return ['Việc này đã bị xoá'];
  const save = (b: Record<string, unknown>) => saveTodo({ id, ...b });
  const today = localDate();
  const tomorrow = localDate(Date.now() + 86_400_000);
  const remind = (label: string, title: string, at: number) => ({ label, title, on: t.remindAt === at, run: () => save({ remindAt: at }) });
  const sessions = [...(t.sessions ?? [])].reverse();
  const openRun = (s: { machine: string; session: string }) => ctx.openSession(s.machine, s.session);
  const closed = t.status === 'done' || t.status === 'dropped';
  return [
    {
      tiles: [
        { label: 'Sửa', title: 'Sửa nội dung, ghi chú và mọi thiết lập', icon: 'edit', run: () => editTodo(id) },
        { label: 'Xử lí', title: 'Mở session mới với prompt soạn sẵn', icon: 'chat', run: () => handleTodo(id) },
        { label: 'Trợ lý làm', title: 'Session tự chạy ngay, không chờ giờ trống', icon: 'bot', run: () => void trigger({ what: 'run', todo: id }, 'Trợ lý bắt đầu làm') },
        { label: 'Soạn lại', title: 'Claude viết lại việc này cho gọn, đủ thông tin', icon: 'sparkle', run: () => void refine({ id, text: [t.text, t.notes].filter(Boolean).join('\n') }) },
      ],
    },
    {
      label: 'Hạn',
      icon: 'calendar',
      sub: t.due ? dateLabel(t.due) : undefined,
      seg: [
        { label: 'Hôm nay', on: t.due === today, run: () => save({ due: today }) },
        { label: 'Mai', on: t.due === tomorrow, run: () => save({ due: tomorrow }) },
        {
          label: 'Chọn ngày',
          icon: 'calendar',
          on: !!t.due && t.due !== today && t.due !== tomorrow,
          run: async () => {
            const v = await ctx.askText('Hạn', t.due ?? localDate(Date.now() + 2 * 86_400_000), 'date');
            if (v !== null) await save({ due: v });
          },
        },
        ...(t.due ? [{ label: 'Bỏ hạn', icon: 'close' as const, run: () => save({ due: '' }) }] : []),
      ],
    },
    {
      label: 'Nhắc',
      icon: 'bell',
      sub: t.remindAt ? when(t.remindAt) : undefined,
      seg: [
        { label: '+1 giờ', title: 'Nhắc sau 1 giờ', run: () => save({ remindAt: Date.now() + 3_600_000 }) },
        ...(atTime(0, 18) > Date.now() ? [remind('18h', '18:00 hôm nay', atTime(0, 18))] : []),
        remind('8h mai', '8:00 sáng mai', atTime(1, 8)),
        {
          label: 'Chọn giờ',
          icon: 'calendar',
          run: async () => {
            const v = await ctx.askText('Nhắc lúc', toInput(t.remindAt ?? atTime(1, 9)), 'datetime-local');
            if (v !== null) await save({ remindAt: v });
          },
        },
        ...(t.remindAt ? [{ label: 'Bỏ nhắc', icon: 'close' as const, run: () => save({ remindAt: null }) }] : []),
      ],
    },
    { label: 'Ưu tiên', icon: 'flag', seg: PRIORITIES.map((p) => ({ label: PRIORITY_LABEL[p], on: (t.priority ?? 'medium') === p, run: () => save({ priority: p }) })) },
    { label: 'Tự làm', icon: 'bot', seg: AUTOS.map((a) => ({ label: AUTO_LABEL[a][0], title: AUTO_LABEL[a][1], on: t.auto === a, run: () => save({ auto: a }) })) },
    { label: 'Dự án', icon: 'folder', options: projectOptions(lib), value: t.project ?? '', pick: (project) => save({ project }) },
    ...(sessions.length
      ? [{ label: 'Session đã mở', icon: 'link' as const, value: String(sessions.length), items: () => sessions.map((s) => ({ label: when(s.at), sub: `máy ${s.machine}`, run: () => openRun(s) })) }]
      : []),
    {
      row: [
        closed
          ? { label: 'Mở lại', icon: 'repeat', run: () => void save({ status: 'open' }) }
          : { label: 'Bỏ việc này', title: 'Không làm nữa, vẫn xem lại được trong Việc đã xong', icon: 'archive', run: () => void save({ status: 'dropped' }) },
        { label: 'Xoá', icon: 'trash', danger: true, run: () => void save({ deleted: true }) },
      ],
    },
  ];
}

// ---------- Xử lí một việc trong session mới ----------

type Place = { machine: string; cwd: string | null; label: string };

// Nơi có thể mở session cho việc này, nơi hợp nhất đứng đầu: thư mục đã ghi trên việc, gốc dự án trên các máy đang nối
// (máy đang mở trang trước), không có thì session tự do.
function placesFor(t: LibraryTodo, lib: Library): Place[] {
  const online = ctx.agents().map((a) => a.machine);
  const self = ctx.selfMachine();
  const machines = [...new Set([self, ...online])].filter((m) => online.includes(m) || m === self);
  const out: Place[] = [];
  if (t.cwd && t.machine && machines.includes(t.machine)) out.push({ machine: t.machine, cwd: t.cwd, label: `Máy ${t.machine} · ${t.cwd}` });
  const p = t.project ? lib.projectDefs?.[t.project] : undefined;
  if (p && !p.deleted)
    for (const m of machines)
      for (const r of p.roots.filter((x) => x.machine === m)) out.push({ machine: m, cwd: r.path, label: `Máy ${m} · ${p.name} (${r.path})` });
  for (const m of machines) out.push({ machine: m, cwd: null, label: `Máy ${m} · session tự do` });
  return out;
}

function promptFor(id: string, t: LibraryTodo, lib: Library): string {
  const project = t.project ? lib.projectDefs?.[t.project]?.name : undefined;
  const info = [t.due ? `Hạn: ${t.due}` : '', t.priority ? `Ưu tiên: ${PRIORITY_LABEL[t.priority]}` : '', project ? `Dự án: ${project}` : '', t.why ? `Nguồn: ${t.why}` : '']
    .filter(Boolean)
    .join(' · ');
  const run = lastRun(lib, id);
  return [
    `Xử lí việc này trong danh sách Trợ lý của ClaudeMon (mã ${id}):`,
    '',
    t.text,
    t.notes ? `\n${t.notes}` : '',
    info,
    run?.summary ? `\nTrợ lý đã tự làm thử (${RUN_LABEL[run.status].toLowerCase()}): ${run.summary.replace(/\s+/g, ' ').trim()}${run.output ? ` Kết quả ở: ${run.output}` : ''}` : '',
    '',
    'Làm cùng tôi: xem bối cảnh (lịch sử chat, code, tài liệu liên quan), phần nào làm được thì làm luôn, chỗ cần tôi quyết thì hỏi ngắn gọn.',
    `Xong việc thì gọi todo_update (id: "${id}", status: "done"). Thấy việc không còn cần làm thì hỏi tôi trước khi đặt dropped.`,
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Hộp "Xử lí": xem prompt soạn sẵn, thêm ý của mình, chọn nơi chạy; Gửi = mở session và gửi luôn,
// Sửa cả prompt = điền vào ô nhập của session mới để tự sửa, Trợ lý tự làm = session tự chạy như lúc vắng.
export function handleTodo(id: string) {
  const lib = ctx.library();
  const t = lib.todos?.[id];
  if (!t || t.deleted) return;
  const { el, button } = ctx;
  const places = placesFor(t, lib);
  const base = promptFor(id, t, lib);

  const dlg = el('dialog', 'ask-text as-do-dlg');
  const form = el('form');
  form.method = 'dialog';
  form.append(el('div', 'ask-text-label', `Xử lí: ${t.text}`));

  const where = el('select', 'as-do-place');
  where.setAttribute('aria-label', 'Mở session ở đâu');
  places.forEach((p, i) => where.append(new Option(p.label, String(i))));
  const whereRow = el('label', 'as-do-row');
  whereRow.append(el('span', 'as-meta', 'Mở ở'), where);
  form.append(whereRow);

  const details = el('details', 'as-do-preview');
  details.append(el('summary', '', 'Prompt soạn sẵn'), el('pre', '', base));
  form.append(details);

  const extra = el('textarea', 'as-do-extra');
  extra.rows = 3;
  extra.placeholder = 'Thêm ý của bạn (không bắt buộc): yêu cầu riêng, giới hạn, hướng làm…';
  extra.setAttribute('aria-label', 'Thêm ý của bạn');
  form.append(extra);

  const err = el('div', 'as-do-err');
  err.hidden = true;
  const text = () => (extra.value.trim() ? `${base}\n\nÝ thêm của tôi:\n${extra.value.trim()}` : base);
  const place = () => places[Number(where.value)] ?? places[0];
  const accept = () => (t.status === 'suggested' ? { status: 'open' } : {});

  const send = el('button', 'primary-btn', 'Gửi');
  send.type = 'submit';
  const edit = button('Sửa cả prompt', 'ghost-btn', () => {
    const p = place();
    dlg.close();
    if (t.status === 'suggested') void saveTodo({ id, status: 'open' });
    ctx.newSession(p.machine, p.cwd, text());
  });
  edit.title = 'Điền prompt vào ô nhập của session mới để sửa rồi tự gửi';
  const auto = button('Trợ lý tự làm', 'link-btn', () => {
    dlg.close();
    if (t.status === 'suggested') void saveTodo({ id, status: 'open' });
    void trigger({ what: 'run', todo: id }, 'Trợ lý bắt đầu làm');
  });
  auto.title = 'Session tự chạy như lúc bạn vắng: không hỏi quyền, chặn việc nguy hiểm, xong thì báo cáo để duyệt';
  const cancel = button('Huỷ', 'ghost-btn', () => dlg.close());
  const actions = el('div', 'ask-text-actions as-do-actions');
  actions.append(auto, el('span', 'as-do-gap'), cancel, edit, send);
  form.append(err, actions);

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    send.disabled = true;
    err.hidden = true;
    const p = place();
    try {
      const session = await ctx.startSession(p.machine, p.cwd, text());
      dlg.close();
      void saveTodo({ id, ...accept(), link: { machine: p.machine, session } });
    } catch (x) {
      err.textContent = (x as Error).message;
      err.hidden = false;
    } finally {
      busy = false;
      send.disabled = false;
    }
  };
  extra.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
  };
  dlg.onclick = (e) => {
    if (e.target === dlg) dlg.close();
  };
  dlg.onclose = () => dlg.remove();
  dlg.append(form);
  document.body.append(dlg);
  dlg.showModal();
  extra.focus();
}
