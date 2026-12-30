// Quy đổi token một session đã dùng ra giá tiền nếu trả theo bảng giá API của Anthropic (session ChatGPT: của OpenAI, cuối tệp).
//
// Đọc mọi lượt trả lời trong <dự án>/<id>.jsonl và subagent ở <dự án>/<id>/subagents/*.jsonl. Claude Code ghi
// mỗi khối nội dung một dòng, các dòng cùng message.id mang cùng usage, nên chỉ tính một lần mỗi message.id.
// Session dùng gói đăng ký thì không trả số tiền này: đây là con số "nếu chạy bằng API key".
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { CostInfo, CostModelLine } from './protocol.ts';
import { sessionFiles } from './transcript.ts';

// USD cho 1 triệu token. Ghi cache: 1,25× giá input (TTL 5 phút), 2× (TTL 1 giờ). Bảng giá cập nhật 2026-12 (thêm Opus / Sonnet 5.6).
interface Price {
  input: number;
  output: number;
  cacheRead: number;
}
// [dòng, phiên bản (major*100+minor), giá]. Model lấy giá của bản cùng dòng gần nhất mà không mới hơn nó, nên
// bản ra sau khi bảng này cập nhật (vd opus-5-7) tạm tính theo giá bản mới nhất đã biết thay vì bị bỏ qua.
// Mythos tính như Fable cùng bản. Tên kiểu cũ (claude-3-5-sonnet) không có số sau tên dòng → lấy dòng giá 0.
const PRICES: [string, number, Price][] = [
  ['fable', 502, { input: 8, output: 40, cacheRead: 0.2 }],
  ['fable', 501, { input: 10, output: 50, cacheRead: 0.25 }],
  ['fable', 500, { input: 10, output: 50, cacheRead: 1 }],
  ['opus', 506, { input: 4, output: 20, cacheRead: 0.2 }],
  ['opus', 505, { input: 4, output: 20, cacheRead: 0.2 }],
  ['opus', 405, { input: 5, output: 25, cacheRead: 0.5 }],
  ['opus', 0, { input: 15, output: 75, cacheRead: 1.5 }],
  ['sonnet', 506, { input: 2, output: 10, cacheRead: 0.1 }],
  ['sonnet', 505, { input: 2, output: 10, cacheRead: 0.1 }],
  ['sonnet', 500, { input: 2, output: 10, cacheRead: 0.2 }],
  ['sonnet', 0, { input: 3, output: 15, cacheRead: 0.3 }],
  ['haiku', 505, { input: 0.1, output: 0.5, cacheRead: 0.01 }],
  ['haiku', 405, { input: 1, output: 5, cacheRead: 0.1 }],
  ['haiku', 0, { input: 0.8, output: 4, cacheRead: 0.08 }],
];
const WEB_SEARCH_USD = 10 / 1000;

// claude-opus-5-5 → opus 505; claude-haiku-4-5-20251001 → haiku 405 (đuôi ngày không tính là số phụ).
function priceOf(model: string): Price | undefined {
  const m = /(fable|mythos|opus|sonnet|haiku)(?:-(\d{1,2})(?:-(\d{1,2}))?(?!\d))?/.exec(model);
  if (!m) return undefined;
  const line = m[1] === 'mythos' ? 'fable' : m[1];
  const ver = m[2] ? Number(m[2]) * 100 + Number(m[3] ?? 0) : 0;
  let best: [string, number, Price] | undefined;
  for (const e of PRICES) if (e[0] === line && e[1] <= ver && (!best || e[1] > best[1])) best = e;
  return best?.[2];
}

interface Tally {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  webSearch: number;
  // Tiền theo từng loại, để thấy phần nào tốn nhất.
  usd: { input: number; output: number; cacheRead: number; cacheWrite: number; webSearch: number };
}
const emptyTally = (): Tally => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  webSearch: 0,
  usd: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearch: 0 },
});
const sumUsd = (t: Tally) => t.usd.input + t.usd.output + t.usd.cacheRead + t.usd.cacheWrite + t.usd.webSearch;

