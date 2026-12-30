// Chạy giao diện ClaudeMon với dữ liệu giả để xem và chụp màn hình khi sửa giao diện, không cần agent thật,
// không gọi Claude, không đụng ~/.claude hay nhánh claudemon-library.
//   bun run scripts/ui-preview.ts            -> http://127.0.0.1:7430
//   Mở session mẫu: http://127.0.0.1:7430/#A/s1   (s1 có thẻ duyệt quyền đang chờ)
// Chụp màn hình: scripts/ui-shots.ts.
import index from '../web/index.html';
import type { ChatMessage, CodexInfo, Library, PatchItem, PermissionAsk, ServerEvent, SessionSummary, UsageInfo } from '../src/protocol.ts';
import { applyPatchItems, carryOverItems, cleanPatchItems, normPatchItems } from '../src/patch.ts';

const port = Number(process.env.PREVIEW_PORT ?? 7430);
const now = Date.now();
const min = 60_000;

const sessions: SessionSummary[] = [
  { id: 's1', title: 'Sửa giao diện bảng ClaudeMon', cwd: 'D:\\Projects\\claudemon', lastModified: now - 2 * min, createdAt: now - 90 * min, live: true, state: 'requires_action', elsewhere: false, turnStartedAt: now - 47_000 },
  { id: 's2', title: 'Tối ưu pathfinding cho map isometric', cwd: 'D:\\Projects\\tower-defense', lastModified: now - 5 * min, createdAt: now - 3 * 60 * min, live: true, state: 'running', elsewhere: false, turnStartedAt: now - 3 * min - 12_000 },
  { id: 's3', title: 'Viết patch notes 1.4.2', cwd: 'D:\\Projects\\tower-defense', lastModified: now - 50 * min, createdAt: now - 26 * 60 * min, live: true, state: 'idle', elsewhere: false },
  { id: 's4', title: 'Shader nước cho level biển', cwd: 'D:\\Projects\\tower-defense', lastModified: now - 26 * 60 * min, live: false, state: 'idle', elsewhere: true },
  { id: 's5', title: 'Dọn ổ đĩa D', cwd: 'C:\\Users\\dev', lastModified: now - 4 * 24 * 60 * min, live: false, state: 'idle', elsewhere: false },
  { id: 's7', provider: 'codex', title: 'Thêm 10 level cho puzzle-game', cwd: 'D:\\Projects\\puzzle-game', lastModified: now - 12 * min, live: true, state: 'idle', elsewhere: false },
  { id: 's8', title: 'Thử guard', cwd: 'C:\\Users\\dev\\AppData\\Local\\Temp\\guard-e2e', lastModified: now - 40 * min, live: false, state: 'idle', elsewhere: false },
  { id: 's6', title: 'Hỏi nhanh về thuế TNCN', cwd: 'C:\\Users\\dev\\ClaudeMon\\scratch-workspaces\\scratch-20261028-091500', lastModified: now - 30 * min, live: false, state: 'idle', elsewhere: false },
];

// Báo cáo HTML mẫu (session s1 gửi bằng send_user_file) để xem thẻ và trình xem HTML.
const reportHtml = `<!doctype html><html lang="vi"><meta charset="utf-8"><title>Báo cáo</title>
<style>body{font:15px/1.6 system-ui;margin:0;padding:32px;background:#fafaf7;color:#222}h1{margin-top:0}
.kpi{display:flex;gap:12px}.kpi div{flex:1;background:#fff;border:1px solid #ddd;border-radius:10px;padding:14px}</style>
<h1>Báo cáo hiệu năng tuần 43</h1><p>Trang mẫu của bản xem trước giao diện.</p>
<div class="kpi"><div><b>58 fps</b><br>Trung bình</div><div><b>-12%</b><br>Thời gian tải</div><div><b>3</b><br>Lỗi mới</div></div>
<script>document.body.insertAdjacentHTML('beforeend', '<p>Script trong báo cáo chạy được.</p>')</script></html>`;

// Bảng CSV mẫu để xem thẻ và trình xem CSV: có ô trong ngoặc kép, ô xuống dòng, cột số, chữ có dấu.
const cities = ['Hà Nội', 'Hồ Chí Minh', 'Đà Nẵng', 'Hải Phòng', 'Cần Thơ', 'Huế', 'Nha Trang'];
const reportCsv = '\ufeffid,ngày,người chơi,thành phố,cấp,doanh thu (USD),ghi chú\n' + Array.from({ length: 5000 }, (_, i) =>
  [i + 1, `2026-11-${String((i % 30) + 1).padStart(2, '0')}`, `player_${(i * 7919) % 100000}`, cities[i % cities.length], (i * 37) % 120 + 1,
    ((i * 2654435761) % 100000 / 100).toFixed(2), i % 11 === 0 ? '"Mua gói ""Starter"", rồi\nhoàn tiền"' : i % 5 === 0 ? 'VIP' : ''].join(',')).join('\n');

