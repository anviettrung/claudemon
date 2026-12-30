// Chạy: bun test (trong tools/claudemon)
import { expect, test } from 'bun:test';
import { repliesOf } from '../src/outcomes.ts';
import type { Library, LibraryTodo } from '../src/protocol.ts';
import { briefProblem, closeRef, closeTodo, expiredSuggestions, isDoing, similar, statusPatch, suggestBlocker } from '../src/worklink.ts';

const DAY = 86_400_000;
const todo = (text: string, o: Partial<LibraryTodo> = {}): LibraryTodo => ({ text, status: 'suggested', auto: 'auto', source: 'claude', why: 'x', createdAt: Date.now(), updatedAt: 1, ...o });
const lib = (todos: Record<string, LibraryTodo>, items: any[] = []) =>
  ({ todos, worklog: { '2026-12-21': { date: '2026-12-21', items, updatedAt: 1 } } }) as unknown as Library;

test('đóng dòng đang làm thì đóng cả việc rút ra từ nó, và ngược lại', () => {
  const mk = () => lib({ a: todo('Sửa client', { log: { date: '2026-12-21', item: 'i1' } }) }, [{ id: 'i1', group: 'work', text: 'Sửa client (đang làm)', by: 'claude', doing: true, next: 'tạo MR' }]);
  const l1 = mk();
  expect(closeRef(l1, '2026-12-21/i1', 'đã merge', '2026-12-22')).toBe(true);
  const l2 = mk();
  expect(closeRef(l2, 'a', 'đã merge', '2026-12-22')).toBe(true);
  for (const l of [l1, l2]) {
    expect(l.todos.a.status).toBe('done');
    expect(l.todos.a.doneLog).toBe('2026-12-22');
    expect(isDoing(l.worklog['2026-12-21'].items[0])).toBe(false);
    expect(l.worklog['2026-12-21'].items[0].text).toBe('Sửa client');
  }
});

test('việc người dùng mở lại không bị nhật ký ngày cũ đóng lần nữa', () => {
  const t = todo('Việc', { status: 'done' });
  const l = lib({ a: { ...t, ...statusPatch(t, 'open') } });
  expect(closeTodo(l, 'a', 'x', '2020-01-01')).toBe(false);
  expect(l.todos.a.status).toBe('open');
});

test('chặn gợi ý trùng việc đã bỏ, quá số lượng', () => {
  const l = lib({ a: todo('Rà các case bị ban nhầm và soạn lại rule ban spam chat', { status: 'dropped', doneAt: Date.now() }) });
  expect(suggestBlocker(l, 'Soạn lại rule ban spam chat, rà case bị ban nhầm')).toContain('Trùng');
  expect(suggestBlocker(l, 'Viết báo cáo retention theo eCPM cho Tower')).toBeNull();
  l.todos.b = todo('Một việc hoàn toàn khác thứ nhất');
  l.todos.c = todo('Chuẩn bị tài liệu họp quý cho sếp');
  expect(suggestBlocker(l, 'Viết báo cáo retention theo eCPM cho Tower')).toContain('Hôm nay đã gợi ý');
  expect(similar('Sửa lỗi crash khi mở túi đồ', 'Sửa lỗi hiển thị bảng xếp hạng bang hội')).toBe(false);
});

test('gợi ý quá 3 ngày hết hạn, việc có hạn hoặc của người dùng thì không', () => {
  const old = Date.now() - 3 * DAY - 1;
  expect(expiredSuggestions(lib({ a: todo('a', { createdAt: old }), b: todo('b'), c: todo('c', { createdAt: old, due: '2027-01-01' }), d: todo('d', { createdAt: old, status: 'open' }) }))).toEqual(['a']);
});

test('bản tin dài bị từ chối', () => {
  expect(briefProblem('- a\n- b')).toBeNull();
  expect(briefProblem('a\nb\nc\nd\ne\nf')).toContain('Rút gọn');
  expect(briefProblem('x'.repeat(601))).toContain('Rút gọn');
});

test('câu trả lời cuối của từng lượt', () => {
  const at = '2026-12-21T05:00:00Z';
  const j = (o: object) => JSON.stringify(o);
  const text = [
    j({ type: 'user', uuid: 'p1', timestamp: at, message: { content: 'sửa lỗi' } }),
    j({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'Để tôi xem' }] } }),
    j({ type: 'user', uuid: 'r1', timestamp: at, message: { content: [{ type: 'tool_result' }] } }),
    j({ type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: 'Đã sửa xong, tạo MR' }] } }),
    j({ type: 'user', uuid: 'p2', timestamp: at, message: { content: 'thêm nữa' } }),
    j({ type: 'user', uuid: 'x', timestamp: at, message: { content: '[Request interrupted by user]' } }),
  ].join('\n');
  expect(repliesOf(text, 0, Date.parse(at) + 1)).toEqual({ p1: 'Đã sửa xong, tạo MR', p2: '[bị ngắt giữa chừng]' });
});
