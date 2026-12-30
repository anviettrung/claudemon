// Nội dung menu dùng chung: mỗi loại thiết lập có một dạng riêng để menu gọn, không trải mọi lựa chọn thành danh sách dài.
//   'chữ'                  tiêu đề nhóm
//   { label, run }         một dòng bấm được (icon, sub, on, danger tuỳ chọn; stay: bấm xong menu vẫn mở)
//   { tiles }              lưới ô icon + chữ: việc hay làm, mở trang
//   { label, seg }         chọn một trong vài giá trị ngắn, chỉnh ngay trong menu
//   { label, toggle }      bật / tắt
//   { label, options }     chọn một trong danh sách dài (dropdown của trình duyệt)
//   { label, buttons }     một việc cho vài đối tượng (vd máy Z, máy M)
//   { label, items }       mở menu con (có nút quay lại)
//   { row }                vài dòng ngắn đặt cạnh nhau
// Thêm menu mới: quá khoảng 7 dòng thì gom bằng các dạng trên, cần nhập nhiều thì mở hộp thoại.
// Vị trí và đóng mở menu: showMenu trong app.ts.

type Run = () => unknown;
export type MenuAction = { label: string; sub?: string; title?: string; icon?: MenuIcon; run: Run; on?: boolean; danger?: boolean; stay?: boolean };
export type MenuChoice = { label: string; title?: string; icon?: MenuIcon; on?: boolean; run: Run };
type Labeled = { label: string; sub?: string; icon?: MenuIcon };
export type MenuItem =
  | string
  | MenuAction
  | { tiles: MenuAction[] }
  | { row: MenuAction[] }
  // wide: thanh chọn nằm dòng dưới, rộng hết menu.
  | (Labeled & { seg: MenuChoice[]; wide?: boolean })
  | (Labeled & { toggle: boolean; run: Run; disabled?: boolean; extra?: MenuChoice })
  | (Labeled & { options: { value: string; label: string }[]; value: string; pick: (value: string) => unknown })
  | (Labeled & { buttons: MenuChoice[] })
  | (Labeled & { items: () => MenuItem[]; value?: string });

