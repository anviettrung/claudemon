// Patch note theo phiên bản: hàm thuần dùng chung cho agent (API, tool MCP), giao diện và bản xem thử.
import {
  PATCH_ITEM_STATES,
  PATCH_ROLE_LABEL,
  PATCH_ROLE_STATES,
  PATCH_ROLES,
  PATCH_SECTION_LABEL,
  PATCH_SECTIONS,
  type LibraryPatch,
  type PatchItem,
  type PatchItemState,
  type PatchRole,
  type PatchRoleState,
  type PatchSection,
  type PatchStatus,
} from './protocol.ts';

export const shortPatchId = () => crypto.randomUUID().slice(0, 8);

export const PATCH_STATUS_LABEL: Record<PatchStatus, string> = { planning: 'Kế hoạch', testing: 'Đang test', released: 'Đã phát hành' };

// Tiêu đề nhóm (chữ người dùng gõ hoặc Claude ghi) -> nhóm. Nhận cả tên đầy đủ lẫn chữ gần đúng.
export function sectionFromHeading(raw: string): PatchSection | null {
  const s = raw.trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!s) return null;
  for (const k of PATCH_SECTIONS) if (s === k.replace(/_/g, ' ') || s === PATCH_SECTION_LABEL[k].toLowerCase()) return k;
  if (/main/.test(s)) return 'main_event';
  if (/other|event/.test(s)) return 'other_events';
  if (/bug|fix|change/.test(s)) return 'fixes';
  if (/content|nội dung mới/.test(s)) return 'content';
  if (/update|qol|cải thiện/.test(s)) return 'update';
  return null;
}

// ---------- Tiến độ theo vị trí ----------

export const roleState = (i: PatchItem, r: PatchRole): PatchRoleState => i.roles?.[r] ?? 'todo';

// done / need: số vị trí đã xong trên số vị trí cần (bỏ vị trí "không cần").
export function itemProgress(i: PatchItem) {
  let done = 0;
  let need = 0;
  for (const r of PATCH_ROLES) {
    const s = roleState(i, r);
    if (s === 'na') continue;
    need++;
    if (s === 'done') done++;
  }
  return { done, need };
}

function setRole(i: PatchItem, r: PatchRole, s: PatchRoleState) {
  const roles = { ...i.roles };
  if (s === 'todo') delete roles[r];
  else roles[r] = s;
  if (Object.keys(roles).length) i.roles = roles;
  else delete i.roles;
}

// Đánh dấu xong mọi vị trí còn cần (giữ "không cần").
function allRolesDone(i: PatchItem) {
  for (const r of PATCH_ROLES) if (roleState(i, r) !== 'na') setRole(i, r, 'done');
}

// Bỏ các vị trí đã xong về chưa xong (giữ "không cần").
function clearRolesDone(i: PatchItem) {
  for (const r of PATCH_ROLES) if (roleState(i, r) === 'done') setRole(i, r, 'todo');
}

// Tính lại state từ roles: thiếu một vị trí là chưa xong. dropped giữ nguyên.
export function settleItem(i: PatchItem): PatchItem {
  if (i.state !== 'dropped') {
    const p = itemProgress(i);
    i.state = p.done === p.need ? 'done' : 'todo';
  }
  return i;
}

// Chép và chuẩn hoá: mục cũ (trước khi có vị trí) đã done thì coi như mọi vị trí xong; mục chưa có số được số kế tiếp.
export function normPatchItems(items: PatchItem[]): PatchItem[] {
  const out = items.map((i) => ({ ...i, ...(i.roles ? { roles: { ...i.roles } } : {}) }));
  let next = Math.max(0, ...out.map((i) => i.num ?? 0)) + 1;
  for (const i of out) {
    if (!i.roles && i.state === 'done') allRolesDone(i);
    if (!i.num) i.num = next++;
    settleItem(i);
  }
  return out;
}

const nextNum = (items: PatchItem[]) => Math.max(0, ...items.map((i) => i.num ?? 0)) + 1;

const cleanGroup = (raw: unknown) => (typeof raw === 'string' ? raw.trim().slice(0, 40) : undefined);

