// Nút nhanh (quick action) trên thanh prompt: một hàng chip ngay trên ô nhập.
// Bấm chip: nút "gửi ngay" gửi luôn khi ô nhập đang trống; còn lại (hoặc ô nhập đã có chữ) thì điền nội dung vào đầu ô nhập
// để viết tiếp (vd "về dev, tạo branch mới, " + "fix issue 721"). Chuột phải / nhấn giữ chip: sửa, đổi chỗ, xoá.
// Nút lưu trong library (đồng bộ giữa các máy); nút gắn dự án chỉ hiện ở session thuộc dự án đó.
import type { Library, LibraryQuickAction } from '../src/protocol.ts';
import type { MenuItem } from './menu.ts';


export interface QuickCtx {
  library(): Library;
  // Gọi agent của máy đang phục vụ trang (nơi ghi library); áp luôn library trả về.
  post<T = any>(path: string, body: unknown): Promise<T>;
  // Dự án tự tạo của session đang mở (hoặc bản nháp theo thư mục đã chọn); null nếu không thuộc dự án nào.
  currentProject(): string | null;
  input(): HTMLTextAreaElement;
  autosize(): void;
  send(): void;
  button(text: string, cls: string, onClick: () => void): HTMLButtonElement;
  showMenu(anchor: HTMLElement, items: MenuItem[] | (() => MenuItem[]), heading?: string): void;
  toast(title: string, body: string): void;
}

let ctx: QuickCtx;
let bar: HTMLElement;

export function setupQuick(c: QuickCtx, el: HTMLElement) {
  ctx = c;
  bar = el;
}

type Entry = [string, LibraryQuickAction];

const live = (): Entry[] =>
  Object.entries(ctx.library().quickActions ?? {})
    .filter(([, q]) => !q.deleted)
    .sort(([, a], [, b]) => a.order - b.order || a.label.localeCompare(b.label, 'vi'));

// Nút hiện cho session đang mở: nút chung + nút của dự án hiện tại.
function visible(): Entry[] {
  const p = ctx.currentProject();
  return live().filter(([, q]) => !q.project || q.project === p);
}

let observer: ResizeObserver | null = null;

export function renderQuick() {
  if (!bar) return;
  hideTip();
  const items = visible();
  const chips = items.map(([id, q]) => {
    const b = ctx.button(q.label, 'quick-chip' + (q.send ? ' send' : ''), () => {
      hideTip();
      run(q);
    });
    b.dataset.id = id;
    b.setAttribute('aria-label', `${q.label}: ${q.desc || q.text}`);
    b.addEventListener('pointerdown', (e) => e.preventDefault()); // giữ bàn phím điện thoại đang mở
    b.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      hideTip();
      chipMenu(b, id, q, items);
    });
    // Rê chuột (máy tính) hoặc focus bằng bàn phím: hiện khung chi tiết. Điện thoại không có hover: nhấn giữ mở menu có mô tả.
    b.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && showTip(b, q));
    b.addEventListener('pointerleave', hideTip);
    b.addEventListener('focus', () => b.matches(':focus-visible') && showTip(b, q));
    b.addEventListener('blur', hideTip);
    return b;
  });
  const more = ctx.button('⋯', 'quick-chip quick-more', () => moreMenu(more, items));
  more.hidden = true;
  const add = ctx.button(items.length ? '+' : '+ Nút nhanh', 'quick-chip quick-add', () => openQuickDialog(null));
  add.title = 'Thêm nút nhanh';
  add.setAttribute('aria-label', 'Thêm nút nhanh');
  bar.replaceChildren(...chips, more, add);
  layout();
  if (!observer) {
    observer = new ResizeObserver(() => layout());
    observer.observe(bar);
  }
}

// Hiện được bao nhiêu nút thì hiện, phần còn lại gom vào nút "⋯ N" (mở menu). Không cuộn ngang, không tràn khỏi màn hình.
function layout() {
  const chips = [...bar.querySelectorAll<HTMLButtonElement>('.quick-chip[data-id]')];
  const more = bar.querySelector<HTMLButtonElement>('.quick-more');
  const add = bar.querySelector<HTMLButtonElement>('.quick-add');
  if (!more || !add || !bar.clientWidth) return;
  for (const c of chips) c.hidden = false;
  more.hidden = true;
  const gap = parseFloat(getComputedStyle(bar).columnGap) || 6;
  const avail = bar.clientWidth;
  const widths = chips.map((c) => c.offsetWidth);
  const total = widths.reduce((a, w) => a + w + gap, 0) + add.offsetWidth;
  if (total <= avail) return;
  more.hidden = false;
  more.textContent = '⋯ 99';
  const reserve = more.offsetWidth + gap + add.offsetWidth;
  let used = 0;
  let shown = 0;
  for (const w of widths) {
    if (used + w + gap + reserve > avail) break;
    used += w + gap;
    shown++;
  }
  chips.forEach((c, i) => (c.hidden = i >= shown));
  more.textContent = `⋯ ${chips.length - shown}`;
  more.title = `${chips.length - shown} nút nữa`;
  more.setAttribute('aria-label', `${chips.length - shown} nút nhanh nữa`);
}