const ICONS = {
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  chev: '<path d="M10 7l5 5-5 5"/>',
  back: '<path d="M14.5 6l-6 6 6 6"/>',
  edit: '<path d="M5 19l1-4L15.5 5.5a2.1 2.1 0 0 1 3 3L9 18z"/><path d="M13.5 7.5l3 3"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  bot: '<rect x="4.5" y="8" width="15" height="11" rx="3"/><path d="M12 8V4.5M9 13v1.5M15 13v1.5"/>',
  sparkle: '<path d="M12 4l1.8 5.2L19 11l-5.2 1.8L12 18l-1.8-5.2L5 11l5.2-1.8z"/>',
  calendar: '<rect x="4" y="5.5" width="16" height="14.5" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
  bell: '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5z"/><path d="M10.5 20.5h3"/>',
  flag: '<path d="M6 20.5V4.5h11.5l-2.5 4 2.5 4H6"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  folderPlus: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>',
  chat: '<path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 19 17h-7l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 5 5.5z"/>',
  archive: '<rect x="4" y="5" width="16" height="4.5" rx="1.2"/><path d="M5.5 9.5v8a1.8 1.8 0 0 0 1.8 1.8h9.4a1.8 1.8 0 0 0 1.8-1.8v-8M10 13h4"/>',
  trash: '<path d="M5 7h14M9.5 7V4.5h5V7M7 7l.8 12.5h8.4L17 7M10.5 10.5v5.5M13.5 10.5v5.5"/>',
  close: '<path d="M7 7l10 10M17 7L7 17"/>',
  list: '<path d="M5 5.5h14M5 12h9M5 18.5h6"/><path d="M15.5 17l2 2 3.5-4"/>',
  grid: '<rect x="4.5" y="4.5" width="6" height="6" rx="1.2"/><rect x="13.5" y="4.5" width="6" height="6" rx="1.2"/><rect x="4.5" y="13.5" width="6" height="6" rx="1.2"/><rect x="13.5" y="13.5" width="6" height="6" rx="1.2"/>',
  repeat: '<path d="M5 11a7 7 0 0 1 12-4.5L19 8.5M19 4.5v4h-4M19 13a7 7 0 0 1-12 4.5L5 15.5M5 19.5v-4h4"/>',
  hand: '<circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 1.5M10 3.5h4"/>',
  gauge: '<path d="M4.5 17a8.5 8.5 0 1 1 15 0"/><path d="M12 14l3.5-4.5"/>',
  table: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16M4 14.5h16M10 10v9"/>',
  select: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  power: '<path d="M12 4v7M7.5 7a7 7 0 1 0 9 0"/>',
  globe: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.5 2.2 3.5 5 3.5 8s-1 5.8-3.5 8c-2.5-2.2-3.5-5-3.5-8s1-5.8 3.5-8z"/>',
  pin: '<path d="M9 4h6M10 4v5l-3 4h10l-3-4V4M12 13v7"/>',
  tag: '<path d="M4.5 5.5v6l8 8 7-7-8-8h-6z"/><path d="M8.5 8.5h.01"/>',
  plug: '<path d="M9 4v4M15 4v4M6.5 8h11v3a5.5 5.5 0 0 1-11 0zM12 16.5V20.5"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
  palette: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor"/>',
  shield: '<path d="M12 4l7 2.5v5c0 4-3 7-7 8.5-4-1.5-7-4.5-7-8.5v-5z"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  plus: '<path d="M12 6v12M6 12h12"/>',
  move: '<path d="M4 12h15M13.5 6.5L19 12l-5.5 5.5"/>',
  link: '<path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-5.7-5.7L12 6.5M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 5.7 5.7l1.3-1.2"/>',
  doc: '<path d="M6.5 4h7l4 4v12h-11z"/><path d="M13.5 4v4h4M9.5 12.5h5M9.5 16h5"/>',
} as const;
export type MenuIcon = keyof typeof ICONS;
export const menuIcon = (k: MenuIcon) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>`;

export interface MenuHost {
  close(): void;
  // Vẽ lại menu tại chỗ với giá trị mới (sau khi chỉnh mà menu vẫn mở).
  refresh(): void;
  open(items: () => MenuItem[], title: string): void;
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const iconEl = (k: MenuIcon) => {
  const s = make('span', 'mi-icon');
  s.innerHTML = menuIcon(k);
  return s;
};
const btn = (cls: string, run: Run) => {
  const b = make('button', cls);
  b.type = 'button';
  b.onclick = () => void run();
  return b;
};

// Vẽ các mục vào m. Chỉnh giá trị (seg, toggle, options, stay) giữ menu mở; các việc khác đóng menu rồi mới chạy.
export function fillMenu(m: HTMLElement, items: MenuItem[], host: MenuHost) {
  const leave = (run: Run) => () => {
    host.close();
    void run();
  };
  const stay = (run: Run) => async () => {
    try {
      await run();
    } finally {
      host.refresh();
    }
  };
  const heading = (it: Labeled) => {
    const h = make('div', 'mi-head');
    if (it.icon) h.append(iconEl(it.icon));
    const t = make('div', 'mi-text');
    t.append(make('span', 'mi-label', it.label));
    if (it.sub) t.append(make('span', 'mi-sub', it.sub));
    h.append(t);
    return h;
  };
  const choice = (c: MenuChoice, cls: string, run: Run) => {
    const b = btn(cls + (c.on ? ' on' : ''), run);
    if (c.icon) b.innerHTML = menuIcon(c.icon);
    else b.textContent = c.label;
    if (c.icon || c.title) {
      b.title = c.title ?? c.label;
      b.setAttribute('aria-label', c.title ?? c.label);
    }
    return b;
  };
  const action = (it: MenuAction) => {
    const b = btn(`menu-item${it.sub ? ' two-line' : ''}${it.on ? ' on' : ''}${it.danger ? ' danger' : ''}`, it.stay ? stay(it.run) : leave(it.run));
    b.append(heading(it));
    if (it.on) {
      const c = iconEl('check');
      c.classList.add('mi-end');
      b.append(c);
    }
    if (it.title ?? it.sub) b.title = (it.title ?? it.sub)!;
    b.setAttribute('role', 'menuitem');
    return b;
  };

  for (const it of items) {
    if (typeof it === 'string') m.append(make('div', 'menu-label', it));
    else if ('tiles' in it) {
      const g = make('div', 'mi-tiles');
      g.style.setProperty('--n', String(it.tiles.length));
      for (const t of it.tiles) {
        const b = btn(`mi-tile${t.danger ? ' danger' : ''}`, t.stay ? stay(t.run) : leave(t.run));
        if (t.icon) b.append(iconEl(t.icon));
        b.append(make('span', '', t.label));
        if (t.title ?? t.sub) b.title = (t.title ?? t.sub)!;
        b.setAttribute('role', 'menuitem');
        g.append(b);
      }
      m.append(g);
    } else if ('row' in it) {
      const r = make('div', 'mi-row');
      for (const a of it.row) r.append(action(a));
      m.append(r);
    } else if ('seg' in it) {
      const r = make('div', `mi-set${it.wide ? ' wide' : ''}`);
      const s = make('div', 'mi-seg');
      s.setAttribute('role', 'group');
      s.setAttribute('aria-label', it.label);
      for (const c of it.seg) {
        const b = choice(c, '', stay(c.run));
        b.setAttribute('aria-pressed', String(!!c.on));
        s.append(b);
      }
      r.append(heading(it), s);
      m.append(r);
    } else if ('toggle' in it) {
      const r = make('div', 'mi-set');
      const sw = btn('mi-switch', stay(it.run));
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', String(it.toggle));
      sw.setAttribute('aria-label', it.label);
      sw.disabled = !!it.disabled;
      r.append(heading(it));
      if (it.extra) r.append(choice(it.extra, 'mi-btn', stay(it.extra.run)));
      r.append(sw);
      m.append(r);
    } else if ('options' in it) {
      const r = make('label', 'mi-set');
      const s = make('select', 'mi-select');
      for (const o of it.options) s.append(new Option(o.label, o.value));
      s.value = it.value;
      s.setAttribute('aria-label', it.label);
      s.onchange = () => void stay(() => it.pick(s.value))();
      r.append(heading(it), s);
      m.append(r);
    } else if ('buttons' in it) {
      const r = make('div', 'mi-set');
      const g = make('div', 'mi-btns');
      for (const c of it.buttons) g.append(choice(c, 'mi-btn', leave(c.run)));
      r.append(heading(it), g);
      m.append(r);
    } else if ('items' in it) {
      const b = btn(`menu-item${it.sub ? ' two-line' : ''}`, () => host.open(it.items, it.label));
      b.append(heading(it));
      if (it.value) b.append(make('span', 'mi-value', it.value));
      const c = iconEl('chev');
      c.classList.add('mi-end');
      b.append(c);
      b.setAttribute('role', 'menuitem');
      b.setAttribute('aria-haspopup', 'menu');
      m.append(b);
    } else m.append(action(it));
  }
}
