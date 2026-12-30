// Giữ các session Claude Code đang chạy trên máy này qua Agent SDK.
import {
  createSdkMcpServer,
  query,
  tool,
  type CanUseTool,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SdkMcpToolDefinition,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { issueText, listAppsText, topIssuesText, topVersionsText } from './crashlytics.ts';
import { unattendedBlock, unattendedDenyMessage } from './guard.ts';
import { toBlocks, toChatMessage, toCommandInfo } from './normalize.ts';
import type { PatchWriteItem } from './patch.ts';
import type {
  Attachment,
  ContextInfo,
  Effort,
  LiveState,
  McpServerInfo,
  PermissionAsk,
  ServerEvent,
  SessionMeta,
  SlashCommandInfo,
  UiPermissionMode,
} from './protocol.ts';
import { RouteGate } from './route.ts';

type Emit = (e: ServerEvent) => void;
type UserContent = SDKUserMessage['message']['content'];

// Tool ClaudeMon cấp cho mọi session: gửi ảnh, video, tệp cho người dùng xem ngay trong khung chat (kể cả trên
// điện thoại), thay cho SendUserFile vốn chỉ có trong app Claude. Giao diện vẽ tool này như SendUserFile
// (normalize.ts); agent chỉ phục vụ tệp có tên trong lịch sử session.
export const SEND_FILE_TOOL = 'mcp__claudemon__send_user_file';
export const CHECKLIST_TOOLS = ['mcp__claudemon__checklist_get', 'mcp__claudemon__checklist_report'];
// Crashlytics của dự án đang mở (crashlytics.ts): chỉ đọc, nên khỏi hỏi quyền như các tool trên.
export const CRASHLYTICS_TOOLS = [
  'mcp__claudemon__crashlytics_apps',
  'mcp__claudemon__crashlytics_issues',
  'mcp__claudemon__crashlytics_issue',
  'mcp__claudemon__crashlytics_versions',
];
export const PATCH_TOOLS = ['mcp__claudemon__patch_list', 'mcp__claudemon__patch_get', 'mcp__claudemon__patch_create', 'mcp__claudemon__patch_write'];
// Thói quen (habits.ts): đọc báo cáo câu hay hỏi lại / việc hay làm tay, đánh dấu nhóm đã tự động hoá.
export const HABIT_TOOLS = ['mcp__claudemon__habits_report', 'mcp__claudemon__habits_mark'];
// Trợ lý (assistant.ts): việc cá nhân, bản tin sáng, báo cáo lượt tự làm.
export const ASSISTANT_TOOLS = [
  'mcp__claudemon__todo_list',
  'mcp__claudemon__todo_add',
  'mcp__claudemon__todo_update',
  'mcp__claudemon__todo_report',
  'mcp__claudemon__brief_write',
  'mcp__claudemon__assistant_digest',
];
// Nhật ký làm việc (worklog.ts): đọc tư liệu một ngày, ghi các dòng "đã làm gì" theo nhóm Cá nhân / Công ty.
export const WORKLOG_TOOLS = ['mcp__claudemon__worklog_digest', 'mcp__claudemon__worklog_write'];
export interface WorklogWriteItem {
  group: 'personal' | 'work';
  text: string;
  project?: string;
  doing?: boolean;
  next?: string;
}
export interface WorklogHooks {
  digest(date: string): Promise<string>;
  write(date: string, items: WorklogWriteItem[], o: { session: string; append?: boolean; done?: { id: string; why: string }[] }): Promise<string>;
}
let worklogHooks: WorklogHooks | undefined;
export const setWorklogHooks = (h: WorklogHooks) => (worklogHooks = h);

export interface TodoAddArgs {
  text: string;
  notes?: string;
  due?: string;
  priority?: 'urgent' | 'high' | 'medium' | 'low';
  auto?: 'auto' | 'yes' | 'no';
  remindAt?: string;
  project?: string;
  suggest?: boolean;
  why?: string;
  log?: string;
}
export interface TodoUpdateArgs {
  id: string;
  text?: string;
  notes?: string;
  status?: 'suggested' | 'open' | 'done' | 'dropped';
  due?: string;
  priority?: 'urgent' | 'high' | 'medium' | 'low';
  rank?: number;
  remindAt?: string;
}
export interface TodoReportArgs {
  status: 'done' | 'partial' | 'blocked' | 'skipped';
  summary: string;
  output?: string;
}
export interface AssistantHooks {
  list(all: boolean): string;
  add(a: TodoAddArgs, sessionId: string): string;
  update(a: TodoUpdateArgs): string;
  report(a: TodoReportArgs, sessionId: string): string;
  brief(text: string, sessionId: string): string;
  digest(sinceHours?: number): Promise<string>;
}
let assistantHooks: AssistantHooks | undefined;
export const setAssistantHooks = (h: AssistantHooks) => (assistantHooks = h);

export interface HabitMarkArgs {
  kind: 'prompt' | 'phrase' | 'command' | 'manual';
  pattern: string;
  status: 'watch' | 'automated' | 'ignored';
  note?: string;
  label?: string;
}
export interface HabitHooks {
  report(args: { days?: number; section?: string; top?: number; examples?: number }): Promise<string>;
  mark(args: HabitMarkArgs): string;
}
let habitHooks: HabitHooks | undefined;
export const setHabitHooks = (h: HabitHooks) => (habitHooks = h);

// Checklist verify (vd trước khi release): agent.ts cắm vào để tool đọc và ghi lượt chạy trong library.
export interface ChecklistHooks {
  get(run: string): string;
  report(run: string, results: { item: string; result: 'pass' | 'fail' | 'skip'; note?: string }[], session: string): string;
}
let checklistHooks: ChecklistHooks | undefined;
export const setChecklistHooks = (h: ChecklistHooks) => (checklistHooks = h);

// Patch note theo phiên bản: agent.ts cắm vào để tool đọc và ghi patch trong library.
// Tạo patch từ tool patch_create.
export interface PatchCreateArgs {
  project?: string;
  version: string;
  status?: 'planning' | 'testing' | 'released';
  releaseDate?: string;
  notes?: string;
  from?: string;
  copy?: 'todo' | 'all';
  retireFrom?: boolean;
}

export interface PatchHooks {
  list(project?: string): string;
  create(args: PatchCreateArgs): string;
  get(patch: string): string;
  write(patch: string, items: PatchWriteItem[], replace: boolean, opts?: { order?: string[]; renumber?: boolean }): string;
}
let patchHooks: PatchHooks | undefined;
export const setPatchHooks = (h: PatchHooks) => (patchHooks = h);

const textResult = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], ...(isError ? { isError } : {}) });

