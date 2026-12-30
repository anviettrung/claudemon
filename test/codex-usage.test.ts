import { expect, test } from 'bun:test';
import { gptPriceOf, rolloutUsages } from '../src/cost.ts';
import { windowState, type Reading } from '../src/wakeup-codex.ts';

const H5 = 5 * 3600_000;
const T = 1_798_080_000_000;
const rd = (at: number, resetsAt: number, percent = 0): Reading => ({ at, resetsAt, percent, windowMs: H5 });

test('cửa sổ trống: mốc reset trôi theo giờ đọc, kể cả khi đồng hồ lệch máy chủ', () => {
  const skew = 56_000;
  const a = rd(T, T + H5 + skew);
  expect(windowState(a)).toBeUndefined();
  expect(windowState(rd(T + 8500, T + 8500 + H5 + skew), a)).toBe(false);
  expect(windowState(rd(T + 300_000, T + 300_000 + H5 + skew), a)).toBe(false);
});

test('cửa sổ vừa mở: mốc reset đứng yên (lệch tối đa 1-2 giây)', () => {
  const a = rd(T, T + H5);
  expect(windowState(rd(T + 8500, T + H5 + 1000), a)).toBe(true);
  // Đọc quá sát nhau thì chưa kết luận.
  expect(windowState(rd(T + 2000, T + H5), a)).toBeUndefined();
});

test('đã dùng hoặc đã mở lâu thì rõ ngay; quá mốc là hết', () => {
  expect(windowState(rd(T, T + H5, 1))).toBe(true);
  expect(windowState(rd(T, T + H5 / 2))).toBe(true);
  expect(windowState(rd(T, T - 1000, 80))).toBe(false);
});

test('vừa reset: số của cửa sổ trước không dùng để kết luận', () => {
  expect(windowState(rd(T, T + H5), rd(T - 60_000, T - 30_000, 80))).toBeUndefined();
});

test('rollout: bỏ dòng lặp, theo model đổi giữa chừng và chế độ Fast', () => {
  const line = (type: string, payload: unknown) => JSON.stringify({ type, payload });
  const tc = (total: number, last: number) =>
    line('event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: last } } });
  const text = [
    line('turn_context', { model: 'gpt-6.3-astra' }),
    tc(10, 10),
    tc(10, 10),
    line('event_msg', { type: 'token_count', info: null }),
    line('event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6-luna', service_tier: 'priority' } }),
    tc(15, 5),
  ].join('\n');
  expect(rolloutUsages(text)).toEqual([
    { model: 'gpt-6.3-astra', fast: false, usage: { input_tokens: 10 } },
    { model: 'gpt-6-luna', fast: true, usage: { input_tokens: 5 } },
  ]);
});

test('giá: bản mới hơn bảng lấy bản gần nhất, model lạ thì không có giá', () => {
  expect(gptPriceOf('gpt-6.3-astra')?.input).toBe(8);
  expect(gptPriceOf('gpt-6-astra')?.input).toBe(10);
  expect(gptPriceOf('gpt-6.2-sol')?.cacheRead).toBe(0.1);
  expect(gptPriceOf('codex-auto-review')).toBeUndefined();
});
