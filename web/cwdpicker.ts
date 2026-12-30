// Bảng chọn thư mục làm việc của session mới: ô tìm, hai mục cố định (Session tự do, ClaudeMon), rồi nhóm Ghim, Gần đây, Khác (thu gọn).
// Dữ liệu (thư mục nào thuộc nhóm nào) do app.ts tính trong cwdChoices; ở đây chỉ vẽ và nhận thao tác.
import { menuIcon } from './menu.ts';

export interface CwdRow {
  path: string;
  name: string;
  // Mã dự án tự tạo (vd APP), hiện cạnh tên và tìm được.
  code?: string;
  // Lần dùng gần nhất (epoch ms), 0 = chưa có session nào.
  at: number;
  // fixed: mục cố định, không có nút ghim (ClaudeMon).
  pin: 'fixed' | 'on' | 'off';
}
export interface CwdGroups {
  pinned: CwdRow[];
  recent: CwdRow[];
  rest: CwdRow[];
}

export interface CwdPickerOpts {
  groups(): CwdGroups;
  isCurrent(path: string): boolean;
  scratch: boolean;
  timeAgo(ms: number): string;
  pick(path: string): void;
  pickScratch(): void;
  // Ném lỗi thì bảng hiện câu lỗi.
  togglePin(row: CwdRow): Promise<void>;
  addPath(path: string): Promise<void>;
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// Tìm không phân biệt hoa thường, bỏ dấu.
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();
const looksLikePath = (s: string) => /^"?([a-z]:[\\/]|\\\\|\/)/i.test(s);

// Hai mục cố định (Session tự do, ClaudeMon) là hai ô lớn cạnh nhau, tách hẳn khỏi các dự án ghim được.
export function fixedTiles(tiles: { name: string; sub: string; on: boolean; run: () => void }[]): HTMLElement {
  const box = make('div', 'fixed-tiles');
  for (const t of tiles) {
    const b = make('button', 'fixed-tile' + (t.on ? ' on' : ''));
    b.type = 'button';
    b.title = t.sub;
    b.onclick = t.run;
    b.setAttribute('aria-pressed', String(t.on));
    b.append(make('span', 'cwdp-name', t.name), make('span', 'cwdp-path', t.sub));
    box.append(b);
  }
  return box;
}

export function cwdPicker(o: CwdPickerOpts): HTMLElement {
  const box = make('div', 'cwdp');
  const search = make('input', 'cwdp-search');
  search.type = 'search';
  search.placeholder = 'Tìm, hoặc dán đường dẫn mới';
  search.setAttribute('aria-label', 'Tìm thư mục hoặc dán đường dẫn mới');
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.setAttribute('autocapitalize', 'off');
  const error = make('p', 'form-error');
  error.hidden = true;
  const list = make('div', 'cwdp-list');
  const fixed = make('div', 'cwdp-fixed');
  box.append(search, error, fixed, list);
  let all = false;

  const attempt = async (job: () => Promise<void>) => {
    error.hidden = true;
    try {
      await job();
    } catch (e) {
      error.textContent = (e as Error).message;
      error.hidden = false;
    }
  };

  const main = (name: string, sub: string, on: boolean, run: () => void, extra: HTMLElement[] = []) => {
    const b = make('button', 'cwdp-main');
    b.type = 'button';
    b.onclick = run;
    b.title = sub;
    if (on) b.setAttribute('aria-current', 'true');
    const top = make('span', 'cwdp-name', name);
    top.append(...extra);
    b.append(top, make('span', 'cwdp-path', sub));
    return b;
  };

  const row = (r: CwdRow) => {
    const on = o.isCurrent(r.path);
    const el = make('div', 'cwdp-row' + (on ? ' on' : ''));
    el.append(main(r.name, r.path, on, () => o.pick(r.path), r.code && plain(r.code) !== plain(r.name) ? [make('span', 'cwdp-code', r.code)] : []));
    if (r.at) el.append(make('span', 'cwdp-time', o.timeAgo(r.at)));
    if (r.pin !== 'fixed') {
      const b = make('button', 'cwdp-pin' + (r.pin === 'on' ? ' on' : ''));
      b.type = 'button';
      b.innerHTML = menuIcon('pin');
      b.title = r.pin === 'on' ? 'Bỏ ghim' : 'Ghim lên đầu';
      b.setAttribute('aria-label', `${b.title}: ${r.name}`);
      b.setAttribute('aria-pressed', String(r.pin === 'on'));
      b.onclick = () => void attempt(async () => {
        b.disabled = true;
        try {
          await o.togglePin(r);
        } finally {
          draw();
        }
      });
      el.append(b);
    }
    return el;
  };

  const scratchRow = () => {
    const el = make('div', 'cwdp-row' + (o.scratch ? ' on' : ''));
    el.append(main('Session tự do', 'Không thuộc dự án nào, mỗi session một thư mục riêng', o.scratch, o.pickScratch));
    return el;
  };

  const draw = () => {
    const raw = search.value.trim();
    const q = plain(raw);
    const g = o.groups();
    const out: HTMLElement[] = [];
    fixed.hidden = !!q;
    fixed.replaceChildren(
      ...(q
        ? []
        : [
            fixedTiles([
              { name: 'Session tự do', sub: 'Không thuộc dự án nào', on: o.scratch, run: o.pickScratch },
              ...g.pinned.filter((r) => r.pin === 'fixed').map((r) => ({ name: r.name, sub: r.path, on: o.isCurrent(r.path), run: () => o.pick(r.path) })),
            ]),
          ]),
    );
    if (q) {
      const hits = [...g.pinned, ...g.recent, ...g.rest].filter((r) => plain(`${r.name} ${r.code ?? ''} ${r.path}`).includes(q));
      out.push(...hits.map(row));
      if (plain('Session tự do').includes(q)) out.push(scratchRow());
      if (looksLikePath(raw) && !hits.some((r) => plain(r.path) === q)) {
        const el = make('div', 'cwdp-row');
        el.append(main('Dùng thư mục này', raw, false, () => void attempt(() => o.addPath(raw))));
        out.push(el);
      }
      if (!out.length) out.push(make('p', 'cwdp-empty', 'Không có thư mục khớp. Dán đường dẫn đầy đủ để thêm.'));
    } else {
      const section = (title: string, rows: CwdRow[]) => rows.length && out.push(make('div', 'cwdp-label', title), ...rows.map(row));
      section('Ghim', g.pinned.filter((r) => r.pin !== 'fixed'));
      section('Gần đây', g.recent);
      if (g.rest.length) {
        const more = make('button', 'cwdp-more', `Thư mục khác (${g.rest.length})`);
        more.type = 'button';
        more.insertAdjacentHTML('beforeend', menuIcon('chev'));
        more.setAttribute('aria-expanded', String(all));
        more.onclick = () => {
          all = !all;
          draw();
        };
        out.push(more);
        if (all) out.push(...g.rest.map(row));
      }
    }
    const top = list.scrollTop;
    list.replaceChildren(...out);
    list.scrollTop = top;
  };

  search.oninput = () => {
    error.hidden = true;
    list.scrollTop = 0;
    draw();
  };
  box.addEventListener('keydown', (e) => {
    const rows = [...box.querySelectorAll<HTMLButtonElement>('.fixed-tile, .cwdp-main, .cwdp-more')];
    if (e.key === 'Enter' && e.target === search) {
      e.preventDefault();
      if (!e.isComposing && search.value.trim()) rows[0]?.click();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const cur = (document.activeElement as HTMLElement | null)?.closest('.fixed-tile, .cwdp-row, .cwdp-more');
      const i = rows.findIndex((r) => r === cur || r.parentElement === cur);
      const next = i + (e.key === 'ArrowDown' ? 1 : -1);
      if (next < 0) search.focus();
      else rows[Math.min(next, rows.length - 1)]?.focus();
    }
  });
  draw();
  return box;
}