// Nhật ký mẫu: số liệu 400 ngày (ngày thường nhiều việc công ty, cuối tuần ít, thỉnh thoảng nghỉ) và vài ngày đã tóm tắt.
const wlDay = (i: number) => {
  const d = new Date(now - i * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const wlRand = (i: number) => ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1;
const wlStats: Record<string, { personal?: { prompts: number; sessions: number; minutes: number }; work?: { prompts: number; sessions: number; minutes: number } }> = {};
for (let i = 0; i < 400; i++) {
  const wd = new Date(now - i * 86_400_000).getDay();
  const r = wlRand(i);
  if (r < (wd === 0 || wd === 6 ? 0.45 : 0.08)) continue;
  const work = wd === 0 || wd === 6 ? 0 : Math.round(r * 60);
  const personal = Math.round(wlRand(i + 1000) * (wd === 0 || wd === 6 ? 40 : 15));
  wlStats[wlDay(i)] = {
    ...(personal ? { personal: { prompts: personal, sessions: 1 + Math.floor(personal / 8), minutes: personal * 6 } } : {}),
    ...(work ? { work: { prompts: work, sessions: 1 + Math.floor(work / 10), minutes: work * 5 } } : {}),
  };
}
const wlItems = (i: number) => [
  { id: `a${i}`, group: 'work' as const, text: 'Sửa lỗi đơn hàng bị tạo hai lần khi mất mạng', project: 'shop', by: 'claude' as const },
  { id: `b${i}`, group: 'work' as const, text: 'Viết ghi chú phát hành bản 1.4.2', project: 'shop', by: 'claude' as const, star: true },
  { id: `c${i}`, group: 'personal' as const, text: 'Thêm trang Nhật ký với lưới cả năm vào ClaudeMon', project: 'claudemon', by: 'claude' as const },
  ...(i % 2 ? [{ id: `d${i}`, group: 'personal' as const, text: 'Chạy bộ 5 km', by: 'user' as const }] : []),
];

const library: Library = {
  version: 1,
  folders: { f1: { name: 'Đang làm', order: 0, updatedAt: now } },
  sessions: {
    'A:s1': { pinned: true, updatedAt: now },
    'A:s3': { folder: 'f1', tags: ['release'], updatedAt: now },
  },
  paths: {},
  projects: {},
  projectDefs: {
    p1: { name: 'claudemon', code: 'CM', roots: [{ machine: 'A', path: 'D:\\Projects\\claudemon' }, { machine: 'B', path: 'D:\\Projects\\claudemon' }], order: 0, updatedAt: now },
    p2: { name: 'Tower Defense', code: 'TD', roots: [{ machine: 'A', path: 'D:\\Projects\\tower-defense' }], order: 1, updatedAt: now },
    p3: { name: 'shop', code: 'SHOP', roots: [{ machine: 'A', path: 'D:\\Projects\\shop-app' }], order: 0, pinned: true, updatedAt: now },
    p4: { name: 'Blog', code: 'BLOG', roots: [{ machine: 'A', path: 'D:\\Projects\\blog' }], order: 10, pinned: true, updatedAt: now },
  },
  tasks: {
    t1: { project: 'p1', num: 1, title: 'Trang task cho dự án', body: 'Mỗi task có **mã**, chữ và ảnh.\n\n- Dán ảnh vào ô mô tả\n- Bấm ảnh để xem cỡ lớn', images: [{ sha: 'a'.repeat(40), type: 'image/png', name: 'icon.png' }], status: 'doing', priority: 'high', version: '1.2.0', createdAt: now - 2 * 86_400_000, updatedAt: now },
    t2: { project: 'p1', num: 2, title: 'Dọn session cũ quá 30 ngày', body: '', images: [], status: 'todo', priority: 'urgent', version: '1.2.0', createdAt: now - 86_400_000, updatedAt: now },
    t4: { project: 'p1', num: 4, title: 'Đồng bộ task với tracker công ty', body: '', images: [], status: 'pending', priority: 'low', createdAt: now - 86_400_000, updatedAt: now },
    t3: { project: 'p1', num: 3, title: 'Chọn nhiều session để xoá', body: '', images: [], status: 'done', version: '1.1.0', createdAt: now - 3 * 86_400_000, updatedAt: now },
  },
  checklists: {
    c1: { project: 'p1', name: 'Verify trước khi release', notes: 'Build bằng `bun run build`. Không sửa code.', items: [
      { id: 'h1', text: 'Build', heading: true },
      { id: 'i1', text: 'Typecheck sạch (tsc --noEmit)' },
      { id: 'i2', text: 'Không còn console.log debug' },
      { id: 'h2', text: 'Giao diện', heading: true },
      { id: 'i3', text: 'Ảnh bấm phóng to được' },
      { id: 'i4', text: 'Chụp màn hình cả 3 theme, sáng và tối' },
    ], createdAt: now - 5 * 86_400_000, updatedAt: now },
  },
  checklistRuns: {
    r1: { project: 'p1', checklist: 'c1', name: 'Verify trước khi release', notes: 'Build bằng `bun run build`. Không sửa code.', version: '1.2.0', items: [
      { id: 'h1', text: 'Build', heading: true },
      { id: 'i1', text: 'Typecheck sạch (tsc --noEmit)' },
      { id: 'i2', text: 'Không còn console.log debug' },
      { id: 'h2', text: 'Giao diện', heading: true },
      { id: 'i3', text: 'Ảnh bấm phóng to được' },
      { id: 'i4', text: 'Chụp màn hình cả 3 theme, sáng và tối' },
    ], createdAt: now - 3 * 3_600_000, updatedAt: now },
  },
  checkResults: {
    'r1:i1': { run: 'r1', item: 'i1', result: 'pass', note: 'tsc --noEmit: 0 lỗi', by: 'claude', session: 'A:s1', updatedAt: now - 60 * min },
    'r1:i2': { run: 'r1', item: 'i2', result: 'fail', note: 'web/app.ts:1203 còn console.log(\'debug ws\')', by: 'claude', session: 'A:s1', updatedAt: now - 58 * min },
    'r1:i4': { run: 'r1', item: 'i4', result: 'skip', note: 'Cần người xem ảnh', by: 'claude', session: 'A:s1', updatedAt: now - 55 * min },
  },
  habitLog: {},
  habitMarks: {},
  // Trợ lý: bản tin hôm nay, hai lượt tự làm chờ duyệt, việc cần làm và gợi ý.
  todos: {
    td1: { text: 'Viết báo cáo hiệu năng tuần 50 cho team', status: 'open', auto: 'yes', priority: 'high', due: new Date(now).toISOString().slice(0, 10), rank: 1, source: 'user', createdAt: now - 2 * 86_400_000, updatedAt: now },
    td2: { text: 'Sửa lỗi scroll danh sách trên iPhone', status: 'open', auto: 'auto', project: 'p1', rank: 2, source: 'user', notes: 'Chỉ lỗi khi mở từ màn hình chính (PWA).', createdAt: now - 86_400_000, updatedAt: now },
    td3: { text: 'Gia hạn tên miền cá nhân', status: 'open', auto: 'no', due: new Date(now + 3 * 86_400_000).toISOString().slice(0, 10), remindAt: now + 5 * 3_600_000, source: 'user', createdAt: now - 5 * 86_400_000, updatedAt: now },
    td4: { text: 'Tạo PR cho nhánh fix-double-order', status: 'suggested', auto: 'no', source: 'claude', why: 'Máy A, shop, 17:40 hôm qua: sửa xong nhưng chưa tạo PR.', createdAt: now - 3_600_000, updatedAt: now },
    td5: { text: 'Dọn session cũ hơn 30 ngày', status: 'done', doneWhy: 'Đã commit và push', doneLog: wlDay(1), auto: 'auto', source: 'user', createdAt: now - 6 * 86_400_000, doneAt: now - 86_400_000, updatedAt: now },
  },
  briefs: {
    [new Date(now).toISOString().slice(0, 10)]: { date: new Date(now).toISOString().slice(0, 10), machine: 'A', session: 's1', createdAt: now - 2 * 3_600_000, updatedAt: now,
      text: '- Duyệt báo cáo hiệu năng tuần 50 (hạn hôm nay)\n- Tạo PR fix-double-order\n- Thử bản sửa scroll trên iPhone\n- Chờ duyệt: 2 lượt trợ lý đã làm' },
  },
  runs: {
    ru1: { todo: 'td1', machine: 'A', session: 's3', cwd: 'D:\\Projects\\claudemon', startedAt: now - 9 * 3_600_000, endedAt: now - 8.5 * 3_600_000, status: 'done', output: 'C:\\Users\\dev\\ClaudeMon\\assistant\\td1\\report.html', summary: '- Gom số fps và thời gian tải 7 ngày từ log build.\n- Làm báo cáo HTML 3 tab, đã gửi trong session.\n- **Cần bạn**: xem lại phần kết luận trước khi gửi team.', updatedAt: now },
    ru2: { todo: 'td2', machine: 'A', session: 's2', cwd: 'D:\\Projects\\claudemon', startedAt: now - 7 * 3_600_000, endedAt: now - 6.2 * 3_600_000, status: 'blocked', output: 'nhánh tro-ly/td2', summary: 'Đã tìm ra nguyên nhân (`overscroll-behavior` trên `.session-list`) và sửa trong worktree `claudemon-tro-ly-td2`, commit trên nhánh `tro-ly/td2`. Chưa thử được trên iPhone thật.', updatedAt: now },
  },
  worklog: {},
  worklogGroups: { 'p:p2': { group: 'work', updatedAt: now } },
  quickActions: {
    q1: { label: 'Nhánh mới', text: 'về main, tạo branch mới, ', send: false, order: 0, updatedAt: now },
    q2: { label: 'Tạo PR', text: 'commit phần sửa, push nhánh này rồi tạo pull request', desc: 'Commit, push nhánh hiện tại và tạo pull request.', send: true, order: 1, updatedAt: now },
    q3: { label: 'Đóng issue', text: 'đóng các issue đã sửa trên nhánh này', send: true, project: 'p1', order: 2, updatedAt: now },
    q4: { label: 'Rebase', text: 'rebase nhánh này lên main mới nhất', send: true, order: 3, updatedAt: now },
    q5: { label: 'Commit', text: 'commit phần sửa lên nhánh này, chưa push', send: true, order: 4, updatedAt: now },
    q6: { label: 'Nằm ở file nào?', text: 'tính năng sau nằm ở file nào: ', send: false, project: 'p1', order: 5, updatedAt: now },
    q7: { label: 'Tóm tắt log', text: 'Đọc log chạy gần nhất và tóm tắt lỗi.', send: true, order: 6, updatedAt: now },
  },
  patches: {
    pt1: { project: 'p1', version: '1.2.0', status: 'testing', releaseDate: '2026-11-20', notes: 'Bản có **Patch** trong trang dự án.', items: [
      { id: 'a1', num: 1, section: 'content', text: 'Added Patch notes for each version.', state: 'done', task: 't1', roles: { gd: 'done', client: 'done', server: 'done', visual: 'na', qa: 'done' } },
      { id: 'a2', num: 2, section: 'content', text: 'Added double-speed mode.', state: 'todo', note: 'Remote Config đang tắt mặc định', roles: { gd: 'done', client: 'done', server: 'done', visual: 'done' } },
      { id: 'a8', num: 8, section: 'content', text: 'Added remote switch for double-speed mode.', state: 'todo', hidden: true, roles: { gd: 'na', client: 'done', visual: 'na' } },
      { id: 'a3', num: 3, section: 'update', text: 'Improved Chat message input.', state: 'done', roles: { gd: 'na', client: 'done', server: 'na', visual: 'done', qa: 'done' } },
      { id: 'a4', num: 4, section: 'main_event', text: 'Adjusted weekly event points.', state: 'done', note: 'event_config.json', roles: { gd: 'done', client: 'na', server: 'done', visual: 'na', qa: 'done' } },
      { id: 'a5', num: 5, section: 'main_event', text: 'Added a new weekly event goal.', state: 'todo', note: 'Client chưa có nhãn', roles: { gd: 'done', server: 'done' } },
      { id: 'a6', num: 6, section: 'fixes', text: 'Added in-game Change Log.', state: 'dropped' },
      { id: 'a7', num: 7, section: 'fixes', text: 'Fixed various issues.', state: 'done' },
    ], createdAt: now - 2 * 86_400_000, updatedAt: now },
    pt0: { project: 'p1', version: '1.1.0', status: 'released', releaseDate: '2026-11-04', notes: '', items: [
      { id: 'b1', section: 'content', text: 'Added a server picker.', state: 'done' },
      { id: 'b2', section: 'fixes', text: 'Fixed various issues.', state: 'done' },
    ], createdAt: now - 9 * 86_400_000, updatedAt: now },
  },
};

const usage: UsageInfo = {
  provider: 'claude', enabled: true, account: 'a1', email: 'an@example.com', phase: 'active', fetchedAt: now,
  fiveHour: 64, resetsAt: now + 95 * min, weekly: 31, weeklyResetsAt: now + 3 * 24 * 60 * min,
  autoPause: { threshold: 90, hit: false, overrides: [], paused: [] },
};
// PREVIEW_PAUSED=1: giả lập 5 giờ đã chạm ngưỡng tự dừng để xem thanh báo trên ô nhập.
if (process.env.PREVIEW_PAUSED) Object.assign(usage, { fiveHour: 92, autoPause: { threshold: 90, hit: true, overrides: [], paused: ['s1'] } });

const ask: PermissionAsk = {
  requestId: 'r1', sessionId: 's1', toolName: 'Bash',
  input: { command: 'git push origin main', description: 'Đẩy commit lên GitHub' },
  title: 'Claude muốn chạy lệnh Bash', canAlwaysAllow: true,
};

const md = `Đã sửa xong cách hiện bảng. Tóm tắt:

| # | Việc | Cách làm | Công sức |
|---|---|---|---|
| 0.1 | Bộ token | Gom màu, viền, bo góc, font thành biến CSS trong \`:root\` | M |
| 0.2 | Chọn theme | Claude / Retro, mỗi kiểu có Sáng / Tối / Theo máy | S |

Đoạn mã chính:

\`\`\`ts
export function enhanceTables(html: string): string {
  if (!html.includes('<table')) return html;
  return wrap(html);
}
\`\`\`

Bảng để dán lên Google Sheet (TSV, cột cách bằng tab):

\`\`\`tsv
Mã\tViệc\tCông sức
0.1\tBộ token\tM
0.2\tChọn theme\tS
\`\`\`

Lệnh dài cuộn ngang được:

\`\`\`
bun run scripts/ui-shots.ts "%TEMP%\\claudemon-shots" "http://127.0.0.1:7430/#A/s3" --một-tham-số-rất-dài-để-thử-cuộn-ngang-trên-điện-thoại
\`\`\`

Xem thêm [tài liệu Bun](https://bun.sh) nếu cần.`;

const messages: ChatMessage[] = [
  { id: 'u1', at: now - 9 * min, role: 'user', blocks: [{ type: 'text', text: 'Bảng trên điện thoại khó đọc, sửa giúp tôi' }] },
  { id: 'a1', at: now - 9 * min - 4_000, role: 'assistant', blocks: [{ type: 'thinking', text: 'Cần xem md() render bảng thế nào…' }] },
  { id: 'a2', at: now - 9 * min - 20_000, role: 'assistant', blocks: [
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'grep -n "md(" web/app.ts' } },
    { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'D:\\Projects\\claudemon\\web\\style.css' } },
    { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: 'D:\\Projects\\claudemon\\web\\app.ts', old_string: 'a', new_string: 'b' } },
  ] },
  { id: 'r1', at: now - 8 * min, role: 'user', blocks: [
    { type: 'tool_result', toolUseId: 't1', text: '1126:function md(text: string): string {', isError: false },
    { type: 'tool_result', toolUseId: 't2', text: ':root { … }', isError: false },
    { type: 'tool_result', toolUseId: 't3', text: 'ok', isError: false },
  ] },
  { id: 'a3', at: now - 7 * min + 10_000, role: 'assistant', blocks: [{ type: 'text', text: md }] },
  { id: 'a4', at: now - 7 * min + 2_000, role: 'assistant', blocks: [{ type: 'files', toolUseId: 't9', caption: 'Báo cáo hiệu năng', files: [
    { name: 'bao-cao-tuan-43.html', path: 'D:\\Projects\\claudemon\\reports\\bao-cao-tuan-43.html', url: '/api/file/demo/bao-cao-tuan-43.html', kind: 'html', exists: true },
    { name: 'doanh-thu-thang-11.csv', path: 'D:\\Projects\\claudemon\\reports\\doanh-thu-thang-11.csv', url: '/api/file/demo2/doanh-thu-thang-11.csv', kind: 'csv', exists: true },
  ] }] },
  { id: 'u2', at: now - 47_000, role: 'user', blocks: [
    { type: 'shell', command: 'git status --short', output: ' M web/app.ts\n M web/style.css\n?? src/shell.ts' },
    { type: 'text', text: 'Ok, push lên đi' },
  ] },
];

