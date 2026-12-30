// Xem tệp CSV / TSV (Claude gửi bằng send_user_file) ngay trong app: bảng cuộn mượt cả với tệp lớn.
// - Tự nhận dấu phân cách (, ; Tab |) và bảng mã (UTF-8, UTF-16 có BOM, còn lại coi là Windows-1258), đổi tay được.
// - Hàng tiêu đề và cột số thứ tự dính khi cuộn; cột đầu dính trên màn rộng. Cột số căn phải, sắp xếp theo giá trị số.
// - Tìm không phân biệt dấu (gõ "ha noi" ra "Hà Nội"), giới hạn trong một cột được; tô chỗ khớp.
// - Bấm tiêu đề cột để sắp xếp (tăng → giảm → bỏ), kéo mép tiêu đề để đổi bề rộng, ẩn / hiện cột.
// - Bấm một dòng để xem đủ mọi ô (chữ dài, xuống dòng) và sao chép; ↑ ↓ chuyển dòng.
// Chỉ vẽ các dòng đang thấy (ảo hoá), nên tệp hàng trăm nghìn dòng vẫn cuộn được.
// Hai nguồn: tệp Claude gửi (src, tải từ agent) hoặc tệp người dùng kéo thả / chọn trên thiết bị (file, đọc tại chỗ,
// không gửi đi đâu); tệp tại chỗ có nút "Đính kèm cho Claude" khi đang mở một session.

export interface CsvDoc {
  name: string;
  path: string;
  src?: string;
  download?: string;
  file?: File;
  onAttach?: () => void;
}

export const isCsvName = (name: string) => /\.(csv|tsv)$/i.test(name);

const DELIMS: [string, string][] = [
  ['', 'Tự nhận'],
  [',', 'Dấu phẩy ,'],
  [';', 'Chấm phẩy ;'],
  ['\t', 'Tab'],
  ['|', 'Gạch đứng |'],
];
const OVERSCAN = 12;

let returnTo: HTMLElement | null = null;
let onKey: ((e: KeyboardEvent) => void) | null = null;
let cleanup: (() => void) | null = null;

// ---------- Đọc tệp ----------

export function decodeBytes(buf: ArrayBuffer): { text: string; enc: string } {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(b), enc: 'UTF-16' };
  if (b[0] === 0xfe && b[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(b), enc: 'UTF-16' };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(b), enc: 'UTF-8' };
  } catch {
    return { text: new TextDecoder('windows-1258').decode(b), enc: 'Windows-1258' };
  }
}

