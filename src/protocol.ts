// Kiểu dữ liệu chung giữa claudemon-agent và giao diện web.

// Ảnh nằm trong tin (base64): agent giữ ở bộ nhớ, giao diện tải qua url (tương đối với agent).
export interface MediaRef {
  url: string;
  mediaType: string;
}

// Tệp Claude gửi cho người dùng bằng tool SendUserFile; agent phục vụ từ ổ đĩa.
export interface FileRef {
  name: string;
  path: string;
  url: string;
  // html: báo cáo HTML, giao diện cho xem ngay trong app hoặc mở bằng trình duyệt.
  kind: 'image' | 'video' | 'html' | 'csv' | 'other';
  exists: boolean;
}

export type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'image'; image: MediaRef }
  | { type: 'files'; toolUseId: string; caption?: string; files: FileRef[] }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; text: string; isError: boolean; images?: MediaRef[] }
  // Lệnh terminal người dùng tự chạy ("!lệnh", như chế độ bash của Claude Code), đã gửi kèm tin cho Claude.
  | { type: 'shell'; command: string; output?: string };

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  blocks: Block[];
  // Lúc gửi / nhận (epoch ms); tin cũ không đọc được giờ thì để trống.
  at?: number;
}

export type LiveState = 'idle' | 'running' | 'requires_action';

// claude: Claude Code (Agent SDK) · codex: ChatGPT qua Codex (src/codex.ts).
export type Provider = 'claude' | 'codex';

export interface SessionSummary {
  id: string;
  // Trống = claude (agent bản cũ không gửi trường này).
  provider?: Provider;
  title: string;
  cwd: string;
  gitBranch?: string;
  lastModified: number;
  createdAt?: number;
  // Có tiến trình do agent này giữ (đang chạy hoặc đang chờ tin tiếp theo).
  live: boolean;
  state: LiveState;
  // Tệp lịch sử vừa được nơi khác (Claude desktop, CLI) ghi vào gần đây.
  elsewhere: boolean;
  // Lượt đang chạy bắt đầu lúc nào (epoch ms), để đếm thời gian chạy.
  turnStartedAt?: number;
}

export interface PermissionAsk {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  description?: string;
  canAlwaysAllow: boolean;
}

export interface MachineInfo {
  name: string;
  computer: string;
  host?: string;
  // Địa chỉ HTTPS để máy khác / điện thoại vào: `url` trong machines.json, hoặc https://<host>.<tailnet>.ts.net khi dùng
  // Tailscale. Không có thì máy chỉ dùng được tại chỗ.
  url?: string;
}

// Cách sắp xếp session do người dùng đặt, đồng bộ giữa các máy qua nhánh git `claudemon-library`.
export interface LibraryFolder {
  name: string;
  order: number;
  deleted?: boolean;
  updatedAt: number;
}

export interface LibraryEntry {
  folder?: string | null;
  tags?: string[];
  pinned?: boolean;
  // Tên tự đặt; để trống thì dùng tiêu đề của Claude Code.
  title?: string;
  updatedAt: number;
}

// Thư mục làm việc người dùng tự thêm cho một máy, để chọn nhanh khi mở session mới.
export interface LibraryPath {
  machine: string;
  path: string;
  // Ghim lên đầu ô chọn thư mục (thư mục lẻ, không phải gốc của dự án tự tạo).
  pinned?: boolean;
  deleted?: boolean;
  updatedAt: number;
}

// Dự án (nhóm theo tên thư mục làm việc, gộp giữa các máy): tên hiển thị tự đặt.
// Khoá: tên thư mục viết thường, hoặc "scratch" cho phiên không thư mục.
export interface LibraryProject {
  name?: string;
  updatedAt: number;
}

