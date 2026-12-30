// Chọn model trong danh sách Claude Code / Codex liệt kê: mặc định cho session mới, bản mới nhất của mỗi dòng.
// Thuần tính toán, dùng chung cho agent và giao diện.
import type { Effort, ModelOption, Provider } from './protocol.ts';

// Mặc định cho session mới: Opus mới nhất (Claude), Astra mới nhất (ChatGPT), effort Medium.
export const DEFAULT_EFFORT: Effort = 'medium';
const DEFAULT_LINE: Record<Provider, string> = { claude: 'opus', codex: 'astra' };

// Lựa chọn "Default" của Claude Code ghi model thật trong mô tả ("Opus 5.6 · For complex work…").
const nameOf = (m: ModelOption) => (m.value === 'default' ? `${m.displayName} ${m.description}` : m.displayName);

// Dòng model: "Opus 5.6" → opus, "GPT-6.1 Terra" / "GPT-6.3-Astra" → "gpt astra" (tên nằm sau số phiên bản).
export const familyOf = (m: ModelOption) => (/^gpt/i.test(m.displayName) ? m.displayName.replace(/[\d.\s-]+/g, ' ') : m.displayName.split(/\s+/)[0]).toLowerCase();

// "Opus 5.6" → 506, "GPT-6.3-Astra" → 603; không thuộc dòng đó → -1.
function versionIn(m: ModelOption, line: string): number {
  const name = nameOf(m);
  const v = new RegExp(`${line}\\s+(\\d+)(?:\\.(\\d+))?`, 'i').exec(name) ?? new RegExp(`(\\d+)(?:\\.(\\d+))?[\\s-]+${line}`, 'i').exec(name);
  return v ? Number(v[1]) * 100 + Number(v[2] ?? 0) : -1;
}

// Có bản mới thì tự theo, không cần sửa. Ưu tiên lựa chọn ghi rõ model hơn "Default".
export function defaultModel(models: ModelOption[], provider: Provider): ModelOption | undefined {
  const line = DEFAULT_LINE[provider];
  const top = Math.max(-1, ...models.map((m) => versionIn(m, line)));
  const latest = (m: ModelOption) => top >= 0 && versionIn(m, line) === top;
  return models.find((m) => m.value !== 'default' && latest(m)) ?? models.find(latest) ?? models.find((m) => m.value === 'default') ?? models[0];
}

// Mỗi dòng model chỉ giữ bản mới nhất: Claude Code và Codex đều liệt kê bản mới trước.
export function latestModels(models: ModelOption[]): ModelOption[] {
  const seen = new Set<string>();
  return models.filter((m) => m.value !== 'default' && !seen.has(familyOf(m)) && !!seen.add(familyOf(m)));
}
