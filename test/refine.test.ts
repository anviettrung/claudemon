import { expect, test } from 'bun:test';
import { cleanRefined, mergeRefined, refinePrompt } from '../src/refine.ts';
import type { Library, LibraryTodo } from '../src/protocol.ts';

const now = new Date(2026, 11, 22, 10, 0).getTime();
const lib = { todos: {}, worklog: {}, projectDefs: { p1: { name: 'shop', code: 'APP', roots: [], order: 0, updatedAt: 1 } } } as unknown as Library;
const todo: LibraryTodo = { text: 'mai sua bug', status: 'open', auto: 'auto', source: 'user', createdAt: 1, updatedAt: 1 };
const out = { text: ' Sửa  bug quest ', notes: null, due: '2026-12-23', remindAt: '2026-12-23 08:00', priority: 'high', auto: 'auto', project: 'app', questions: [{ q: 'Bug nào?', options: ['A', 'B'] }] };

test('lọc kết quả soạn lại', () => {
  const r = cleanRefined(out, lib, true, now);
  expect(r).toEqual({ text: 'Sửa bug quest', due: '2026-12-23', remindAt: new Date(2026, 11, 23, 8).getTime(), priority: 'high', auto: 'auto', project: 'p1', questions: [{ q: 'Bug nào?', options: ['A', 'B'] }] });
  const bad = cleanRefined({ ...out, due: '2026-12-01', remindAt: 'mai', priority: 'x', project: 'khác' }, lib, false, now);
  expect(bad).toEqual({ text: 'Sửa bug quest', auto: 'auto', questions: [] });
  expect(() => cleanRefined({}, lib, true, now)).toThrow();
});

test('giữ phần người dùng sửa trong lúc chờ', () => {
  const r = cleanRefined(out, lib, true, now);
  const m = mergeRefined({ ...todo, due: '2027-01-01' }, todo, r);
  expect(m.due).toBe('2027-01-01');
  expect(m.text).toBe('Sửa bug quest');
  expect(m.refine?.state).toBe('ask');
  expect(mergeRefined({ ...todo, refine: { state: 'running', at: 1 } }, todo, { ...r, questions: [] }).refine).toBeUndefined();
});

test('prompt có lịch, dự án, nguyên văn, câu trả lời', () => {
  const p = refinePrompt(lib, 'x', 'mai sua bug', [{ q: 'Bug nào?', a: 'quest' }], now);
  for (const s of ['Thứ tư 2026-12-23 (ngày mai)', 'APP (shop)', 'mai sua bug', '→ quest']) expect(p).toContain(s);
});