// Dự án tự tạo: một tên, một mã (đầu mã task, vd APP) và các thư mục gốc trên từng máy. Session có thư mục
// làm việc nằm trong (hoặc đúng bằng) một thư mục gốc thì thuộc dự án đó, dù thư mục mỗi máy tên khác nhau.
export interface ProjectRoot {
  machine: string;
  path: string;
}

export interface LibraryProjectDef {
  name: string;
  code: string;
  roots: ProjectRoot[];
  // Ghim lên đầu ô chọn thư mục của session mới, trên mọi máy có thư mục gốc.
  pinned?: boolean;
  order: number;
  deleted?: boolean;
  updatedAt: number;
}

// pending: tạm gác / đang chờ việc khác, vẫn tính là chưa xong.
export const TASK_STATUSES = ['todo', 'doing', 'pending', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

// Ảnh của task: blob trong nhánh claudemon-library (thư mục images/), gọi bằng mã SHA-1 của blob.
export interface TaskImage {
  sha: string;
  type: string;
  name?: string;
}

// Task của một dự án. Mã hiển thị: <mã dự án>-<num>, vd APP-12.
export interface LibraryTask {
  project: string;
  num: number;
  title: string;
  body: string;
  images: TaskImage[];
  status: TaskStatus;
  // Task cũ chưa có thì coi là 'medium'.
  priority?: TaskPriority;
  // Phiên bản dự kiến ra (chữ tự do, vd 1.4.0). Rỗng = chưa định.
  version?: string;
  createdAt: number;
  deleted?: boolean;
  updatedAt: number;
}

// Checklist mẫu của một dự án, vd "Verify trước khi release". Mỗi mục có id riêng; mục heading chỉ là tiêu đề nhóm, không kiểm.
export interface ChecklistItem {
  id: string;
  text: string;
  heading?: boolean;
}

export interface LibraryChecklist {
  project: string;
  name: string;
  // Hướng dẫn thêm cho Claude khi verify (lệnh build, chỗ cần xem...).
  notes: string;
  items: ChecklistItem[];
  createdAt: number;
  deleted?: boolean;
  updatedAt: number;
}

// Một lượt chạy checklist (vd cho phiên bản 1.4.0): chụp lại tên, hướng dẫn và các mục của mẫu lúc tạo,
// nên sửa mẫu về sau không làm đổi lượt cũ.
export interface LibraryChecklistRun {
  project: string;
  checklist: string;
  name: string;
  notes: string;
  items: ChecklistItem[];
  version?: string;
  createdAt: number;
  deleted?: boolean;
  updatedAt: number;
}

// pass: đạt, fail: lỗi, skip: không tự kiểm được / bỏ qua, todo: chưa kiểm (đặt lại).
export const CHECK_RESULTS = ['pass', 'fail', 'skip', 'todo'] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];

// Kết quả của một mục trong một lượt chạy. Khoá: "<id lượt chạy>:<id mục>". Tách riêng từng mục để Claude (máy chạy
// session) và người dùng (máy khác) cùng đánh dấu các mục khác nhau mà khi gộp không đè nhau.
export interface LibraryCheckResult {
  run: string;
  item: string;
  result: CheckResult;
  note?: string;
  by: 'claude' | 'user';
  // "<tên máy>:<sessionId>" của session đã báo kết quả (khi by = claude).
  session?: string;
  updatedAt: number;
}

// Patch note của một phiên bản: các mục chia theo 5 nhóm, mỗi mục là một dòng gửi người chơi (tiếng Anh) kèm trạng thái
// của checklist: todo (chưa xong / chưa xác nhận), done (đã làm và kiểm), dropped (bỏ khỏi bản này, không xuất ra).
export const PATCH_SECTIONS = ['content', 'update', 'main_event', 'other_events', 'fixes'] as const;
export type PatchSection = (typeof PATCH_SECTIONS)[number];
export const PATCH_SECTION_LABEL: Record<PatchSection, string> = {
  content: 'New Content',
  update: 'New Update',
  main_event: 'Main Event',
  other_events: 'Other Events',
  fixes: 'Bug fixed and Changes',
};

