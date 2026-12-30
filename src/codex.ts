// Session ChatGPT chạy bằng Codex, qua `codex app-server` (JSON-RPC trên stdio, đúng giao thức app Codex dùng).
//
// Một tiến trình app-server cho cả agent, mở khi cần và tự mở lại nếu chết. Mỗi session ClaudeMon là một thread của Codex,
// lưu ở ~/.codex nên app Codex cũng thấy, và ngược lại. CodexSession có cùng mặt ngoài với LiveSession (sessions.ts) để
// agent.ts dùng chung mọi đường API. Đăng nhập, cấu hình, MCP, skill đều theo Codex trên máy; ClaudeMon không giữ token.
// Kiểu dữ liệu đầy đủ của giao thức: codex app-server generate-ts --experimental --out <thư mục>.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { z } from 'zod';
import { toBlocks } from './normalize.ts';
import type {
  Attachment,
  Block,
  ChatMessage,
  CodexInfo,
  ContextInfo,
  Effort,
  LiveState,
  McpServerInfo,
  ModelOption,
  PermissionAsk,
  ServerEvent,
  SessionMeta,
  SlashCommandInfo,
  UiPermissionMode,
} from './protocol.ts';
import { EFFORT_LEVELS } from './protocol.ts';
import { RouteGate } from './route.ts';
import { buildContent, CLAUDEMON_INSTRUCTIONS, claudemonTools, type Decision } from './sessions.ts';

// ---------- Tìm codex ----------

// codex trên PATH (npm), không có thì bản đi kèm app Codex: thư mục con đổi tên mỗi lần app cập nhật, lấy bản mới nhất.
export function findCodex(): string | null {
  const env = process.env.CLAUDEMON_CODEX;
  if (env && existsSync(env)) return env;
  const root = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin');
  try {
    const found = readdirSync(root)
      .map((d) => join(root, d, 'codex.exe'))
      .filter((p) => existsSync(p))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (found[0]) return found[0];
  } catch {
    // chưa cài app Codex
  }
  return Bun.which('codex');
}

// ---------- Đổi mục của Codex sang tin của ClaudeMon ----------

const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

function imageBlock(src: string): any | null {
  const data = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(src);
  if (data) return { type: 'image', source: { type: 'base64', media_type: data[1], data: data[2] } };
  try {
    const type = IMAGE_MIME[extname(src).toLowerCase()];
    if (!type || statSync(src).size > 20 * 1024 * 1024) return null;
    return { type: 'image', source: { type: 'base64', media_type: type, data: readFileSync(src).toString('base64') } };
  } catch {
    return null;
  }
}

// App Codex tự chèn vài khối ngữ cảnh vào tin người dùng; không phải chữ người dùng gõ nên bỏ khi hiện.
const cleanUserText = (t: string) => t.replace(/<(in-app-browser-context|environment_context)\b[\s\S]*?<\/\1>/g, '').trim();

const shellText = (item: any): string => {
  const acts = (item.commandActions ?? []).map((a: any) => a.command).filter(Boolean);
  if (acts.length === 1) return acts[0];
  // "…\powershell.exe" -Command "lệnh" → lệnh
  const m = /^(?:"[^"]+"|\S+)\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c)\s+(["'])([\s\S]*)\1$/i.exec(item.command ?? '');
  return m ? m[2] : (item.command ?? '');
};

interface Converted {
  role: 'user' | 'assistant';
  content: any[];
  // Kết quả của tool, thành một tin riêng như Claude Code.
  result?: { text: string; isError?: boolean; images?: any[] };
}