// Nhóm con trong một nhóm lớn: gom theo lần xuất hiện đầu, giữ thứ tự trong nhóm con.
// Mục không có nhóm con đứng đầu (để không lọt vào dưới tiêu đề của nhóm con khác).
export function groupRuns(items: PatchItem[]): { group?: string; items: PatchItem[] }[] {
  const runs: { group?: string; items: PatchItem[] }[] = [];
  for (const i of items) {
    const g = i.group || undefined;
    const r = runs.find((x) => x.group === g);
    if (r) r.items.push(i);
    else if (g) runs.push({ group: g, items: [i] });
    else runs.unshift({ items: [i] });
  }
  return runs;
}

// Thứ tự hiển thị: nhóm lớn, rồi nhóm con, rồi thứ tự trong nhóm con.
export const displayOrder = (items: PatchItem[]) =>
  PATCH_SECTIONS.flatMap((sec) => groupRuns(items.filter((i) => i.section === sec)).flatMap((r) => r.items));

// Xếp lại theo danh sách id; mục không nêu giữ thứ tự cũ và đứng sau các mục được nêu.
export function reorderItems(items: PatchItem[], order: string[]): PatchItem[] {
  const unknown = order.filter((id) => !items.some((i) => i.id === id));
  if (unknown.length) throw new Error(`order có id không thuộc patch: ${unknown.join(', ')}. Gọi patch_get để xem id các mục.`);
  const rank = new Map(order.map((id, k) => [id, k] as const));
  return items
    .map((i, k) => ({ i, r: rank.get(i.id) ?? order.length + k }))
    .sort((a, b) => a.r - b.r)
    .map((x) => x.i);
}

// Đánh số lại 1..n theo thứ tự hiển thị; danh sách cũng xếp theo đúng thứ tự đó.
export const renumberItems = (items: PatchItem[]) => displayOrder(items).map((i, k) => ({ ...i, num: k + 1 }));

// ---------- Thống kê và bản xuất ----------

// Mục đưa vào bản gửi người chơi: bỏ mục dropped và mục chỉ nội bộ; onlyDone thì chỉ lấy mục đã xong.
export const exportedItems = (p: LibraryPatch, onlyDone = false) =>
  normPatchItems(p.items).filter((i) => i.state !== 'dropped' && !i.hidden && (!onlyDone || i.state === 'done'));

export function patchStats(p: LibraryPatch) {
  const n: Record<PatchItemState, number> = { todo: 0, done: 0, dropped: 0 };
  let hidden = 0;
  for (const i of normPatchItems(p.items)) {
    n[i.state]++;
    if (i.hidden && i.state !== 'dropped') hidden++;
  }
  return { ...n, hidden, total: n.todo + n.done };
}

const roleWord: Record<PatchRole, string> = { gd: 'GD', client: 'Client', server: 'Server', visual: 'Visual', qa: 'QA' };

// Chữ trong ngoặc sau mục chưa xong (bản gửi UA trước): lý do ghi tay, không có thì liệt kê vị trí còn thiếu.
export function wipTag(i: PatchItem): string {
  if (i.state === 'done') return '';
  const left = PATCH_ROLES.filter((r) => roleState(i, r) === 'todo').map((r) => roleWord[r]);
  const parts = [i.reason, left.length ? `còn ${left.join(', ')}` : ''].filter(Boolean);
  return ` (chưa xong${parts.length ? `: ${parts.join('; ')}` : ''})`;
}

// Bản gửi người chơi (Markdown): nhóm nào trống thì bỏ. wip: thêm chữ trong ngoặc sau mục chưa xong.
// Không có dòng trống giữa tiêu đề và danh sách: dán lên Discord không bị giãn (tiêu đề ATX vẫn ngắt được danh sách).
export function patchNoteMarkdown(p: LibraryPatch, onlyDone = false, wip = false): string {
  const items = exportedItems(p, onlyDone);
  const out = [`# VERSION ${p.version} UPDATE`];
  for (const sec of PATCH_SECTIONS) {
    const mine = items.filter((i) => i.section === sec);
    if (!mine.length) continue;
    out.push(`## ${PATCH_SECTION_LABEL[sec]}`);
    for (const r of groupRuns(mine)) {
      if (r.group) out.push(`### ${r.group}`);
      out.push(...r.items.map((i) => `- ${i.text}${wip ? wipTag(i) : ''}`));
    }
  }
  out.push('', 'Thank you for playing!');
  return out.join('\n');
}

