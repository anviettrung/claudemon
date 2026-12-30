// Lệnh terminal người dùng tự chạy từ ClaudeMon (gõ "!lệnh" trong ô nhắn), như chế độ bash của Claude Code:
// chạy ngay trong thư mục của session, không qua Claude. Kết quả hiện cho mọi thiết bị đang xem và nằm chờ;
// tin kế tiếp gửi cho Claude sẽ kèm các lệnh đã xong (thẻ <bash-input> / <bash-stdout> như Claude Code ghi).
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import type { ServerEvent, ShellRunInfo } from './protocol.ts';

const WIN = process.platform === 'win32';
export const SHELL_NAME = WIN ? 'PowerShell' : 'bash';

// Giữ tối đa chừng này ký tự output mỗi lệnh: phần đầu và phần cuối, bỏ khúc giữa.
const MAX_OUTPUT = 30_000;
const HEAD = 4_000;
// Lệnh chạy quá lâu thì tự dừng (lệnh treo chờ nhập, server chạy mãi).
const MAX_RUN_MS = 30 * 60_000;
// Lệnh đã xong mà không gửi cho Claude: giữ trong bộ nhớ chừng này rồi bỏ.
const KEEP_MS = 12 * 3600_000;
const EMIT_EVERY_MS = 300;

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g;

interface Run {
  info: ShellRunInfo;
  proc?: Subprocess;
  raw: string;
  tail: string;
  timer?: ReturnType<typeof setTimeout>;
  script?: string;
}

// PowerShell 5.1: chạy bằng -EncodedCommand thì lỗi ra stderr dạng CLIXML khó đọc; ghi ra tệp .ps1 (UTF-8 có BOM)
// rồi chạy bằng -File thì lỗi là chữ thường. Cuối tệp trả mã thoát của lệnh ngoài (git, bun…) hoặc 1 nếu cmdlet cuối lỗi.
function spawnArgs(command: string, id: string): { cmd: string[]; script?: string } {
  if (!WIN) return { cmd: ['bash', '-lc', command] };
  const dir = join(tmpdir(), 'claudemon-shell');
  mkdirSync(dir, { recursive: true });
  const script = join(dir, `${id}.ps1`);
  const pre = "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8\n";
  const post = '\nif ($LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 }\n';
  writeFileSync(script, '﻿' + pre + command + post, 'utf8');
  return { cmd: ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], script };
}

// Nội dung gửi kèm tin cho Claude, cùng dạng Claude Code ghi khi chạy "!lệnh" trong CLI.
export function shellContext(r: ShellRunInfo): string {
  let out = r.output.trimEnd();
  if (r.killed) out += '\n(lệnh bị dừng giữa chừng)';
  else if (r.error) out += `\n(không chạy được: ${r.error})`;
  else if (r.exitCode) out += `\n(exit code ${r.exitCode})`;
  return `<bash-input>${r.command}</bash-input>\n<bash-stdout>${out}</bash-stdout><bash-stderr></bash-stderr>`;
}

export class Shells {
  private runs = new Map<string, Run>();

  constructor(private emit: (e: ServerEvent) => void) {
    setInterval(() => this.prune(), 30 * 60_000).unref?.();
  }