function convert(item: any): Converted | null {
  const tool = (name: string, input: unknown, result?: Converted['result']): Converted => ({
    role: 'assistant',
    content: [{ type: 'tool_use', id: item.id, name, input }],
    result,
  });
  switch (item.type) {
    case 'userMessage':
      return {
        role: 'user',
        content: item.content
          .map((c: any) =>
            c.type === 'text' ? { type: 'text', text: cleanUserText(c.text) } : c.type === 'image' ? imageBlock(c.url ?? '') : c.type === 'localImage' ? imageBlock(c.path) : null,
          )
          .filter(Boolean),
      };
    case 'agentMessage':
    case 'plan':
      return { role: 'assistant', content: [{ type: 'text', text: item.text }] };
    case 'reasoning':
      return { role: 'assistant', content: [{ type: 'thinking', thinking: (item.summary ?? []).join('\n\n') }] };
    case 'commandExecution':
      return tool('Shell', { command: shellText(item) }, {
        text: item.aggregatedOutput ?? (item.status === 'declined' ? 'Người dùng từ chối' : ''),
        isError: item.status === 'declined' || item.status === 'failed' || !!item.exitCode,
      });
    case 'fileChange': {
      const files = item.changes.map((c: any) => c.path);
      return tool('Edit', { file_path: files.join(', ') }, {
        text: item.status === 'declined' ? 'Người dùng từ chối' : item.changes.map((c: any) => `${c.kind?.type ?? 'update'} ${c.path}\n${c.diff}`).join('\n\n'),
        isError: item.status === 'declined' || item.status === 'failed',
      });
    }
    case 'mcpToolCall': {
      const content = item.result?.content ?? [];
      return tool(`mcp__${item.server}__${item.tool}`, item.arguments ?? {}, {
        text: item.error?.message ?? content.map((c: any) => (c?.type === 'text' ? c.text : '')).filter(Boolean).join('\n'),
        isError: item.status === 'failed',
        images: content.filter((c: any) => c?.type === 'image' && c.data).map((c: any) => imageBlock(`data:${c.mimeType ?? 'image/png'};base64,${c.data}`)),
      });
    }
    case 'dynamicToolCall':
      return tool(`mcp__claudemon__${item.tool}`, item.arguments ?? {}, {
        text: (item.contentItems ?? []).map((c: any) => c.text ?? '').join('\n'),
        isError: item.success === false,
      });
    case 'webSearch':
      return tool('WebSearch', { query: item.query || item.action?.url || item.action?.query || '' }, { text: '' });
    case 'imageView':
      return tool('ViewImage', { path: item.path }, { text: '', images: [imageBlock(String(item.path))].filter(Boolean) });
    case 'imageGeneration': {
      if (item.savedPath) return tool('mcp__claudemon__send_user_file', { files: [item.savedPath] }, { text: '' });
      const img = item.result ? imageBlock(`data:image/png;base64,${item.result}`) : null;
      return img ? { role: 'assistant', content: [img] } : null;
    }
    case 'collabAgentToolCall':
      return tool('Agent', { description: item.prompt || item.tool }, { text: item.status ?? '', isError: item.status === 'failed' });
    default:
      return null;
  }
}

// Xoá tệp phải nói rõ là xoá ngay ở câu hỏi duyệt; nhiều loại lẫn nhau thì nêu đủ.
export function changeVerb(changes: any[]): string {
  const verbs = { add: 'tạo', update: 'sửa', delete: 'xoá' } as Record<string, string>;
  return [...new Set(changes.map((c) => verbs[c.kind?.type] ?? 'sửa'))].join(', ') || 'sửa';
}

// started: mục vừa bắt đầu, chưa có kết quả.
export function itemMessages(item: any, cwd: string, turnAt?: number, started = false): ChatMessage[] {
  const c = convert(item);
  if (!c) return [];
  const out: ChatMessage[] = [];
  const add = (id: string, role: ChatMessage['role'], content: any[], at?: number) => {
    const blocks: Block[] = toBlocks(content, cwd);
    if (blocks.length) out.push(at ? { id, role, blocks, at } : { id, role, blocks });
  };
  add(item.clientId || item.id, c.role, c.content, item.startedAtMs ?? turnAt);
  if (c.result && !started) {
    const content = [...(c.result.text ? [{ type: 'text', text: c.result.text }] : []), ...(c.result.images ?? [])];
    add(`${item.id}:r`, 'user', [{ type: 'tool_result', tool_use_id: item.id, content, is_error: c.result.isError }], item.completedAtMs ?? turnAt);
  }
  return out;
}

// ---------- Chế độ quyền ----------

