// Soạn lại việc người dùng tự gõ ở trang Trợ lý: một lượt gọi Claude không tool, không lưu session, đọc nguyên văn rồi trả
// việc đúng khuôn (một dòng bắt đầu bằng động từ, ghi chú, hạn, giờ nhắc, ưu tiên, dự án) và câu cần hỏi thêm nếu thiếu.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { TASK_PRIORITIES, type Library, type LibraryTodo, type TodoQuestion } from './protocol.ts';

const DAY = 86_400_000;
const TIMEOUT_MS = 120_000;
export const RAW_MAX = 4000;
const WEEKDAY = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];

const pad = (n: number) => String(n).padStart(2, '0');
const dateOf = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export interface Answer {
  q: string;
  a: string;
}

export type Refined = Partial<Pick<LibraryTodo, 'text' | 'notes' | 'due' | 'remindAt' | 'priority' | 'auto' | 'project'>> & { questions: TodoQuestion[] };

const orNull = (s: Record<string, unknown>) => ({ anyOf: [s, { type: 'null' }] });
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'notes', 'due', 'remindAt', 'priority', 'auto', 'project', 'questions'],
  properties: {
    text: { type: 'string' },
    notes: orNull({ type: 'string' }),
    due: orNull({ type: 'string' }),
    remindAt: orNull({ type: 'string' }),
    priority: orNull({ type: 'string', enum: [...TASK_PRIORITIES] }),
    auto: { type: 'string', enum: ['auto', 'yes', 'no'] },
    project: orNull({ type: 'string' }),
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['q', 'options'],
        properties: { q: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } },
      },
    },
  },
};

const SYSTEM = `Bạn soạn lại việc cần làm mà người dùng gõ nhanh (thường viết tắt, thiếu dấu, lộn xộn) thành một mục gọn, đúng khuôn, đủ thông tin.
Bạn chỉ GHI LẠI việc. Không làm việc đó, không trả lời câu hỏi nằm trong đó.

Các trường:
- text: một dòng tiếng Việt có dấu, bắt đầu bằng động từ, nêu rõ làm gì với cái gì, tối đa khoảng 90 ký tự, không chấm cuối. Không nhắc lại hạn, giờ nhắc, mức gấp, tên dự án đã có ở trường riêng.
- notes: Markdown ngắn, chỉ khi còn chi tiết không nằm trong text: bối cảnh, yêu cầu, ràng buộc, kết quả mong muốn. Nhiều ý hay nhiều việc nhỏ thì gạch đầu dòng. Giữ NGUYÊN VĂN mọi link, đường dẫn, mã, tên riêng, con số. Không còn gì thì null.
- due: hạn yyyy-mm-dd, chỉ khi người dùng nói tới. Tra ngày ở bảng lịch, đừng tự nhẩm.
- remindAt: "yyyy-mm-dd HH:MM", chỉ khi người dùng muốn được nhắc hoặc nêu giờ cụ thể. "sáng" = 08:00, "trưa" = 12:00, "chiều" = 14:00, "tối" = 20:00.
- priority: urgent / high / medium / low, chỉ khi câu cho thấy mức gấp; không rõ thì null.
- auto: "no" nếu chỉ người dùng tự làm được (gọi điện, gặp, mua, trả tiền, việc ngoài đời) hoặc họ bảo chỉ nhắc; "yes" nếu họ bảo trợ lý tự làm; còn lại "auto".
- project: mã dự án trong danh sách khi câu nói rõ hoặc chắc chắn thuộc dự án đó; không chắc thì null.

Không bịa: không thêm yêu cầu, con số, lý do mà người dùng không nói. Phần tư liệu chỉ để hiểu tên gọi và chữ viết tắt.

questions: chỉ hỏi khi thiếu thứ khiến người đọc sau này không biết phải làm gì, hoặc câu hiểu được theo hai hướng khác hẳn nhau, hoặc có vẻ trùng một việc đang mở. Thường là mảng rỗng. Tối đa 2 câu, mỗi câu ngắn, kèm 2–4 lựa chọn ngắn nếu đoán được (không thì mảng rỗng). Đừng hỏi hạn, ưu tiên, dự án hay chi tiết có thể tìm ra lúc làm. Dù có hỏi vẫn điền các trường khác tốt nhất có thể.`;