export const PATCH_STATUSES = ['planning', 'testing', 'released'] as const;
export type PatchStatus = (typeof PATCH_STATUSES)[number];

// state lưu sẵn để đọc nhanh nhưng luôn suy từ roles (patch.ts settleItem): done khi mọi vị trí đã xong hoặc không cần,
// thiếu một vị trí là todo. dropped đặt tay, giữ nguyên tiến độ các vị trí.
export const PATCH_ITEM_STATES = ['todo', 'done', 'dropped'] as const;
export type PatchItemState = (typeof PATCH_ITEM_STATES)[number];

// Tiến độ mỗi mục theo từng vị trí trong team.
export const PATCH_ROLES = ['gd', 'client', 'server', 'visual', 'qa'] as const;
export type PatchRole = (typeof PATCH_ROLES)[number];
export const PATCH_ROLE_LABEL: Record<PatchRole, string> = { gd: 'GD', client: 'Client', server: 'Server', visual: 'Visual', qa: 'QA' };
// Không có trong roles = chưa xong. na = mục này không cần vị trí đó.
export const PATCH_ROLE_STATES = ['todo', 'done', 'na'] as const;
export type PatchRoleState = (typeof PATCH_ROLE_STATES)[number];

export interface PatchItem {
  id: string;
  // Số thứ tự trong patch, cố định từ lúc tạo (không đổi khi xếp lại hay xoá mục khác).
  num?: number;
  section: PatchSection;
  // Nhóm con trong nhóm lớn (vd Clan, Chat, Skill): bản gửi người chơi in thành tiêu đề cấp 3.
  group?: string;
  text: string;
  // Ghi chú nội bộ (nguồn commit, việc còn thiếu…), không xuất ra bản gửi người chơi.
  note?: string;
  state: PatchItemState;
  roles?: Partial<Record<PatchRole, 'done' | 'na'>>;
  // true: chỉ team theo dõi, không có trong bản gửi người chơi.
  hidden?: boolean;
  // Lý do mục chưa xong (vd chờ bật Remote Config): in trong ngoặc khi bật ghi chú mục chưa xong ở bản người chơi.
  reason?: string;
  // id task của dự án gắn với mục này.
  task?: string;
}

export interface LibraryPatch {
  project: string;
  version: string;
  status: PatchStatus;
  // yyyy-mm-dd
  releaseDate?: string;
  // Ghi chú nội bộ của bản (Markdown): phạm vi, mốc, lưu ý phát hành.
  notes: string;
  items: PatchItem[];
  createdAt: number;
  deleted?: boolean;
  updatedAt: number;
}

export interface Library {
  documents?: Record<string, { id: string; title: string; tags: string; sha: string; updatedAt: number; deleted?: boolean }>;
  version: 1;
  folders: Record<string, LibraryFolder>;
  // Khoá: "<tên máy>:<sessionId>"
  sessions: Record<string, LibraryEntry>;
  // Khoá: "<tên máy>:<đường dẫn viết thường>"
  paths: Record<string, LibraryPath>;
  projects: Record<string, LibraryProject>;
  // Khoá: id ngẫu nhiên
  projectDefs: Record<string, LibraryProjectDef>;
  tasks: Record<string, LibraryTask>;
  checklists: Record<string, LibraryChecklist>;
  checklistRuns: Record<string, LibraryChecklistRun>;
  checkResults: Record<string, LibraryCheckResult>;
  patches: Record<string, LibraryPatch>;
  // Thói quen (habits): việc làm tay ghi nhanh và đánh dấu cho từng nhóm lặp lại. Khoá: id ngẫu nhiên.
  habitLog: Record<string, LibraryHabitLog>;
  habitMarks: Record<string, LibraryHabitMark>;
  // Nút nhanh trên thanh prompt (web/quick.ts). Khoá: id ngẫu nhiên.
  quickActions: Record<string, LibraryQuickAction>;
  // Trợ lý (src/assistant.ts): việc cá nhân, bản tin sáng (khoá yyyy-mm-dd), lượt tự làm.
  todos: Record<string, LibraryTodo>;
  briefs: Record<string, LibraryBrief>;
  runs: Record<string, LibraryRun>;
  // Nhật ký làm việc (src/worklog.ts, web/worklog.ts): việc đã làm mỗi ngày (khoá yyyy-mm-dd) và nhóm của từng
  // dự án / thư mục (khoá "p:<id dự án>" hoặc "d:<tên thư mục viết thường>").
  worklog: Record<string, LibraryWorklog>;
  worklogGroups: Record<string, LibraryWorklogGroup>;
}