// Tên chế độ dùng chung với Claude Code; ở Codex là cặp "khi nào hỏi" + "được đụng tới đâu".
export function policyOf(mode: UiPermissionMode) {
  const workspace = { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  switch (mode) {
    case 'bypassPermissions':
      return { approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' } };
    case 'plan':
      return { approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
    case 'auto':
      return { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: workspace };
    case 'acceptEdits':
      return { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: workspace };
    default:
      return { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandboxPolicy: workspace };
  }
}

// ---------- Tiến trình app-server ----------

export interface CodexThread {
  id: string;
  title: string;
  cwd: string;
  gitBranch?: string;
  createdAt: number;
  updatedAt: number;
}

// Tool của ClaudeMon chỉ dành cho session trợ lý / nhật ký do Claude chạy: không đưa cho Codex.
const SKIP_TOOLS = new Set(['todo_report', 'brief_write', 'assistant_digest', 'habits_report', 'habits_mark', 'worklog_digest']);

const SUBAGENTS = ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'];

const INIT_TIMEOUT = 20_000;
const CALL_TIMEOUT = 60_000;

export class Codex {
  readonly sessions = new Map<string, CodexSession>();
  readonly contexts = new Map<string, ContextInfo>();
  private proc: Bun.Subprocess<'pipe', 'pipe', 'ignore'> | null = null;
  private starting: Promise<void> | null = null;
  private seq = 0;
  private waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  private known = new Map<string, CodexThread>();
  private listAt = 0;
  private listing: Promise<CodexThread[]> | null = null;
  private modelCache: { at: number; models: ModelOption[] } | null = null;
  // Lượt trên thread tạm đang chờ xong (mở cửa sổ, tự chọn model): id thread → chữ đã trả và báo kết quả.
  private oneshots = new Map<string, { text: string; done: (turn: any) => void }>();
  private state: CodexInfo = { available: false, windows: [] };

  constructor(
    private onInfo: (i: CodexInfo) => void,
    private onList: () => void,
    // Rút gọn câu hỏi đầu thành tên khi thread chưa có tên.
    private shorten: (text: string) => string,
  ) {
    process.on('exit', () => this.proc?.kill());
  }

  info(): CodexInfo {
    return this.state;
  }

  private setInfo(patch: Partial<CodexInfo>) {
    this.state = { ...this.state, ...patch };
    this.onInfo(this.state);
  }

  // Đọc tài khoản và hạn mức. Không ném lỗi: chưa cài / chưa đăng nhập thì available = false.
  async refresh(): Promise<CodexInfo> {
    try {
      const { account } = await this.call('account/read', {});
      if (!account) {
        this.setInfo({ available: false, error: 'Codex chưa đăng nhập trên máy này: mở app Codex hoặc chạy codex login' });
        return this.state;
      }
      this.setInfo({ available: true, email: account.email ?? undefined, plan: account.planType ?? undefined, error: undefined });
      if (account.type === 'chatgpt') this.setLimits((await this.call('account/rateLimits/read', {})).rateLimits);
    } catch (e) {
      this.setInfo({ error: (e as Error).message, ...(findCodex() ? {} : { available: false }) });
    }
    return this.state;
  }

  // Chỉ đọc hạn mức (không tốn hạn mức, không mở cửa sổ). Ném lỗi khi không đọc được.
  async readLimits() {
    this.setLimits((await this.call('account/rateLimits/read', { excludeResetCreditDetails: true })).rateLimits);
  }

  // Mở cửa sổ 5 giờ bằng một lượt tí hon: thread tạm (không lưu, không hiện trong danh sách), model rẻ nhất.
  async poke(model?: string): Promise<void> {
    await this.oneshot('.', { system: 'Reply with exactly: OK', model, timeoutMs: 90_000 });
  }

  // Một lượt trên thread tạm (không lưu, không hiện trong danh sách), không tool; trả chữ cuối cùng. Mặc định model rẻ nhất.
  async oneshot(prompt: string, o: { system: string; schema?: Record<string, unknown>; model?: string; timeoutMs: number }): Promise<string> {
    const pick = o.model ?? (await this.models()).find((m) => /luna|mini|nano/i.test(m.value))?.value;
    const { thread } = await this.call('thread/start', {
      ephemeral: true,
      cwd: tmpdir(),
      model: pick,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      baseInstructions: o.system,
      environments: [],
    });
    let timer: Timer | undefined;
    try {
      const done = new Promise<void>((ok, fail) => {
        timer = setTimeout(() => fail(new Error(`Codex không trả lời sau ${o.timeoutMs / 1000} giây`)), o.timeoutMs);
        this.oneshots.set(thread.id, { text: '', done: (turn) => (turn.status === 'completed' ? ok() : fail(new Error(turn.error?.message ?? 'Codex báo lỗi'))) });
      });
      // Lỗi ở turn/start ném ra trước khi chờ done: đừng để done thành lỗi không ai bắt.
      done.catch(() => {});
      await this.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: prompt, text_elements: [] }], effort: 'low', ...(o.schema ? { outputSchema: o.schema } : {}) });
      await done;
      return this.oneshots.get(thread.id)?.text ?? '';
    } finally {
      clearTimeout(timer);
      this.oneshots.delete(thread.id);
      void this.call('thread/unsubscribe', { threadId: thread.id }).catch(() => {});
    }
  }

  // Các tệp rollout của một thread và của những agent con nó gọi, để quy ra giá (src/cost.ts).
  async rollouts(id: string): Promise<{ path: string; sub: boolean }[]> {
    const { thread } = await this.call('thread/read', { threadId: id });
    const out = thread.path ? [{ path: thread.path as string, sub: false }] : [];
    let cursor: string | null = null;
    do {
      const r: any = await this.call('thread/list', { ancestorThreadId: id, sourceKinds: SUBAGENTS, limit: 100, cursor }).catch(() => ({ data: [] }));
      for (const t of r.data) if (t.path) out.push({ path: t.path, sub: true });
      cursor = r.nextCursor ?? null;
    } while (cursor);
    return out;
  }

  private setLimits(r: any) {
    if (!r || (r.limitId && r.limitId !== 'codex')) return;
    const label = (m: number | null) => (!m ? '?' : m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`);
    const windows = [r.primary, r.secondary]
      .filter(Boolean)
      .map((w: any) => ({ label: label(w.windowDurationMins), mins: w.windowDurationMins ?? undefined, percent: w.usedPercent, resetsAt: w.resetsAt ? w.resetsAt * 1000 : undefined }));
    if (windows.length) this.setInfo({ windows, fetchedAt: Date.now() });
  }

  // ---------- JSON-RPC ----------

  private write(m: unknown) {
    if (!this.proc) throw new Error('Codex không chạy');
    this.proc.stdin.write(JSON.stringify(m) + '\n');
    this.proc.stdin.flush();
  }

  private request(method: string, params: unknown, ms = CALL_TIMEOUT): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`Codex không trả lời (${method})`));
      }, ms);
      this.waiting.set(id, {
        ok: (v) => (clearTimeout(timer), resolve(v)),
        fail: (e) => (clearTimeout(timer), reject(e)),
      });
      try {
        this.write({ id, method, params });
      } catch (e) {
        clearTimeout(timer);
        this.waiting.delete(id);
        reject(e as Error);
      }
    });
  }

  async call(method: string, params: unknown): Promise<any> {
    await this.start();
    return this.request(method, params);
  }

  respond(id: unknown, result: unknown) {
    try {
      this.write({ id, result });
    } catch {
      // tiến trình vừa chết: yêu cầu cũng mất theo
    }
  }

  private start(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = this.launch().catch((e) => {
      this.starting = null;
      this.proc?.kill();
      this.proc = null;
      throw e;
    });
    return this.starting;
  }

  private async launch() {
    const exe = findCodex();
    if (!exe) throw new Error('Máy này chưa cài Codex');
    const proc = Bun.spawn([exe, 'app-server'], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', windowsHide: true });
    this.proc = proc;
    void this.pump(proc);
    void proc.exited.then((code) => this.died(proc, code));
    const r = await this.request(
      'initialize',
      { clientInfo: { name: 'claudemon', title: 'ClaudeMon', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } },
      INIT_TIMEOUT,
    );
    this.write({ method: 'initialized' });
    this.state.version = /\/(\d[\w.-]*)/.exec(r.userAgent ?? '')?.[1];
  }

  private died(proc: unknown, code: number) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.starting = null;
    const err = new Error(`Codex vừa thoát (mã ${code}), gửi lại tin để chạy tiếp`);
    for (const w of this.waiting.values()) w.fail(err);
    this.waiting.clear();
    for (const s of [...this.sessions.values()]) s.lost(err.message);
  }

  private async pump(proc: Bun.Subprocess<'pipe', 'pipe', 'ignore'>) {
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let n: number;
      while ((n = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, n).trim();
        buf = buf.slice(n + 1);
        if (!line) continue;
        try {
          this.receive(JSON.parse(line));
        } catch (e) {
          console.error('[codex]', (e as Error).message);
        }
      }
    }
  }

  private receive(m: any) {
    if (m.id !== undefined && !m.method) {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) w?.fail(new Error(m.error.message ?? 'Codex báo lỗi'));
      else w?.ok(m.result);
      return;
    }
    const p = m.params ?? {};
    const s = p.threadId ? this.sessions.get(p.threadId) : undefined;
    if (m.id !== undefined) {
      if (!s || !s.onRequest(m.id, m.method, p)) this.write({ id: m.id, error: { code: -32601, message: 'ClaudeMon không hỗ trợ yêu cầu này' } });
      return;
    }
    switch (m.method) {
      case 'account/rateLimits/updated':
        // Bản báo thiếu cửa sổ chính thì bỏ qua, lần đọc sau có đủ.
        return p.rateLimits?.primary ? this.setLimits(p.rateLimits) : undefined;
      case 'account/updated':
      case 'account/login/completed':
        this.modelCache = null;
        return void this.refresh();
      case 'turn/completed':
        this.oneshots.get(p.threadId)?.done(p.turn);
        break;
      case 'item/completed': {
        const o = this.oneshots.get(p.threadId);
        if (o && p.item.type === 'agentMessage') o.text = p.item.text;
        break;
      }
      case 'thread/name/updated':
        this.listAt = 0;
        return this.onList();
      case 'thread/tokenUsage/updated': {
        const used = p.tokenUsage?.last?.totalTokens;
        const max = p.tokenUsage?.modelContextWindow;
        if (used && max) this.contexts.set(p.threadId, { used, max, percent: Math.min(100, Math.round((used / max) * 1000) / 10), estimated: false });
        return s?.emitMeta();
      }
    }
    s?.onNotice(m.method, p);
  }

  // ---------- Danh sách, lịch sử ----------

  private toThread(t: any): CodexThread {
    return {
      id: t.id,
      title: t.name || this.shorten(cleanUserText(t.preview ?? '')) || '(chưa có tiêu đề)',
      cwd: String(t.cwd ?? '').replace(/^\\\\\?\\/, ''),
      gitBranch: t.gitInfo?.branch ?? undefined,
      createdAt: t.createdAt * 1000,
      updatedAt: t.updatedAt * 1000,
    };
  }

  // Các thread gần nhất. Codex lỗi thì trả danh sách lần trước, không làm hỏng danh sách session Claude.
  async threads(fresh = false): Promise<CodexThread[]> {
    if (!this.state.available) return [];
    if (!fresh && Date.now() - this.listAt < 3000) return [...this.known.values()];
    this.listing ??= (async () => {
      try {
        const next = new Map<string, CodexThread>();
        let cursor: string | null = null;
        do {
          const r: any = await this.call('thread/list', { limit: 100, sortKey: 'updated_at', cursor });
          for (const t of r.data) next.set(t.id, this.toThread(t));
          cursor = r.nextCursor;
        } while (cursor && next.size < 300);
        this.known = next;
        this.listAt = Date.now();
      } catch (e) {
        console.error('[codex] danh sách', (e as Error).message);
      }
      return [...this.known.values()];
    })().finally(() => (this.listing = null));
    return this.listing;
  }

  // Id thread của Codex là UUID v7, session Claude Code là v4.
  owns = (id: string) => this.sessions.has(id) || this.known.has(id) || /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(id);

  async cwdOf(id: string): Promise<string | undefined> {
    const hit = this.sessions.get(id)?.cwd ?? this.known.get(id)?.cwd;
    if (hit) return hit;
    return this.toThread((await this.call('thread/read', { threadId: id })).thread).cwd;
  }

  async messages(id: string): Promise<ChatMessage[]> {
    const cwd = (await this.cwdOf(id)) ?? '';
    const out: ChatMessage[] = [];
    let cursor: string | null = null;
    do {
      const r: any = await this.call('thread/turns/list', { threadId: id, limit: 50, cursor, sortDirection: 'asc', itemsView: 'full' }).catch((e) => {
        // Thread vừa tạo, chưa có lượt nào ghi xuống đĩa.
        if (this.sessions.has(id)) return { data: [] };
        throw e;
      });
      for (const turn of r.data) {
        const at = turn.startedAt ? turn.startedAt * 1000 : undefined;
        for (const item of turn.items) out.push(...itemMessages(item, cwd, at, item.status === 'inProgress'));
      }
      cursor = r.nextCursor ?? null;
    } while (cursor);
    return out;
  }

  async models(): Promise<ModelOption[]> {
    if (this.modelCache && Date.now() - this.modelCache.at < 60 * 60_000) return this.modelCache.models;
    const { data } = await this.call('model/list', {});
    const models = data
      .filter((m: any) => !m.hidden)
      // Mặc định của Codex lên đầu: giao diện lấy model đầu cho session mới.
      .sort((a: any, b: any) => Number(b.isDefault) - Number(a.isDefault))
      .map((m: any) => ({
        value: m.model,
        displayName: m.displayName,
        description: m.description,
        efforts: m.supportedReasoningEfforts.map((e: any) => e.reasoningEffort).filter((e: Effort) => EFFORT_LEVELS.includes(e)),
      }));
    this.modelCache = { at: Date.now(), models };
    return models;
  }

  async skills(cwd: string): Promise<{ name: string; description: string; path: string }[]> {
    const r = await this.call('skills/list', { cwds: [cwd] });
    return (r.data?.[0]?.skills ?? []).filter((s: any) => s.enabled);
  }

  async commands(cwd: string): Promise<SlashCommandInfo[]> {
    return [
      { name: 'compact', description: 'Thu gọn lịch sử để giải phóng context', builtin: true },
      ...(await this.skills(cwd)).map((s) => ({ name: s.name, description: s.description })),
    ];
  }

  async rename(id: string, name: string) {
    await this.call('thread/name/set', { threadId: id, name });
    this.listAt = 0;
  }

  // Codex không có Thùng rác: đưa vào mục lưu trữ của Codex, khôi phục được trong app Codex.
  async archive(id: string) {
    await this.call('thread/archive', { threadId: id });
    this.known.delete(id);
  }

  // ---------- Mở session ----------

  // Hai tin gửi liền nhau vào một thread chưa chạy: tin sau dùng chung session đang mở dở, không mở thêm cái nữa.
  private opening = new Map<string, Promise<CodexSession>>();
  open(...args: Parameters<Codex['launchThread']>): Promise<CodexSession> {
    const id = args[0].id;
    if (!id) return this.launchThread(...args);
    const hit = this.sessions.get(id) ?? this.opening.get(id);
    if (hit) return Promise.resolve(hit);
    const p = this.launchThread(...args).finally(() => this.opening.delete(id));
    this.opening.set(id, p);
    return p;
  }

  async launchThread(
    o: { id?: string; cwd: string; mode: UiPermissionMode; model?: string; effort?: Effort },
    emit: (e: ServerEvent) => void,
    onEnd: (s: CodexSession) => void,
  ): Promise<CodexSession> {
    const policy = policyOf(o.mode);
    const common = {
      cwd: o.cwd,
      model: o.model,
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      sandbox: { dangerFullAccess: 'danger-full-access', readOnly: 'read-only', workspaceWrite: 'workspace-write' }[policy.sandboxPolicy.type],
    };
    let r: any;
    if (o.id) r = await this.call('thread/resume', { ...common, threadId: o.id, excludeTurns: true });
    else {
      const tools = claudemonTools(o.cwd, '').filter((t) => !SKIP_TOOLS.has(t.name));
      r = await this.call('thread/start', {
        ...common,
        developerInstructions: CLAUDEMON_INSTRUCTIONS,
        dynamicTools: tools.map((t) => {
          const { $schema: _, ...inputSchema } = z.toJSONSchema(z.object(t.inputSchema)) as Record<string, unknown>;
          return { type: 'function', name: t.name, description: t.description, inputSchema };
        }),
      });
    }
    const s = new CodexSession(this, r.thread.id, o.cwd, { mode: o.mode, model: o.model ?? r.model, effort: o.effort ?? r.reasoningEffort ?? undefined }, emit, onEnd);
    this.sessions.set(s.id, s);
    return s;
  }
}

// ---------- Một session đang mở ----------

interface Waiting {
  ask: PermissionAsk;
  rpcId: unknown;
  reply: (d: Decision) => unknown;
}

export class CodexSession {
  readonly provider = 'codex' as const;
  readonly unattended = false;
  state: LiveState = 'idle';
  live = true;
  model?: string;
  effort?: Effort;
  mode: UiPermissionMode;
  turnStartedAt?: number;
  private turnId: string | null = null;
  private pending = new Map<string, Waiting>();
  // Thay đổi tệp đang chờ duyệt: yêu cầu duyệt chỉ ghi id của mục.
  private items = new Map<string, any>();
  // Gửi lần lượt: tin sau chờ turn/start của tin trước có mã lượt rồi mới chen vào.
  private sending: Promise<void> = Promise.resolve();
  // Giữ tin đầu trong lúc tự chọn model (route.ts).
  readonly route = new RouteGate(this);

  constructor(
    private codex: Codex,
    readonly id: string,
    readonly cwd: string,
    o: { mode: UiPermissionMode; model?: string; effort?: Effort },
    private emit: (e: ServerEvent) => void,
    private onEnd: (s: CodexSession) => void,
  ) {
    this.mode = o.mode;
    this.model = o.model;
    this.effort = EFFORT_LEVELS.includes(o.effort as Effort) ? o.effort : undefined;
  }

  get pendingAsks(): PermissionAsk[] {
    return [...this.pending.values()].map((p) => p.ask);
  }

  meta(): SessionMeta {
    return { model: this.model, effort: this.effort, mode: this.mode, context: this.codex.contexts.get(this.id), route: this.route.info };
  }

  emitMeta() {
    this.emit({ type: 'meta', sessionId: this.id, meta: this.meta() });
  }

  private setState(state: LiveState) {
    this.state = state;
    this.emit({ type: 'state', sessionId: this.id, state, live: this.live, turnStartedAt: this.turnStartedAt });
  }

  send(text: string, clientId?: string, attachments: Attachment[] = [], shell: string[] = []) {
    const id = clientId || crypto.randomUUID();
    const content = buildContent(this.id, text, attachments, shell);
    this.turnStartedAt ??= Date.now();
    this.setState(this.pending.size ? 'requires_action' : 'running');
    this.emit({ type: 'message', sessionId: this.id, message: { id, role: 'user', blocks: toBlocks(content, this.cwd), at: Date.now() } });
    this.route.push(() => {
      this.sending = this.sending.then(() => this.submit(id, text, content)).catch((e) => this.failTurn((e as Error).message));
    });
  }

  private async submit(clientUserMessageId: string, text: string, content: ReturnType<typeof buildContent>) {
    if (!this.live) return;
    if (text.trim() === '/compact') return void (await this.codex.call('thread/compact/start', { threadId: this.id }));
    const blocks: any[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const input: any[] = blocks.map((b) =>
      b.type === 'image' ? { type: 'image', url: `data:${b.source.media_type};base64,${b.source.data}` } : { type: 'text', text: b.text, text_elements: [] },
    );
    // "/tên-skill …" chọn từ danh sách lệnh: Codex gọi skill bằng $tên kèm đường dẫn.
    const slash = /^\/(\S+)/.exec(text);
    const skill = slash && (await this.codex.skills(this.cwd).catch(() => [])).find((s) => s.name === slash[1]);
    if (skill) {
      for (const i of input) if (i.type === 'text' && i.text.startsWith(slash![0])) i.text = `$${i.text.slice(1)}`;
      input.push({ type: 'skill', name: skill.name, path: skill.path });
    }
    if (this.turnId) {
      try {
        await this.codex.call('turn/steer', { threadId: this.id, clientUserMessageId, input, expectedTurnId: this.turnId });
        return;
      } catch {
        // Lượt vừa xong ngay trước đó: mở lượt mới.
      }
    }
    this.turnStartedAt ??= Date.now();
    this.setState('running');
    const r = await this.codex.call('turn/start', {
      threadId: this.id,
      clientUserMessageId,
      input,
      model: this.model,
      effort: this.effort,
      ...policyOf(this.mode),
    });
    // Lượt rất ngắn có thể đã xong trước khi có câu trả lời này.
    if (this.state !== 'idle') this.turnId = r.turn.id;
  }

  private failTurn(error: string) {
    this.turnId = null;
    this.turnStartedAt = undefined;
    this.setState('idle');
    this.emit({ type: 'result', sessionId: this.id, ok: false, error });
  }

  async interrupt() {
    // Tin chưa tới Codex: chỉ cần bỏ đi.
    if (this.route.drop()) {
      this.failTurn('error_during_execution');
      return this.emitMeta();
    }
    await this.sending;
    if (this.turnId) await this.codex.call('turn/interrupt', { threadId: this.id, turnId: this.turnId });
  }

  // Áp dụng từ lượt kế tiếp (turn/start mang theo cả ba).
  async setMode(mode: UiPermissionMode) {
    this.mode = mode;
    this.emitMeta();
  }
  async setModel(model: string) {
    this.model = model;
    this.emitMeta();
  }
  async setEffort(effort: Effort) {
    this.effort = effort;
    this.emitMeta();
  }

  commands() {
    return this.codex.commands(this.cwd);
  }
  async contextUsage() {
    return this.codex.contexts.get(this.id);
  }
  // Codex quản lý MCP trong cấu hình của nó.
  async mcpStatus(): Promise<McpServerInfo[]> {
    return [];
  }
  async mcpReconnect() {}
  async mcpToggle() {}

  close() {
    if (!this.live) return;
    this.route.drop();
    for (const p of this.pending.values()) this.codex.respond(p.rpcId, p.reply({ allow: false }));
    const turnId = this.turnId;
    void (async () => {
      if (turnId) await this.codex.call('turn/interrupt', { threadId: this.id, turnId });
      await this.codex.call('thread/unsubscribe', { threadId: this.id });
    })().catch(() => {});
    this.end();
  }

  // Tiến trình app-server chết giữa chừng.
  lost(error: string) {
    if (this.state !== 'idle') this.emit({ type: 'error', sessionId: this.id, error });
    this.end();
  }

  private end() {
    for (const id of [...this.pending.keys()]) this.settle(id);
    this.live = false;
    this.turnId = null;
    this.turnStartedAt = undefined;
    this.codex.sessions.delete(this.id);
    this.setState('idle');
    this.onEnd(this);
  }

  // ---------- Sự kiện từ Codex ----------

  onNotice(method: string, p: any) {
    switch (method) {
      case 'turn/started':
        this.turnId = p.turn.id;
        this.turnStartedAt ??= Date.now();
        if (this.state === 'idle') this.setState('running');
        break;
      case 'item/agentMessage/delta':
        this.emit({ type: 'delta', sessionId: this.id, text: p.delta });
        break;
      case 'item/started':
        if (p.item.type === 'fileChange') this.items.set(p.item.id, p.item);
        if (['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall'].includes(p.item.type)) this.show(p.item, true);
        break;
      case 'item/completed':
        this.items.delete(p.item.id);
        // Tin người dùng đã hiện lúc gửi.
        if (p.item.type !== 'userMessage') this.show(p.item);
        break;
      case 'turn/completed': {
        const { status, error, durationMs } = p.turn;
        this.turnId = null;
        this.turnStartedAt = undefined;
        this.items.clear();
        this.emit({
          type: 'result',
          sessionId: this.id,
          ok: status === 'completed',
          // Cùng mã với Claude Code: giao diện không báo khi người dùng tự dừng.
          error: status === 'completed' ? undefined : status === 'interrupted' ? 'error_during_execution' : (error?.message ?? 'Codex báo lỗi'),
          durationMs: durationMs ?? undefined,
        });
        this.setState('idle');
        break;
      }
      case 'serverRequest/resolved':
        for (const [id, w] of this.pending) if (w.rpcId === p.requestId) this.settle(id);
        break;
      case 'thread/closed':
        if (this.live) this.end();
        break;
    }
  }

  private show(item: any, started = false) {
    for (const message of itemMessages(item, this.cwd, Date.now(), started)) this.emit({ type: 'message', sessionId: this.id, message });
  }

  // Yêu cầu Codex gửi sang, phải trả lời. false = không biết loại này.
  onRequest(rpcId: unknown, method: string, p: any): boolean {
    const ask = (toolName: string, input: Record<string, unknown>, reply: Waiting['reply'], o: { title?: string; description?: string; always?: boolean } = {}) => {
      const requestId = crypto.randomUUID();
      const a: PermissionAsk = { requestId, sessionId: this.id, toolName, input, title: o.title, description: o.description, canAlwaysAllow: !!o.always };
      this.pending.set(requestId, { ask: a, rpcId, reply });
      this.setState('requires_action');
      this.emit({ type: 'permission', ask: a });
      return true;
    };
    const decision = (d: Decision) => ({ decision: d.allow ? (d.always ? 'acceptForSession' : 'accept') : 'decline' });
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const host = p.networkApprovalContext?.host;
        return ask('Bash', { command: shellText(p) || (host ? `Truy cập mạng: ${host}` : '') }, decision, {
          title: host ? `ChatGPT muốn truy cập ${host}` : 'ChatGPT muốn chạy lệnh',
          description: p.reason ?? undefined,
          always: true,
        });
      }
      case 'item/fileChange/requestApproval': {
        const changes = this.items.get(p.itemId)?.changes ?? [];
        return ask('Edit', { file_path: changes.map((c: any) => c.path).join(', ') || (p.grantRoot ?? ''), diff: changes.map((c: any) => c.diff).join('\n') }, decision, {
          title: `ChatGPT muốn ${changeVerb(changes)} tệp`,
          description: p.reason ?? undefined,
          always: true,
        });
      }
      case 'item/permissions/requestApproval':
        return ask('Permissions', p.permissions ?? {}, (d) => ({ permissions: d.allow ? p.permissions : {}, scope: d.always ? 'session' : 'turn' }), {
          title: 'ChatGPT xin thêm quyền',
          description: p.reason ?? undefined,
          always: true,
        });
      case 'item/tool/requestUserInput':
        return ask(
          'AskUserQuestion',
          { questions: p.questions.map((q: any) => ({ header: q.header, question: q.question, options: q.options ?? [] })) },
          (d) => ({ answers: Object.fromEntries(p.questions.map((q: any) => [q.id, { answers: d.allow && d.answers?.[q.question] ? [d.answers[q.question]] : [] }])) }),
        );
      case 'mcpServer/elicitation/request': {
        // Chỉ duyệt được yêu cầu có / không; biểu mẫu bắt điền thì từ chối để Codex không treo.
        if (p.mode === 'url' || p.requestedSchema?.required?.length) {
          this.codex.respond(rpcId, { action: 'decline', content: null, _meta: null });
          return true;
        }
        return ask(`mcp__${p.serverName}__`, {}, (d) => ({ action: d.allow ? 'accept' : 'decline', content: d.allow ? {} : null, _meta: null }), { title: p.message });
      }
      case 'item/tool/call':
        void this.runTool(p.tool, p.arguments).then((r) => this.codex.respond(rpcId, r));
        return true;
      default:
        return false;
    }
  }

  private async runTool(name: string, args: unknown) {
    const out = (text: string, success: boolean) => ({ contentItems: [{ type: 'inputText', text }], success });
    const t = claudemonTools(this.cwd, this.id).find((x) => x.name === name && !SKIP_TOOLS.has(name));
    if (!t) return out(`Không có tool ${name}`, false);
    try {
      const r = await t.handler(z.object(t.inputSchema).parse(args ?? {}), {});
      return out(r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'), !r.isError);
    } catch (e) {
      return out((e as Error).message, false);
    }
  }

  answer(requestId: string, d: Decision): boolean {
    const w = this.pending.get(requestId);
    if (!w) return false;
    this.codex.respond(w.rpcId, w.reply(d));
    this.settle(requestId);
    return true;
  }

  private settle(requestId: string) {
    if (!this.pending.delete(requestId)) return;
    this.emit({ type: 'permission_done', sessionId: this.id, requestId });
    if (!this.pending.size && this.state === 'requires_action') this.setState('running');
  }
}