// Lệnh terminal chưa gửi cho Claude (gõ "!lệnh"): một lệnh xong có lỗi, một lệnh đang chạy.
const shells = [
  { id: 'sh1', sessionId: 's1', command: 'bun run smoke basic', cwd: 'D:\\Projects\\claudemon', shell: 'PowerShell', startedAt: now - 40_000, endedAt: now - 31_000, exitCode: 1,
    output: 'basic: danh sách session ✓\nbasic: cảnh báo nơi khác ✗\n  mong đợi elsewhere=true, nhận false\n1 lỗi' },
  { id: 'sh2', sessionId: 's1', command: 'git log --oneline -5', cwd: 'D:\\Projects\\claudemon', shell: 'PowerShell', startedAt: now - 3_000,
    output: '36e0d30 claude: luật tô màu số so sánh\n85fd317 docs(claude): luật căn chỉnh báo cáo HTML\n' },
];

const mcp = { live: true, servers: [
  { name: 'claude.ai Notion', status: 'needs-auth', scope: 'claudeai', tools: 0, target: 'https://mcp.notion.com/mcp' },
  { name: 'blender', status: 'failed', scope: 'user', tools: 0, error: 'Connection closed', target: 'uvx blender-mcp' },
  { name: 'company-data', status: 'connected', scope: 'user', tools: 14, version: '1.2.0', target: 'https://data.example.com/mcp' },
  { name: 'claude.ai Google Drive', status: 'connected', scope: 'claudeai', tools: 15 },
  { name: 'claudemon', status: 'connected', scope: 'sdk', tools: 23 },
  { name: 'unity', status: 'disabled', scope: 'user', tools: 0 },
] };