// Nút nhanh: bấm thì điền sẵn text vào ô nhập (send = false, để viết tiếp) hoặc gửi luôn (send = true).
// project: id dự án tự tạo (projectDefs); trống = hiện ở mọi session.
export interface LibraryQuickAction {
  // Tên ngắn trên nút.
  label: string;
  text: string;
  // Tác dụng của nút, hiện khi rê chuột (tuỳ chọn).
  desc?: string;
  send: boolean;
  project?: string;
  order: number;
  deleted?: boolean;
  updatedAt: number;
}

// ---------- Thói quen: câu hay hỏi lại, việc hay làm tay (src/habits.ts, src/habits-analyze.ts) ----------

// Một sự kiện rút từ lịch sử Claude Code trên một máy. Tên trường ngắn vì có hàng chục nghìn dòng.
// k: p = câu người dùng gõ, s = lệnh / hoặc skill (o: user | claude), c = lệnh Bash Claude chạy, m = tool MCP Claude gọi,
// a = lần duyệt quyền bằng tay (o: accept | reject), i = người dùng ngắt lượt đang chạy.
export interface HabitEvent {
  k: 'p' | 's' | 'c' | 'm' | 'a' | 'i';
  t: number;
  // sessionId (có thể rỗng với lịch sử CLI cũ) và thư mục làm việc.
  s: string;
  c: string;
  x: string;
  // Khoá chống trùng (uuid tin nhắn, id tool_use...).
  u: string;
  // Nguồn: sdk | cli | desktop (k = p); user | claude (k = s); accept | reject (k = a).
  o?: string;
  // 1 = câu mở đầu session.
  f?: 1;
  // Tham số của lệnh /.
  a?: string;
}

export interface HabitEventsResponse {
  machine: string;
  scannedAt: number;
  events: HabitEvent[];
}

// Việc làm tay ngoài Claude, người dùng ghi nhanh (vd "build APK gửi QA"), để biết việc nào đáng tự động hoá.
export interface LibraryHabitLog {
  text: string;
  // Số phút đã mất (tuỳ chọn).
  minutes?: number;
  machine: string;
  at: number;
  deleted?: boolean;
  updatedAt: number;
}

// watch: đang theo dõi / định tự động hoá; automated: đã tự động hoá (note: bằng gì, vd skill /review); ignored: bỏ qua
// (không đáng hoặc do máy sinh). Nhóm khớp mẫu khi một câu trong nhóm giống pattern đủ nhiều (habits-analyze.ts).
export const HABIT_MARK_STATUSES = ['watch', 'automated', 'ignored'] as const;
export type HabitMarkStatus = (typeof HABIT_MARK_STATUSES)[number];

export interface LibraryHabitMark {
  // Loại nhóm: prompt (câu hỏi), phrase (cụm từ), command (lệnh Bash), manual (việc tay).
  kind: 'prompt' | 'phrase' | 'command' | 'manual';
  pattern: string;
  label?: string;
  status: HabitMarkStatus;
  note?: string;
  // Lúc đánh dấu: so tần suất trước / sau mốc này để xem tự động hoá có hiệu quả không.
  at: number;
  by?: 'user' | 'claude';
  deleted?: boolean;
  updatedAt: number;
}

