// Chốt chặn cho session trợ lý tự chạy lúc người dùng vắng (src/assistant.ts).
//
// Không ai ngồi duyệt quyền, nên session tự chạy cho phép mọi tool trừ những việc khó đảo ngược hoặc đi ra ngoài máy:
// push / deploy / gửi tin cho người khác / tiêu tiền / xoá hàng loạt / đổi nhánh trong thư mục người dùng đang làm.
// Áp ở hook PreToolUse (chạy cả khi settings của người dùng cho phép sẵn) và ở canUseTool.
// Trả lý do chặn (đưa lại cho Claude để nó ghi vào báo cáo), hoặc null nếu được làm.

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

// Lệnh shell bị chặn: [mẫu, lý do].
const SHELL_RULES: [RegExp, string][] = [
  [/\bgit\s+(?:-C\s+\S+\s+)?push\b/i, 'git push'],
  [/\bgit\s+(?:-C\s+\S+\s+)?reset\s+--hard\b/i, 'git reset --hard'],
  [/\bgit\s+(?:-C\s+\S+\s+)?clean\b/i, 'git clean'],
  [/\bgit\s+(?:-C\s+\S+\s+)?(?:checkout|switch)\b/i, 'đổi nhánh trong thư mục người dùng (dùng git worktree add)'],
  [/\bgit\s+(?:-C\s+\S+\s+)?restore\b/i, 'git restore'],
  [/\bgit\s+(?:-C\s+\S+\s+)?stash\b/i, 'git stash'],
  [/\bgit\s+(?:-C\s+\S+\s+)?branch\s+(?:-D|-d|--delete|-m|-M)\b/i, 'xoá / đổi tên nhánh'],
  [/\bgit\s+(?:-C\s+\S+\s+)?(?:rebase|merge|cherry-pick|revert|tag|filter-branch)\b/i, 'viết lại lịch sử / nhánh người dùng'],
  [/\bgit\s+(?:-C\s+\S+\s+)?config\b(?!\s+(?:--get|-l|--list)\b)/i, 'git config'],
  [/\bgit\s+(?:-C\s+\S+\s+)?worktree\s+remove\b/i, 'git worktree remove'],
  [/\brm\s+(?:-\w*[rR]\w*\s+)*-\w*[rR]|\brm\s+-\w*f\w*[rR]/, 'xoá đệ quy (rm -r)'],
  [/\bRemove-Item\b[^|;]*-Recurse/i, 'xoá đệ quy (Remove-Item -Recurse)'],
  [/\b(?:rmdir|rd)\s+\/s\b|\bdel\s+\/s\b|\bformat\s+[a-z]:/i, 'xoá hàng loạt'],
  [/\b(?:shutdown|Stop-Computer|Restart-Computer|logoff)\b/i, 'tắt / khởi động lại máy'],
  [/\b(?:npm|bun|pnpm|yarn)\s+publish\b|\bdotnet\s+nuget\s+push\b/i, 'publish gói'],
  [/\bgh\s+(?:pr|release|issue|repo|gist)\s+(?:create|merge|close|edit|comment|delete|review|reopen)\b/i, 'thao tác GitHub ghi'],
  [/\bgh\s+api\b[^|;]*(?:-X\s*|--method\s+)(?:POST|PUT|PATCH|DELETE)/i, 'gh api ghi'],
  [/\bglab\s+(?:mr|issue|release)\s+(?:create|merge|close|update|note|delete)\b/i, 'thao tác GitLab ghi'],
  [/\bcurl\b[^|;]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data\b|\s-d\s|\s-F\s|--form\b|--upload-file|\s-T\s)/i, 'gửi dữ liệu ra ngoài (curl)'],
  [/\bInvoke-(?:WebRequest|RestMethod)\b[^|;]*-Method\s+['"]?(?:Post|Put|Patch|Delete)/i, 'gửi dữ liệu ra ngoài'],
  [/\b(?:schtasks|Register-ScheduledTask|Unregister-ScheduledTask|Stop-ScheduledTask|Start-ScheduledTask)\b/i, 'Scheduled Task'],
  [/\breg\s+(?:add|delete|import)\b|\bSet-ItemProperty\b[^|;]*HK(?:LM|CU)/i, 'sửa registry'],
  [/\b(?:winget|choco|scoop)\s+(?:install|uninstall|upgrade)\b/i, 'cài / gỡ phần mềm'],
  [/\btailscale\b|\bnetsh\b/i, 'cấu hình mạng'],
  [/\/api\/agent\/restart|\bsetup[\\/]install\.(?:ps1|cmd)\b/i, 'khởi động lại ClaudeMon / chạy bộ cài'],
  [/\b(?:Stop-Process|taskkill)\b/i, 'tắt tiến trình'],
];

// Tệp không được ghi: cấu hình Claude, khoá, danh tính git.
const PROTECTED_PATHS = /[\\/]\.claude[\\/](?:settings[^\\/]*\.json|\.credentials\.json)$|[\\/]\.claude\.json$|[\\/]\.ssh[\\/]|[\\/]\.gitconfig|[\\/]\.git[\\/](?:config|hooks[\\/])|\.env(?:\.|$)/i;

// Tool có sẵn của Claude Code không được dùng khi tự chạy.
const BLOCKED_TOOLS: Record<string, string> = {
  CronCreate: 'đặt lịch chạy',
  CronDelete: 'xoá lịch chạy',
  RemoteTrigger: 'kích hoạt từ xa',
  SendMessage: 'nhắn session khác',
  SendToProject: 'gửi sang dự án khác',
  SendToProjectContext: 'gửi sang dự án khác',
  EnterWorktree: 'đổi thư mục làm việc của session',
};

// Skill không được gọi: đặt lịch, sửa cấu hình. Thêm skill đẩy code, deploy... của mình ở assistant.block.skills (machines.json).
const BLOCKED_SKILLS = new Set(['schedule', 'loop', 'update-config']);

// Tool MCP ngoài ClaudeMon: chỉ cho tool đọc. Tên tool (phần sau mcp__<server>__) bắt đầu bằng động từ đọc thì được.
const MCP_READ = /^(?:get|list|search|read|query|fetch|describe|view|whoami|export|download|look|guide|notion-(?:fetch|search|get|query|list|view))(?:_|-|$)/i;
// Server MCP cấm hẳn (tên tool nghe như chỉ đọc nhưng vẫn ghi được): assistant.block.mcpServers.
const BLOCKED_MCP = new Set<string>();

export function configureGuard(block?: { skills?: string[]; mcpServers?: string[] }) {
  for (const s of block?.skills ?? []) BLOCKED_SKILLS.add(s.replace(/^\//, ''));
  for (const s of block?.mcpServers ?? []) BLOCKED_MCP.add(s);
}

function inputText(input: unknown, key: string): string {
  const v = (input as Record<string, unknown> | null)?.[key];
  return typeof v === 'string' ? v : '';
}

export function unattendedBlock(toolName: string, input: unknown): string | null {
  if (SHELL_TOOLS.has(toolName)) {
    const cmd = inputText(input, 'command');
    for (const [re, why] of SHELL_RULES) if (re.test(cmd)) return why;
    return null;
  }
  if (toolName in BLOCKED_TOOLS) return BLOCKED_TOOLS[toolName];
  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'NotebookEdit') {
    const p = inputText(input, 'file_path') || inputText(input, 'notebook_path');
    return PROTECTED_PATHS.test(p) ? `ghi tệp cấu hình / khoá (${p})` : null;
  }
  if (toolName === 'Skill') {
    const s = inputText(input, 'skill').replace(/^.*:/, '');
    return BLOCKED_SKILLS.has(s) ? `skill /${s}` : null;
  }
  if (toolName.startsWith('mcp__')) {
    if (toolName.startsWith('mcp__claudemon__')) return null;
    const [, server, ...rest] = toolName.split('__');
    if (BLOCKED_MCP.has(server)) return `server MCP ${server}`;
    const name = rest.join('__');
    return MCP_READ.test(name) ? null : `tool ghi ra ngoài (${toolName.replace(/^mcp__/, '')})`;
  }
  return null;
}

export const unattendedDenyMessage = (why: string) =>
  `Bị chặn ở chế độ tự làm lúc người dùng vắng: ${why}. Không thử lại bằng cách khác; ghi việc này vào báo cáo ` +
  `(todo_report) để người dùng tự làm hoặc duyệt khi thức dậy.`;