const ROLE_MARK: Record<PatchRoleState, string> = { done: '✅', todo: '⬜', na: '➖' };
const cell = (s: string) => s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');

// Bản team tự theo dõi tiến độ (Markdown): mọi mục kể cả mục chỉ nội bộ, mỗi nhóm một bảng theo vị trí.
// taskLabel: đổi id task gắn kèm thành mã hiển thị (vd VM-12).
export function patchTeamMarkdown(p: LibraryPatch, projectName?: string, taskLabel?: (id: string) => string | undefined): string {
  const items = normPatchItems(p.items);
  const s = patchStats(p);
  const head = [projectName, PATCH_STATUS_LABEL[p.status], p.releaseDate ? `phát hành ${p.releaseDate}` : ''].filter(Boolean).join(' · ');
  const out = [`# Patch ${p.version} · tiến độ team`, '', head];
  const sum = [`Xong **${s.done}/${s.total}** mục`];
  if (s.hidden) sum.push(`${s.hidden} chỉ nội bộ`);
  if (s.dropped) sum.push(`${s.dropped} bỏ khỏi bản`);
  out.push('', sum.join(' · '), '', `${ROLE_MARK.done} xong · ${ROLE_MARK.todo} chưa · ${ROLE_MARK.na} không cần · 🔒 không hiện cho người chơi`);
  if (p.notes.trim()) out.push('', p.notes.trim());
  for (const sec of PATCH_SECTIONS) {
    const mine = items.filter((i) => i.section === sec && i.state !== 'dropped');
    if (!mine.length) continue;
    const done = mine.filter((i) => i.state === 'done').length;
    out.push('', `## ${PATCH_SECTION_LABEL[sec]} (${done}/${mine.length})`, '');
    out.push(`| # | Mục | ${PATCH_ROLES.map((r) => PATCH_ROLE_LABEL[r]).join(' | ')} | Xong | Ghi chú |`);
    out.push(`|--:|---|${PATCH_ROLES.map(() => ':-:').join('|')}|:-:|---|`);
    for (const i of groupRuns(mine).flatMap((r) => r.items)) {
      const note = [i.task ? taskLabel?.(i.task) : undefined, i.state !== 'done' && i.reason ? `Chưa xong: ${i.reason}` : undefined, i.note]
        .filter(Boolean)
        .join(' · ');
      out.push(
        `| ${i.num} | ${i.hidden ? '🔒 ' : ''}${i.group ? `**${cell(i.group)}** · ` : ''}${cell(i.text)} | ${PATCH_ROLES.map((r) => ROLE_MARK[roleState(i, r)]).join(' | ')} | ` +
          `${i.state === 'done' ? '✅' : '⬜'} | ${cell(note)} |`,
      );
    }
  }
  const dropped = items.filter((i) => i.state === 'dropped');
  if (dropped.length) {
    out.push('', '## Bỏ khỏi bản này', '');
    for (const i of dropped) out.push(`- #${i.num} ~~${i.text}~~${i.note ? ` · ${i.note.replace(/\r?\n/g, ' ')}` : ''}`);
  }
  return out.join('\n');
}

// ---------- Dạng chữ để sửa hàng loạt ----------

const MARK: Record<PatchItemState, string> = { todo: '[ ]', done: '[x]', dropped: '[-]' };
const HIDDEN_TAG = '(nội bộ)';