// Cộng usage một lượt trả lời vào t. Trả false khi không có giá cho model (vẫn đếm token).
function addUsage(t: Tally, model: string, u: any): boolean {
  const input = u.input_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : write;
  const search = u.server_tool_use?.web_search_requests ?? 0;
  t.input += input;
  t.output += output;
  t.cacheRead += read;
  t.cacheWrite += w5m + w1h;
  t.webSearch += search;
  const p = priceOf(model);
  if (!p) return false;
  const f = (u.speed === 'fast' ? 2 : 1) / 1e6; // fast mode: giá gấp đôi
  t.usd.input += f * input * p.input;
  t.usd.output += f * output * p.output;
  t.usd.cacheRead += f * read * p.cacheRead;
  t.usd.cacheWrite += f * (w5m * 1.25 + w1h * 2) * p.input;
  t.usd.webSearch += search * WEB_SEARCH_USD;
  return true;
}

const cache = new Map<string, { key: string; info: CostInfo }>();

export async function sessionCost(id: string): Promise<CostInfo | undefined> {
  const files: string[] = [];
  for (const p of sessionFiles(id)) {
    if (p.endsWith('.jsonl')) files.push(p);
    else for (const rel of new Bun.Glob('subagents/*.jsonl').scanSync({ cwd: p, onlyFiles: true })) files.push(join(p, rel));
  }
  if (!files.length) return undefined;
  const key = files
    .map((f) => {
      try {
        const st = statSync(f);
        return `${f}:${st.size}:${st.mtimeMs}`;
      } catch {
        return f;
      }
    })
    .join('|');
  const hit = cache.get(id);
  if (hit?.key === key) return hit.info;

  // message.id → [model, usage, có phải subagent]; dòng sau ghi đè dòng trước (usage cuối cùng của lượt).
  const byMsg = new Map<string, [string, any, boolean]>();
  for (const f of files) {
    const sub = /[\\/]subagents[\\/]/.test(f);
    let text: string;
    try {
      text = await Bun.file(f).text();
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.includes('"usage"')) continue;
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      const m = e?.message;
      if (e?.type !== 'assistant' || !m?.usage || !m.model || m.model === '<synthetic>') continue;
      byMsg.set(m.id ?? e.requestId ?? e.uuid, [m.model, m.usage, sub || !!e.isSidechain]);
    }
  }
  if (!byMsg.size) return undefined;

  const total = emptyTally();
  const sub = emptyTally();
  const perModel = new Map<string, { turns: number; t: Tally }>();
  const unpriced = new Set<string>();
  for (const [model, usage, isSub] of byMsg.values()) {
    const line = perModel.get(model) ?? { turns: 0, t: emptyTally() };
    line.turns++;
    perModel.set(model, line);
    if (!addUsage(line.t, model, usage)) unpriced.add(model);
    addUsage(total, model, usage);
    if (isSub) addUsage(sub, model, usage);
  }
  const info = summarize(perModel, total, sub, byMsg.size, unpriced);
  remember(id, key, info);
  return info;
}

function remember(id: string, key: string, info: CostInfo) {
  cache.set(id, { key, info });
  if (cache.size > 16) cache.delete(cache.keys().next().value!);
}

function summarize(perModel: Map<string, { turns: number; t: Tally }>, total: Tally, sub: Tally, turns: number, unpriced: Set<string>): CostInfo {
  const models: CostModelLine[] = [...perModel]
    .map(([model, l]) => ({ model, turns: l.turns, usd: sumUsd(l.t) }))
    .sort((a, b) => b.usd - a.usd);
  return {
    usd: sumUsd(total),
    subagentUsd: sumUsd(sub),
    turns,
    tokens: { input: total.input, output: total.output, cacheRead: total.cacheRead, cacheWrite: total.cacheWrite },
    usdByKind: total.usd,
    webSearches: total.webSearch,
    models,
    unpriced: [...unpriced],
  };
}

// ---------- Session ChatGPT: rollout của Codex, giá API của OpenAI ----------

// USD cho 1 triệu token, theo developers.openai.com/api/docs/pricing (2026-12). Ghi cache 1,25× input (mức 30 phút).
const GPT_PRICES: [string, number, Price][] = [
  ['astra', 602, { input: 8, output: 40, cacheRead: 0.4 }],
  ['astra', 600, { input: 10, output: 50, cacheRead: 1 }],
  ['sol', 601, { input: 2, output: 10, cacheRead: 0.1 }],
  ['sol', 600, { input: 2, output: 10, cacheRead: 0.2 }],
  ['sol', 506, { input: 5, output: 30, cacheRead: 0.5 }],
  ['terra', 601, { input: 1, output: 5, cacheRead: 0.05 }],
  ['terra', 506, { input: 2, output: 12, cacheRead: 0.2 }],
  ['luna', 600, { input: 0.1, output: 0.5, cacheRead: 0.01 }],
  ['luna', 506, { input: 0.2, output: 1.2, cacheRead: 0.02 }],
];
// Request trên mức này: input và cache gấp đôi, output gấp rưỡi.
const GPT_LONG = 272_000;

