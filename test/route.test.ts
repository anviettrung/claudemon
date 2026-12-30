import { expect, test } from 'bun:test';
import { defaultModel, latestModels } from '../src/pick.ts';
import { cleanRoute, RouteGate, routePrompt } from '../src/route.ts';
import type { Effort, ModelOption } from '../src/protocol.ts';

const all: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const m = (value: string, displayName: string, description = '', efforts = all): ModelOption => ({ value, displayName, description, efforts });
const claude = [m('default', 'Default (recommended)', 'Opus 5.6 · For complex work'), m('opus', 'Opus 5.6'), m('fable', 'Fable 5.2'), m('sonnet', 'Sonnet 5.6'), m('haiku', 'Haiku 5.5', '', []), m('claude-opus-5-5', 'Opus 5.5')];
const gpt = [m('gpt-6.2-sol', 'GPT-6.2-Sol'), m('gpt-6.2-astra', 'GPT-6.2-Astra'), m('gpt-6.3-astra', 'GPT-6.3-Astra'), m('gpt-6.1-terra', 'GPT-6.1 Terra')];

test('mặc định là Opus / Astra mới nhất', () => {
  expect(defaultModel(claude, 'claude')?.value).toBe('opus');
  expect(defaultModel([claude[0], claude[5]], 'claude')?.value).toBe('default');
  expect(defaultModel(gpt, 'codex')?.value).toBe('gpt-6.3-astra');
  expect(defaultModel([gpt[0]], 'codex')?.value).toBe('gpt-6.2-sol');
  expect(defaultModel([], 'claude')).toBeUndefined();
  expect(latestModels(claude).map((x) => x.value)).toEqual(['opus', 'fable', 'sonnet', 'haiku']);
});

test('lọc câu trả lời và prompt', () => {
  expect(cleanRoute({ model: 'sonnet', effort: 'low', reason: ' đổi  chữ ' }, claude)).toEqual({ model: 'sonnet', effort: 'low', reason: 'đổi chữ' });
  expect(cleanRoute({ model: 'haiku', effort: 'low' }, claude)).toEqual({ model: 'haiku', effort: undefined, reason: '' });
  expect(cleanRoute({ model: 'opus', effort: 'x' }, claude).effort).toBe('medium');
  expect(() => cleanRoute({ model: 'gpt-4' }, claude)).toThrow();
  const p = routePrompt(claude, { text: 'a'.repeat(9000) + 'CUỐI', cwd: 'E:\\x', files: ['a.png'] });
  expect(p).toContain('CUỐI');
  expect(p).toContain('a.png');
  expect(p.length).toBeLessThan(7000);
});

function setup() {
  const log: string[] = [];
  const gate = new RouteGate({ setModel: async (x) => void log.push(x), setEffort: async (x) => void log.push(x), emitMeta: () => {} });
  const p = Promise.withResolvers<{ model: string; effort?: Effort; reason: string }>();
  return { log, gate, ...p };
}

test('chọn xong thì đổi model rồi mới gửi', async () => {
  const { log, gate, promise, resolve } = setup();
  gate.start(promise);
  gate.push(() => log.push('tin 1'));
  gate.push(() => log.push('tin 2'));
  await Bun.sleep(1);
  expect(log).toEqual([]);
  resolve({ model: 'sonnet', effort: 'low', reason: 'x' });
  await Bun.sleep(1);
  expect(log).toEqual(['sonnet', 'low', 'tin 1', 'tin 2']);
  expect(gate.info?.state).toBe('done');
  gate.push(() => log.push('tin 3'));
  expect(log.at(-1)).toBe('tin 3');
});

test('lỗi thì gửi bằng mặc định; người dùng đổi tay thì thắng; dừng thì bỏ tin', async () => {
  const a = setup();
  a.gate.start(a.promise);
  a.gate.push(() => a.log.push('tin'));
  a.reject(new Error('thử'));
  await Bun.sleep(1);
  expect(a.log).toEqual(['tin']);
  expect(a.gate.info?.state).toBe('failed');

  const b = setup();
  b.gate.start(b.promise);
  b.gate.push(() => b.log.push('tin'));
  await b.gate.override(async () => void b.log.push('opus'));
  b.resolve({ model: 'haiku', reason: '' });
  await Bun.sleep(1);
  expect(b.log).toEqual(['opus', 'tin']);
  expect(b.gate.info).toBeUndefined();

  const c = setup();
  c.gate.start(c.promise);
  c.gate.push(() => c.log.push('tin'));
  expect(c.gate.drop()).toBe(true);
  c.resolve({ model: 'haiku', reason: '' });
  await Bun.sleep(1);
  expect(c.log).toEqual([]);
  expect(c.gate.drop()).toBe(false);
});