function moreMenu(anchor: HTMLElement, items: Entry[]) {
  hideTip();
  const hidden = new Set([...bar.querySelectorAll<HTMLButtonElement>('.quick-chip[data-id][hidden]')].map((c) => c.dataset.id!));
  const rest = items.filter(([id]) => hidden.has(id));
  ctx.showMenu(
    anchor,
    [
      ...rest.map(([, q]) => ({ label: q.label + (q.send ? ' ↵' : ''), sub: q.desc || q.text.trim(), run: () => run(q) })),
      { label: 'Sửa nút', icon: 'edit', items: () => rest.map(([id, q]) => ({ label: q.label, run: () => openQuickDialog(id) })) },
    ],
    'Nút nhanh',
  );
}

// ---------- Khung chi tiết khi rê chuột ----------

let tip: HTMLElement | null = null;

function showTip(anchor: HTMLElement, q: LibraryQuickAction) {
  hideTip();
  const t = document.createElement('div');
  t.className = 'quick-tip';
  t.setAttribute('role', 'tooltip');
  const add = (cls: string, text: string) => t.append(Object.assign(document.createElement('div'), { className: cls, textContent: text }));
  add('qt-title', q.label);
  if (q.desc) add('qt-desc', q.desc);
  add('qt-mode', q.send ? 'Bấm là gửi luôn (ô nhập đã có chữ thì chỉ điền vào):' : 'Bấm là điền vào đầu ô nhập để viết tiếp:');
  add('qt-text', q.text.trim());
  const proj = q.project ? ctx.library().projectDefs?.[q.project]?.name : null;
  add('qt-foot', `${proj ? `Chỉ hiện ở dự án ${proj} · ` : ''}Chuột phải để sửa`);
  document.body.append(t);
  const r = anchor.getBoundingClientRect();
  const w = t.offsetWidth;
  t.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  t.style.top = `${Math.max(8, r.top - t.offsetHeight - 8)}px`;
  tip = t;
}

function hideTip() {
  tip?.remove();
  tip = null;
}

function run(q: LibraryQuickAction) {
  const t = ctx.input();
  const rest = t.value.trim();
  if (q.send && !rest) {
    t.value = q.text;
    ctx.autosize();
    ctx.send();
    return;
  }
  // Điền vào đầu ô nhập; nội dung kết thúc bằng dấu câu / khoảng trắng thì nối liền, không thì cách một dấu cách.
  const head = q.text.replace(/\s+$/, '');
  const sep = !rest ? (/[,:;]$/.test(head) ? ' ' : '') : /[,:;.\n]$/.test(head) ? ' ' : '\n';
  t.value = head + sep + rest;
  ctx.autosize();
  t.focus();
  t.setSelectionRange(t.value.length, t.value.length);
}

function chipMenu(anchor: HTMLElement, id: string, q: LibraryQuickAction, items: Entry[]) {
  const i = items.findIndex(([x]) => x === id);
  const move = (dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= items.length) return;
    // Đổi thứ tự hai nút cạnh nhau; đánh lại số cho cả dãy để không trùng order.
    const ids = items.map(([x]) => x);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    void Promise.all(ids.map((x, k) => (ctx.library().quickActions[x].order === k ? null : save({ id: x, order: k }))));
  };
  const menu: MenuItem[] = [];
  // Điện thoại không rê chuột được: tác dụng của nút hiện ở đầu menu nhấn giữ.
  menu.push(q.desc || q.text.trim());
  menu.push({ label: 'Sửa…', run: () => openQuickDialog(id) });
  if (i > 0) menu.push({ label: 'Đưa sang trái', run: () => move(-1) });
  if (i < items.length - 1) menu.push({ label: 'Đưa sang phải', run: () => move(1) });
  menu.push({
    label: 'Xoá nút',
    danger: true,
    run: () => {
      if (confirm(`Xoá nút "${q.label}"?`)) void save({ id, deleted: true });
    },
  });
  ctx.showMenu(anchor, menu, q.label);
}