// ---------- Trợ lý: việc cá nhân, bản tin sáng, tự làm lúc vắng (src/assistant.ts, web/assistant.ts) ----------

// suggested: Claude gợi ý từ lịch sử chat, chờ người dùng nhận · open: cần làm · done: xong · dropped: bỏ.
export const TODO_STATUSES = ['suggested', 'open', 'done', 'dropped'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];
// auto: Claude tự quyết có làm lúc vắng không (mặc định) · yes: nên tự làm khi rảnh · no: chỉ nhắc, không tự làm.
export const TODO_AUTO = ['auto', 'yes', 'no'] as const;
export type TodoAuto = (typeof TODO_AUTO)[number];

// Câu Claude hỏi thêm khi soạn lại một việc người dùng tự gõ (src/refine.ts).
export interface TodoQuestion {
  q: string;
  options: string[];
}
export interface LibraryTodo {
  text: string;
  // Ghi chú, yêu cầu chi tiết (Markdown).
  notes?: string;
  status: TodoStatus;
  priority?: TaskPriority;
  // Hạn yyyy-mm-dd.
  due?: string;
  // Giờ nhắc (epoch ms); reminded = lúc đã đẩy thông báo nhắc.
  remindAt?: number;
  reminded?: number;
  auto: TodoAuto;
  // Chỗ làm: dự án tự tạo (projectDefs) hoặc một thư mục cụ thể trên một máy. Trống = session tự do.
  project?: string;
  machine?: string;
  cwd?: string;
  source: 'user' | 'claude';
  // Nguyên văn người dùng gõ, và tình trạng Claude soạn lại: đang soạn, chờ trả lời, lỗi. Không có refine = đã xong / không soạn.
  raw?: string;
  refine?: { state: 'running' | 'ask' | 'failed'; at: number; questions?: TodoQuestion[]; error?: string };
  // Vì sao Claude gợi ý (nguồn trong lịch sử chat).
  why?: string;
  // Dòng nhật ký "đang làm" mà gợi ý này rút ra: xong bên nào thì bên kia xong theo.
  log?: { date: string; item: string };
  // Việc do hệ thống đóng: lí do (bằng chứng trong nhật ký, hoặc gợi ý quá hạn) và ngày nhật ký đã ghi việc này.
  doneWhy?: string;
  doneLog?: string;
  // Lúc người dùng mở lại việc đã đóng: nhật ký các ngày trước đó không được đóng nó lần nữa.
  reopenedAt?: number;
  // Thứ tự Claude xếp trong bản tin sáng (1 = làm trước).
  rank?: number;
  // Session người dùng mở để xử lí việc này (nút "Xử lí" trên trang Trợ lý), mới nhất cuối.
  sessions?: { machine: string; session: string; at: number }[];
  createdAt: number;
  doneAt?: number;
  deleted?: boolean;
  updatedAt: number;
}

// Bản tin sáng. Khoá: ngày yyyy-mm-dd.
export interface LibraryBrief {
  date: string;
  machine: string;
  // sessionId đã soạn bản tin (trên máy machine).
  session?: string;
  text: string;
  createdAt: number;
  deleted?: boolean;
  updatedAt: number;
}