// gpt-6.3-astra → astra 603. Bản mới hơn bảng giá tạm tính theo bản gần nhất, như priceOf.
export function gptPriceOf(model: string): Price | undefined {
  const m = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)/.exec(model);
  if (!m) return undefined;
  const ver = Number(m[1]) * 100 + Number(m[2] ?? 0);
  return GPT_PRICES.filter(([line, v]) => line === m[3] && v <= ver).sort((a, b) => b[1] - a[1])[0]?.[2];
}

// input_tokens của OpenAI gồm cả phần đọc và ghi cache; output_tokens gồm cả phần suy nghĩ.
function addGptUsage(t: Tally, model: string, u: any, fast: boolean): boolean {
  const read = u.cached_input_tokens ?? 0;
  const write = u.cache_write_input_tokens ?? 0;
  const input = Math.max(0, (u.input_tokens ?? 0) - read - write);
  const output = u.output_tokens ?? 0;
  t.input += input;
  t.output += output;
  t.cacheRead += read;
  t.cacheWrite += write;
  const p = gptPriceOf(model);
  if (!p) return false;
  const long = (u.input_tokens ?? 0) > GPT_LONG;
  const f = (fast ? 2 : 1) / 1e6;
  const fi = f * (long ? 2 : 1);
  t.usd.input += fi * input * p.input;
  t.usd.cacheRead += fi * read * p.cacheRead;
  t.usd.cacheWrite += fi * write * 1.25 * p.input;
  t.usd.output += f * (long ? 1.5 : 1) * output * p.output;
  return true;
}

// Mỗi lần model trả lời, Codex ghi một dòng token_count; dòng lặp lại (chỉ cập nhật hạn mức) có tổng không đổi.
export function rolloutUsages(text: string): { model: string; fast: boolean; usage: any }[] {
  const out: { model: string; fast: boolean; usage: any }[] = [];
  let model = '';
  let fast = false;
  let prev = '';
  // Rollout có thể tới trăm MB (ảnh trong kết quả tool): nhảy thẳng tới các dòng cần, không tách cả tệp.
  const re = /"type":"(?:turn_context|thread_settings_applied|token_count)"/g;
  while (re.exec(text)) {
    const from = text.lastIndexOf('\n', re.lastIndex) + 1;
    const nl = text.indexOf('\n', re.lastIndex);
    const to = nl < 0 ? text.length : nl;
    re.lastIndex = to;
    let e: any;
    try {
      e = JSON.parse(text.slice(from, to));
    } catch {
      continue;
    }
    const p = e.payload;
    if (e.type === 'turn_context') model = p.model ?? model;
    else if (p?.type === 'thread_settings_applied') {
      model = p.thread_settings?.model ?? model;
      fast = ['priority', 'fast'].includes(p.thread_settings?.service_tier);
    } else if (p?.type === 'token_count' && p.info) {
      const total = JSON.stringify(p.info.total_token_usage);
      if (total !== prev && p.info.last_token_usage) out.push({ model, fast, usage: p.info.last_token_usage });
      prev = total;
    }
  }
  return out;
}

export async function codexCost(id: string, files: { path: string; sub: boolean }[]): Promise<CostInfo | undefined> {
  const key = files
    .map(({ path }) => {
      const st = statSync(path, { throwIfNoEntry: false });
      return `${path}:${st?.size}:${st?.mtimeMs}`;
    })
    .join('|');
  const hit = cache.get(id);
  if (hit?.key === key) return hit.info;
  const total = emptyTally();
  const sub = emptyTally();
  const perModel = new Map<string, { turns: number; t: Tally }>();
  const unpriced = new Set<string>();
  let turns = 0;
  for (const f of files) {
    const text = await Bun.file(f.path).text().catch(() => '');
    for (const { model, fast, usage } of rolloutUsages(text)) {
      turns++;
      const line = perModel.get(model) ?? { turns: 0, t: emptyTally() };
      line.turns++;
      perModel.set(model, line);
      if (!addGptUsage(line.t, model, usage, fast)) unpriced.add(model || '?');
      addGptUsage(total, model, usage, fast);
      if (f.sub) addGptUsage(sub, model, usage, fast);
    }
  }
  if (!turns) return undefined;
  const info = summarize(perModel, total, sub, turns, unpriced);
  remember(id, key, info);
  return info;
}