async function save(b: Record<string, unknown>): Promise<boolean> {
  try {
    await ctx.post('/api/library/quick-action', b);
    renderQuick();
    return true;
  } catch (e) {
    ctx.toast('Không lưu được nút nhanh', (e as Error).message);
    return false;
  }
}

// Hộp thoại thêm / sửa nút. seed: điền sẵn khi tạo từ trang Thói quen.
export function openQuickDialog(id: string | null, seed?: { label?: string; text?: string; project?: string | null }) {
  const prev = id ? ctx.library().quickActions[id] : undefined;
  const dlg = document.createElement('dialog');
  dlg.className = 'ask-text project-dlg quick-dlg';
  const form = document.createElement('form');
  form.method = 'dialog';
  const field = (label: string, input: HTMLElement) => {
    const l = Object.assign(document.createElement('label'), { className: 'pd-field' });
    l.append(Object.assign(document.createElement('span'), { className: 'ask-text-label', textContent: label }), input);
    return l;
  };
  const label = Object.assign(document.createElement('input'), {
    type: 'text',
    value: prev?.label ?? seed?.label ?? '',
    placeholder: 'vd Tạo PR (ngắn gọn, 1–3 từ)',
    autocomplete: 'off',
    maxLength: 24,
  });
  const text = Object.assign(document.createElement('textarea'), {
    value: prev?.text ?? seed?.text ?? '',
    placeholder: 'vd /review, hoặc "về main, tạo branch mới, " để viết tiếp',
    rows: 4,
    className: 'quick-text',
  });
  const desc = Object.assign(document.createElement('input'), {
    type: 'text',
    value: prev?.desc ?? '',
    placeholder: 'vd Push nhánh và tạo pull request vào main',
    autocomplete: 'off',
    maxLength: 200,
  });
  const project = document.createElement('select');
  project.append(new Option('Mọi session', ''));
  for (const [pid, p] of Object.entries(ctx.library().projectDefs ?? {}).filter(([, p]) => !p.deleted).sort(([, a], [, b]) => a.order - b.order))
    project.append(new Option(`Chỉ dự án ${p.name}`, pid));
  project.value = prev ? (prev.project ?? '') : (seed?.project ?? ctx.currentProject() ?? '');
  const sendBox = Object.assign(document.createElement('input'), { type: 'checkbox', checked: prev?.send ?? false });
  const sendRow = Object.assign(document.createElement('label'), { className: 'quick-send' });
  sendRow.append(sendBox, document.createTextNode(' Gửi ngay khi bấm (bỏ chọn: chỉ điền vào ô nhập để viết tiếp)'));
  const err = Object.assign(document.createElement('p'), { className: 'form-error', hidden: true });
  const actions = Object.assign(document.createElement('div'), { className: 'ask-text-actions' });
  if (id)
    actions.append(
      ctx.button('Xoá', 'ghost-btn danger-btn', async () => {
        if (!confirm(`Xoá nút "${prev!.label}"?`)) return;
        if (await save({ id, deleted: true })) dlg.close();
      }),
      Object.assign(document.createElement('span'), { className: 'row-spacer' }),
    );
  const ok = Object.assign(document.createElement('button'), { type: 'submit', className: 'primary-btn', textContent: 'Lưu' });
  actions.append(
    ctx.button('Huỷ', 'ghost-btn', () => dlg.close()),
    ok,
  );
  form.append(
    Object.assign(document.createElement('h3'), { className: 'pd-title', textContent: id ? 'Sửa nút nhanh' : 'Nút nhanh mới' }),
    field('Nhãn trên nút', label),
    field('Nội dung', text),
    field('Tác dụng (hiện khi rê chuột, không bắt buộc)', desc),
    field('Hiện ở', project),
    sendRow,
    err,
    actions,
  );
  form.onsubmit = async (e) => {
    e.preventDefault();
    err.hidden = true;
    if (!label.value.trim() || !text.value.trim()) {
      err.textContent = 'Cần có nhãn và nội dung';
      err.hidden = false;
      return;
    }
    ok.disabled = true;
    try {
      await ctx.post('/api/library/quick-action', { id: id ?? undefined, label: label.value.trim(), text: text.value, desc: desc.value.trim(), send: sendBox.checked, project: project.value });
      renderQuick();
      dlg.close();
    } catch (e2) {
      err.textContent = (e2 as Error).message;
      err.hidden = false;
    } finally {
      ok.disabled = false;
    }
  };
  dlg.onclick = (e) => {
    if (e.target === dlg) dlg.close();
  };
  dlg.onclose = () => dlg.remove();
  dlg.append(form);
  document.body.append(dlg);
  dlg.showModal();
  (label.value ? text : label).focus();
}