// Một lượt trợ lý tự làm một việc lúc người dùng vắng.
// running: đang làm · done: xong · partial: làm được một phần · blocked: cần người dùng · skipped: không nên tự làm · failed: lỗi / không báo cáo.
export const RUN_STATUSES = ['running', 'done', 'partial', 'blocked', 'skipped', 'failed'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
// approved: duyệt (việc xong) · redo: làm lại theo góp ý · rejected: bỏ kết quả.
export const RUN_REVIEWS = ['approved', 'redo', 'rejected'] as const;
export type RunReview = (typeof RUN_REVIEWS)[number];

export interface LibraryRun {
  todo: string;
  machine: string;
  session: string;
  cwd: string;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  // Báo cáo ngắn (Markdown) để duyệt trên điện thoại.
  summary?: string;
  // Nhánh git / thư mục kết quả, nếu có.
  output?: string;
  review?: RunReview;
  // 1–5 sao.
  rating?: number;
  feedback?: string;
  reviewedAt?: number;
  // Lượt làm lại: trỏ lượt trước (cùng session, chạy tiếp).
  prev?: string;
  deleted?: boolean;
  updatedAt: number;
}

// Trạng thái trợ lý của một agent (GET /api/assistant/status).
// ---------- Nhật ký làm việc: lưới hoạt động cả năm như GitHub, mỗi ngày một bản tóm tắt việc đã làm ----------

// personal: việc cá nhân · work: việc công ty.
export const WORK_GROUPS = ['personal', 'work'] as const;
export type WorkGroup = (typeof WORK_GROUPS)[number];

export interface WorklogItem {
  id: string;
  group: WorkGroup;
  // Một dòng, bắt đầu bằng động từ (Markdown ngắn).
  text: string;
  // Dự án / thư mục liên quan (tên hiển thị), nếu có.
  project?: string;
  // claude: trợ lý tóm tắt từ lịch sử chat · user: người dùng tự ghi (tóm tắt lại không xoá dòng này).
  by: 'claude' | 'user';
  // Người dùng gắn sao: việc nổi bật trong ngày, xếp lên đầu nhóm; tóm tắt lại không xoá dòng có sao.
  star?: boolean;
  // Việc còn dở cuối ngày và phần còn lại. Bản tin sáng chỉ lấy việc dở từ đây.
  doing?: boolean;
  next?: string;
}

// GET /api/worklog/outcomes: câu Claude trả lời cuối mỗi lượt (khoá: uuid câu gõ) và commit của người dùng trên một máy.
export interface Outcomes {
  replies: Record<string, string>;
  commits: { repo: string; t: number; x: string }[];
}

// Số liệu một ngày theo nhóm: câu gõ cho Claude, session, phút hoạt động (ô 15 phút có ít nhất một câu).
export interface WorkDayStats {
  prompts: number;
  sessions: number;
  minutes: number;
}

export interface LibraryWorklog {
  date: string;
  items: WorklogItem[];
  // Số liệu chụp lúc tóm tắt: lịch sử thói quen chỉ giữ 400 ngày và máy có thể mất kết nối, nên lưới đọc số này khi thiếu.
  stats?: Partial<Record<WorkGroup, WorkDayStats>>;
  // Lần trợ lý tóm tắt gần nhất (máy, session).
  summarizedAt?: number;
  machine?: string;
  session?: string;
  deleted?: boolean;
  updatedAt: number;
}

export interface LibraryWorklogGroup {
  group: WorkGroup;
  deleted?: boolean;
  updatedAt: number;
}

// /api/worklog/stats: số liệu mỗi ngày của riêng một máy, đã chia nhóm (máy tự phân loại thư mục của nó).
export interface WorklogStatsResponse {
  machine: string;
  days: Record<string, Partial<Record<WorkGroup, WorkDayStats>>>;
  // Các dự án / thư mục máy này đã thấy, nhóm đang áp và lý do (để trang Nhật ký cho đổi nhóm).
  scopes: { key: string; name: string; group: WorkGroup; why: 'set' | 'git' | 'default'; prompts: number }[];
  // Lượt tóm tắt đang chạy trên máy này, lỗi / lý do chờ gần nhất.
  job?: { session: string; dates: string[] };
  lastError?: string;
}

export interface AssistantStatus {
  machine: string;
  enabled: boolean;
  // Máy này đang là máy trợ lý (máy đầu tiên còn sống trong danh sách).
  leader: boolean;
  leaderMachine?: string;
  briefAt: string;
  // Giờ trống học từ lịch sử (0–23), ngày thường và cuối tuần.
  idleHours: { weekday: number[]; weekend: number[] };
  idleNow: boolean;
  // Lý do chưa tự làm lúc này (vd "người dùng vừa gõ 12 phút trước").
  waitReason?: string;
  lastActivity?: number;
  runsToday: number;
  maxRunsPerDay: number;
  running: string[];
  // Máy này đã có webhook Discord (discord.json) chưa.
  discord: boolean;
}

export type SyncState = 'ok' | 'pending' | 'error' | 'offline';

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface ModelOption {
  value: string;
  displayName: string;
  description: string;
  efforts: Effort[];
}

export interface SlashCommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
  aliases?: string[];
  builtin?: boolean;
}

