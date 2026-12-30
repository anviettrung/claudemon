// Ghi lại thói quen làm việc với Claude trên máy này, để tìm câu hay hỏi lại và việc hay làm tay lặp đi lặp lại.
//
// Quét ~/.claude/projects/*/*.jsonl (mọi session: ClaudeMon, CLI, Claude desktop) và ~/.claude/history.jsonl (lịch sử
// gõ của CLI), rút ra các sự kiện gọn rồi lưu riêng ở habits.state.json (gitignore, riêng từng máy). Session bị xoá
// (Thùng rác, "Xoá session cũ") thì sự kiện vẫn còn, nên dữ liệu tích luỹ được lâu. Chỉ đọc, không gửi đi đâu ngoài
// agent của các máy trong tailnet. Phân tích (gom nhóm, xếp hạng) ở habits-analyze.ts, chạy cả trên agent lẫn giao diện.
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import type { HabitEvent } from './protocol.ts';

const RETAIN_MS = 400 * 86_400_000;
const MAX_EVENTS = 80_000;
const MAX_TEXT = 1500;

interface FileMark {
  size: number;
  mtime: number;
}

interface State {
  v: 1;
  files: Record<string, FileMark>;
  events: HabitEvent[];
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// Chữ người dùng gõ: bỏ phần Claude Code / ClaudeMon chèn vào (system-reminder, ảnh, kết quả lệnh local).
export function cleanPrompt(raw: string): string {
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-(stdout|stderr|caveat)>[\s\S]*?<\/local-command-\1>/g, '')
    .replace(/\[Image #\d+\]|\[Pasted text #\d+[^\]]*\]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

// Tóm tắt đầu vào tool cho một dòng duyệt quyền.
function inputSummary(name: string, input: any): string {
  if (!input || typeof input !== 'object') return name;
  const v = input.command ?? input.file_path ?? input.path ?? input.url ?? input.pattern ?? input.skill ?? input.description;
  return typeof v === 'string' ? `${name}: ${clip(v.replace(/\s+/g, ' '), 200)}` : name;
}

export class HabitStore {
  private st: State = { v: 1, files: {}, events: [] };
  private seen = new Set<string>();
  private scanning: Promise<void> | null = null;
  private dirty = false;
  scannedAt = 0;
  private readonly root = join(homedir(), '.claude', 'projects');
  private readonly history = join(homedir(), '.claude', 'history.jsonl');
  private readonly temp = tmpdir().toLowerCase();

  constructor(private path: string) {}

  async init() {
    if (existsSync(this.path)) {
      try {
        const j = (await Bun.file(this.path).json()) as State;
        if (j?.v === 1 && Array.isArray(j.events)) this.st = { v: 1, files: j.files ?? {}, events: j.events };
      } catch (e) {
        console.error('[habits] không đọc được', this.path, e);
      }
    }
    for (const e of this.st.events) this.seen.add(e.u);
  }

  events(since = 0): HabitEvent[] {
    return since ? this.st.events.filter((e) => e.t >= since) : this.st.events;
  }

  // Quét các tệp đã đổi từ lần trước. Gọi chồng nhau thì dùng chung một lượt.
  scan(): Promise<void> {
    this.scanning ??= this.doScan().finally(() => (this.scanning = null));
    return this.scanning;
  }

  private add(e: HabitEvent) {
    if (this.seen.has(e.u)) return;
    this.seen.add(e.u);
    this.st.events.push(e);
    this.dirty = true;
  }

  // Phiên do chương trình khác mở bằng Agent SDK (vd tool tự động) chạy trong thư mục tạm: không phải người gõ.
  private skipCwd(cwd: string) {
    return !cwd || cwd.toLowerCase().startsWith(this.temp);
  }

  private async doScan() {
    const t0 = Date.now();
    let files = 0;
    if (existsSync(this.root)) {
      for (const rel of new Bun.Glob('*/*.jsonl').scanSync({ cwd: this.root, onlyFiles: true })) {
        const full = join(this.root, rel);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        const mark = this.st.files[rel];
        if (mark && mark.size === st.size && mark.mtime === st.mtimeMs) continue;
        try {
          await this.scanSession(full);
          files++;
        } catch (e) {
          console.error('[habits] lỗi đọc', rel, e);
        }
        this.st.files[rel] = { size: st.size, mtime: st.mtimeMs };
        this.dirty = true;
      }
    }
    await this.scanHistory();
    // Bỏ dấu tệp đã mất (session bị xoá) để state không phình; sự kiện của chúng vẫn giữ.
    for (const rel of Object.keys(this.st.files)) if (rel !== '~history' && !existsSync(join(this.root, rel))) delete this.st.files[rel];
    const cutoff = Date.now() - RETAIN_MS;
    if (this.st.events.length > MAX_EVENTS || this.st.events.some((e) => e.t < cutoff)) {
      this.st.events.sort((a, b) => a.t - b.t);
      this.st.events = this.st.events.filter((e) => e.t >= cutoff).slice(-MAX_EVENTS);
      this.seen = new Set(this.st.events.map((e) => e.u));
      this.dirty = true;
    }
    if (this.dirty) {
      await Bun.write(this.path, JSON.stringify(this.st));
      this.dirty = false;
    }
    this.scannedAt = Date.now();
    if (files) console.log(`[habits] quét ${files} tệp, ${this.st.events.length} sự kiện, ${Date.now() - t0} ms`);
  }

  private async scanSession(full: string) {
    const text = await Bun.file(full).text();
    // tool_use_id → tên và đầu vào, để biết lần duyệt quyền tay là cho tool nào.
    const uses = new Map<string, { name: string; input: any }>();
    for (const line of text.split('\n')) {
      if (!line || (!line.includes('"type":"user"') && !line.includes('"type":"assistant"'))) continue;
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.isSidechain || !e.uuid || !e.sessionId) continue;
      const t = Date.parse(e.timestamp);
      const cwd: string = e.cwd ?? '';
      if (!Number.isFinite(t) || this.skipCwd(cwd)) continue;
      const base = { t, s: e.sessionId as string, c: cwd };
      const content = e.message?.content;

      if (e.type === 'assistant') {
        if (!Array.isArray(content)) continue;
        for (const b of content) {
          if (b?.type !== 'tool_use' || !b.id) continue;
          uses.set(b.id, { name: b.name, input: b.input });
          if (b.name === 'Bash' && typeof b.input?.command === 'string')
            this.add({ ...base, k: 'c', u: b.id, x: clip(b.input.command.trim(), 400) });
          else if (b.name === 'Skill' && typeof b.input?.skill === 'string') this.add({ ...base, k: 's', u: b.id, x: b.input.skill, o: 'claude' });
          else if (typeof b.name === 'string' && b.name.startsWith('mcp__')) this.add({ ...base, k: 'm', u: b.id, x: b.name });
        }
        continue;
      }

      // Tin của người dùng hoặc kết quả tool.
      if (Array.isArray(content) && content.some((b: any) => b?.type === 'tool_result')) {
        const d = e.permissionDecision;
        if (d && typeof d.source === 'string' && d.source.startsWith('user')) {
          const id = content.find((b: any) => b?.type === 'tool_result')?.tool_use_id;
          const use = id ? uses.get(id) : undefined;
          // Trả lời câu hỏi / duyệt kế hoạch không phải duyệt quyền.
          if (use && (use.name === 'AskUserQuestion' || use.name === 'ExitPlanMode')) continue;
          this.add({ ...base, k: 'a', u: `a:${e.uuid}`, x: use ? inputSummary(use.name, use.input) : '(không rõ tool)', o: d.decision });
        }
        continue;
      }
      if (e.isMeta || e.isCompactSummary || e.toolUseResult) continue;
      const raw = textOf(content);
      if (!raw) continue;
      if (raw.startsWith('<task-notification>')) continue;
      if (raw.startsWith('[Request interrupted by user')) {
        this.add({ ...base, k: 'i', u: e.uuid, x: '' });
        continue;
      }
      const cmd = raw.match(/<command-name>\/?([^<]+)<\/command-name>/);
      if (cmd) {
        const args = raw.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim();
        this.add({ ...base, k: 's', u: e.uuid, x: cmd[1].trim(), o: 'user', ...(args ? { a: clip(args, 300) } : {}) });
        continue;
      }
      if (raw.includes('<local-command-stdout>') && !cleanPrompt(raw)) continue;
      const x = cleanPrompt(raw);
      if (!x) continue;
      const src = e.entrypoint === 'cli' ? 'cli' : e.entrypoint === 'claude-desktop' ? 'desktop' : 'sdk';
      this.add({ ...base, k: 'p', u: e.uuid, x: clip(x, MAX_TEXT), o: src, ...(e.turnPosition?.promptIndex === 0 ? { f: 1 } : {}) });
    }
  }

  // Lịch sử gõ của CLI: có cả câu thuộc session đã xoá từ lâu. Câu đã có từ .jsonl (cùng session, cùng chữ) thì bỏ.
  private async scanHistory() {
    if (!existsSync(this.history)) return;
    const st = statSync(this.history);
    const mark = this.st.files['~history'];
    if (mark && mark.size === st.size && mark.mtime === st.mtimeMs) return;
    const have = new Set(this.st.events.filter((e) => e.k === 'p').map((e) => `${e.s}|${e.x.slice(0, 80)}`));
    // Lệnh / đã có từ .jsonl (cùng session, cùng tên, lệch nhau dưới 2 phút) thì bỏ.
    const slash = this.st.events.filter((e) => e.k === 's' && e.o === 'user');
    const dupSlash = (s: string, name: string, t: number) => slash.some((e) => e.s === s && e.x === name && Math.abs(e.t - t) < 120_000);
    for (const line of (await Bun.file(this.history).text()).split('\n')) {
      if (!line) continue;
      let h: any;
      try {
        h = JSON.parse(line);
      } catch {
        continue;
      }
      const raw = typeof h.display === 'string' ? h.display.trim() : '';
      const t = Number(h.timestamp);
      const cwd = typeof h.project === 'string' ? h.project : '';
      if (!raw || !Number.isFinite(t) || this.skipCwd(cwd)) continue;
      const s = typeof h.sessionId === 'string' ? h.sessionId : '';
      const u = `h:${t}`;
      if (raw.startsWith('/')) {
        const [name, ...rest] = raw.slice(1).split(/\s+/);
        if (name && !dupSlash(s, name, t)) this.add({ t, s, c: cwd, k: 's', u, x: name, o: 'user', ...(rest.length ? { a: clip(rest.join(' '), 300) } : {}) });
        continue;
      }
      const x = cleanPrompt(raw);
      if (!x || have.has(`${s}|${x.slice(0, 80)}`)) continue;
      this.add({ t, s, c: cwd, k: 'p', u, x: clip(x, MAX_TEXT), o: 'cli' });
    }
    this.st.files['~history'] = { size: st.size, mtime: st.mtimeMs };
    this.dirty = true;
  }
}
