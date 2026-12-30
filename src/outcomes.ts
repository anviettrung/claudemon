// Kết quả thật của các session: câu Claude trả lời cuối mỗi lượt và commit của người dùng trong một khoảng thời gian.
//
// Sự kiện thói quen (habits.ts) chỉ có câu người dùng gõ, nên trước đây nhật ký và bản tin không biết việc đã xong hay chưa.
// Mỗi máy tự đọc transcript và kho git của nó (GET /api/worklog/outcomes), máy trợ lý gộp lại. Chỉ đọc, không lưu gì.
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cleanPrompt } from './habits.ts';
import type { Outcomes } from './protocol.ts';

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
// Giữ đầu (kết luận) và đuôi (việc còn lại, câu hỏi) của câu trả lời.
const clipMiddle = (s: string, head: number, tail: number) => (s.length > head + tail + 3 ? `${s.slice(0, head)} … ${s.slice(-tail)}` : s);

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n');
}

// Câu trả lời cuối của từng câu người dùng gõ. Khoá: uuid của câu gõ (trùng HabitEvent.u).
export function repliesOf(jsonl: string, since: number, until: number, out: Outcomes['replies'] = {}): Outcomes['replies'] {
  let cur = '';
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.isSidechain || !e.uuid) continue;
    const content = e.message?.content;
    if (e.type === 'assistant') {
      const text = cur ? oneLine(textOf(content)) : '';
      if (text) out[cur] = clipMiddle(text, 260, 140);
      continue;
    }
    if (e.type !== 'user' || e.isMeta || e.isCompactSummary || e.toolUseResult) continue;
    if (Array.isArray(content) && content.some((b: any) => b?.type === 'tool_result')) continue;
    const raw = textOf(content);
    // Thông báo tác vụ nền: vẫn là lượt của câu gõ trước.
    if (!raw || raw.startsWith('<task-notification>')) continue;
    if (raw.startsWith('[Request interrupted by user')) {
      if (cur) out[cur] = `${out[cur] ?? ''} [bị ngắt giữa chừng]`.trim();
      continue;
    }
    if (raw.includes('<command-name>') || !cleanPrompt(raw)) {
      cur = '';
      continue;
    }
    const t = Date.parse(e.timestamp);
    cur = t >= since && t < until ? (e.uuid as string) : '';
  }
  return out;
}

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const p = Bun.spawn(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'ignore', windowsHide: true, timeout: 15_000 });
    const text = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? text.trim() : '';
  } catch {
    return '';
  }
}

export async function commitsOf(cwds: string[], since: number, until: number): Promise<Outcomes['commits']> {
  const seen = new Set<string>();
  const out: Outcomes['commits'] = [];
  for (const cwd of new Set(cwds)) {
    if (!cwd || !existsSync(cwd)) continue;
    // Worktree của cùng một kho chỉ tính một lần.
    const common = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!common || seen.has(common.toLowerCase())) continue;
    seen.add(common.toLowerCase());
    const email = await git(cwd, ['config', 'user.email']);
    if (!email) continue;
    const log = await git(cwd, ['log', '--branches', '--remotes', '--no-merges', '--fixed-strings', `--author=${email}`, `--since=${new Date(since).toISOString()}`, `--until=${new Date(until).toISOString()}`, '-n', '60', '--format=%ct%x09%s']);
    const repo = common.replace(/[\\/]\.git$/i, '').split(/[\\/]/).pop() ?? cwd;
    const subjects = new Set<string>();
    for (const line of log.split('\n')) {
      const [ct, ...rest] = line.split('\t');
      const x = rest.join(' ').trim();
      if (!x || subjects.has(x)) continue;
      subjects.add(x);
      out.push({ repo, t: Number(ct) * 1000, x: x.slice(0, 160) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

export async function localOutcomes(cwds: string[], since: number, until: number): Promise<Outcomes> {
  const root = join(homedir(), '.claude', 'projects');
  const replies: Outcomes['replies'] = {};
  if (existsSync(root))
    for (const rel of new Bun.Glob('*/*.jsonl').scanSync({ cwd: root, onlyFiles: true })) {
      const full = join(root, rel);
      try {
        if (statSync(full).mtimeMs < since) continue;
        repliesOf(await Bun.file(full).text(), since, until, replies);
      } catch (e) {
        console.error('[outcomes] lỗi đọc', rel, e);
      }
    }
  return { replies, commits: await commitsOf(cwds, since, until) };
}