export interface ContextCategory {
  name: string;
  tokens: number;
  kind: 'used' | 'free' | 'buffer' | 'deferred';
}

// Mức dùng context: chính xác (lấy từ Claude Code) khi session đang chạy, ước tính từ lượt cuối khi chưa chạy.
export interface ContextInfo {
  used: number;
  max: number;
  percent: number;
  estimated: boolean;
  categories?: ContextCategory[];
}

// Token session đã dùng quy ra giá API (USD), cả subagent. Xem src/cost.ts.
export interface CostModelLine {
  model: string;
  turns: number;
  usd: number;
}
export interface CostInfo {
  usd: number;
  subagentUsd: number;
  turns: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  usdByKind: { input: number; output: number; cacheRead: number; cacheWrite: number; webSearch: number };
  webSearches: number;
  models: CostModelLine[];
  unpriced: string[];
}

export interface SessionMeta {
  model?: string;
  effort?: Effort;
  mode?: string;
  context?: ContextInfo;
  route?: RouteInfo;
}

// Tự chọn model cho session mới theo tin đầu (src/route.ts). model là giá trị trong danh sách model (ModelOption.value).
// failed: không chọn được, chạy bằng model mặc định.
export interface RouteInfo {
  state: 'picking' | 'done' | 'failed';
  model?: string;
  effort?: Effort;
  reason?: string;
}

// Tệp đính kèm gửi từ trình duyệt (base64). Ảnh đi thẳng vào tin; tệp khác được lưu ra đĩa và báo đường dẫn.
export interface Attachment {
  name: string;
  type: string;
  data: string;
}

// Hạn mức Claude hoặc ChatGPT của tài khoản đăng nhập trên máy, kèm trạng thái tự đánh thức cửa sổ 5 giờ (src/wakeup.ts,
// src/wakeup-codex.ts).
// active: cửa sổ đang mở · blocked: cạn hạn mức · idle: cửa sổ hết, sắp poke · quiet: cửa sổ hết, giữ tới mốc
// unknown: chưa đọc được số · off: tắt trong machines.json
export type UsagePhase = 'active' | 'blocked' | 'idle' | 'quiet' | 'unknown' | 'off';

export interface UsageInfo {
  provider: Provider;
  enabled: boolean;
  // accountUuid (Claude) hoặc email (ChatGPT), để gộp các máy đăng nhập cùng tài khoản.
  account?: string;
  email?: string;
  phase: UsagePhase;
  fetchedAt?: number;
  // Phần trăm đã dùng; mốc reset là epoch ms.
  fiveHour?: number;
  resetsAt?: number;
  weekly?: number;
  weeklyResetsAt?: number;
  status?: string;
  error?: string;
  lastPoke?: { at: number; ok: boolean };
  nextPokeAt?: number;
  schedule?: { resetAt: string; pokeAt: string; quietFrom: string; quietNow: boolean };
  autoPause?: AutoPauseInfo;
}