// Dấu phân cách: thử từng ký tự trên ~30 dòng đầu (bỏ qua phần trong ngoặc kép), chọn ký tự xuất hiện đều nhất và nhiều nhất.
export function detectDelimiter(text: string, name = ''): string {
  if (/\.tsv$/i.test(name)) return '\t';
  const sample = text.slice(0, 64 * 1024);
  let best = ',';
  let bestScore = -1;
  for (const d of [',', ';', '\t', '|']) {
    const counts: number[] = [];
    let n = 0;
    let q = false;
    for (let i = 0; i < sample.length && counts.length < 30; i++) {
      const c = sample[i];
      if (c === '"') q = !q;
      else if (!q && c === d) n++;
      else if (!q && c === '\n') {
        counts.push(n);
        n = 0;
      }
    }
    if (n || !counts.length) counts.push(n);
    const first = counts[0];
    if (!first) continue;
    const same = counts.filter((c) => c === first).length;
    const score = (same / counts.length) * 1000 + first;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

// CSV theo RFC 4180: ô trong ngoặc kép chứa được dấu phân cách, xuống dòng và "" (một dấu ngoặc kép).
export function parseCsv(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    let field: string;
    if (text[i] === '"') {
      let out = '';
      let start = ++i;
      for (;;) {
        const j = text.indexOf('"', i);
        if (j < 0) {
          out += text.slice(start);
          i = n;
          break;
        }
        if (text[j + 1] === '"') {
          out += text.slice(start, j + 1);
          i = start = j + 2;
          continue;
        }
        out += text.slice(start, j);
        i = j + 1;
        break;
      }
      // Chữ thừa sau ngoặc kép đóng (CSV hỏng): ghép luôn vào ô.
      let k = i;
      while (k < n && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      field = out + text.slice(i, k);
      i = k;
    } else {
      let k = i;
      while (k < n && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      field = text.slice(i, k);
      i = k;
    }
    row.push(field);
    if (i >= n) break;
    if (text[i] === delim) {
      i++;
      if (i >= n) row.push('');
      continue;
    }
    if (text[i] === '\r' && text[i + 1] === '\n') i++;
    i++;
    rows.push(row);
    row = [];
  }
  if (row.length) rows.push(row);
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
  return rows;
}

// "1,234.5", "-12%", "3 000" → số; không phải số → NaN.
// decimalComma: kiểu châu Âu / Việt Nam ("1.234,5", "9,5"), dùng khi tệp phân cách bằng chấm phẩy.
export function parseNum(s: string, decimalComma = false): number {
  if (decimalComma) {
    const t = s.trim().replace(/[\s ]/g, '');
    if (!/^[-+]?(\d{1,3}(\.\d{3})+|\d*)(,\d+)?%?$/.test(t) || !/\d/.test(t)) return NaN;
    return Number(t.replace(/\./g, '').replace(',', '.').replace(/%$/, ''));
  }
  const t = s.trim().replace(/[\s ]/g, '');
  if (!t) return NaN;
  if (!/^[-+]?(\d{1,3}(,\d{3})+|\d*)(\.\d+)?(e[-+]?\d+)?%?$/i.test(t) || !/\d/.test(t)) return NaN;
  return Number(t.replace(/,/g, '').replace(/%$/, ''));
}

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();

// ---------- Giao diện ----------

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
function btn(label: string, cls: string, tip: string, run: () => void) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.title = tip;
  b.setAttribute('aria-label', tip);
  b.onclick = run;
  return b;
}
const fmt = (n: number) => n.toLocaleString('vi-VN');

export function openCsvViewer(doc: CsvDoc, from: HTMLElement | null) {
  closeCsvViewer();
  returnTo = from;
  const box = el('div', 'htmlview csvview');
  box.id = 'csvview';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', doc.name);

  // Thanh tiêu đề (dùng lại kiểu của trình xem HTML).
  const bar = el('div', 'htmlview-bar');
  const title = el('div', 'htmlview-title');
  title.append(el('b', '', doc.name), el('span', '', doc.path));
  title.title = doc.path;
  const close = btn('×', 'icon-btn htmlview-btn htmlview-close', 'Đóng', () => closeCsvViewer());
  if (doc.onAttach) {
    const attach = btn('Đính kèm cho Claude', 'ghost-btn htmlview-ext', 'Đính kèm tệp này vào tin nhắn tiếp theo', () => {
      doc.onAttach!();
      closeCsvViewer();
    });
    bar.append(title, attach, close);
  } else if (doc.download) {
    const dl = el('a', 'icon-btn htmlview-btn csv-dl', '⇩');
    dl.href = doc.download;
    dl.download = doc.name;
    dl.title = 'Tải về';
    dl.setAttribute('aria-label', 'Tải về');
    bar.append(title, dl, close);
  } else bar.append(title, close);

  // Thanh công cụ: tìm, cột tìm, tuỳ chọn.
  const tools = el('div', 'csv-tools');
  const search = el('input', 'search csv-search');
  search.type = 'search';
  search.placeholder = 'Tìm trong bảng…';
  search.setAttribute('aria-label', 'Tìm trong bảng');
  const scope = el('select', 'csv-select');
  scope.title = 'Tìm trong cột';
  scope.setAttribute('aria-label', 'Tìm trong cột');
  const colsBtn = btn('Cột', 'ghost-btn csv-tool-btn', 'Ẩn / hiện cột', () => toggleColsMenu());
  const optBtn = btn('Tuỳ chọn', 'ghost-btn csv-tool-btn', 'Dấu phân cách, hàng tiêu đề', () => toggleOptMenu());
  tools.append(search, scope, colsBtn, optBtn);

  const main = el('div', 'csv-main');
  const scroller = el('div', 'csv-scroll');
  scroller.tabIndex = 0;
  const table = el('table', 'csv-table');
  const colgroup = el('colgroup');
  const thead = el('thead');
  const tbody = el('tbody');
  table.append(colgroup, thead, tbody);
  scroller.append(table);
  const detail = el('aside', 'csv-detail');
  detail.hidden = true;
  main.append(scroller, detail);

  const status = el('div', 'csv-status', 'Đang tải…');
  box.append(bar, tools, main, status);
  document.body.append(box);

  // ---- Trạng thái ----
  let text = '';
  let enc = '';
  let delimChoice = '';
  let delim = ',';
  let hasHeader = true;
  let headers: string[] = [];
  let data: string[][] = [];
  let numeric: boolean[] = [];
  let widths: number[] = [];
  let hidden = new Set<number>();
  let folded: string[][] | null = null;
  let view: number[] = []; // chỉ số dòng trong data, sau khi lọc và sắp xếp
  let sortCol = -1;
  let sortDir = 1;
  let query = '';
  let qCol = -1;
  let selected = -1; // vị trí trong view
  let rowH = 33;
  let menu: HTMLElement | null = null;
  let raf = 0;
  const narrow = () => box.clientWidth < 760;

  const visibleCols = () => headers.map((_, i) => i).filter((i) => !hidden.has(i));

  // Đo chữ bằng đúng phông và cỡ chữ của bảng (điện thoại chữ to hơn, theme Retro phông khác).
  function measurer() {
    const cs = getComputedStyle(table);
    const ctx = document.createElement('canvas').getContext('2d')!;
    const font = (w = '') => (ctx.font = `${w} ${cs.fontSize} ${cs.fontFamily}`);
    return { ctx, font };
  }

  function measureWidths() {
    const { ctx, font } = measurer();
    const sample = data.slice(0, 400);
    widths = headers.map((h, c) => {
      font('600');
      const head = ctx.measureText(h).width + 34;
      font();
      const ws = sample.map((r) => ctx.measureText((r[c] ?? '').slice(0, 80)).width).sort((a, b) => a - b);
      const p90 = ws.length ? ws[Math.floor(ws.length * 0.9)] : 0;
      return Math.round(Math.min(380, Math.max(56, head, p90 + 26)));
    });
  }

  function load() {
    delim = delimChoice || detectDelimiter(text, doc.name);
    const rows = parseCsv(text, delim);
    const cols = Math.max(0, ...rows.slice(0, 5000).map((r) => r.length), rows[0]?.length ?? 0);
    if (hasHeader && rows.length) {
      headers = rows[0].map((h, i) => h.trim() || `Cột ${i + 1}`);
      data = rows.slice(1);
    } else {
      headers = [];
      data = rows;
    }
    const n = Math.max(cols, ...data.slice(5000).map((r) => r.length));
    for (let i = headers.length; i < n; i++) headers.push(`Cột ${i + 1}`);
    numeric = headers.map((_, c) => {
      let num = 0;
      let all = 0;
      for (let r = 0; r < data.length && all < 2000; r++) {
        const v = data[r][c];
        if (!v || !v.trim()) continue;
        all++;
        if (!Number.isNaN(parseNum(v, delim === ';'))) num++;
      }
      return all > 0 && num / all >= 0.9;
    });
    hidden = new Set([...hidden].filter((c) => c < headers.length));
    folded = null;
    sortCol = sortCol < headers.length ? sortCol : -1;
    qCol = qCol < headers.length ? qCol : -1;
    measureWidths();
    scope.replaceChildren(new Option('Mọi cột', '-1'), ...headers.map((h, i) => new Option(h, String(i))));
    scope.value = String(qCol);
    closeDetail();
    refilter();
  }

  function refilter() {
    const q = fold(query.trim());
    let idx = data.map((_, i) => i);
    if (q) {
      folded ??= data.map((r) => r.map(fold));
      idx = idx.filter((i) => {
        const r = folded![i];
        if (qCol >= 0) return (r[qCol] ?? '').includes(q);
        for (let c = 0; c < r.length; c++) if (!hidden.has(c) && r[c].includes(q)) return true;
        return false;
      });
    }
    if (sortCol >= 0) {
      const c = sortCol;
      const coll = new Intl.Collator('vi', { numeric: true, sensitivity: 'base' });
      if (numeric[c]) {
        const key = (i: number) => parseNum(data[i][c] ?? '', delim === ';');
        idx.sort((a, b) => {
          const x = key(a);
          const y = key(b);
          // Ô trống / không phải số luôn nằm cuối, dù tăng hay giảm.
          if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) ? (Number.isNaN(y) ? 0 : 1) : -1;
          return (x - y) * sortDir;
        });
      } else {
        idx.sort((a, b) => {
          const x = data[a][c] ?? '';
          const y = data[b][c] ?? '';
          if (!x || !y) return !x ? (!y ? 0 : 1) : -1;
          return coll.compare(x, y) * sortDir;
        });
      }
    }
    view = idx;
    selected = -1;
    renderHead();
    scroller.scrollTop = 0;
    renderBody(true);
    renderStatus();
    if (!detail.hidden) closeDetail();
  }

  function renderStatus() {
    const parts = [`${fmt(data.length)} dòng × ${fmt(headers.length)} cột`];
    if (view.length !== data.length) parts.push(`khớp ${fmt(view.length)}`);
    if (hidden.size) parts.push(`ẩn ${hidden.size} cột`);
    parts.push(DELIMS.find(([d]) => d === delim)?.[1].replace(/ .$/, '') ?? delim, enc);
    status.textContent = parts.join(' · ');
  }

  function renderHead() {
    const cols = visibleCols();
    const stickyFirst = !narrow() && cols.length > 2;
    const rnW = Math.max(44, String(data.length).length * 8 + 20);
    colgroup.replaceChildren(Object.assign(el('col'), { style: `width:${rnW}px` }), ...cols.map((c) => Object.assign(el('col'), { style: `width:${widths[c]}px` })));
    table.style.width = `${rnW + cols.reduce((s, c) => s + widths[c], 0)}px`;
    table.style.setProperty('--rn-w', `${rnW}px`);
    table.classList.toggle('sticky-first', stickyFirst);
    const tr = el('tr');
    tr.append(el('th', 'rn', '#'));
    cols.forEach((c, k) => {
      const th = el('th', (numeric[c] ? 'num' : '') + (k === 0 ? ' first' : ''));
      th.title = `${headers[c]}\nBấm để sắp xếp`;
      th.setAttribute('aria-sort', sortCol === c ? (sortDir > 0 ? 'ascending' : 'descending') : 'none');
      const label = el('span', 'csv-th-label', headers[c]);
      th.append(label);
      if (sortCol === c) th.append(el('span', 'csv-sort', sortDir > 0 ? '▲' : '▼'));
      th.onclick = (e) => {
        if ((e.target as HTMLElement).classList.contains('csv-rz')) return;
        if (sortCol !== c) {
          sortCol = c;
          sortDir = 1;
        } else if (sortDir > 0) sortDir = -1;
        else sortCol = -1;
        refilter();
      };
      const rz = el('span', 'csv-rz');
      rz.title = 'Kéo để đổi bề rộng, bấm đúp để vừa chữ';
      rz.onpointerdown = (e) => startResize(e, c, colgroup.children[k + 1] as HTMLElement);
      rz.ondblclick = (e) => {
        e.stopPropagation();
        widths[c] = Math.min(900, Math.max(64, autoWidth(c)));
        renderHead();
      };
      th.append(rz);
      tr.append(th);
    });
    thead.replaceChildren(tr);
  }

  function autoWidth(c: number) {
    const { ctx, font } = measurer();
    font('600');
    let w = ctx.measureText(headers[c]).width + 34;
    font();
    for (const i of view.slice(0, 2000)) w = Math.max(w, ctx.measureText((data[i][c] ?? '').slice(0, 200)).width + 26);
    return Math.round(w);
  }

  function startResize(e: PointerEvent, c: number, col: HTMLElement) {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const w0 = widths[c];
    const target = e.target as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      widths[c] = Math.max(48, Math.min(1200, w0 + ev.clientX - x0));
      col.style.width = `${widths[c]}px`;
      const rnW = parseFloat(table.style.getPropertyValue('--rn-w'));
      table.style.width = `${rnW + visibleCols().reduce((s, k) => s + widths[k], 0)}px`;
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  }

  function highlight(td: HTMLElement, value: string) {
    const q = fold(query.trim());
    const f = q ? fold(value) : '';
    if (!q || f.length !== value.length) {
      td.textContent = value;
      return;
    }
    let at = 0;
    let j = f.indexOf(q);
    if (j < 0) {
      td.textContent = value;
      return;
    }
    while (j >= 0) {
      td.append(value.slice(at, j), el('mark', '', value.slice(j, j + q.length)));
      at = j + q.length;
      j = f.indexOf(q, at);
    }
    td.append(value.slice(at));
  }

  let lastRange = '';
  function renderBody(force = false) {
    const h = scroller.clientHeight || 600;
    const top = scroller.scrollTop;
    const first = Math.max(0, Math.floor(top / rowH) - OVERSCAN);
    const last = Math.min(view.length, Math.ceil((top + h) / rowH) + OVERSCAN);
    const key = `${first}:${last}`;
    if (!force && key === lastRange) return;
    lastRange = key;
    const cols = visibleCols();
    const frag = document.createDocumentFragment();
    const spacer = (px: number) => {
      const tr = el('tr', 'csv-spacer');
      const td = el('td');
      td.colSpan = cols.length + 1;
      td.style.height = `${px}px`;
      tr.append(td);
      return tr;
    };
    if (first > 0) frag.append(spacer(first * rowH));
    for (let p = first; p < last; p++) {
      const r = data[view[p]];
      const tr = el('tr');
      tr.dataset.p = String(p);
      if (p === selected) tr.className = 'sel';
      tr.append(el('td', 'rn', String(view[p] + 1)));
      cols.forEach((c, k) => {
        const v = r[c] ?? '';
        const td = el('td', (numeric[c] ? 'num' : '') + (k === 0 ? ' first' : ''));
        highlight(td, v.length > 300 ? v.slice(0, 300) + '…' : v.replace(/\r?\n/g, ' ⏎ '));
        tr.append(td);
      });
      frag.append(tr);
    }
    if (last < view.length) frag.append(spacer((view.length - last) * rowH));
    if (!view.length) {
      const tr = el('tr', 'csv-empty');
      const td = el('td', '', data.length ? 'Không có dòng nào khớp.' : 'Tệp trống.');
      td.colSpan = cols.length + 1;
      tr.append(td);
      frag.append(tr);
    }
    tbody.replaceChildren(frag);
    // Đo chiều cao dòng thật một lần (theme, cỡ chữ khác nhau) để vùng cuộn đúng.
    const sample = tbody.querySelector<HTMLElement>('tr[data-p]');
    if (sample && Math.abs(sample.offsetHeight - rowH) > 0.5 && sample.offsetHeight > 10) {
      rowH = sample.offsetHeight;
      renderBody(true);
    }
  }

  scroller.addEventListener('scroll', () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => renderBody());
  });
  const ro = new ResizeObserver(() => {
    renderHead();
    renderBody(true);
  });

  // ---- Chi tiết một dòng ----
  tbody.addEventListener('click', (e) => {
    const tr = (e.target as HTMLElement).closest<HTMLElement>('tr[data-p]');
    if (!tr) return;
    if (window.getSelection()?.toString()) return; // đang bôi đen chữ để chép
    showDetail(Number(tr.dataset.p));
  });

  function copy(t: string, b: HTMLElement) {
    navigator.clipboard?.writeText(t).then(
      () => {
        const old = b.textContent;
        b.textContent = '✓';
        setTimeout(() => (b.textContent = old), 900);
      },
      () => {},
    );
  }

  function showDetail(p: number) {
    if (p < 0 || p >= view.length) return;
    selected = p;
    const r = data[view[p]];
    tbody.querySelectorAll('tr.sel').forEach((t) => t.classList.remove('sel'));
    tbody.querySelector(`tr[data-p="${p}"]`)?.classList.add('sel');

    const head = el('div', 'csv-detail-head');
    head.append(
      el('b', '', `Dòng ${fmt(view[p] + 1)}`),
      el('span', 'csv-detail-pos', `${fmt(p + 1)} / ${fmt(view.length)}`),
      btn('↑', 'icon-btn csv-detail-btn', 'Dòng trên (↑)', () => showDetail(selected - 1)),
      btn('↓', 'icon-btn csv-detail-btn', 'Dòng dưới (↓)', () => showDetail(selected + 1)),
      btn('×', 'icon-btn csv-detail-btn', 'Đóng (Esc)', () => closeDetail()),
    );
    const list = el('dl', 'csv-fields');
    headers.forEach((h, c) => {
      const v = r[c] ?? '';
      const dt = el('dt');
      dt.append(el('span', '', h));
      const cp = btn('Chép', 'csv-copy', `Chép ô ${h}`, () => copy(v, cp));
      dt.append(cp);
      const dd = el('dd', numeric[c] ? 'num' : '');
      if (v) highlight(dd, v);
      else dd.append(el('i', 'csv-blank', '(trống)'));
      if (hidden.has(c)) dt.classList.add('is-hidden');
      list.append(dt, dd);
    });
    const copyRow = btn('Chép cả dòng', 'ghost-btn csv-copy-row', 'Chép cả dòng (dạng bảng, dán được vào Excel / Sheets)', () =>
      copy(headers.map((_, c) => (r[c] ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t'), copyRow),
    );
    detail.replaceChildren(head, list, copyRow);
    if (detail.hidden) {
      detail.hidden = false;
      box.classList.add('has-detail');
    }
    // Dòng đang chọn luôn nằm trong vùng thấy được (trên điện thoại: phía trên tấm chi tiết).
    const y = p * rowH;
    const covered = getComputedStyle(detail).position === 'absolute' ? detail.offsetHeight : 0;
    const room = scroller.clientHeight - thead.offsetHeight - covered;
    if (y < scroller.scrollTop) scroller.scrollTop = y;
    else if (y + rowH > scroller.scrollTop + room) scroller.scrollTop = y + rowH - Math.max(rowH, room);
  }

  function closeDetail() {
    if (detail.hidden) return;
    detail.hidden = true;
    box.classList.remove('has-detail');
    tbody.querySelectorAll('tr.sel').forEach((t) => t.classList.remove('sel'));
    selected = -1;
  }

  // ---- Menu cột và tuỳ chọn ----
  function closeMenu() {
    menu?.remove();
    menu = null;
  }
  function openMenu(anchor: HTMLElement, fill: (m: HTMLElement) => void) {
    const again = menu?.dataset.for === anchor.textContent;
    closeMenu();
    if (again) return;
    const m = el('div', 'csv-menu');
    m.dataset.for = anchor.textContent ?? '';
    fill(m);
    box.append(m);
    const a = anchor.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    m.style.top = `${a.bottom - b.top + 4}px`;
    m.style.right = `${Math.max(8, b.right - a.right)}px`;
    menu = m;
  }
  function toggleColsMenu() {
    openMenu(colsBtn, (m) => {
      const actions = el('div', 'csv-menu-row');
      actions.append(
        btn('Hiện tất cả', 'ghost-btn', 'Hiện mọi cột', () => {
          hidden.clear();
          closeMenu();
          refilter();
        }),
      );
      m.append(actions);
      const list = el('div', 'csv-menu-list');
      headers.forEach((h, c) => {
        const lab = el('label', 'csv-check');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = !hidden.has(c);
        cb.onchange = () => {
          if (cb.checked) hidden.delete(c);
          else if (hidden.size < headers.length - 1) hidden.add(c);
          else cb.checked = true; // giữ ít nhất một cột
          refilter();
        };
        lab.append(cb, el('span', '', h));
        list.append(lab);
      });
      m.append(list);
    });
  }
  function toggleOptMenu() {
    openMenu(optBtn, (m) => {
      const row1 = el('label', 'csv-opt');
      row1.append(el('span', '', 'Dấu phân cách'));
      const sel = el('select', 'csv-select');
      for (const [d, l] of DELIMS) sel.append(new Option(d ? l : `Tự nhận (${DELIMS.find(([x]) => x === detectDelimiter(text, doc.name))?.[1]})`, d));
      sel.value = delimChoice;
      sel.onchange = () => {
        delimChoice = sel.value;
        hidden.clear();
        sortCol = -1;
        load();
      };
      row1.append(sel);
      const row2 = el('label', 'csv-check');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = hasHeader;
      cb.onchange = () => {
        hasHeader = cb.checked;
        load();
      };
      row2.append(cb, el('span', '', 'Dòng đầu là tiêu đề'));
      m.append(row1, row2);
    });
  }
  const onDocDown = (e: PointerEvent) => {
    if (menu && !menu.contains(e.target as Node) && e.target !== colsBtn && e.target !== optBtn) closeMenu();
  };
  document.addEventListener('pointerdown', onDocDown, true);

  // ---- Tìm ----
  let searchTimer = 0;
  search.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      query = search.value;
      refilter();
    }, data.length > 50_000 ? 250 : 80);
  };
  scope.onchange = () => {
    qCol = Number(scope.value);
    if (query.trim()) refilter();
  };

  // ---- Phím tắt ----
  onKey = (e) => {
    const inField = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (menu) closeMenu();
      else if (!detail.hidden) closeDetail();
      else if (inField && search.value) {
        search.value = '';
        query = '';
        refilter();
      } else closeCsvViewer();
      return;
    }
    if ((e.key === 'f' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !inField)) {
      e.preventDefault();
      search.focus();
      search.select();
      return;
    }
    if (!inField && !detail.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      showDetail(selected + (e.key === 'ArrowDown' ? 1 : -1));
    }
  };
  document.addEventListener('keydown', onKey, true);
  history.pushState({ csvview: true }, '');
  window.addEventListener('popstate', onPop);
  cleanup = () => {
    ro.disconnect();
    cancelAnimationFrame(raf);
    document.removeEventListener('pointerdown', onDocDown, true);
  };
  close.focus();

  const bytes = doc.file
    ? doc.file.arrayBuffer()
    : fetch(doc.src!).then((r) => {
        if (!r.ok) throw new Error(`Không tải được tệp (${r.status})`);
        return r.arrayBuffer();
      });
  bytes
    .then((buf) => {
      if (!box.isConnected) return;
      ({ text, enc } = decodeBytes(buf));
      load();
      ro.observe(scroller);
      scroller.focus({ preventScroll: true });
    })
    .catch((err) => {
      status.textContent = (err as Error).message;
      status.classList.add('err');
    });
}

function onPop() {
  closeCsvViewer(true);
}

export function closeCsvViewer(fromPop = false) {
  const box = document.getElementById('csvview');
  if (!box) return;
  cleanup?.();
  cleanup = null;
  box.remove();
  if (onKey) document.removeEventListener('keydown', onKey, true);
  onKey = null;
  window.removeEventListener('popstate', onPop);
  if (!fromPop && history.state?.csvview) history.back();
  returnTo?.focus();
  returnTo = null;
}

export const csvViewerOpen = () => !!document.getElementById('csvview');