export const CLAUDEMON_INSTRUCTIONS =
  'Người dùng đang xem session qua ClaudeMon, thường từ điện thoại hoặc máy khác, nên không mở được tệp trên máy này. ' +
  'Khi cần cho người dùng xem ảnh (ảnh chụp màn hình, ảnh trước/sau, biểu đồ), video hay tệp, gọi send_user_file với ' +
  'đường dẫn tệp: tệp hiện ngay trong khung chat. Báo cáo HTML cũng gửi bằng send_user_file: người dùng xem ngay trong ' +
  'ClaudeMon hoặc mở bằng trình duyệt (ảnh, css, js để cùng thư mục hoặc thư mục con của tệp HTML, gọi bằng đường dẫn tương đối). ' +
  'Bảng dữ liệu (.csv, .tsv) gửi bằng send_user_file thì người dùng xem dạng bảng ngay trong ClaudeMon (tìm, sắp xếp, xem từng dòng). ' +
  'Đừng mở tệp bằng chương trình trên máy thay cho việc này. ' +
  'Khi được nhờ verify một checklist của ClaudeMon (có mã lượt chạy), đọc các mục bằng checklist_get rồi kiểm xong mục nào ' +
  'báo ngay mục đó bằng checklist_report, để người dùng thấy tiến độ trong trang checklist. ' +
  'Khi người dùng nhờ ghi nhớ / nhắc một việc cá nhân cần làm ("nhắc tôi…", "ghi lại việc…", "mai phải…"), thêm bằng todo_add: ' +
  'việc hiện trong trang Trợ lý của ClaudeMon, được nhắc trong bản tin sáng và có thể được trợ lý tự làm lúc người dùng vắng. ' +
  'Khi người dùng nhờ ghi vào nhật ký làm việc việc họ đã làm ("ghi nhật ký…", "hôm nay tôi đã…"), gọi worklog_write với append: true.';