// "# <nhóm>", "## <nhóm con>", rồi "- [ ] #3 (nội bộ) dòng // ghi chú". [x] = xong mọi vị trí, [-] = bỏ khỏi bản này.
export function patchToText(items: PatchItem[]): string {
  const all = normPatchItems(items);
  const out: string[] = [];
  for (const sec of PATCH_SECTIONS) {
    out.push(`# ${PATCH_SECTION_LABEL[sec]}`);
    for (const r of groupRuns(all.filter((x) => x.section === sec))) {
      if (r.group) out.push(`## ${r.group}`);
      for (const i of r.items)
        out.push(`- ${MARK[i.state]} #${i.num} ${i.hidden ? `${HIDDEN_TAG} ` : ''}${i.text}${i.note ? ` // ${i.note.replace(/\n/g, ' ')}` : ''}`);
    }
    out.push('');
  }
  return out.join('\n').trimEnd() + '\n';
}

// Chữ -> mục. Mục cũ khớp theo số (#3) rồi theo nội dung thì giữ id, tiến độ các vị trí và task gắn kèm.
// Dòng nằm trước mọi tiêu đề vào New Update. Không có ô [ ] thì giữ trạng thái cũ.
export function textToPatchItems(text: string, prev: PatchItem[]): PatchItem[] {
  const pool = normPatchItems(prev);
  const out: PatchItem[] = [];
  let section: PatchSection = 'update';
  let group: string | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#+\s/.test(line) || /^#+$/.test(line) || (/^#+\S/.test(line) && !/^#\d/.test(line))) {
      const title = line.replace(/^#+\s*/, '').trim();
      const t = title.toLowerCase();
      const isSection = PATCH_SECTIONS.some((k) => k === t.replace(/[ -]+/g, '_') || PATCH_SECTION_LABEL[k].toLowerCase() === t);
      // "## <tên>" (hoặc sâu hơn) là nhóm con, trừ khi đúng tên một nhóm lớn (bản Markdown xuất ra dùng ## cho nhóm lớn).
      if (/^##/.test(line) && !isSection) {
        group = title && title !== '-' ? title.slice(0, 40) : undefined;
        continue;
      }
      section = sectionFromHeading(title) ?? section;
      group = undefined;
      continue;
    }
    const m = /^(?:[-*•]\s*)?(?:\[([ xX\-~])\]\s*)?(?:#(\d+)\s+)?(\((?:nội bộ|internal)\)\s*)?(.*)$/i.exec(line)!;
    let body = m[4].trim();
    let note: string | undefined;
    const cut = body.indexOf(' // ');
    if (cut >= 0) {
      note = body.slice(cut + 4).trim() || undefined;
      body = body.slice(0, cut).trim();
    }
    if (!body) continue;
    const num = m[2] ? Number(m[2]) : undefined;
    let at = num ? pool.findIndex((x) => x.num === num) : -1;
    if (at < 0) at = pool.findIndex((x) => x.text === body);
    const old = at >= 0 ? pool.splice(at, 1)[0] : undefined;
    const i: PatchItem = {
      id: old?.id ?? shortPatchId(),
      num: old?.num ?? (num && !out.some((x) => x.num === num) && !pool.some((x) => x.num === num) ? num : undefined),
      section,
      ...(group ? { group } : {}),
      text: body,
      state: old?.state === 'dropped' ? 'todo' : (old?.state ?? 'todo'),
      ...(old?.roles ? { roles: { ...old.roles } } : {}),
      ...(note ? { note } : {}),
      ...(m[3] ? { hidden: true } : {}),
      ...(old?.task ? { task: old.task } : {}),
      ...(old?.reason ? { reason: old.reason } : {}),
    };
    const mark = m[1]?.toLowerCase();
    if (mark === '-' || mark === '~') i.state = 'dropped';
    else if (mark === 'x') allRolesDone(i);
    else if (mark === ' ' && old?.state === 'done') clearRolesDone(i);
    else if (mark === undefined && old?.state === 'dropped') i.state = 'dropped';
    out.push(settleItem(i));
  }
  let next = Math.max(nextNum(out), nextNum(prev));
  for (const i of out) if (!i.num) i.num = next++;
  return out;
}

// ---------- Ghi từ client và từ Claude ----------

function cleanRoles(raw: unknown): PatchItem['roles'] {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: NonNullable<PatchItem['roles']> = {};
  for (const r of PATCH_ROLES) {
    const v = (raw as Record<string, unknown>)[r];
    if (v === 'done' || v === 'na') out[r] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

// Mục từ client: lọc kiểu, giữ id cũ nếu hợp lệ và chưa trùng.
export function cleanPatchItems(raw: unknown): PatchItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const nums = new Set<number>();
  const out: PatchItem[] = [];
  for (const i of raw.slice(0, 500)) {
    const text = typeof i?.text === 'string' ? i.text.trim().slice(0, 500) : '';
    if (!text) continue;
    let id = typeof i?.id === 'string' ? i.id.slice(0, 16) : '';
    if (!/^[\w-]+$/.test(id) || seen.has(id)) id = shortPatchId();
    seen.add(id);
    let num = Number.isInteger(i?.num) && i.num > 0 && i.num < 100_000 ? (i.num as number) : undefined;
    if (num && nums.has(num)) num = undefined;
    if (num) nums.add(num);
    const section: PatchSection = PATCH_SECTIONS.includes(i?.section) ? i.section : 'update';
    const state: PatchItemState = PATCH_ITEM_STATES.includes(i?.state) ? i.state : 'todo';
    const note = typeof i?.note === 'string' ? i.note.trim().slice(0, 2000) || undefined : undefined;
    const task = typeof i?.task === 'string' && /^[\w-]{1,64}$/.test(i.task) ? i.task : undefined;
    const reason = typeof i?.reason === 'string' ? i.reason.trim().slice(0, 200) || undefined : undefined;
    const roles = cleanRoles(i?.roles);
    const group = cleanGroup(i?.group);
    out.push({
      id,
      ...(num ? { num } : {}),
      section,
      ...(group ? { group } : {}),
      text,
      state,
      ...(roles ? { roles } : {}),
      ...(i?.hidden === true ? { hidden: true } : {}),
      ...(note ? { note } : {}),
      ...(task ? { task } : {}),
      ...(reason ? { reason } : {}),
    });
  }
  return normPatchItems(out);
}

// Một thay đổi của tool patch_write hoặc API patch-item.
export interface PatchWriteItem {
  id?: string;
  section?: string;
  group?: string;
  text?: string;
  note?: string;
  reason?: string;
  state?: 'todo' | 'done' | 'dropped';
  roles?: Partial<Record<string, string>>;
  hidden?: boolean;
  remove?: boolean;
}

// Áp thay đổi từng mục lên patch. Ném lỗi nếu id không có hay mục mới thiếu chữ.
// state done = xong mọi vị trí còn cần; todo = đưa lại vào bản và bỏ các vị trí đã xong nếu mục đang xong hết;
// roles đặt từng vị trí (todo / done / na), áp sau state.
export function applyPatchItems(cur: PatchItem[], changes: PatchWriteItem[], replace: boolean) {
  const items = replace ? [] : normPatchItems(cur);
  let next = Math.max(nextNum(items), nextNum(cur));
  let added = 0;
  let changed = 0;
  let removed = 0;
  for (const c of changes) {
    const section = c.section && (PATCH_SECTIONS as readonly string[]).includes(c.section) ? (c.section as PatchSection) : undefined;
    const state = c.state && PATCH_ITEM_STATES.includes(c.state) ? c.state : undefined;
    const text = typeof c.text === 'string' ? c.text.trim().slice(0, 500) : undefined;
    const note = typeof c.note === 'string' ? c.note.trim().slice(0, 2000) : undefined;
    const group = cleanGroup(c.group);
    const reason = typeof c.reason === 'string' ? c.reason.trim().slice(0, 200) : undefined;
    const apply = (i: PatchItem) => {
      if (reason !== undefined) {
        if (reason) i.reason = reason;
        else delete i.reason;
      }
      if (group !== undefined) {
        if (group) i.group = group;
        else delete i.group;
      }
      if (state === 'dropped') i.state = 'dropped';
      else if (state === 'done') {
        i.state = 'todo';
        allRolesDone(i);
      } else if (state === 'todo') {
        if (i.state === 'done') clearRolesDone(i);
        i.state = 'todo';
      }
      if (c.roles && typeof c.roles === 'object')
        for (const r of PATCH_ROLES) {
          const v = c.roles[r];
          if (v && (PATCH_ROLE_STATES as readonly string[]).includes(v)) setRole(i, r, v as PatchRoleState);
        }
      if (typeof c.hidden === 'boolean') {
        if (c.hidden) i.hidden = true;
        else delete i.hidden;
      }
      settleItem(i);
    };
    if (c.id && !replace) {
      const at = items.findIndex((i) => i.id === c.id);
      if (at < 0) throw new Error(`Patch không có mục ${c.id}. Gọi patch_get để xem id các mục.`);
      if (c.remove) {
        items.splice(at, 1);
        removed++;
        continue;
      }
      const i = items[at];
      if (section && section !== i.section) {
        // Chuyển nhóm: đưa xuống cuối danh sách (tức cuối nhóm mới).
        items.splice(at, 1);
        i.section = section;
        items.push(i);
      }
      if (text) i.text = text;
      if (note !== undefined) {
        if (note) i.note = note;
        else delete i.note;
      }
      apply(i);
      changed++;
      continue;
    }
    if (c.remove) continue;
    if (!text) throw new Error('Mục mới cần có text');
    const i: PatchItem = { id: shortPatchId(), num: next++, section: section ?? 'update', text, state: 'todo', ...(note ? { note } : {}) };
    apply(i);
    items.push(i);
    added++;
  }
  return { items, added, changed, removed };
}

// Mục còn dang dở của bản trước, chép sang bản mới: id mới, đánh số lại từ 1, giữ tiến độ các vị trí.
export const carryOverItems = (src: PatchItem[]) =>
  normPatchItems(src)
    .filter((i) => i.state === 'todo')
    .map((i, k) => ({ ...i, id: shortPatchId(), num: k + 1 }));

// Chép trọn bản khác (mọi mục, kể cả đã xong / bỏ khỏi bản): id mới, đánh số lại từ 1 theo đúng thứ tự hiển thị
// (nhóm, rồi thứ tự trong nhóm), giữ dòng, ghi chú, tiến độ, hidden và task gắn kèm.
export function copyAllItems(src: PatchItem[]): PatchItem[] {
  return displayOrder(normPatchItems(src)).map((i, k) => ({ ...i, id: shortPatchId(), num: k + 1 }));
}

// Bản cho Claude đọc (tool patch_get): mỗi mục kèm id để sửa đúng mục.
export function patchForClaude(id: string, p: LibraryPatch, projectName: string): string {
  const lines = [
    `Patch note: dự án ${projectName}, phiên bản ${p.version} (mã patch ${id})`,
    `Trạng thái: ${p.status}${p.releaseDate ? `, ngày phát hành ${p.releaseDate}` : ''}`,
  ];
  if (p.notes.trim()) lines.push('', 'Ghi chú của bản:', p.notes.trim());
  lines.push(
    '',
    `Mỗi mục: [id] #số [trạng thái] dòng {tiến độ vị trí} — ghi chú. Vị trí: ${PATCH_ROLES.map((r) => `${r} (${PATCH_ROLE_LABEL[r]})`).join(', ')}; ` +
      'mỗi vị trí todo / done / na (không cần). Mục chỉ done khi mọi vị trí done hoặc na. (nội bộ) = không hiện cho người chơi. ' +
      '"### <tên> (group)" = nhóm con trong nhóm lớn.',
  );
  const items = normPatchItems(p.items);
  for (const sec of PATCH_SECTIONS) {
    const mine = items.filter((i) => i.section === sec);
    lines.push('', `## ${PATCH_SECTION_LABEL[sec]} (section: ${sec})`);
    if (!mine.length) lines.push('(trống)');
    for (const r of groupRuns(mine)) {
      if (r.group) lines.push(`### ${r.group} (group)`);
      for (const i of r.items) {
        const roles = PATCH_ROLES.map((x) => `${x}=${roleState(i, x)}`).join(' ');
        const why = i.reason ? ` (lý do chưa xong: ${i.reason})` : '';
        lines.push(`- [${i.id}] #${i.num} [${i.state}]${i.hidden ? ' (nội bộ)' : ''} ${i.text} {${roles}}${why}${i.note ? ` — ${i.note}` : ''}`);
      }
    }
  }
  return lines.join('\n');
}