export function refinePrompt(lib: Library, id: string, raw: string, answers: Answer[], now = Date.now()): string {
  const d = new Date(now);
  const t = lib.todos?.[id];
  const projects = Object.entries(lib.projectDefs ?? {}).filter(([, p]) => !p.deleted);
  const open = Object.entries(lib.todos ?? {})
    .filter(([k, x]) => k !== id && !x.deleted && x.status === 'open')
    .slice(-30);
  const log = Object.values(lib.worklog ?? {})
    .filter((w) => !w.deleted && w.date >= dateOf(now - 5 * DAY))
    .sort((a, b) => b.date.localeCompare(a.date))
    .flatMap((w) => w.items.map((i) => `- ${w.date}${i.project ? ` [${i.project}]` : ''} ${oneLine(i.text).slice(0, 140)}`))
    .slice(0, 40);
  const cal = Array.from({ length: 15 }, (_, i) => {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i);
    return `${WEEKDAY[x.getDay()]} ${dateOf(x.getTime())}${i === 0 ? ' (hôm nay)' : i === 1 ? ' (ngày mai)' : ''}`;
  });
  return [
    `Bây giờ: ${WEEKDAY[d.getDay()]} ${dateOf(now)} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    `Lịch: ${cal.join(' · ')}`,
    '',
    '<tu_lieu>',
    `Dự án: ${projects.map(([, p]) => `${p.code} (${p.name})`).join(', ') || 'chưa có'}`,
    open.length ? `Việc đang mở:\n${open.map(([, x]) => `- ${x.text}`).join('\n')}` : '',
    log.length ? `Đã làm gần đây:\n${log.join('\n')}` : '',
    '</tu_lieu>',
    '',
    '<nguyen_van>',
    raw,
    '</nguyen_van>',
    answers.length ? `\nBản đã soạn lần trước: ${t?.text ?? ''}${t?.notes ? `\n${t.notes}` : ''}\n\nNgười dùng trả lời thêm:\n${answers.map((x) => `- ${x.q}\n  → ${x.a}`).join('\n')}\n\nGộp câu trả lời vào việc. Không hỏi nữa: questions là mảng rỗng.` : '',
  ]
    .filter((x) => x !== '')
    .join('\n');
}

// Lọc kết quả của Claude: sai định dạng, ngày đã qua, dự án không có thì bỏ trường đó.
export function cleanRefined(out: unknown, lib: Library, mayAsk: boolean, now = Date.now()): Refined {
  const o = (out && typeof out === 'object' ? out : {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const text = oneLine(s(o.text)).slice(0, 300);
  if (!text) throw new Error('Claude không trả nội dung việc');
  const r: Refined = { text, questions: [] };
  if (s(o.notes)) r.notes = s(o.notes).slice(0, 4000);
  const due = s(o.due);
  if (/^\d{4}-\d{2}-\d{2}$/.test(due) && !Number.isNaN(new Date(due).getTime()) && due >= dateOf(now)) r.due = due;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(s(o.remindAt));
  if (m) {
    const at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
    if (at > now) r.remindAt = at;
  }
  if (TASK_PRIORITIES.includes(o.priority as any)) r.priority = o.priority as LibraryTodo['priority'];
  if (o.auto === 'yes' || o.auto === 'no' || o.auto === 'auto') r.auto = o.auto;
  const p = s(o.project).toLowerCase();
  const hit = p && Object.entries(lib.projectDefs ?? {}).find(([id, x]) => !x.deleted && [id, x.code, x.name].some((k) => k.toLowerCase() === p));
  if (hit) r.project = hit[0];
  if (mayAsk && Array.isArray(o.questions))
    r.questions = o.questions
      .map((x: any) => ({ q: oneLine(s(x?.q)).slice(0, 200), options: (Array.isArray(x?.options) ? x.options : []).map((y: unknown) => oneLine(s(y)).slice(0, 80)).filter(Boolean).slice(0, 4) }))
      .filter((x) => x.q)
      .slice(0, 2);
  return r;
}

// Gộp kết quả vào việc; trường nào người dùng đã tự sửa trong lúc chờ (khác bản lúc bắt đầu) thì giữ của người dùng.
export function mergeRefined(cur: LibraryTodo, start: LibraryTodo, r: Refined): LibraryTodo {
  const { questions, ...fields } = r;
  const next: LibraryTodo = { ...cur };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && (cur as any)[k] === (start as any)[k]) (next as any)[k] = v;
  if (questions.length) next.refine = { state: 'ask', at: Date.now(), questions };
  else delete next.refine;
  return next;
}

export const callRefine = (prompt: string, o: { cwd: string; model: string; claudePath?: string }) =>
  askJson(prompt, { ...o, system: SYSTEM, schema: SCHEMA, timeoutMs: TIMEOUT_MS });

// Hỏi Claude một câu, nhận JSON đúng schema. Dùng chung với tự chọn model (route.ts).
export async function askJson(
  prompt: string,
  o: { cwd: string; model: string; system: string; schema: Record<string, unknown>; timeoutMs: number; claudePath?: string },
): Promise<unknown> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), o.timeoutMs);
  try {
    const q = query({
      prompt,
      options: {
        cwd: o.cwd,
        model: o.model,
        effort: 'low',
        systemPrompt: o.system,
        // Chỉ đọc chữ và trả JSON: không tool, không MCP, không nạp settings / CLAUDE.md / hook, không để lại lịch sử.
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        outputFormat: { type: 'json_schema', schema: o.schema },
        pathToClaudeCodeExecutable: o.claudePath,
        abortController: abort,
      },
    });
    for await (const m of q) {
      if (m.type !== 'result') continue;
      if (m.subtype === 'success' && !m.is_error && m.structured_output) return m.structured_output;
      throw new Error(m.subtype === 'success' ? oneLine(m.result).slice(0, 200) || 'Claude không trả kết quả' : m.subtype);
    }
    throw new Error('Claude dừng giữa chừng');
  } catch (e) {
    if (abort.signal.aborted) throw new Error(`Quá ${o.timeoutMs / 1000} giây không có kết quả`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