// Codex (ChatGPT) trên một máy: có dùng được không, tài khoản và hạn mức theo từng cửa sổ (5 giờ, 7 ngày…).
export interface CodexWindow {
  label: string;
  // Độ dài cửa sổ, phút.
  mins?: number;
  percent: number;
  resetsAt?: number;
}
export interface CodexInfo {
  // false: chưa cài hoặc chưa đăng nhập (xem error).
  available: boolean;
  version?: string;
  email?: string;
  plan?: string;
  windows: CodexWindow[];
  // Cùng dạng với Claude: cửa sổ 5 giờ, tuần, tự đánh thức, tự dừng. Trống khi gói không có cửa sổ 5 giờ.
  usage?: UsageInfo;
  fetchedAt?: number;
  error?: string;
}

// Tự dừng khi hạn mức 5 giờ chạm ngưỡng (src/autopause.ts). threshold null = tắt.
// hit: đang chạm ngưỡng · overrides: session được mở vượt giới hạn · paused: session vừa bị tự dừng.
export interface AutoPauseInfo {
  threshold: number | null;
  hit: boolean;
  overrides: string[];
  paused: string[];
}

// Một lần chạy lệnh terminal trong thư mục của session (src/shell.ts). Chưa gửi thì kết quả nằm chờ,
// tự gửi kèm tin kế tiếp cho Claude; sent / dropped: đã gửi kèm tin, hoặc người dùng bỏ khỏi context.
export interface ShellRunInfo {
  id: string;
  sessionId: string;
  command: string;
  cwd: string;
  shell: string;
  startedAt: number;
  endedAt?: number;
  // null: bị dừng hoặc không chạy được.
  exitCode?: number | null;
  output: string;
  truncated?: boolean;
  killed?: boolean;
  error?: string;
  sent?: boolean;
  dropped?: boolean;
}

// MCP server của một session (như lệnh /mcp của Claude Code).
export type McpStatus = 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
export interface McpServerInfo {
  name: string;
  status: McpStatus;
  // user / project / local / claudeai / sdk (server của chính ClaudeMon) / plugin…
  scope?: string;
  error?: string;
  tools: number;
  // Địa chỉ (http/sse) hoặc lệnh chạy (stdio), để nhận ra server.
  target?: string;
  version?: string;
}
export interface McpListResponse {
  servers: McpServerInfo[];
  // false: session chưa chạy, danh sách lấy từ một tiến trình thử ở cùng thư mục.
  live: boolean;
}

// Agent -> trình duyệt, qua WebSocket.
export type ServerEvent =
  | { type: 'sessions'; sessions: SessionSummary[] }
  | { type: 'delta'; sessionId: string; text: string }
  | { type: 'message'; sessionId: string; message: ChatMessage }
  | { type: 'state'; sessionId: string; state: LiveState; live: boolean; turnStartedAt?: number }
  | { type: 'permission'; ask: PermissionAsk }
  | { type: 'permission_done'; sessionId: string; requestId: string }
  | { type: 'result'; sessionId: string; ok: boolean; error?: string; costUsd?: number; durationMs?: number }
  | { type: 'error'; sessionId?: string; error: string }
  | { type: 'library'; library: Library; sync: SyncState; syncError?: string }
  | { type: 'meta'; sessionId: string; meta: SessionMeta }
  | { type: 'usage'; usage: UsageInfo }
  | { type: 'codex'; codex: CodexInfo }
  | { type: 'shell'; run: ShellRunInfo }
  // Thông báo của trợ lý (bản tin sáng, nhắc việc): đẩy tới thiết bị đã bật thông báo.
  | { type: 'notice'; title: string; body: string; tag: string; url: string };

// Kết quả xoá session: tệp lịch sử chuyển vào Thùng rác của máy đó (khôi phục được).
export interface DeleteResult {
  deleted: string[];
  failed: { id: string; error: string }[];
}

export const PERMISSION_MODES = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'] as const;
export type UiPermissionMode = (typeof PERMISSION_MODES)[number];