// Danh sách tool, dùng chung cho Claude (MCP trong agent) và Codex (dynamic tool, src/codex.ts).
export function claudemonTools(cwd: string, sessionId: string): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      'habits_report',
      'Báo cáo thói quen làm việc với Claude của người dùng, gộp mọi máy: câu hỏi / yêu cầu lặp lại, cụm từ hay gõ (bước làm tay nằm ' +
        'trong yêu cầu dài), chuỗi lệnh Bash Claude hay chạy, việc làm tay ngoài Claude người dùng tự ghi, lần duyệt quyền bằng tay, ' +
        'trả lời xác nhận ngắn, lệnh / và skill đã dùng, theo dự án. Mỗi nhóm có số lần, số session, số ngày, máy, dự án, câu mẫu và ' +
        'đánh dấu (đã tự động hoá / đang theo dõi / bỏ qua, kèm tần suất trước và sau mốc đánh dấu). Dùng để đề xuất tự động hoá: ' +
        'skill, hook, lệnh tắt, script, luật CLAUDE.md, quyền cho phép sẵn.',
      {
        days: z.number().int().min(1).max(400).optional().describe('Số ngày gần nhất, mặc định 90'),
        section: z.enum(['prompts', 'phrases', 'commands', 'manual', 'approvals', 'usage']).optional().describe('Chỉ một phần; bỏ trống = tất cả'),
        top: z.number().int().min(1).max(100).optional().describe('Số nhóm mỗi phần, mặc định 25'),
        examples: z.number().int().min(0).max(6).optional().describe('Số câu mẫu mỗi nhóm, mặc định 3'),
      },
      async (args) => {
        if (!habitHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(await habitHooks.report(args));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'habits_mark',
      'Đánh dấu một nhóm trong báo cáo thói quen, để trang Thói quen của ClaudeMon hiện trạng thái và so tần suất trước / sau. ' +
        'kind và pattern lấy đúng theo báo cáo: prompt / manual = nhãn nhóm (câu đầu dòng "- "), phrase = cụm từ, command = chuỗi lệnh. ' +
        'status: automated (đã tự động hoá; note ghi bằng gì, vd "skill /review"), watch (đề xuất / định tự động hoá; note ghi đề xuất), ' +
        'ignored (không đáng tự động hoá). Chỉ đánh dấu automated khi việc tự động hoá đã thật sự làm xong.',
      {
        kind: z.enum(['prompt', 'phrase', 'command', 'manual']),
        pattern: z.string().min(1).max(400),
        status: z.enum(['watch', 'automated', 'ignored']),
        note: z.string().max(500).optional(),
        label: z.string().max(120).optional().describe('Tên ngắn cho nhóm, vd "Về dev + tạo branch"'),
      },
      async (args) => {
        if (!habitHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(habitHooks.mark(args));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'todo_list',
      'Danh sách việc cá nhân của người dùng (trang Trợ lý của ClaudeMon): id, trạng thái, hạn, ưu tiên, chế độ tự làm, chỗ làm, thứ tự xếp.',
      { all: z.boolean().optional().describe('true: cả việc đã xong / đã bỏ trong 14 ngày gần nhất') },
      async ({ all }) => {
        if (!assistantHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        return textResult(assistantHooks.list(!!all));
      },
    ),
    tool(
      'todo_add',
      'Thêm một việc cá nhân cần làm vào trang Trợ lý của ClaudeMon. Dùng khi người dùng nhờ ghi nhớ / nhắc việc (suggest bỏ trống), ' +
        'hoặc khi trợ lý tự gợi ý việc rút từ lịch sử chat (suggest: true, ghi why; người dùng sẽ nhận hoặc bỏ). Không thêm việc đã có (gọi todo_list trước).',
      {
        text: z.string().min(1).max(300).describe('Việc cần làm, một dòng, bắt đầu bằng động từ'),
        notes: z.string().max(4000).optional().describe('Chi tiết, yêu cầu, link (Markdown)'),
        due: z.string().optional().describe('Hạn yyyy-mm-dd'),
        priority: z.enum(['urgent', 'high', 'medium', 'low']).optional(),
        auto: z
          .enum(['auto', 'yes', 'no'])
          .optional()
          .describe('Trợ lý có được tự làm lúc người dùng vắng không: auto = trợ lý tự đánh giá (mặc định), yes = nên tự làm, no = chỉ nhắc'),
        remindAt: z.string().optional().describe('Giờ đẩy thông báo nhắc, "yyyy-mm-dd HH:MM" giờ máy'),
        project: z.string().optional().describe('Mã hoặc tên dự án tự tạo trong ClaudeMon (vd APP), để trợ lý biết làm ở thư mục nào'),
        suggest: z.boolean().optional().describe('true: gợi ý, chờ người dùng nhận'),
        why: z.string().max(500).optional().describe('Vì sao gợi ý, một câu ngắn'),
        log: z.string().max(40).optional().describe('Khi suggest: mã dòng nhật ký "đang làm" của việc này, dạng yyyy-mm-dd/<mã dòng> (có trong assistant_digest)'),
      },
      async (a) => {
        if (!assistantHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(assistantHooks.add(a, sessionId));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'todo_update',
      'Sửa một việc cá nhân: đổi chữ, ghi chú, trạng thái (open / done / dropped), hạn, ưu tiên, giờ nhắc, thứ tự xếp (rank: 1 = làm trước).',
      {
        id: z.string(),
        text: z.string().max(300).optional(),
        notes: z.string().max(4000).optional(),
        status: z.enum(['suggested', 'open', 'done', 'dropped']).optional(),
        due: z.string().optional().describe('yyyy-mm-dd; chuỗi rỗng để bỏ hạn'),
        priority: z.enum(['urgent', 'high', 'medium', 'low']).optional(),
        rank: z.number().int().min(0).max(999).optional().describe('0 để bỏ thứ tự'),
        remindAt: z.string().optional().describe('"yyyy-mm-dd HH:MM"; chuỗi rỗng để bỏ'),
      },
      async (a) => {
        if (!assistantHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(assistantHooks.update(a));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'todo_report',
      'Chỉ dùng trong session trợ lý tự làm một việc: báo kết quả lượt làm, đúng một lần khi xong. Người dùng duyệt báo cáo này trên điện thoại khi thức dậy. ' +
        'status: done (xong, chỉ chờ duyệt), partial (xong một phần), blocked (cần người dùng quyết / đăng nhập / làm tay), skipped (không nên tự làm). ' +
        'summary: tối đa 3 dòng ngắn tiếng Việt: kết quả, ở đâu, người dùng cần làm gì. Chi tiết để trong tệp kết quả.',
      {
        status: z.enum(['done', 'partial', 'blocked', 'skipped']),
        summary: z.string().min(1).max(3000),
        output: z.string().max(400).optional().describe('Nhánh git hoặc thư mục / tệp kết quả chính'),
      },
      async (a) => {
        if (!assistantHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(assistantHooks.report(a, sessionId));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'brief_write',
      'Chỉ dùng trong session soạn bản tin sáng của trợ lý: ghi bản tin của hôm nay, tối đa 5 dòng và 600 ký tự (dài hơn bị từ chối). Ghi lại thì đè bản cũ.',
      { text: z.string().min(1).max(12000) },
      async ({ text }) => {
        if (!assistantHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(assistantHooks.brief(text, sessionId));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'assistant_digest',
      'Tư liệu cho bản tin sáng: nhật ký làm việc các ngày gần đây (việc đã xong, việc đang làm dở), việc cá nhân, gợi ý đã bỏ, ' +
        'các lượt trợ lý tự làm và đánh giá của người dùng. Chat chỉ kèm phần nhật ký chưa ghi.',
      { sinceHours: z.number().min(1).max(24 * 14).optional().describe('Kèm chat từ bao nhiêu giờ trước; mặc định chỉ phần nhật ký chưa ghi') },
      async ({ sinceHours }) => {
        if (!assistantHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(await assistantHooks.digest(sinceHours));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'worklog_digest',
      'Tư liệu nhật ký làm việc của một ngày: câu người dùng gõ cho Claude trên mọi máy trong ngày (gom theo session, kèm nhóm gợi ý ' +
        'Cá nhân / Công ty) cùng câu Claude trả lời, commit trong ngày, việc đang mở và việc dở từ trước để đóng, các dòng nhật ký đã có.',
      { date: z.string().describe('Ngày yyyy-mm-dd') },
      async ({ date }) => {
        if (!worklogHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(await worklogHooks.digest(date));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'worklog_write',
      'Ghi nhật ký làm việc một ngày (trang Nhật ký của ClaudeMon, lưới hoạt động cả năm). Mỗi item là một việc đã làm, một dòng tiếng Việt bắt đầu ' +
        'bằng động từ, nói kết quả. Mặc định thay mọi dòng trợ lý ghi trước đó của ngày (giữ dòng người dùng tự ghi); append: true để chỉ thêm dòng ' +
        '(khi người dùng nhờ ghi một việc họ vừa làm).',
      {
        date: z.string().describe('Ngày yyyy-mm-dd'),
        items: z
          .array(
            z.object({
              group: z.enum(['personal', 'work']).describe('personal = việc cá nhân, work = việc công ty'),
              text: z.string().min(1).max(300),
              project: z.string().max(60).optional().describe('Tên dự án ngắn'),
              doing: z.boolean().optional().describe('true: cuối ngày việc còn dở'),
              next: z.string().max(160).optional().describe('Khi doing: phần còn lại, một câu ngắn'),
            }),
          )
          .max(40),
        done: z
          .array(z.object({ id: z.string().describe('Mã việc, hoặc yyyy-mm-dd/<mã dòng> của dòng nhật ký đang làm'), why: z.string().min(1).max(200).describe('Bằng chứng đã xong, một câu') }))
          .max(40)
          .optional()
          .describe('Việc đang mở / gợi ý / dòng đang làm từ các ngày trước mà tư liệu ngày này cho thấy đã xong: đóng luôn'),
        append: z.boolean().optional(),
      },
      async ({ date, items, append, done }) => {
        if (!worklogHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(await worklogHooks.write(date, items, { session: sessionId, append, done }));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'send_user_file',
      'Gửi ảnh, video hoặc tệp trên máy này cho người dùng; ảnh và video hiện ngay trong khung chat, tệp HTML xem được ngay trong app, tệp khác thành link tải. ' +
        'Gửi nhiều tệp một lần thì truyền hết vào files, theo thứ tự muốn hiện.',
      {
        files: z.array(z.string()).min(1).describe('Đường dẫn tệp, tuyệt đối hoặc tương đối với thư mục làm việc'),
        caption: z.string().optional().describe('Chú thích ngắn hiện kèm'),
      },
      async ({ files }) => {
        const missing = files.filter((f) => {
          const p = isAbsolute(f) ? f : resolve(cwd, f);
          return !existsSync(p) || !statSync(p).isFile();
        });
        if (missing.length)
          return { content: [{ type: 'text', text: `Không thấy tệp: ${missing.join(', ')}` }], isError: missing.length === files.length };
        return { content: [{ type: 'text', text: `Đã gửi ${files.length} tệp cho người dùng.` }] };
      },
    ),
    tool(
      'checklist_get',
      'Đọc một lượt chạy checklist của ClaudeMon: tên, phiên bản, hướng dẫn và từng mục (id, nội dung, kết quả hiện có).',
      { run: z.string().describe('Mã lượt chạy checklist') },
      async ({ run }) => {
        if (!checklistHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(checklistHooks.get(run));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'checklist_report',
      'Ghi kết quả kiểm cho một hay nhiều mục của lượt chạy checklist. result: pass (đạt), fail (lỗi), skip (không tự kiểm được, ' +
        'cần người kiểm). note: bằng chứng ngắn (lệnh đã chạy, tệp:dòng, số liệu) hoặc lý do lỗi / bỏ qua.',
      {
        run: z.string().describe('Mã lượt chạy checklist'),
        results: z
          .array(z.object({ item: z.string().describe('id của mục'), result: z.enum(['pass', 'fail', 'skip']), note: z.string().optional() }))
          .min(1),
      },
      async ({ run, results }) => {
        if (!checklistHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(checklistHooks.report(run, results, sessionId));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'crashlytics_apps',
      'Liệt kê app Firebase của dự án đang mở (tự nhận từ google-services.json / GoogleService-Info.plist) và kiểm đã đăng nhập Google để đọc Crashlytics chưa.',
      {},
      async () => {
        try {
          return textResult(await listAppsText(cwd));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'crashlytics_issues',
      'Danh sách issue Crashlytics của dự án đang mở, xếp theo số sự kiện trong khoảng days ngày gần nhất: loại lỗi, tiêu đề, id, số sự kiện, ' +
        'số user dính, phiên bản đầu → cuối, tín hiệu, link Firebase console. Issue MỚI: signals = [fresh]; tái phát sau khi đóng: [regressed]; ' +
        'chỉ crash: errorTypes = [fatal]. Không truyền app thì đọc mọi app (Android + iOS).',
      {
        app: z.string().optional().describe('android, ios hoặc app id đầy đủ; bỏ trống = mọi app của dự án'),
        days: z.number().int().optional().describe('Số ngày gần nhất, 1–90, mặc định 7'),
        errorTypes: z.array(z.enum(['fatal', 'non_fatal', 'anr'])).optional(),
        signals: z.array(z.enum(['fresh', 'regressed', 'early', 'repetitive'])).optional().describe('fresh = issue mới xuất hiện, regressed = tái phát'),
        versions: z.array(z.string()).optional().describe('Lọc theo tên phiên bản hiển thị, vd "1.0.3 (16)"; lấy tên đúng từ crashlytics_versions'),
        limit: z.number().int().optional().describe('Số issue mỗi app, mặc định 15, tối đa 100'),
      },
      async (args) => {
        try {
          return textResult(await topIssuesText(cwd, args));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'crashlytics_issue',
      'Chi tiết một issue Crashlytics: trạng thái, phiên bản đầu/cuối, tín hiệu, và sự kiện mẫu mới nhất gồm exception / luồng crash với stack trace ' +
        '(► là frame bị quy lỗi), custom keys, log, breadcrumb; kèm ghi chú nếu có.',
      {
        issue: z.string().describe('id issue (lấy từ crashlytics_issues)'),
        app: z.string().optional().describe('android, ios hoặc app id; bỏ trống thì thử lần lượt các app của dự án'),
        events: z.number().int().optional().describe('Số sự kiện mẫu, 1–5, mặc định 1'),
        days: z.number().int().optional().describe('Tìm sự kiện mẫu trong bao nhiêu ngày gần nhất, mặc định 30'),
        maxFrames: z.number().int().optional().describe('Số frame tối đa mỗi stack, mặc định 40'),
      },
      async (args) => {
        try {
          return textResult(await issueText(cwd, args));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'crashlytics_versions',
      'Crash-free user / session và số sự kiện lỗi theo phiên bản app trong days ngày gần nhất — dùng để xem bản mới có ổn không.',
      {
        app: z.string().optional().describe('android, ios hoặc app id; bỏ trống = mọi app'),
        days: z.number().int().optional().describe('1–90, mặc định 7'),
        limit: z.number().int().optional().describe('Số phiên bản mỗi app, mặc định 10'),
      },
      async (args) => {
        try {
          return textResult(await topVersionsText(cwd, args));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'patch_list',
      'Liệt kê dự án của ClaudeMon (mã, tên, mã task) và các patch của từng dự án (mã patch, phiên bản, trạng thái, số mục). ' +
        'Dùng khi người dùng nói theo tên dự án / số phiên bản mà chưa đưa mã patch.',
      { project: z.string().optional().describe('Lọc theo dự án: mã, tên hoặc mã task (vd shop, APP)') },
      async ({ project }) => {
        if (!patchHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(patchHooks.list(project));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'patch_create',
      'Tạo patch note mới cho một phiên bản, trả về mã patch để ghi tiếp bằng patch_write. Phiên bản không được trùng trong một dự án. ' +
        'from: mã patch nguồn để chép mục sang (id mới, đánh số lại từ 1 theo thứ tự hiển thị); copy: todo = chỉ mục còn dang dở ' +
        '(mặc định, như nút tạo bản kế tiếp), all = chép trọn mọi mục kèm trạng thái, tiến độ, hidden, ghi chú, và lấy luôn trạng thái, ' +
        'ngày phát hành, ghi chú của bản nguồn nếu không truyền. retireFrom: true = xoá patch nguồn sau khi chép, cho phép bản mới mang ' +
        'cùng phiên bản với nguồn (dùng để chép lại một bản cho số mục chạy lại từ 1). Chỉ tạo khi người dùng yêu cầu.',
      {
        project: z.string().optional().describe('Mã, tên hoặc mã task của dự án; bỏ trống khi có from (lấy dự án của bản nguồn)'),
        version: z.string().describe('Số phiên bản, vd 1.1.0'),
        status: z.enum(['planning', 'testing', 'released']).optional(),
        releaseDate: z.string().optional().describe('yyyy-mm-dd'),
        notes: z.string().optional().describe('Ghi chú nội bộ của bản (Markdown)'),
        from: z.string().optional().describe('Mã patch nguồn để chép mục'),
        copy: z.enum(['todo', 'all']).optional(),
        retireFrom: z.boolean().optional(),
      },
      async (args) => {
        if (!patchHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(patchHooks.create(args));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'patch_get',
      'Đọc patch note một phiên bản của ClaudeMon: phiên bản, trạng thái, ghi chú và các mục theo 5 nhóm ' +
        '(id, số thứ tự, trạng thái, dòng, tiến độ từng vị trí GD / Client / Server / Visual / QA, có hiện cho người chơi không, ghi chú).',
      { patch: z.string().describe('Mã patch') },
      async ({ patch }) => {
        if (!patchHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(patchHooks.get(patch));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
    tool(
      'patch_write',
      'Thêm, sửa hoặc xoá mục của patch note. Mục không có id là mục mới (cần section và text). Có id thì chỉ đổi các trường truyền vào; ' +
        'remove: true để xoá. section: content (New Content), update (New Update), main_event (Main Event), other_events (Other Events), ' +
        'fixes (Bug fixed and Changes). Tiến độ tính theo 5 vị trí trong roles: gd, client (code client), server (code server), visual, qa; ' +
        'mỗi vị trí todo (chưa xong), done (xong) hoặc na (mục này không cần vị trí đó). Mục chỉ xong khi mọi vị trí done hoặc na, ' +
        'thiếu một vị trí là chưa xong. state: done = đánh dấu xong mọi vị trí còn cần, todo = đưa lại vào bản (mục đang xong hết thì bỏ ' +
        'các vị trí đã xong), dropped = bỏ khỏi bản này. hidden: true khi mục chỉ để team theo dõi, không đưa vào bản gửi người chơi. ' +
        'note: ghi chú nội bộ (nguồn commit, bằng chứng, việc còn thiếu), không xuất cho người chơi. group: nhóm con trong nhóm lớn ' +
        '(vd Clan, Chat, Skill; chuỗi rỗng để bỏ), bản gửi người chơi in thành tiêu đề cấp 3; mục cùng nhóm con luôn hiện liền nhau. ' +
        'reason: lý do mục chưa xong, ngắn, in trong ngoặc ở bản gửi UA khi bật ghi chú mục chưa xong (không có thì in vị trí còn thiếu). ' +
        'replace: true xoá hết mục cũ trước khi ghi. order: danh sách id theo thứ tự muốn hiện (áp sau các thay đổi trong items; ' +
        'mục không nêu đứng sau). renumber: true đánh số lại #1..n theo thứ tự hiển thị (chỉ khi người dùng muốn số chạy lại).',
      {
        patch: z.string().describe('Mã patch'),
        items: z
          .array(
            z.object({
              id: z.string().optional(),
              section: z.enum(['content', 'update', 'main_event', 'other_events', 'fixes']).optional(),
              group: z.string().optional().describe('Nhóm con, vd Clan; chuỗi rỗng để bỏ'),
              reason: z.string().optional().describe('Lý do chưa xong, ngắn (vd chờ bật Remote Config); chuỗi rỗng để bỏ'),
              text: z.string().optional().describe('Dòng gửi người chơi, tiếng Anh, bắt đầu bằng động từ'),
              note: z.string().optional(),
              state: z.enum(['todo', 'done', 'dropped']).optional(),
              roles: z
                .object({
                  gd: z.enum(['todo', 'done', 'na']).optional(),
                  client: z.enum(['todo', 'done', 'na']).optional(),
                  server: z.enum(['todo', 'done', 'na']).optional(),
                  visual: z.enum(['todo', 'done', 'na']).optional(),
                  qa: z.enum(['todo', 'done', 'na']).optional(),
                })
                .optional()
                .describe('Tiến độ từng vị trí, chỉ đổi vị trí truyền vào'),
              hidden: z.boolean().optional().describe('true: không hiện cho người chơi'),
              remove: z.boolean().optional(),
            }),
          )
          .optional(),
        replace: z.boolean().optional(),
        order: z.array(z.string()).optional().describe('id các mục theo thứ tự muốn hiện'),
        renumber: z.boolean().optional(),
      },
      async ({ patch, items, replace, order, renumber }) => {
        if (!patchHooks) return textResult('Agent ClaudeMon chưa sẵn sàng.', true);
        try {
          return textResult(patchHooks.write(patch, items ?? [], !!replace, { order, renumber }));
        } catch (e) {
          return textResult((e as Error).message, true);
        }
      },
    ),
  ];
}

function claudemonServer(cwd: string, sessionId: string) {
  return createSdkMcpServer({ name: 'claudemon', version: '1.0.0', instructions: CLAUDEMON_INSTRUCTIONS, tools: claudemonTools(cwd, sessionId) });
}

// Dùng đúng bản `claude` đã cài (và đăng nhập) trên máy; không có thì để SDK dùng bản đi kèm.
export const CLAUDE_PATH = Bun.which('claude') ?? undefined;

// Ảnh Claude đọc được trực tiếp; định dạng khác lưu ra đĩa rồi báo đường dẫn để Claude tự mở.
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// Hàng đợi tin nhắn người dùng cho chế độ streaming input của SDK.
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  push(content: UserContent) {
    const msg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
    };
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: msg, done: false });
    } else this.items.push(msg);
  }

  close() {
    this.closed = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

interface Pending {
  ask: PermissionAsk;
  suggestions?: PermissionUpdate[];
  resolve: (r: PermissionResult) => void;
}

export interface Decision {
  allow: boolean;
  always?: boolean;
  answers?: Record<string, string>;
  message?: string;
}

// Mức dùng context ước tính từ usage của một lượt trả lời (khi không hỏi được Claude Code).
export function contextFromUsage(usage: any, model?: string): ContextInfo | undefined {
  if (!usage) return undefined;
  const used =
    (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
  if (!used) return undefined;
  const max = guessContextWindow(model);
  return { used, max, percent: Math.min(100, Math.round((used / max) * 1000) / 10), estimated: true };
}

// Các dòng model hiện tại có cửa sổ 1M; model cũ hơn 200K. Chỉ dùng khi chưa hỏi được con số thật.
function guessContextWindow(model?: string) {
  return model && /(opus|sonnet|fable|mythos|haiku)-([5-9]|[1-9]\d|4-[6-9])(?!\d)/.test(model) ? 1_000_000 : 200_000;
}

// Đưa văn bản + tệp đính kèm thành nội dung một tin người dùng.
// shell: kết quả lệnh terminal người dùng vừa chạy (src/shell.ts), đặt trước lời nhắn.
export function buildContent(sessionId: string, text: string, attachments: Attachment[], shell: string[] = []): UserContent {
  if (!attachments.length && !shell.length) return text;
  const blocks: any[] = shell.map((t) => ({ type: 'text', text: t }));
  const saved: string[] = [];
  for (const a of attachments) {
    if (IMAGE_TYPES.has(a.type)) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: a.type, data: a.data } });
    } else {
      const dir = join(tmpdir(), 'claudemon-uploads', sessionId);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${Date.now()}-${basename(a.name).replace(/[^\p{L}\p{N}._-]+/gu, '_')}`);
      Bun.write(path, Buffer.from(a.data, 'base64'));
      saved.push(path);
    }
  }
  const note = saved.length ? `\n\n[Tệp đính kèm, đã lưu trên máy này: ${saved.join(', ')}]` : '';
  if (text || note) blocks.push({ type: 'text', text: (text + note).trim() });
  return blocks;
}

export function toMcpInfo(m: any): McpServerInfo {
  const c = m.config ?? {};
  const target = typeof c.url === 'string' ? c.url : typeof c.command === 'string' ? [c.command, ...(Array.isArray(c.args) ? c.args : [])].join(' ') : undefined;
  return {
    name: m.name,
    status: m.status,
    scope: m.source ?? m.scope,
    error: m.error || undefined,
    tools: Array.isArray(m.tools) ? m.tools.length : 0,
    target: target?.slice(0, 300),
    version: m.serverInfo?.version,
  };
}

export class LiveSession {
  state: LiveState = 'idle';
  live = true;
  model?: string;
  effort?: Effort;
  mode: UiPermissionMode;
  lastUsage?: any;
  // Lượt đang chạy bắt đầu lúc nào; hết lượt thì xoá.
  turnStartedAt?: number;
  // Session trợ lý tự chạy (không ai duyệt quyền).
  readonly unattended: boolean;
  // Claude Code có báo session_state_changed không (bật bằng CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).
  // Có thì đó là nguồn trạng thái duy nhất; không thì đoán theo số tin gửi và số result (kém chính xác).
  private stateEvents = false;
  // Chỉ dùng khi không có stateEvents: số tin đã gửi mà chưa có result.
  private queued = 0;
  private queue = new InputQueue();
  private q: Query;
  private pending = new Map<string, Pending>();
  private stderrTail: string[] = [];
  // Giữ tin đầu trong lúc tự chọn model (route.ts).
  readonly route = new RouteGate(this);

  constructor(
    readonly id: string,
    readonly cwd: string,
    // unattended: session trợ lý tự chạy lúc người dùng vắng; không hỏi quyền ai, việc nguy hiểm bị chặn (guard.ts).
    opts: { resume: boolean; mode: UiPermissionMode; model?: string; effort?: Effort; unattended?: boolean },
    private emit: Emit,
    private onEnd: (s: LiveSession) => void,
  ) {
    this.model = opts.model;
    this.effort = opts.effort;
    this.mode = opts.mode;
    this.unattended = !!opts.unattended;
    this.q = query({
      prompt: this.queue,
      options: {
        cwd,
        ...(opts.resume ? { resume: id } : { sessionId: id }),
        permissionMode: opts.mode,
        // Cho phép chọn Bypass permissions (lúc mở hoặc đổi giữa chừng); chỉ chủ tài khoản điều khiển được agent.
        allowDangerouslySkipPermissions: true,
        model: opts.model,
        effort: opts.effort,
        includePartialMessages: true,
        canUseTool: this.canUseTool,
        mcpServers: { claudemon: claudemonServer(cwd, id) },
        // Tool của ClaudeMon chỉ gửi tệp, ghi checklist/patch hay đọc Crashlytics, không đụng máy: khỏi hỏi quyền.
        allowedTools: [SEND_FILE_TOOL, ...CHECKLIST_TOOLS, ...PATCH_TOOLS, ...CRASHLYTICS_TOOLS, ...HABIT_TOOLS, ...ASSISTANT_TOOLS, ...WORKLOG_TOOLS],
        // Session tự chạy: chặn việc nguy hiểm ngay cả khi settings của người dùng cho phép sẵn (luật allow bỏ qua canUseTool).
        ...(opts.unattended
          ? {
              hooks: {
                PreToolUse: [
                  {
                    hooks: [
                      async (input: any) => {
                        const why = unattendedBlock(input.tool_name, input.tool_input);
                        return why
                          ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: unattendedDenyMessage(why) } }
                          : {};
                      },
                    ],
                    onFailure: 'block' as const,
                  },
                ],
              },
            }
          : {}),
        pathToClaudeCodeExecutable: CLAUDE_PATH,
        // Không bật thì Claude Code không báo session_state_changed. Thiếu nó, trạng thái chỉ đoán được qua result,
        // mà vài tin gửi lúc đang chạy bị gộp thành một lượt (một result) và lệnh chạy nền xong tự mở lượt mới
        // (không có tin gửi): giao diện báo đang chạy khi đã xong, hoặc báo đang mở khi đang chạy.
        env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
        stderr: (d) => {
          this.stderrTail.push(d);
          if (this.stderrTail.length > 20) this.stderrTail.shift();
        },
      },
    });
    void this.pump();
  }

  get pendingAsks(): PermissionAsk[] {
    return [...this.pending.values()].map((p) => p.ask);
  }

  meta(): SessionMeta {
    return { model: this.model, effort: this.effort, mode: this.mode, context: contextFromUsage(this.lastUsage, this.model), route: this.route.info };
  }

  // clientId: id tin do trình duyệt gửi đặt sẵn, để chính trình duyệt đó bỏ qua bản phát lại.
  send(text: string, clientId?: string, attachments: Attachment[] = [], shell: string[] = []) {
    const at = Date.now();
    this.queued++;
    if (!this.turnStartedAt) this.turnStartedAt = at;
    this.setState('running', true);
    const content = buildContent(this.id, text, attachments, shell);
    this.route.push(() => this.queue.push(content));
    // Phát lại cho mọi thiết bị đang xem session này, không chỉ thiết bị vừa gửi.
    this.emit({
      type: 'message',
      sessionId: this.id,
      message: { id: clientId || crypto.randomUUID(), role: 'user', blocks: toBlocks(content, this.cwd), at },
    });
  }

  async interrupt() {
    // Tin chưa tới Claude Code: chỉ cần bỏ đi.
    if (this.route.drop()) {
      this.queued = 0;
      this.turnStartedAt = undefined;
      this.emit({ type: 'result', sessionId: this.id, ok: false, error: 'error_during_execution' });
      this.setState('idle', true);
      return this.emitMeta();
    }
    await this.q.interrupt();
  }

  async setMode(mode: UiPermissionMode) {
    await this.q.setPermissionMode(mode);
    this.mode = mode;
    this.emitMeta();
  }

  async setModel(model: string) {
    await this.q.setModel(model);
    this.model = model;
    this.emitMeta();
  }

  async setEffort(effort: Effort) {
    await this.q.applyFlagSettings({ effortLevel: effort });
    this.effort = effort;
    this.emitMeta();
  }

  async commands(): Promise<SlashCommandInfo[]> {
    const list = await this.q.supportedCommands();
    return list.map(toCommandInfo);
  }

  // Bảng chi tiết như lệnh /context của Claude Code.
  async contextUsage(): Promise<ContextInfo | undefined> {
    try {
      const r = await this.q.getContextUsage({ detail: 'full' });
      return {
        used: r.totalTokens,
        max: r.maxTokens,
        percent: Math.round(r.percentage * 10) / 10,
        estimated: false,
        categories: r.categories.map((c) => ({ name: c.name, tokens: c.tokens, kind: c.kind })),
      };
    } catch {
      return contextFromUsage(this.lastUsage, this.model);
    }
  }

  // MCP server của session, như lệnh /mcp của Claude Code.
  async mcpStatus(): Promise<McpServerInfo[]> {
    return (await this.q.mcpServerStatus()).map(toMcpInfo);
  }

  async mcpReconnect(name: string) {
    await this.q.reconnectMcpServer(name);
  }

  // Claude Code nhớ lựa chọn này theo dự án: session sau ở cùng thư mục cũng tắt / bật theo.
  async mcpToggle(name: string, enabled: boolean) {
    await this.q.toggleMcpServer(name, enabled);
  }

  close() {
    for (const p of this.pending.values()) p.resolve({ behavior: 'deny', message: 'Session đã đóng' });
    this.pending.clear();
    this.route.drop();
    this.queue.close();
    this.q.close();
  }

  answer(requestId: string, d: Decision): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    if (d.allow) {
      p.resolve({
        behavior: 'allow',
        updatedInput: d.answers ? { ...p.ask.input, answers: d.answers } : p.ask.input,
        updatedPermissions: d.always ? p.suggestions : undefined,
      });
    } else {
      p.resolve({ behavior: 'deny', message: d.message || 'Người dùng từ chối qua ClaudeMon' });
    }
    this.emit({ type: 'permission_done', sessionId: this.id, requestId });
    if (!this.pending.size && this.state === 'requires_action') this.setState('running');
    return true;
  }

  private canUseTool: CanUseTool = (toolName, input, opts) => {
    if (this.unattended) return Promise.resolve(this.decideUnattended(toolName, input));
    return this.askUser(toolName, input, opts);
  };

  // Không ai trả lời: câu hỏi thì bảo Claude tự quyết, còn lại cho phép trừ việc guard.ts chặn.
  private decideUnattended(toolName: string, input: Record<string, unknown>): PermissionResult {
    if (toolName === 'AskUserQuestion')
      return { behavior: 'deny', message: 'Người dùng đang vắng, không trả lời được. Tự chọn hướng an toàn nhất, ghi câu hỏi vào báo cáo cuối lượt.' };
    const why = unattendedBlock(toolName, input);
    return why ? { behavior: 'deny', message: unattendedDenyMessage(why) } : { behavior: 'allow', updatedInput: input };
  }

  private askUser: CanUseTool = (toolName, input, opts) =>
    new Promise<PermissionResult>((resolve) => {
      const requestId = crypto.randomUUID();
      const ask: PermissionAsk = {
        requestId,
        sessionId: this.id,
        toolName,
        input,
        title: opts.title,
        description: opts.description ?? opts.decisionReason,
        canAlwaysAllow: !!opts.suggestions?.length && !opts.suppressAlwaysAllowRule,
      };
      this.pending.set(requestId, { ask, suggestions: opts.suggestions, resolve });
      opts.signal.addEventListener('abort', () => {
        if (this.pending.delete(requestId)) {
          resolve({ behavior: 'deny', message: 'Đã huỷ' });
          this.emit({ type: 'permission_done', sessionId: this.id, requestId });
        }
      });
      this.setState('requires_action');
      this.emit({ type: 'permission', ask });
    });

  private setState(state: LiveState, force = false) {
    if (this.state === state && !force) return;
    this.state = state;
    this.emit({ type: 'state', sessionId: this.id, state, live: this.live, turnStartedAt: this.turnStartedAt });
  }

  emitMeta(meta: SessionMeta = this.meta()) {
    this.emit({ type: 'meta', sessionId: this.id, meta });
  }

  private async pump() {
    try {
      for await (const m of this.q) {
        switch (m.type) {
          case 'stream_event': {
            const ev: any = m.event;
            if (m.parent_tool_use_id === null && ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta')
              this.emit({ type: 'delta', sessionId: this.id, text: ev.delta.text });
            break;
          }
          case 'assistant': {
            if (m.parent_tool_use_id !== null) break;
            const msg = toChatMessage(m.uuid, m.message, this.cwd, Date.now());
            if (msg) this.emit({ type: 'message', sessionId: this.id, message: msg });
            const am: any = m.message;
            if (am?.model && am.model !== this.model) {
              this.model = am.model;
              this.emitMeta();
            }
            if (am?.usage) this.lastUsage = am.usage;
            break;
          }
          case 'user': {
            // Tin của chính người dùng đã được hiện lúc gửi; ở đây chỉ lấy kết quả chạy tool.
            if (m.parent_tool_use_id !== null) break;
            const blocks = toBlocks((m.message as any).content, this.cwd).filter((b) => b.type === 'tool_result');
            if (blocks.length)
              this.emit({
                type: 'message',
                sessionId: this.id,
                message: { id: (m as any).uuid ?? crypto.randomUUID(), role: 'user', blocks, at: Date.now() },
              });
            break;
          }
          case 'system':
            if (m.subtype === 'session_state_changed') {
              this.stateEvents = true;
              // Claude Code báo rảnh vì chưa nhận tin đầu (còn đang chọn model): với người dùng thì vẫn đang chạy.
              if (this.route.holding) break;
              // 'idle' đến sau result cuối cùng: rảnh hẳn, không còn tin nào chờ (kể cả khi bị ngắt giữa chừng).
              if (m.state === 'idle') {
                this.queued = 0;
                this.turnStartedAt = undefined;
              } else if (!this.turnStartedAt) {
                // Lượt Claude Code tự mở, không qua send (vd lệnh chạy nền vừa xong).
                this.turnStartedAt = Date.now();
              }
              // Gửi kèm turnStartedAt mới khi chuyển sang chạy.
              this.setState(m.state, m.state === 'running');
            }
            if (m.subtype === 'init') {
              if ((m as any).model) this.model = (m as any).model;
              if ((m as any).permissionMode) this.mode = (m as any).permissionMode;
              this.emitMeta();
            }
            break;
          case 'result': {
            const now = Date.now();
            const durationMs = m.duration_ms || (this.turnStartedAt ? now - this.turnStartedAt : undefined);
            if (!this.stateEvents) {
              // Đoán: tin gửi thêm lúc đang chạy thành lượt kế tiếp, bắt đầu ngay sau lượt này.
              this.queued = Math.max(0, this.queued - 1);
              this.turnStartedAt = this.queued ? now : undefined;
            }
            this.emit({
              type: 'result',
              sessionId: this.id,
              ok: m.subtype === 'success' && !m.is_error,
              error: m.subtype === 'success' ? undefined : m.subtype,
              costUsd: m.total_cost_usd,
              durationMs,
            });
            // Có stateEvents thì chờ session_state_changed: sau result Claude Code còn có thể chạy tiếp.
            if (!this.stateEvents && !this.pending.size) this.setState(this.queued ? 'running' : 'idle', true);
            // Hết lượt: hỏi Claude Code số liệu context thật (nhẹ) để vòng tròn đúng.
            void this.q
              .getContextUsage({ detail: 'summary' })
              .then((r) => this.emitMeta({ ...this.meta(), context: { used: r.totalTokens, max: r.maxTokens, percent: Math.round(r.percentage * 10) / 10, estimated: false } }))
              .catch(() => this.emitMeta());
            break;
          }
        }
      }
    } catch (err) {
      const tail = this.stderrTail.join('').trim().split('\n').slice(-5).join('\n');
      this.emit({ type: 'error', sessionId: this.id, error: `${(err as Error).message}${tail ? '\n' + tail : ''}` });
    } finally {
      this.live = false;
      this.state = 'idle';
      this.turnStartedAt = undefined;
      this.emit({ type: 'state', sessionId: this.id, state: 'idle', live: false });
      this.onEnd(this);
    }
  }
}
