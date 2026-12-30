// Nối việc cá nhân (todos) với nhật ký (worklog) để hai bên luôn thống nhất, và luật chặn gợi ý trùng / rác.
// Hàm thuần trên Library, gọi bên trong library.update.
import { nextStamp } from './library.ts';
import type { Library, LibraryTodo, WorklogItem } from './protocol.ts';

const DAY = 86_400_000;
const DOING_TEXT = /\s*\((?:đang làm|làm dở|chưa xong)[^)]*\)\s*$/i;

// Dòng nhật ký còn dở (kể cả dòng cũ chỉ ghi "(đang làm)" ở cuối chữ).
export const isDoing = (i: WorklogItem) => !!i.doing || DOING_TEXT.test(i.text);

function finished(i: WorklogItem): WorklogItem {
  const { doing: _d, next: _n, ...rest } = i;
  return { ...rest, text: i.text.replace(DOING_TEXT, '') || i.text };
}

// Dòng nhật ký hết dở. Trả false khi không có dòng đó hoặc nó không dở.
export function finishItem(lib: Library, date: string, item: string): boolean {
  const w = lib.worklog?.[date];
  if (!w || w.deleted || !w.items.some((i) => i.id === item && isDoing(i))) return false;
  lib.worklog[date] = { ...w, items: w.items.map((i) => (i.id === item ? finished(i) : i)), updatedAt: nextStamp(w.updatedAt) };
  return true;
}

// Đóng việc theo bằng chứng trong nhật ký ngày logDate. Người dùng đã mở lại sau ngày đó thì không đóng.
export function closeTodo(lib: Library, id: string, why: string, logDate: string): boolean {
  const t = lib.todos?.[id];
  if (!t || t.deleted || (t.status !== 'open' && t.status !== 'suggested')) return false;
  if (t.reopenedAt && t.reopenedAt >= new Date(logDate + 'T00:00:00').getTime() + DAY) return false;
  lib.todos[id] = { ...t, status: 'done', doneAt: Date.now(), doneWhy: why.slice(0, 200), doneLog: logDate, updatedAt: nextStamp(t.updatedAt) };
  if (t.log) finishItem(lib, t.log.date, t.log.item);
  return true;
}

// Đóng một mã trong worklog_write.done: mã việc, hoặc "yyyy-mm-dd/<mã dòng>".
export function closeRef(lib: Library, ref: string, why: string, logDate: string): boolean {
  const m = /^(\d{4}-\d{2}-\d{2})\/(.+)$/.exec(ref.trim());
  if (!m) return closeTodo(lib, ref.trim(), why, logDate);
  const ok = finishItem(lib, m[1], m[2]);
  return closeLinked(lib, m[1], m[2], why, logDate) || ok;
}

// Đóng các việc rút ra từ một dòng nhật ký.
export function closeLinked(lib: Library, date: string, item: string, why: string, logDate = date): boolean {
  let hit = false;
  for (const [id, t] of Object.entries(lib.todos ?? {})) if (t.log?.date === date && t.log.item === item) hit = closeTodo(lib, id, why, logDate) || hit;
  return hit;
}

// Trạng thái việc vừa đổi: ghi dấu mở lại, bỏ lí do đóng cũ; xong thì dòng nhật ký nguồn cũng xong.
export function statusPatch(prev: LibraryTodo, status: LibraryTodo['status']): Partial<LibraryTodo> {
  const closed = (s: LibraryTodo['status']) => s === 'done' || s === 'dropped';
  return {
    status,
    doneAt: closed(status) ? Date.now() : undefined,
    doneWhy: undefined,
    doneLog: undefined,
    ...(closed(prev.status) && !closed(status) ? { reopenedAt: Date.now() } : {}),
  };
}

const words = (s: string) => new Set(s.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));

// Hai việc gần như cùng nội dung (cùng phần lớn các từ).
export function similar(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  const min = Math.min(x.size, y.size);
  if (min < 4) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / min >= 0.7 || n / (x.size + y.size - n) >= 0.55;
}

export const SUGGEST = { perDay: 2, total: 5, days: 3 } as const;

// Lí do không nhận gợi ý này; null = được.
export function suggestBlocker(lib: Library, text: string, now = Date.now()): string | null {
  const all = Object.values(lib.todos ?? {}).filter((t) => now - Math.max(t.createdAt, t.doneAt ?? 0) < 30 * DAY);
  const same = all.find((t) => similar(t.text, text));
  if (same) return `Trùng việc "${same.text.slice(0, 80)}" (${same.status === 'dropped' ? 'người dùng đã bỏ hoặc để quá hạn' : same.status === 'done' ? 'đã xong' : 'đang có'}). Không thêm.`;
  const mine = all.filter((t) => t.source === 'claude' && !t.deleted);
  if (mine.filter((t) => t.status === 'suggested').length >= SUGGEST.total) return `Đã có ${SUGGEST.total} gợi ý chưa được nhận. Không thêm nữa.`;
  const today = new Date(now).setHours(0, 0, 0, 0);
  // log / why: việc do trợ lý gợi ý (kể cả gợi ý hôm nay đã được nhận).
  if (mine.filter((t) => t.why && t.createdAt >= today).length >= SUGGEST.perDay) return `Hôm nay đã gợi ý ${SUGGEST.perDay} việc. Không thêm nữa.`;
  return null;
}

// Gợi ý quá hạn: Claude gợi ý, quá SUGGEST.days ngày người dùng không nhận, không có hạn hay giờ nhắc.
export function expiredSuggestions(lib: Library, now = Date.now()): string[] {
  return Object.entries(lib.todos ?? {})
    .filter(([, t]) => !t.deleted && t.status === 'suggested' && t.source === 'claude' && !t.due && !t.remindAt && now - Math.max(t.createdAt, t.reopenedAt ?? 0) >= SUGGEST.days * DAY)
    .map(([id]) => id);
}

export const BRIEF = { lines: 5, chars: 600 } as const;

// Bản tin quá dài thì từ chối, kèm lí do để Claude rút gọn.
export function briefProblem(text: string): string | null {
  const t = text.trim();
  const lines = t.split('\n').filter((l) => l.trim()).length;
  if (lines <= BRIEF.lines && t.length <= BRIEF.chars) return null;
  return `Bản tin dài quá: ${lines} dòng, ${t.length} ký tự (tối đa ${BRIEF.lines} dòng, ${BRIEF.chars} ký tự). Rút gọn rồi gọi lại brief_write.`;
}