  start(sessionId: string, cwd: string, command: string): ShellRunInfo {
    const id = crypto.randomUUID();
    const info: ShellRunInfo = { id, sessionId, command, cwd, shell: SHELL_NAME, startedAt: Date.now(), output: '' };
    const run: Run = { info, raw: '', tail: '' };
    this.runs.set(id, run);
    try {
      const { cmd, script } = spawnArgs(command, id);
      run.script = script;
      run.proc = Bun.spawn(cmd, {
        cwd,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, NO_COLOR: '1', GIT_PAGER: 'cat', PAGER: 'cat' },
        windowsHide: true,
      });
    } catch (err) {
      this.finish(run, null, (err as Error).message);
      return info;
    }
    const proc = run.proc;
    const killTimer = setTimeout(() => this.kill(id), MAX_RUN_MS);
    void Promise.all([this.read(run, proc.stdout as ReadableStream<Uint8Array>), this.read(run, proc.stderr as ReadableStream<Uint8Array>)])
      .then(() => proc.exited)
      .then((code) => this.finish(run, run.info.killed ? null : code))
      .catch((err) => this.finish(run, null, (err as Error).message))
      .finally(() => clearTimeout(killTimer));
    this.emit({ type: 'shell', run: info });
    return info;
  }

  kill(id: string): boolean {
    const r = this.runs.get(id);
    if (!r?.proc || r.info.endedAt !== undefined) return false;
    r.info.killed = true;
    // Dừng cả cây tiến trình (powershell → git → …), không chỉ tiến trình ngoài cùng.
    if (WIN) Bun.spawn(['taskkill', '/PID', String(r.proc.pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore', windowsHide: true });
    else r.proc.kill('SIGTERM');
    return true;
  }

  // Bỏ khỏi context: không gửi kèm cho Claude nữa (đang chạy thì dừng luôn).
  drop(id: string): boolean {
    const r = this.runs.get(id);
    if (!r || r.info.sent) return false;
    this.kill(id);
    r.info.dropped = true;
    this.emit({ type: 'shell', run: r.info });
    this.runs.delete(id);
    return true;
  }

  get(id: string): ShellRunInfo | undefined {
    return this.runs.get(id)?.info;
  }

  // Lệnh đang chạy hoặc đã xong mà chưa gửi cho Claude, của một session.
  pending(sessionId: string): ShellRunInfo[] {
    return [...this.runs.values()].map((r) => r.info).filter((i) => i.sessionId === sessionId && !i.sent && !i.dropped);
  }

  // Lấy các lệnh đã xong để gửi kèm tin; lệnh còn chạy để lại cho tin sau.
  take(sessionId: string): string[] {
    const out: string[] = [];
    for (const r of [...this.runs.values()].sort((a, b) => a.info.startedAt - b.info.startedAt)) {
      const i = r.info;
      if (i.sessionId !== sessionId || i.sent || i.dropped || i.endedAt === undefined) continue;
      out.push(shellContext(i));
      i.sent = true;
      this.emit({ type: 'shell', run: i });
      this.runs.delete(i.id);
    }
    return out;
  }

  private async read(run: Run, stream: ReadableStream<Uint8Array>) {
    const dec = new TextDecoder('utf-8');
    for await (const chunk of stream as any as AsyncIterable<Uint8Array>) this.append(run, dec.decode(chunk, { stream: true }));
    this.append(run, dec.decode());
  }

  private append(run: Run, text: string) {
    if (!text) return;
    if (!run.info.truncated) {
      run.raw += text;
      if (run.raw.length > MAX_OUTPUT) {
        run.info.truncated = true;
        run.tail = run.raw.slice(-(MAX_OUTPUT - HEAD));
        run.raw = run.raw.slice(0, HEAD);
      }
    } else run.tail = (run.tail + text).slice(-(MAX_OUTPUT - HEAD));
    run.timer ??= setTimeout(() => {
      run.timer = undefined;
      this.update(run);
      if (run.info.endedAt === undefined) this.emit({ type: 'shell', run: run.info });
    }, EMIT_EVERY_MS);
  }

  private update(run: Run) {
    const text = run.info.truncated ? `${run.raw}\n… (bỏ bớt khúc giữa) …\n${run.tail}` : run.raw;
    let out = text.replace(ANSI, '').replace(/\r\n/g, '\n');
    // Lỗi PowerShell chỉ vào tệp .ps1 tạm: đổi thành chữ "lệnh" cho dễ đọc.
    if (run.script) out = out.split(run.script).join('lệnh');
    run.info.output = out;
  }

  private finish(run: Run, code: number | null, error?: string) {
    if (run.info.endedAt !== undefined) return;
    if (run.timer) clearTimeout(run.timer);
    run.timer = undefined;
    this.update(run);
    run.info.endedAt = Date.now();
    run.info.exitCode = code;
    if (error) run.info.error = error;
    run.proc = undefined;
    if (run.script) rmSync(run.script, { force: true });
    if (this.runs.has(run.info.id)) this.emit({ type: 'shell', run: run.info });
  }

  private prune() {
    const now = Date.now();
    for (const [id, r] of this.runs) if (r.info.endedAt !== undefined && now - r.info.endedAt > KEEP_MS) this.runs.delete(id);
  }
}