const question: PermissionAsk = {
  requestId: 'q1', sessionId: 's2', toolName: 'AskUserQuestion', canAlwaysAllow: false,
  input: { questions: [
    { header: 'Phạm vi', question: 'Server mới có Country + Report. Các phần còn lại CHƯA có API. Làm phần đó thế nào?', multiSelect: false, options: [
      { label: 'Client đủ + hợp đồng giả định (Recommended)', description: 'Làm đủ UI + logic client, tự đặt contract rồi viết spec gửi dev server' },
      { label: 'Chỉ làm Country + Report', description: 'Phần còn lại để đợt sau' },
      { label: 'Được sửa server luôn', description: 'Viết cả phần server' } ] },
    { header: 'Report', question: 'Nút Report đặt ở đâu?', multiSelect: false, options: [
      { label: 'Theo demo, bỏ thanh react (Recommended)', description: 'Nhấn giữ hoặc ⋮ → menu' }, { label: 'Theo GDD', description: 'Icon cạnh tên người gửi' } ] },
    { header: 'Dịch', question: 'Bật những gì cho tính năng dịch?', multiSelect: true, options: [
      { label: 'Tự động dịch', description: 'Lưu PlayerPrefs' }, { label: 'Nút dịch từng tin' } ] },
  ] },
};

