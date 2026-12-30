import { expect, test } from 'bun:test';
import { changeVerb, itemMessages, policyOf } from '../src/codex.ts';

test('chế độ quyền: chỉ bypass mới chạm được mọi nơi', () => {
  expect(policyOf('bypassPermissions').sandboxPolicy.type).toBe('dangerFullAccess');
  expect(policyOf('plan').sandboxPolicy.type).toBe('readOnly');
  for (const m of ['default', 'acceptEdits', 'auto'] as const) {
    expect(policyOf(m).sandboxPolicy.type).toBe('workspaceWrite');
    expect(policyOf(m).approvalPolicy).not.toBe('never');
  }
});

test('lệnh đang chạy chưa có kết quả, xong thì có', () => {
  const item = { type: 'commandExecution', id: 'x', command: 'ls', aggregatedOutput: 'a.txt', exitCode: 0, status: 'completed' };
  expect(itemMessages(item, 'C:\\', 1, true).map((m) => m.id)).toEqual(['x']);
  expect(itemMessages(item, 'C:\\', 1).map((m) => m.id)).toEqual(['x', 'x:r']);
});

test('tin người dùng giữ id của giao diện, bỏ ngữ cảnh app Codex chèn', () => {
  const [m] = itemMessages({ type: 'userMessage', id: 'i', clientId: 'c', content: [{ type: 'text', text: '<environment_context>x</environment_context>chào' }] }, 'C:\\');
  expect(m.id).toBe('c');
  expect(JSON.stringify(m.blocks)).toContain('"chào"');
});

test('câu hỏi duyệt nói rõ xoá hay sửa', () => {
  expect(changeVerb([{ kind: { type: 'delete' } }])).toBe('xoá');
  expect(changeVerb([{ kind: { type: 'add' } }, { kind: { type: 'update' } }])).toBe('tạo, sửa');
  expect(changeVerb([])).toBe('sửa');
});