const codex: CodexInfo = { available: true, version: '0.171.0', email: 'preview@example.com', plan: 'plus', windows: [{ label: '5h', mins: 300, percent: 12, resetsAt: now + 3 * 3_600_000 }, { label: '7d', percent: 34, resetsAt: now + 4 * 86_400_000 }], fetchedAt: now,
  usage: {
    provider: 'codex', enabled: true, account: 'preview@example.com', email: 'preview@example.com', phase: 'active', fetchedAt: now,
    fiveHour: 12, resetsAt: now + 180 * min, weekly: 34, weeklyResetsAt: now + 4 * 86_400_000, lastPoke: { at: now - 120 * min, ok: true }, nextPokeAt: now + 180 * min,
    schedule: { resetAt: '11:30', pokeAt: '06:30', quietFrom: '00:00', quietNow: false },
    autoPause: { threshold: 85, hit: false, overrides: [], paused: [] },
  } };
if (process.env.PREVIEW_PAUSED) Object.assign(codex.usage!, { fiveHour: 88, autoPause: { threshold: 85, hit: true, overrides: [], paused: ['s7'] } });

const send = (ws: { send(s: string): void }, e: ServerEvent) => ws.send(JSON.stringify(e));

for (const i of [1, 2, 3, 5, 6, 8]) library.worklog[wlDay(i)] = { date: wlDay(i), items: wlItems(i), stats: wlStats[wlDay(i)], summarizedAt: now - (i - 1) * 86_400_000 - 3 * 3_600_000, machine: 'A', session: 's3', updatedAt: now };
if (library.worklog[wlDay(1)].items[0]) Object.assign(library.worklog[wlDay(1)].items[0], { doing: true, next: 'tạo PR' });

const server = Bun.serve({
  port,
  hostname: process.env.PREVIEW_HOST ?? '127.0.0.1',
  routes: {
    '/': index,
    '/api/info': () => Response.json({
      self: { name: 'A', computer: 'PREVIEW-A' },
      machines: [{ name: 'A', computer: 'PREVIEW-A' }, { name: 'B', computer: 'PREVIEW-B' }],
      appRoot: 'D:\\Projects\\claudemon',
      modes: ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'],
    }),
    '/api/sessions/:id/messages': (req) => Response.json({
      messages: req.params.id === 's1' ? messages : req.params.id === 's3' ? messages.slice(0, -1) : messages.slice(0, 1),
      pending: [],
      shells: req.params.id === 's1' ? shells : [],
      meta: { model: 'claude-opus-5-5', effort: 'medium', mode: 'bypassPermissions', context: { used: 84_000, max: 200_000, percent: 42, estimated: true }, ...(req.params.id === 's2' ? { model: 'claude-sonnet-5-6', effort: 'low', route: { state: 'done', model: 'claude-sonnet-5-6', effort: 'low', reason: 'Đổi một chuỗi chữ, việc nhỏ đã rõ' } } : {}) },
    }),
    // Trễ 300ms như agent thật: bảng hiện "Đang tải…" rồi mới cao lên (kiểm lỗi bảng tràn khỏi màn hình).
    '/api/sessions/:id/context': async () => {
      await Bun.sleep(300);
      return Response.json({
        model: 'claude-opus-5-5',
        context: {
          used: 97_127, max: 1_000_000, percent: 9.7, estimated: false,
          categories: [
            { name: 'System prompt', tokens: 142, kind: 'used' }, { name: 'System tools', tokens: 11_355, kind: 'used' },
            { name: 'MCP tools', tokens: 6_200, kind: 'used' }, { name: 'Memory files', tokens: 3_100, kind: 'used' },
            { name: 'Skills', tokens: 2_400, kind: 'used' }, { name: 'Messages', tokens: 73_930, kind: 'used' },
            { name: 'Free space', tokens: 870_000, kind: 'free' }, { name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
          ],
        },
        cost: {
          usd: 30.14, subagentUsd: 4.96, turns: 343,
          tokens: { input: 752, output: 218_239, cacheRead: 96_379_433, cacheWrite: 942_172 },
          usdByKind: { input: 0.003, output: 4.36, cacheRead: 19.28, cacheWrite: 6.5, webSearch: 0 },
          webSearches: 0, models: [{ model: 'claude-opus-5-5', turns: 343, usd: 30.14 }], unpriced: [],
        },
      });
    },
    '/api/models': () => Response.json({ models: [['claude-opus-5-6', 'Opus 5.6'], ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-6', 'Sonnet 5.6'], ['claude-haiku-5-5', 'Haiku 5.5']].map(([value, displayName]) => ({ value, displayName, description: 'Model mẫu', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] })) }),
    '/api/mcp': async () => {
      await Bun.sleep(300);
      return Response.json(mcp);
    },
    '/api/commands': () => Response.json([]),
    '/api/usage': () => Response.json(usage),
    '/api/library/image/:sha': () => new Response(Bun.file(new URL('../web/public/icon-192.png', import.meta.url))),
    '/api/library/task': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID();
      const prev = library.tasks[id];
      const num = prev?.num ?? 1 + Math.max(0, ...Object.values(library.tasks).filter((t) => t.project === (b.project ?? prev?.project)).map((t) => t.num));
      library.tasks[id] = { project: b.project ?? prev.project, num, title: b.title ?? prev?.title ?? '', body: b.body ?? prev?.body ?? '', images: b.images ?? prev?.images ?? [], status: b.status ?? prev?.status ?? 'todo', priority: b.priority ?? prev?.priority, version: 'version' in b ? b.version || undefined : prev?.version, createdAt: prev?.createdAt ?? Date.now(), deleted: b.deleted ?? prev?.deleted, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    '/api/library/checklist': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID();
      const prev = library.checklists[id];
      const items = (b.items ?? prev?.items ?? []).map((i: any) => ({ ...i, id: i.id || crypto.randomUUID().slice(0, 8) }));
      library.checklists[id] = { project: b.project ?? prev.project, name: b.name ?? prev?.name, notes: b.notes ?? prev?.notes ?? '', items, createdAt: prev?.createdAt ?? Date.now(), deleted: b.deleted ?? prev?.deleted, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    '/api/library/checklist-run': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID().slice(0, 13);
      const prev = library.checklistRuns[id];
      const c = library.checklists[b.checklist];
      const base = prev ?? { project: c.project, checklist: b.checklist, name: c.name, notes: c.notes, items: c.items, createdAt: Date.now(), updatedAt: 0 };
      library.checklistRuns[id] = { ...base, version: 'version' in b ? b.version || undefined : base.version, deleted: b.deleted ?? base.deleted, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    '/api/library/check-result': async (req) => {
      const b: any = await req.json();
      library.checkResults[`${b.run}:${b.item}`] = { run: b.run, item: b.item, result: b.result, note: b.note || undefined, by: 'user', updatedAt: Date.now() };
      return Response.json({ library, sync: 'ok' });
    },
    '/api/library/patch': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID().slice(0, 13);
      const prev = library.patches[id];
      let items = 'items' in b ? cleanPatchItems(b.items) : (prev?.items ?? []);
      if (!prev && b.from) items = carryOverItems(library.patches[b.from]?.items ?? []);
      library.patches[id] = { project: b.project ?? prev.project, version: b.version ?? prev.version, status: b.status ?? prev?.status ?? 'planning', releaseDate: 'releaseDate' in b ? b.releaseDate || undefined : prev?.releaseDate, notes: b.notes ?? prev?.notes ?? '', items, createdAt: prev?.createdAt ?? Date.now(), deleted: b.deleted ?? prev?.deleted, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    '/api/library/patch-item': async (req) => {
      const b: any = await req.json();
      const x = library.patches[b.patch];
      let items: PatchItem[] = normPatchItems(x.items);
      if (b.move) {
        const at = items.findIndex((i) => i.id === b.move.id);
        let j = at + b.move.dir;
        while (j >= 0 && j < items.length && items[j].section !== items[at].section) j += b.move.dir;
        if (j >= 0 && j < items.length) [items[at], items[j]] = [items[j], items[at]];
      } else if (b.task) {
        const i = items.find((y) => y.id === b.task.id)!;
        if (b.task.task) i.task = b.task.task;
        else delete i.task;
      } else items = applyPatchItems(items, b.items ?? [], false).items;
      x.items = items;
      x.updatedAt = Date.now();
      return Response.json({ library, sync: 'ok' });
    },
    '/api/library/projectdef': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID();
      const prev = library.projectDefs[id];
      library.projectDefs[id] = { name: b.name ?? prev.name, code: (b.code || prev?.code || 'P').toUpperCase(), roots: b.roots ?? prev?.roots ?? [], pinned: b.pinned ?? prev?.pinned, order: b.order ?? prev?.order ?? 9, deleted: b.deleted ?? prev?.deleted, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    // Trang Thói quen: sự kiện thật của máy này nếu có (PREVIEW_HABITS hoặc habits.state.json), không thì vài câu mẫu.
    '/api/habits/events': async () => {
      const file = process.env.PREVIEW_HABITS ?? new URL('../habits.state.json', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
      const f = Bun.file(file);
      const now = Date.now();
      const sample = ['về main, tạo branch mới, sửa lỗi giỏ hàng', 'tạo pr', 'về main, tạo branch mới, thêm trang đơn hàng', 'tạo pr', 'đóng issue đã sửa'].map((x, i) => ({
        k: 'p', t: now - i * 86_400_000, s: `s${i}`, c: 'D:\\Projects\\shop-app', x, u: `u${i}`,
      }));
      return Response.json({ machine: 'A', scannedAt: now, events: (await f.exists()) ? ((await f.json()) as any).events : sample });
    },
    '/api/habits/rescan': () => Response.json({ machine: 'A', scannedAt: Date.now(), count: 0 }),
    '/api/library/habit-log': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID().slice(0, 12);
      const prev = library.habitLog[id];
      library.habitLog[id] = { text: b.text ?? prev.text, minutes: b.minutes ?? prev?.minutes, machine: prev?.machine ?? 'A', at: prev?.at ?? Date.now(), deleted: b.deleted, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    '/api/library/habit-mark': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID().slice(0, 12);
      library.habitMarks[id] = { kind: b.kind, pattern: b.pattern, status: b.status, note: b.note || undefined, at: library.habitMarks[id]?.at ?? Date.now(), by: 'user', deleted: b.deleted, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    '/api/library/quick-action': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID().slice(0, 12);
      const prev = library.quickActions[id];
      library.quickActions[id] = { label: b.label ?? prev.label, text: b.text ?? prev.text, desc: b.desc ?? prev?.desc, send: b.send ?? prev?.send ?? false, project: 'project' in b ? b.project || undefined : prev?.project, order: b.order ?? prev?.order ?? 99, deleted: b.deleted, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    '/api/library/todo': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID().slice(0, 8);
      const prev = library.todos[id] ?? { text: '', status: 'open', auto: 'auto', source: 'user', createdAt: Date.now(), updatedAt: 0 };
      library.todos[id] = { ...prev, ...b, updatedAt: Date.now() };
      return Response.json({ id, library, sync: 'ok' });
    },
    // Giả lập Claude soạn lại (src/refine.ts): câu đầu hỏi thêm, trả lời rồi thì xong; chữ "lỗi" thì báo lỗi.
    '/api/library/todo-refine': async (req) => {
      const b: any = await req.json();
      const id = b.id ?? crypto.randomUUID().slice(0, 8);
      const prev = library.todos[id] ?? { text: b.text, status: 'open' as const, auto: 'auto' as const, source: 'user' as const, createdAt: Date.now(), updatedAt: 0 };
      const { refine: _, ...base } = prev;
      if (b.skip) library.todos[id] = { ...base, updatedAt: Date.now() };
      else {
        library.todos[id] = { ...base, raw: b.text ?? prev.raw, refine: { state: 'running', at: Date.now() }, updatedAt: Date.now() };
        setTimeout(() => {
          const refine = b.answers ? undefined : /lỗi/.test(b.text ?? '') ? { state: 'failed' as const, at: Date.now(), error: 'thử' } : { state: 'ask' as const, at: Date.now(), questions: [{ q: 'Bạn muốn sửa lỗi nào?', options: ['Giỏ hàng không cập nhật', 'Sai tổng tiền khi đổi mã giảm giá'] }] };
          library.todos[id] = { ...library.todos[id], text: 'Sửa lỗi hôm trước của shop', notes: b.answers ? `- ${b.answers.map((x: any) => x.a).join('\n- ')}` : undefined, refine, updatedAt: Date.now() };
          server.publish('all', JSON.stringify({ type: 'library', library, sync: 'ok' }));
        }, 1200);
      }
      return Response.json({ id, library, sync: 'ok' });
    },
    '/api/library/run-review': async (req) => {
      const b: any = await req.json();
      library.runs[b.id] = { ...library.runs[b.id], ...b, reviewedAt: Date.now(), updatedAt: Date.now() };
      return Response.json({ id: b.id, library, sync: 'ok' });
    },
    '/api/assistant/status': () =>
      Response.json({ machine: 'A', enabled: true, leader: true, leaderMachine: 'A', briefAt: '08:30', idleHours: { weekday: [0, 1, 2, 3, 4, 5, 6, 7, 18, 19, 20, 21, 22, 23], weekend: [...Array(24).keys()] }, idleNow: false, waitReason: 'đang trong giờ người dùng hay làm việc', runsToday: 2, maxRunsPerDay: 6, running: [], discord: true }),
    '/api/assistant/trigger': () => Response.json({ session: 's1' }),
    '/api/worklog/stats': () =>
      Response.json({
        machine: 'A',
        days: wlStats,
        scopes: [
          { key: 'p:p2', name: 'Tower Defense', group: 'work', why: 'set', prompts: 4200 },
          { key: 'd:shop-app', name: 'shop-app', group: 'work', why: 'git', prompts: 3100 },
          { key: 'p:p1', name: 'claudemon', group: 'personal', why: 'default', prompts: 2600 },
          { key: 'd:scratch', name: 'Session tự do', group: 'personal', why: 'default', prompts: 310 },
        ],
      }),
    '/api/worklog/trigger': () => Response.json({ session: 's1' }),
    '/api/library/worklog': async (req) => {
      const b: any = await req.json();
      const prev = library.worklog[b.date];
      library.worklog[b.date] = { ...prev, date: b.date, items: b.items.map((i: any) => ({ ...i, id: i.id || crypto.randomUUID().slice(0, 8) })), updatedAt: Date.now() };
      return Response.json({ date: b.date, library, sync: 'ok' });
    },
    '/api/library/worklog-group': async (req) => {
      const b: any = await req.json();
      library.worklogGroups[b.key] = { group: b.group ?? 'personal', ...(b.group ? {} : { deleted: true }), updatedAt: Date.now() };
      return Response.json({ key: b.key, library, sync: 'ok' });
    },
    '/api/library/path': async (req) => {
      const b: any = await req.json();
      const key = `${b.machine}:${b.path.toLowerCase()}`;
      library.paths[key] = { machine: b.machine, path: b.path, pinned: b.pinned ?? library.paths[key]?.pinned, deleted: !!b.deleted, updatedAt: Date.now() };
      return Response.json({ library, sync: 'ok' });
    },
    '/api/codex': () => Response.json({ codex, models: [['gpt-6.3-astra', 'GPT-6.3-Astra'], ['gpt-6.2-astra', 'GPT-6.2-Astra'], ['gpt-6.2-sol', 'GPT-6.2-Sol'], ['gpt-6-luna', 'GPT-6-Luna']].map(([value, displayName]) => ({ value, displayName, description: 'Model mẫu', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] })) }),
    '/api/path-check': async (req) => Response.json({ ok: true, path: ((await req.json()) as any).path }),
    '/api/file/:token/*': (req) => /\.csv$/.test(new URL(req.url).pathname)
      ? new Response(reportCsv, { headers: { 'content-type': 'text/csv; charset=utf-8' } })
      : new Response(reportHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    '/public/*': (req) => new Response(Bun.file(new URL('../web' + new URL(req.url).pathname, import.meta.url))),
  },
  fetch(req, server) {
    if (new URL(req.url).pathname === '/ws' && server.upgrade(req)) return;
    return Response.json({});
  },
  websocket: {
    open(ws) {
      ws.subscribe('all');
      send(ws, { type: 'sessions', sessions });
      send(ws, { type: 'library', library, sync: 'ok' });
      send(ws, { type: 'usage', usage });
      send(ws, { type: 'codex', codex });
      send(ws, { type: 'permission', ask });
      send(ws, { type: 'permission', ask: question });
      // Session khác vừa xong lượt: thẻ báo trong app.
      setTimeout(() => send(ws, { type: 'result', sessionId: 's3', ok: true, durationMs: 134_000 }), 1200);
    },
    message() {},
  },
  development: true,
});
console.log(`ClaudeMon preview: http://127.0.0.1:${port}/#A/s1`);
