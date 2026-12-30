// Trợ lý cá nhân: việc cần làm, bản tin sáng, tự làm việc vào giờ trống rồi báo cáo để người dùng duyệt.
//
// - Việc (todos), bản tin (briefs) và lượt tự làm (runs) nằm trong library, nên máy nào, điện thoại nào cũng xem và sửa được.
// - Chỉ một máy làm trợ lý: máy đầu tiên còn sống trong `assistant.machines` (machines.json). Máy sau chỉ làm khi máy trước tắt.
// - Bản tin sáng: tới `briefAt`, chờ nhật ký hôm qua ghi xong (worklog.ts, nguồn sự thật về việc đã xong / còn dở) rồi mở một
//   session (ở thư mục kho ClaudeMon) cho Claude đọc nhật ký (assistant_digest), xếp thứ tự việc hôm nay và ghi bản tin tối đa 5 dòng
//   (brief_write từ chối bản dài). Không có gì để nói thì không mở session, không thông báo.
// - Gợi ý: tối đa 2 việc mới mỗi ngày, 5 việc chờ nhận, quá 3 ngày không nhận thì tự bỏ, trùng việc cũ thì từ chối (worklink.ts).
// - Tự làm: giờ trống = giờ trong ngày người dùng hầu như không gõ gì (học từ lịch sử 28 ngày, tách ngày thường / cuối tuần)
//   và đã im ít nhất `quietMin` phút. Khi đó, nếu hạn mức còn trong ngân sách, mở một session "tự chạy" (guard.ts chặn việc
//   nguy hiểm, không ai duyệt quyền) cho việc đứng đầu danh sách. Claude tự đánh giá có nên làm không, làm xong gọi todo_report.
//   Mỗi lần một việc; hết `maxRunMin` phút thì nhắc viết báo cáo, quá 15 phút nữa thì dừng.
// - Người dùng duyệt từng lượt: Duyệt (việc thành xong), Làm lại (kèm góp ý; lượt sau chạy tiếp đúng session đó), Bỏ; chấm 1–5 sao.
//   Đánh giá cũ được đưa vào tư liệu bản tin và lượt sau để trợ lý học dần.
// - Thông báo (notify): đẩy Web Push như mọi thông báo của ClaudeMon, và gửi thêm lên kênh Discord nếu máy trợ lý có webhook
//   (discord.ts). Tin Discord có link "Xử lí" mở thẳng ClaudeMon để mở session mới xử lí việc đó.
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { COLORS, type Discord, type DiscordMessage } from './discord.ts';
import { cleanPrompt } from './habits.ts';
import { callRefine, cleanRefined, mergeRefined, RAW_MAX, refinePrompt, type Answer } from './refine.ts';
import type { MachineEvents } from './habits-analyze.ts';
import { nextStamp, type LibraryStore } from './library.ts';
import { BRIEF, briefProblem, expiredSuggestions, finishItem, isDoing, statusPatch, SUGGEST, suggestBlocker } from './worklink.ts';
import type { AssistantStatus, Library, LibraryRun, LibraryTodo, MachineInfo, ServerEvent, TaskPriority, UsageInfo } from './protocol.ts';
import type { TodoAddArgs, TodoReportArgs, TodoUpdateArgs } from './sessions.ts';

export interface AssistantConfig {
  // Phải bật rõ (true): trợ lý tự mở session Claude nên tốn hạn mức.
  enabled?: boolean;
  // Thứ tự ưu tiên máy làm trợ lý (tên ngắn). Mặc định: thứ tự trong machines.json.
  machines?: string[];
  briefAt?: string;
  // Người dùng phải im (không gõ gì cho Claude ở mọi máy) ít nhất bấy nhiêu phút.
  quietMin?: number;
  learnDays?: number;
  // Khoảng giờ luôn coi là trống, vd ["12:00-13:15"].
  idleExtra?: string[];
  // Không tự làm khi % hạn mức đã dùng vượt các ngưỡng này.
  budget?: { fiveHour?: number; weekly?: number };
  maxRunMin?: number;
  maxRunsPerDay?: number;
  // true: không tự làm khi cửa sổ 5 giờ đã hết trong giờ nghỉ của wakeup (mở cửa sổ mới làm lệch mốc reset hằng ngày).
  respectQuiet?: boolean;
  model?: string;
  // Model soạn lại việc người dùng tự gõ (refine.ts).
  refineModel?: string;
  // Cấm thêm khi session tự chạy (guard.ts): tên skill, tên server MCP.
  block?: { skills?: string[]; mcpServers?: string[] };
}

export interface LiveLike {
  readonly id: string;
  readonly state: string;
  readonly live: boolean;
  readonly unattended: boolean;
  send(text: string): void;
  interrupt(): Promise<void>;
  close(): void;
}

export interface AssistantDeps {
  self: MachineInfo;
  machines: MachineInfo[];
  appRoot: string;
  // Thư mục để kết quả các lượt tự làm (~/ClaudeMon/assistant).
  outRoot: string;
  library: LibraryStore;
  libraryChanged(): void;
  broadcast(e: ServerEvent): void;
  events(since: number): Promise<{ sources: MachineEvents[]; missing: string[] }>;
  // Nhật ký (worklog.ts): các ngày trước đã ghi xong chưa; một ngày đã được tóm tắt trọn chưa.
  logReady(): boolean;
  logCovered(date: string): boolean;
  // Câu Claude trả lời cuối mỗi lượt, gộp mọi máy (outcomes.ts).
  outcomes(since: number, until: number): Promise<{ replies: Record<string, string> }>;
  usage(): UsageInfo;
  paused(): boolean;
  sessions(): Iterable<LiveLike>;
  live(id: string): LiveLike | undefined;
  // Mở session tự chạy (resume: chạy tiếp session cũ) và gửi tin đầu. Trả sessionId.
  start(cwd: string, text: string, opts: { resume?: string; title: string; model?: string }): string;
  scratch(): string;
  claudePath?: string;
  discord: Discord;
  // Địa chỉ ClaudeMon để đặt trong link Discord (vd https://<máy>.<tailnet>.ts.net); rỗng = không có link.
  baseUrl: string;
  // Hỏi thẳng agent máy khác được không (chỉ khi dùng Tailscale).
  canReachPeers: boolean;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TICK_MS = 2 * MIN;
const TAG = 'trợ-lý';
const PRIORITY_ORDER: Record<TaskPriority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
const RUN_WORD: Record<LibraryRun['status'], string> = { running: 'đang làm', done: 'xong', partial: 'xong một phần', blocked: 'cần bạn', skipped: 'không tự làm', failed: 'lỗi' };
const WEEKDAY = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];

const pad = (n: number) => String(n).padStart(2, '0');
export const localDate = (t = Date.now()) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const hm = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const dm = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
};
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

// "HH:MM" → phút trong ngày.
function minutesOf(text: string | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec((text ?? '').trim());
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 24 * 60 ? v : null;
}

// "yyyy-mm-dd HH:MM" (giờ máy) → epoch ms. Chuỗi rỗng → null (bỏ), sai định dạng → ném lỗi.
export function parseLocalTime(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(t);
  if (!m) throw new Error(`Giờ nhắc sai định dạng "${t}", cần "yyyy-mm-dd HH:MM"`);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 8), Number(m[5] ?? 0)).getTime();
}

export function validDate(text: string | undefined): string | undefined {
  const t = (text ?? '').trim();
  if (!t) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || Number.isNaN(new Date(t).getTime())) throw new Error(`Hạn sai định dạng "${t}", cần yyyy-mm-dd`);
  return t;
}

const isWeekend = (t: number) => {
  const d = new Date(t).getDay();
  return d === 0 || d === 6;
};

export class Assistant {
  readonly cfg: Required<Omit<AssistantConfig, 'model' | 'machines' | 'budget' | 'block'>> & {
    model?: string;
    machines: string[];
    budget: { fiveHour: number; weekly: number };
  };
  private leaderCache: { at: number; leader: string | null } | null = null;
  private idle: { at: number; weekday: number[]; weekend: number[] } | null = null;
  private activity: { at: number; last: number } | null = null;
  private waitReason?: string;
  // Session bản tin đang chạy (trên máy này).
  private briefRun: { session: string; date: string; startedAt: number } | null = null;
  private briefTries = new Map<string, number>();
  // Lúc bắt đầu chờ nhật ký ghi xong cho bản tin của ngày.
  private logWait: { date: string; at: number } | null = null;
  // Lượt đã được nhắc viết báo cáo / đã bị giục (theo id lượt).
  private wrapped = new Set<string>();
  private nudged = new Set<string>();
  private ticking = false;

  constructor(
    config: AssistantConfig,
    private d: AssistantDeps,
  ) {
    this.cfg = {
      enabled: config.enabled === true,
      machines: config.machines?.length ? config.machines : d.machines.map((m) => m.name),
      briefAt: minutesOf(config.briefAt) !== null ? config.briefAt! : '08:30',
      quietMin: config.quietMin ?? 45,
      learnDays: config.learnDays ?? 28,
      idleExtra: config.idleExtra ?? [],
      budget: { fiveHour: config.budget?.fiveHour ?? 60, weekly: config.budget?.weekly ?? 80 },
      maxRunMin: config.maxRunMin ?? 60,
      maxRunsPerDay: config.maxRunsPerDay ?? 6,
      respectQuiet: config.respectQuiet ?? true,
      model: config.model,
      refineModel: config.refineModel ?? 'sonnet',
    };
  }

  private get lib(): Library {
    return this.d.library.lib;
  }

  init() {
    if (!this.cfg.enabled) return;
    // Lượt "đang chạy" của máy này còn sót từ lần agent trước (agent vừa khởi động lại): session đã mất.
    const orphans = this.running().filter(([, r]) => !this.d.live(r.session));
    if (orphans.length)
      void this.save((lib) => {
        for (const [id, r] of orphans)
          lib.runs[id] = { ...r, status: 'failed', summary: r.summary ?? 'Agent ClaudeMon khởi động lại giữa chừng, lượt bị dừng.', endedAt: Date.now(), updatedAt: nextStamp(r.updatedAt) };
      });
    setTimeout(() => void this.tick(), 90_000);
    setInterval(() => void this.tick(), TICK_MS);
  }

  private save(fn: (lib: Library) => void) {
    return this.d.library
      .update((lib) => {
        lib.todos ??= {};
        lib.briefs ??= {};
        lib.runs ??= {};
        fn(lib);
      })
      .then(() => this.d.libraryChanged());
  }

  // ---------- Thông báo ----------

  // Link mở ClaudeMon: trang Trợ lý, một việc, hay hộp "Xử lí" của một việc (do).
  link(todo?: string, act?: 'do'): string {
    return `${this.d.baseUrl}/#assistant${todo ? `/${todo}${act ? `/${act}` : ''}` : ''}`;
  }

  // Thông báo đẩy (push: false = không) và tin Discord (discord: null = không gửi).
  private notify(n: { title: string; body: string; tag: string; url: string; push?: boolean }, discord: Omit<DiscordMessage, 'title'> & { title?: string } | null) {
    if (n.push !== false) this.d.broadcast({ type: 'notice', title: n.title, body: n.body, tag: n.tag, url: n.url });
    if (discord) void this.d.discord.send({ title: n.title, ...discord, url: discord.url ?? (this.d.baseUrl ? `${this.d.baseUrl}${n.url}` : undefined) });
  }

  // Link "Xử lí" cho Discord (chỉ khi biết địa chỉ ClaudeMon).
  private doLinks(ids: string[]): { label: string; url: string }[] {
    if (!this.d.baseUrl) return [];
    return ids.map((id) => ({ label: `Xử lí: ${clip(this.lib.todos?.[id]?.text ?? id, 40)}`, url: this.link(id, 'do') }));
  }

  // Một lượt tự làm vừa kết thúc: báo lên Discord (im lặng, vì thường là lúc người dùng ngủ; bản tin sáng sẽ nhắc lại).
  private runEnded(id: string) {
    const r = this.lib.runs?.[id];
    if (!r || r.status === 'running') return;
    const t = this.lib.todos?.[r.todo];
    const color = r.status === 'done' ? COLORS.done : r.status === 'failed' ? COLORS.failed : COLORS.blocked;
    const took = r.endedAt ? ` · ${Math.max(1, Math.round((r.endedAt - r.startedAt) / MIN))} phút` : '';
    this.notify(
      { title: `🤖 Trợ lý ${RUN_WORD[r.status]}: ${clip(t?.text ?? r.todo, 80)}`, body: clip(oneLine(r.summary ?? ''), 160), tag: `run:${id}`, url: `/#assistant/${r.todo}`, push: false },
      {
        body: [clip(r.summary ?? '', 400), r.output ? `Kết quả: \`${r.output}\`` : ''].filter(Boolean).join('\n\n'),
        color,
        footer: `Máy ${r.machine}${took} · chờ bạn duyệt trên trang Trợ lý`,
        silent: true,
        links: this.d.baseUrl ? [{ label: 'Duyệt trên ClaudeMon', url: this.link(r.todo) }] : [],
      },
    );
  }

  // ---------- Máy trợ lý ----------

  async leader(): Promise<string | null> {
    if (this.leaderCache && Date.now() - this.leaderCache.at < 3 * MIN) return this.leaderCache.leader;
    let leader: string | null = null;
    // Không hỏi được máy khác thì không biết máy nào còn sống: cố định máy đầu danh sách, để hai máy không cùng làm.
    if (!this.d.canReachPeers) return this.cfg.machines[0] ?? null;
    for (const name of this.cfg.machines) {
      if (name === this.d.self.name) {
        leader = name;
        break;
      }
      const m = this.d.machines.find((x) => x.name === name);
      if (!m?.url) continue;
      try {
        const r = await fetch(`${m.url}/api/info`, { signal: AbortSignal.timeout(5000) });
        if (r.ok) {
          leader = name;
          break;
        }
      } catch {}
    }
    this.leaderCache = { at: Date.now(), leader };
    return leader;
  }

  // ---------- Giờ trống ----------

  // Session do trợ lý mở (không tính là người dùng hoạt động).
  private assistantSessions(): Set<string> {
    const out = new Set<string>();
    for (const r of Object.values(this.lib.runs ?? {})) out.add(r.session);
    for (const b of Object.values(this.lib.briefs ?? {})) if (b.session) out.add(b.session);
    if (this.briefRun) out.add(this.briefRun.session);
    return out;
  }

  // Giờ trong ngày người dùng hầu như không gõ gì: trung bình số câu mỗi ngày trong giờ đó < max(0.3, 10% giờ bận nhất).
  private async idleHours() {
    if (this.idle && Date.now() - this.idle.at < 30 * MIN) return this.idle;
    const since = Date.now() - this.cfg.learnDays * DAY;
    const { sources } = await this.d.events(since);
    const mine = this.assistantSessions();
    const count = { weekday: new Array(24).fill(0), weekend: new Array(24).fill(0) };
    let first = Date.now();
    for (const src of sources)
      for (const e of src.events)
        if (e.k === 'p' && e.t >= since && !mine.has(e.s)) {
          count[isWeekend(e.t) ? 'weekend' : 'weekday'][new Date(e.t).getHours()]++;
          first = Math.min(first, e.t);
        }
    // Đếm ngày từ lúc có dữ liệu (máy mới cài chưa đủ learnDays ngày lịch sử).
    const days = { weekday: 0, weekend: 0 };
    const start = new Date(localDate(first) + 'T00:00:00').getTime();
    for (let t = start; t < Date.now(); t += DAY) days[isWeekend(t) ? 'weekend' : 'weekday']++;
    const pick = (kind: 'weekday' | 'weekend') => {
      const avg = count[kind].map((c) => c / Math.max(1, days[kind]));
      const limit = Math.max(0.3, Math.max(...avg) * 0.1);
      return avg.map((a, h) => (a < limit ? h : -1)).filter((h) => h >= 0);
    };
    this.idle = { at: Date.now(), weekday: pick('weekday'), weekend: pick('weekend') };
    return this.idle;
  }

  private inExtra(now: number): boolean {
    const d = new Date(now);
    const cur = d.getHours() * 60 + d.getMinutes();
    return this.cfg.idleExtra.some((r) => {
      const [a, b] = r.split('-').map((x) => minutesOf(x));
      if (a === null || b === null || a === undefined || b === undefined) return false;
      return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
    });
  }

  // Lần cuối người dùng gõ cho Claude ở bất kỳ máy nào (bỏ session của trợ lý).
  private async lastActivity(): Promise<number> {
    if (this.activity && Date.now() - this.activity.at < 2 * MIN) return this.activity.last;
    const { sources } = await this.d.events(Date.now() - 2 * DAY);
    const mine = this.assistantSessions();
    let last = 0;
    for (const src of sources) for (const e of src.events) if (e.k === 'p' && !mine.has(e.s) && e.t > last) last = e.t;
    this.activity = { at: Date.now(), last };
    return last;
  }

  // Lý do chưa được tự làm lúc này; null = được.
  private async blocker(now: number, force = false): Promise<string | null> {
    if (this.d.paused()) return 'hạn mức 5 giờ đã chạm ngưỡng tự dừng';
    const u = this.d.usage();
    if (u.enabled) {
      if (u.phase === 'blocked') return 'đã cạn hạn mức';
      if (this.cfg.respectQuiet && u.phase === 'quiet') return 'cửa sổ 5 giờ đã hết trong giờ nghỉ, chờ mốc mở cửa sổ hằng ngày';
      if ((u.fiveHour ?? 0) >= this.cfg.budget.fiveHour && u.phase === 'active') return `hạn mức 5 giờ đã dùng ${u.fiveHour}% (ngân sách ${this.cfg.budget.fiveHour}%)`;
      if ((u.weekly ?? 0) >= this.cfg.budget.weekly) return `hạn mức tuần đã dùng ${u.weekly}% (ngân sách ${this.cfg.budget.weekly}%)`;
    }
    if (force) return null;
    for (const s of this.d.sessions()) if (!s.unattended && s.state !== 'idle') return 'đang có session của người dùng chạy trên máy này';
    const idle = await this.idleHours();
    const h = new Date(now).getHours();
    if (!(isWeekend(now) ? idle.weekend : idle.weekday).includes(h) && !this.inExtra(now)) return 'đang trong giờ người dùng hay làm việc';
    const last = await this.lastActivity();
    if (now - last < this.cfg.quietMin * MIN) return `người dùng vừa gõ ${Math.round((now - last) / MIN)} phút trước (cần im ${this.cfg.quietMin} phút)`;
    return null;
  }

  // Chỉ xét hạn mức và giờ nghỉ (cho việc chạy theo lịch như tóm tắt nhật ký); null = được mở session.
  budgetBlocker(): Promise<string | null> {
    return this.blocker(Date.now(), true);
  }

  // ---------- Vòng lặp ----------

  async tick() {
    if (!this.cfg.enabled || this.ticking) return;
    this.ticking = true;
    try {
      this.watchRuns();
      if ((await this.leader()) !== this.d.self.name) return;
      await this.remind();
      await this.expireSuggestions();
      await this.maybeBrief();
      await this.maybeRun();
      if (new Date().getHours() === 4) await this.prune();
    } catch (e) {
      console.error('[assistant]', e);
    } finally {
      this.ticking = false;
    }
  }

  private runs(): [string, LibraryRun][] {
    return Object.entries(this.lib.runs ?? {}).filter(([, r]) => !r.deleted);
  }

  private running(): [string, LibraryRun][] {
    return this.runs().filter(([, r]) => r.status === 'running' && r.machine === this.d.self.name);
  }

  // Lượt đang chạy: quá giờ thì nhắc viết báo cáo, quá thêm 15 phút thì dừng; session đã tắt mà chưa báo thì ghi lỗi.
  private watchRuns() {
    const now = Date.now();
    for (const [id, r] of this.running()) {
      const s = this.d.live(r.session);
      if (!s?.live) {
        if (now - r.startedAt > 2 * MIN) void this.finish(id, 'failed', 'Session dừng mà chưa gửi báo cáo.');
        continue;
      }
      const over = now - r.startedAt - this.cfg.maxRunMin * MIN;
      const budget = this.d.paused() || (this.d.usage().weekly ?? 0) >= this.cfg.budget.weekly;
      if ((over > 0 || budget) && !this.wrapped.has(id)) {
        this.wrapped.add(id);
        void s.interrupt().then(() =>
          s.send(
            budget
              ? 'Hạn mức sắp hết: dừng việc đang làm, gọi todo_report ngay với kết quả tới giờ (status partial nếu chưa xong).'
              : `Đã hết ${this.cfg.maxRunMin} phút cho lượt này: dừng lại, gọi todo_report ngay với kết quả tới giờ (status partial nếu chưa xong).`,
          ),
        );
      } else if (over > 15 * MIN) {
        s.close();
        void this.finish(id, 'failed', r.summary ?? 'Quá giờ mà chưa gửi báo cáo, đã dừng session.');
      }
    }
  }

  // Sự kiện của các session trên máy này (gọi từ broadcast của agent).
  onEvent(e: ServerEvent) {
    if (e.type !== 'result') return;
    const now = Date.now();
    if (this.briefRun?.session === e.sessionId) {
      const b = this.lib.briefs?.[this.briefRun.date];
      if (b && !b.deleted && b.session === e.sessionId) {
        this.briefRun = null;
        setTimeout(() => this.d.live(e.sessionId)?.close(), 3000);
      } else if (!this.nudged.has(e.sessionId)) {
        this.nudged.add(e.sessionId);
        this.d.live(e.sessionId)?.send('Chưa có bản tin: gọi brief_write để ghi bản tin hôm nay.');
      } else {
        this.briefRun = null;
        this.d.live(e.sessionId)?.close();
      }
      return;
    }
    const hit = this.running().find(([, r]) => r.session === e.sessionId);
    if (!hit) {
      // Lượt đã báo cáo xong: đóng session để nhả tiến trình.
      const done = this.runs().find(([, r]) => r.session === e.sessionId && r.machine === this.d.self.name && r.endedAt && now - r.endedAt < 10 * MIN);
      if (done && this.d.live(e.sessionId)?.unattended) setTimeout(() => this.d.live(e.sessionId)?.close(), 3000);
      return;
    }
    const [id] = hit;
    if (!this.nudged.has(id)) {
      this.nudged.add(id);
      this.d.live(e.sessionId)?.send(
        'Lượt này chưa có báo cáo. Nếu đã xong hoặc không làm tiếp được, gọi todo_report ngay (đúng một lần). Nếu còn việc thì làm nốt rồi báo cáo.',
      );
    } else if (this.wrapped.has(id)) {
      this.d.live(e.sessionId)?.close();
      void this.finish(id, 'failed', 'Không gửi báo cáo sau khi đã nhắc.');
    }
  }

  private finish(id: string, status: LibraryRun['status'], summary: string) {
    return this.save((lib) => {
      const r = lib.runs[id];
      if (!r || r.status !== 'running') return;
      lib.runs[id] = { ...r, status, summary: r.summary ?? summary, endedAt: Date.now(), updatedAt: nextStamp(r.updatedAt) };
    }).then(() => this.runEnded(id));
  }

  // ---------- Nhắc việc ----------

  private async remind() {
    const now = Date.now();
    const due = Object.entries(this.lib.todos ?? {}).filter(
      ([, t]) => !t.deleted && (t.status === 'open' || t.status === 'suggested') && t.remindAt && t.remindAt <= now && (!t.reminded || t.reminded < t.remindAt),
    );
    if (!due.length) return;
    for (const [id, t] of due)
      this.notify(
        {
          title: `⏰ ${clip(t.text, 80)}`,
          body: t.notes ? clip(oneLine(t.notes), 140) : t.due ? `Hạn ${t.due}` : 'Nhắc việc',
          tag: `todo:${id}:${t.remindAt}`,
          url: `/#assistant/${id}`,
        },
        {
          body: [t.notes ?? '', [t.due ? `Hạn ${t.due}` : '', t.why ? `Nguồn: ${oneLine(t.why)}` : ''].filter(Boolean).join(' · ')].filter(Boolean).join('\n\n'),
          color: COLORS.remind,
          links: this.doLinks([id]),
        },
      );
    await this.save((lib) => {
      for (const [id, t] of due) lib.todos[id] = { ...t, reminded: now, updatedAt: nextStamp(t.updatedAt) };
    });
  }

  // ---------- Bản tin sáng ----------

  private briefTime(now: number) {
    const d = new Date(now);
    const m = minutesOf(this.cfg.briefAt)!;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(m / 60), m % 60).getTime();
  }

  private async maybeBrief() {
    const now = Date.now();
    const date = localDate(now);
    const at = this.briefTime(now);
    if (now < at || this.briefRun) return;
    const b = this.lib.briefs?.[date];
    if (b && !b.deleted) return;
    // Còn lượt tự làm đang chạy thì chờ nó xong để bản tin có kết quả (tối đa 60 phút).
    if (this.running().length && now < at + HOUR) return;
    // Bản tin đọc từ nhật ký: chờ nhật ký các ngày trước ghi xong (tối đa 60 phút).
    if (this.logWait?.date !== date) this.logWait = { date, at: now };
    if (!this.d.logReady() && now - this.logWait.at < HOUR) {
      this.waitReason = 'Bản tin chờ nhật ký ghi xong';
      return;
    }
    if (this.nothingToSay()) {
      await this.save((lib) => void (lib.briefs[date] = { date, machine: this.d.self.name, text: 'Không có việc nào cần làm.', createdAt: now, updatedAt: nextStamp(b?.updatedAt) }));
      return;
    }
    const tries = this.briefTries.get(date) ?? 0;
    if (tries >= 2) return;
    const why = await this.blocker(now, true);
    if (why) {
      this.waitReason = `Bản tin chờ: ${why}`;
      return;
    }
    this.briefTries.set(date, tries + 1);
    this.startBrief(date);
  }

  startBrief(date = localDate()): string {
    const d = new Date(date + 'T00:00:00');
    const prompt = [
      `Soạn bản tin sáng ${WEEKDAY[d.getDay()]} ${dm(d.getTime())}/${d.getFullYear()} cho người dùng. Họ liếc trên điện thoại trong 10 giây và đã phàn nàn bản tin dài, nhiều việc rác, nhắc lại việc đã xong. Thà thiếu còn hơn thừa.`,
      '',
      '1. Gọi assistant_digest. Nhật ký là nguồn sự thật: việc nào nhật ký ghi xong (không có dấu ĐANG LÀM) là đã xong, không nhắc lại, không nghi ngờ.',
      '2. Việc đang mở mà nhật ký cho thấy đã xong: todo_update status done.',
      `3. Gợi ý việc mới bằng todo_add (suggest: true, why một câu, log = mã dòng nhật ký nếu có): tối đa ${SUGGEST.perDay} việc, thường là 0. Chỉ lấy dòng ĐANG LÀM trong nhật ký, hoặc việc người dùng nói rõ là để sau. KHÔNG gợi ý: theo dõi / chờ merge MR, kiểm tra hay xác nhận lại việc đã làm, câu hỏi đã được trả lời, ý tưởng nói thoáng qua, việc giống việc đã bỏ. Tool từ chối thì thôi, đừng đổi chữ để thêm lại.`,
      '4. Xếp thứ tự việc đang mở (status open) bằng todo_update rank, 1 = làm trước; quá hạn / hạn hôm nay lên đầu.',
      `5. Ghi bản tin bằng brief_write: tối đa ${BRIEF.lines} dòng, ${BRIEF.chars} ký tự, không tiêu đề, không chào hỏi:`,
      '   - Tối đa 3 gạch đầu dòng, mỗi dòng một việc nên làm hôm nay, dưới 90 ký tự, lấy từ việc đang mở và dòng ĐANG LÀM. Lý do chỉ ghi khi có hạn.',
      '   - Thêm một dòng "Chờ duyệt: …" nếu có lượt trợ lý tự làm chưa duyệt.',
      '   - Không kể lại hôm qua (đã có trang Nhật ký), không liệt kê gợi ý. Không có việc gì thì ghi đúng một dòng "Không có việc nào cần làm."',
      '6. Ghi xong thì dừng, không trả lời gì thêm.',
    ].join('\n');
    const session = this.d.start(this.d.appRoot, prompt, { title: `Trợ lý · Bản tin ${dm(d.getTime())}`, model: this.cfg.model });
    this.briefRun = { session, date, startedAt: Date.now() };
    console.log(`[assistant] soạn bản tin ${date} (session ${session})`);
    return session;
  }

  // Các ngày gần đây có trong nhật ký, mới nhất trước.
  private logDays(n: number) {
    const from = localDate(Date.now() - n * DAY);
    return Object.values(this.lib.worklog ?? {})
      .filter((w) => !w.deleted && w.date >= from && w.items.length)
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  // Không có gì để nói: không việc mở, không gợi ý, không lượt chờ duyệt, không việc dở, và hôm qua đã có nhật ký.
  private nothingToSay(): boolean {
    return (
      !Object.values(this.lib.todos ?? {}).some((t) => !t.deleted && (t.status === 'open' || t.status === 'suggested')) &&
      !this.runs().some(([, r]) => r.status !== 'running' && !r.review) &&
      !this.logDays(3).some((w) => w.items.some(isDoing)) &&
      this.d.logCovered(localDate(Date.now() - DAY))
    );
  }

  // Gợi ý quá hạn mà không ai nhận: tự bỏ, để danh sách không phình.
  private async expireSuggestions() {
    const ids = expiredSuggestions(this.lib);
    if (!ids.length) return;
    await this.save((lib) => {
      for (const id of ids) lib.todos[id] = { ...lib.todos[id], status: 'dropped', doneAt: Date.now(), doneWhy: `Quá ${SUGGEST.days} ngày chưa nhận`, updatedAt: nextStamp(lib.todos[id].updatedAt) };
    });
    console.log(`[assistant] bỏ ${ids.length} gợi ý quá hạn`);
  }

  // ---------- Tự làm ----------

  // Việc nên làm tiếp: [id việc, lượt cần chạy tiếp (làm lại) nếu có].
  private candidates(): { todo: string; t: LibraryTodo; redo?: [string, LibraryRun]; cwd: string }[] {
    const now = Date.now();
    const runs = this.runs();
    const out: { todo: string; t: LibraryTodo; redo?: [string, LibraryRun]; cwd: string; key: number[] }[] = [];
    for (const [id, t] of Object.entries(this.lib.todos ?? {})) {
      if (t.deleted || t.status !== 'open' || t.auto === 'no') continue;
      // Đang soạn lại hoặc còn thiếu thông tin: chờ người dùng trả lời đã.
      if (t.refine?.state === 'ask' || (t.refine?.state === 'running' && now - t.refine.at < 5 * MIN)) continue;
      const mine = runs.filter(([, r]) => r.todo === id).sort((a, b) => b[1].startedAt - a[1].startedAt);
      const last = mine[0];
      let redo: [string, LibraryRun] | undefined;
      if (last) {
        const [, r] = last;
        if (r.status === 'running') continue;
        if (r.review === 'redo') {
          if (r.machine !== this.d.self.name) continue;
          redo = last;
        } else if (r.status === 'failed') {
          if (mine.filter(([, x]) => x.status === 'failed').length >= 2 || now - (r.endedAt ?? r.startedAt) < 6 * HOUR) continue;
        } else continue; // chờ duyệt, đã duyệt hoặc đã bỏ
      }
      const cwd = redo ? redo[1].cwd : this.cwdFor(t);
      if (!cwd) continue;
      const rank = t.rank && t.rank > 0 ? t.rank : 999;
      out.push({
        todo: id,
        t,
        redo,
        cwd,
        key: [redo ? 0 : 1, rank, t.auto === 'yes' ? 0 : 1, PRIORITY_ORDER[t.priority ?? 'medium'], t.due ? new Date(t.due).getTime() : Infinity, t.createdAt],
      });
    }
    out.sort((a, b) => {
      for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i];
      return 0;
    });
    return out;
  }

  // Thư mục làm việc trên máy này; null = việc này phải làm ở máy khác.
  private cwdFor(t: LibraryTodo): string | null {
    const ok = (p?: string) => !!p && existsSync(p) && statSync(p).isDirectory();
    if (t.machine && t.machine !== this.d.self.name) return null;
    if (t.cwd) return ok(t.cwd) ? t.cwd : null;
    if (t.project) {
      const p = this.lib.projectDefs?.[t.project];
      const root = p && !p.deleted ? p.roots.find((r) => r.machine === this.d.self.name && ok(r.path)) : undefined;
      return root?.path ?? null;
    }
    return '';
  }

  private runsToday(): number {
    const start = new Date(localDate() + 'T00:00:00').getTime();
    return this.runs().filter(([, r]) => r.startedAt >= start && r.machine === this.d.self.name).length;
  }

  private async maybeRun() {
    const now = Date.now();
    if (this.running().length || this.briefRun) return;
    if (this.runsToday() >= this.cfg.maxRunsPerDay) {
      this.waitReason = `đã làm ${this.cfg.maxRunsPerDay} lượt hôm nay`;
      return;
    }
    const list = this.candidates();
    if (!list.length) {
      this.waitReason = 'không có việc nào để tự làm';
      return;
    }
    // Sắp tới giờ bản tin thì thôi, để bản tin không phải chờ.
    const at = this.briefTime(now);
    if (now < at && at - now < 30 * MIN && !this.lib.briefs?.[localDate(now)]) {
      this.waitReason = 'sắp tới giờ bản tin sáng';
      return;
    }
    const why = await this.blocker(now);
    this.waitReason = why ?? undefined;
    if (why) return;
    await this.startRun(list[0]);
  }

  // Bấm "Làm ngay" trên giao diện: bỏ qua giờ trống, vẫn giữ ngân sách hạn mức.
  async runNow(todo: string): Promise<string> {
    if (this.running().length) throw new Error('Đang có một lượt tự làm chạy, chờ nó xong');
    const why = await this.blocker(Date.now(), true);
    if (why) throw new Error(`Chưa chạy được: ${why}`);
    const c = this.candidates().find((x) => x.todo === todo);
    const t = this.lib.todos?.[todo];
    if (!t || t.deleted) throw new Error('Không có việc này');
    if (c) return this.startRun(c);
    const cwd = this.cwdFor(t);
    if (cwd === null) throw new Error('Việc này phải làm ở máy khác (thư mục / dự án không có trên máy này)');
    return this.startRun({ todo, t, cwd });
  }

  private async startRun(c: { todo: string; t: LibraryTodo; redo?: [string, LibraryRun]; cwd: string }): Promise<string> {
    const runId = crypto.randomUUID().slice(0, 10);
    const outDir = join(this.d.outRoot, localDate(), `${c.todo}`);
    mkdirSync(outDir, { recursive: true });
    const cwd = c.cwd || this.d.scratch();
    let session: string;
    if (c.redo) {
      const [, prev] = c.redo;
      session = this.d.start(cwd, [
        `Người dùng đã xem báo cáo lượt trước và yêu cầu làm lại.`,
        prev.rating ? `Đánh giá: ${prev.rating}/5.` : '',
        `Góp ý: ${prev.feedback || '(không ghi góp ý)'}`,
        '',
        `Làm lại theo góp ý, vẫn theo đúng các luật ở tin đầu (không push, không đổi nhánh, kết quả để trong ${outDir}). Xong gọi todo_report đúng một lần.`,
      ].filter(Boolean).join('\n'), { resume: prev.session, title: `Trợ lý · ${clip(c.t.text, 60)}`, model: this.cfg.model });
    } else {
      session = this.d.start(cwd, this.runPrompt(c.todo, c.t, outDir), { title: `Trợ lý · ${clip(c.t.text, 60)}`, model: this.cfg.model });
    }
    await this.save((lib) => {
      lib.runs[runId] = {
        todo: c.todo,
        machine: this.d.self.name,
        session,
        cwd,
        startedAt: Date.now(),
        status: 'running',
        ...(c.redo ? { prev: c.redo[0] } : {}),
        updatedAt: nextStamp(),
      };
    });
    console.log(`[assistant] tự làm "${clip(c.t.text, 60)}" (lượt ${runId}, session ${session}, ${cwd})`);
    return runId;
  }

  private runPrompt(id: string, t: LibraryTodo, outDir: string): string {
    const past = this.runs()
      .filter(([, r]) => r.todo === id && r.status !== 'running')
      .sort((a, b) => a[1].startedAt - b[1].startedAt)
      .map(([, r]) => `- Lượt ${dm(r.startedAt)} (${r.status}): ${oneLine(r.summary ?? '')}${r.rating ? ` · người dùng chấm ${r.rating}/5` : ''}${r.feedback ? ` · góp ý: ${oneLine(r.feedback)}` : ''}`);
    const project = t.project ? this.lib.projectDefs?.[t.project]?.name : undefined;
    const short = id.slice(0, 6);
    return [
      'Bạn là trợ lý cá nhân của người dùng, đang tự làm một việc trong lúc họ vắng (nghỉ, ngủ). Không ai duyệt quyền hay trả lời câu hỏi; việc nguy hiểm bị hệ thống chặn tự động.',
      '',
      `## Việc (mã ${id})`,
      t.text,
      t.notes ? `\n${t.notes}` : '',
      [t.due ? `Hạn: ${t.due}` : '', t.priority ? `Ưu tiên: ${t.priority}` : '', project ? `Dự án: ${project}` : '', t.why ? `Nguồn: ${t.why}` : '']
        .filter(Boolean)
        .join(' · '),
      past.length ? `\nCác lượt trước:\n${past.join('\n')}` : '',
      '',
      '## Cách làm',
      `1. Đánh giá trước: việc này có tự làm được an toàn và có ích trong khoảng ${this.cfg.maxRunMin} phút không. Phần nào cần người dùng quyết định, cần đăng nhập, gửi tin cho người khác, push / deploy / merge, tiêu tiền hay đụng dữ liệu thật (prod) thì KHÔNG làm: chuẩn bị tới mức tối đa (tìm hiểu, bản nháp, kế hoạch, bản vá) để người dùng chỉ việc duyệt.`,
      `2. Sửa code trong kho git: không đổi nhánh, không sửa thư mục làm việc người dùng đang dùng. Tạo worktree riêng: \`git worktree add ../<tên kho>-tro-ly-${short} -b tro-ly/${short}\` rồi làm và commit trong đó, không push. Kho Unity hay kho quá lớn thì chỉ viết bản vá / kế hoạch.`,
      `3. Tệp kết quả (báo cáo, bản nháp, ảnh) để trong \`${outDir}\`. Kết quả dài thì làm báo cáo HTML và gửi bằng send_user_file.`,
      '4. Kết thúc bắt buộc gọi todo_report đúng một lần: status, summary tối đa 3 dòng ngắn tiếng Việt (kết quả, ở đâu, người dùng cần làm gì), output = nhánh hoặc thư mục kết quả. Chi tiết để trong tệp kết quả, không kể lại quá trình.',
      '5. Thấy việc này không nên tự làm thì gọi todo_report với status skipped kèm lý do, đừng cố.',
    ]
      .filter((x) => x !== '')
      .join('\n');
  }

  // ---------- Dọn ----------

  private async prune() {
    const now = Date.now();
    const old = (t: number, days: number) => now - t > days * DAY;
    const briefs = Object.entries(this.lib.briefs ?? {}).filter(([, b]) => !b.deleted && old(b.createdAt, 45));
    const runs = this.runs().filter(([, r]) => r.status !== 'running' && (r.review || r.status === 'failed') && old(r.startedAt, 60));
    const todos = Object.entries(this.lib.todos ?? {}).filter(([, t]) => !t.deleted && (t.status === 'done' || t.status === 'dropped') && old(t.doneAt ?? t.updatedAt, 60));
    if (!briefs.length && !runs.length && !todos.length) return;
    await this.save((lib) => {
      for (const [k, b] of briefs) lib.briefs[k] = { date: b.date, machine: b.machine, text: '', createdAt: b.createdAt, deleted: true, updatedAt: nextStamp(b.updatedAt) };
      for (const [k, r] of runs) lib.runs[k] = { ...r, summary: undefined, feedback: r.feedback, deleted: true, updatedAt: nextStamp(r.updatedAt) };
      for (const [k, t] of todos) lib.todos[k] = { ...t, notes: undefined, deleted: true, updatedAt: nextStamp(t.updatedAt) };
    });
  }

  // ---------- Trạng thái cho giao diện ----------

  async status(): Promise<AssistantStatus> {
    const leader = this.cfg.enabled ? await this.leader() : null;
    const idle = this.cfg.enabled ? await this.idleHours().catch(() => null) : null;
    const now = Date.now();
    let idleNow = false;
    if (idle) idleNow = (isWeekend(now) ? idle.weekend : idle.weekday).includes(new Date(now).getHours()) || this.inExtra(now);
    return {
      machine: this.d.self.name,
      enabled: this.cfg.enabled,
      leader: leader === this.d.self.name,
      leaderMachine: leader ?? undefined,
      briefAt: this.cfg.briefAt,
      idleHours: { weekday: idle?.weekday ?? [], weekend: idle?.weekend ?? [] },
      idleNow,
      waitReason: this.waitReason,
      lastActivity: this.activity?.last,
      runsToday: this.runsToday(),
      maxRunsPerDay: this.cfg.maxRunsPerDay,
      running: this.running().map(([id]) => id),
      discord: this.d.discord.enabled,
    };
  }

  // ---------- Tool cho Claude (sessions.ts) ----------

  private findProject(q?: string): string | undefined {
    const k = (q ?? '').trim().toLowerCase();
    if (!k) return undefined;
    const hit = Object.entries(this.lib.projectDefs ?? {}).find(
      ([id, p]) => !p.deleted && (id === q || p.code.toLowerCase() === k || p.name.toLowerCase() === k),
    );
    if (!hit) throw new Error(`Không có dự án "${q}". Dự án đang có: ${Object.values(this.lib.projectDefs ?? {}).filter((p) => !p.deleted).map((p) => `${p.code} (${p.name})`).join(', ') || 'chưa có'}`);
    return hit[0];
  }

  todoLine(id: string, t: LibraryTodo): string {
    const bits = [
      t.status !== 'open' ? t.status : '',
      t.rank ? `#${t.rank}` : '',
      t.due ? `hạn ${t.due}` : '',
      t.priority && t.priority !== 'medium' ? t.priority : '',
      t.auto !== 'auto' ? `tự làm: ${t.auto}` : '',
      t.project ? `dự án ${this.lib.projectDefs?.[t.project]?.code ?? t.project}` : '',
      t.machine ? `máy ${t.machine}` : '',
      t.remindAt ? `nhắc ${dm(t.remindAt)} ${hm(t.remindAt)}` : '',
    ].filter(Boolean);
    return `- [${id}] ${t.text}${bits.length ? ` (${bits.join(', ')})` : ''}${t.why ? ` — nguồn: ${oneLine(t.why)}` : ''}`;
  }

  listText(all: boolean): string {
    const now = Date.now();
    const items = Object.entries(this.lib.todos ?? {}).filter(
      ([, t]) => !t.deleted && (all ? t.status === 'open' || t.status === 'suggested' || now - (t.doneAt ?? t.updatedAt) < 14 * DAY : t.status === 'open' || t.status === 'suggested'),
    );
    if (!items.length) return 'Chưa có việc nào.';
    items.sort((a, b) => (a[1].rank || 999) - (b[1].rank || 999) || a[1].createdAt - b[1].createdAt);
    return items.map(([id, t]) => this.todoLine(id, t)).join('\n');
  }

  // Trả mã việc ngay; library lưu và đồng bộ sau (saved).
  add(a: TodoAddArgs, by: 'user' | 'claude'): { id: string; saved: Promise<void> } {
    const text = oneLine(a.text).slice(0, 300);
    if (!text) throw new Error('Thiếu nội dung việc');
    const dup = Object.entries(this.lib.todos ?? {}).find(([, t]) => !t.deleted && (t.status === 'open' || t.status === 'suggested') && t.text.toLowerCase() === text.toLowerCase());
    if (dup) return { id: dup[0], saved: Promise.resolve() };
    const no = a.suggest ? suggestBlocker(this.lib, text) : null;
    if (no) throw new Error(no);
    const src = /^(\d{4}-\d{2}-\d{2})\/(.+)$/.exec(a.log?.trim() ?? '');
    const log = src && this.lib.worklog?.[src[1]]?.items.some((i) => i.id === src[2]) ? { date: src[1], item: src[2] } : undefined;
    const id = crypto.randomUUID().slice(0, 8);
    const project = this.findProject(a.project);
    const remindAt = a.remindAt ? parseLocalTime(a.remindAt) ?? undefined : undefined;
    const todo: LibraryTodo = {
      text,
      ...(a.notes?.trim() ? { notes: a.notes.trim().slice(0, 4000) } : {}),
      status: a.suggest ? 'suggested' : 'open',
      ...(a.priority ? { priority: a.priority } : {}),
      ...(validDate(a.due) ? { due: validDate(a.due) } : {}),
      ...(remindAt ? { remindAt } : {}),
      auto: a.auto ?? 'auto',
      ...(project ? { project } : {}),
      source: by,
      ...(a.why?.trim() ? { why: a.why.trim().slice(0, 500) } : {}),
      ...(log ? { log } : {}),
      createdAt: Date.now(),
      updatedAt: nextStamp(),
    };
    return { id, saved: this.save((lib) => void (lib.todos[id] = todo)) };
  }

  // Claude soạn lại việc người dùng tự gõ (refine.ts). Lưu trạng thái "đang soạn" rồi chạy nền, xong thì ghi vào library.
  // Lỗi (hết hạn mức, mất mạng) thì việc vẫn còn nguyên văn.
  async refine(id: string, o: { raw?: string; answers?: Answer[] } = {}): Promise<void> {
    const t = this.lib.todos?.[id];
    if (!t || t.deleted) throw new Error('Không có việc này');
    if (t.refine?.state === 'running' && Date.now() - t.refine.at < 3 * MIN) return;
    const raw = (o.raw ?? t.raw ?? [t.text, t.notes].filter(Boolean).join('\n')).trim().slice(0, RAW_MAX);
    const answers = o.answers ?? [];
    const at = Date.now();
    await this.save((lib) => {
      const cur = lib.todos[id];
      lib.todos[id] = { ...cur, raw, refine: { state: 'running', at }, updatedAt: nextStamp(cur.updatedAt) };
    });
    const start = this.lib.todos[id];
    const done = (fn: (cur: LibraryTodo) => LibraryTodo) =>
      this.save((lib) => {
        const cur = lib.todos[id];
        // Đã xoá, bỏ qua, hoặc đã có lượt soạn khác thay thế.
        if (!cur || cur.deleted || cur.refine?.at !== at) return;
        lib.todos[id] = { ...fn(cur), updatedAt: nextStamp(cur.updatedAt) };
      });
    void callRefine(refinePrompt(this.lib, id, raw, answers), { cwd: this.d.appRoot, model: this.cfg.refineModel, claudePath: this.d.claudePath })
      .then((out) => {
        const r = cleanRefined(out, this.lib, !answers.length);
        return done((cur) => mergeRefined(cur, start, r));
      })
      .catch((e) => {
        console.error('[assistant] soạn lại việc', id, e);
        // Câu trả lời thêm và phần nguyên văn không vừa một dòng thì giữ trong ghi chú để không mất.
        const keep = [oneLine(raw) !== start.text && !start.notes ? raw : start.notes, ...answers.map((x) => `- ${x.q} ${x.a}`)].filter(Boolean).join('\n');
        return done((cur) => ({ ...cur, ...(cur.notes === start.notes && keep ? { notes: keep.slice(0, 4000) } : {}), refine: { state: 'failed', at, error: (e as Error).message.slice(0, 200) } }));
      })
      .catch((e) => console.error('[assistant] refine', e));
  }

  // Người dùng không muốn trả lời: giữ bản đang có.
  skipRefine(id: string): Promise<void> {
    return this.save((lib) => {
      const { refine: _, ...cur } = lib.todos[id];
      lib.todos[id] = { ...cur, updatedAt: nextStamp(cur.updatedAt) };
    });
  }

  update(a: TodoUpdateArgs): Promise<void> {
    const t = this.lib.todos?.[a.id];
    if (!t || t.deleted) throw new Error(`Không có việc ${a.id}. Gọi todo_list để xem mã.`);
    const next: LibraryTodo = { ...t };
    if (a.text !== undefined && oneLine(a.text)) next.text = oneLine(a.text).slice(0, 300);
    if (a.notes !== undefined) next.notes = a.notes.trim().slice(0, 4000) || undefined;
    if (a.status) {
      Object.assign(next, statusPatch(t, a.status));
    }
    if (a.due !== undefined) next.due = validDate(a.due);
    if (a.priority) next.priority = a.priority;
    if (a.rank !== undefined) next.rank = a.rank || undefined;
    if (a.remindAt !== undefined) {
      next.remindAt = parseLocalTime(a.remindAt) ?? undefined;
      next.reminded = undefined;
    }
    next.updatedAt = nextStamp(t.updatedAt);
    return this.save((lib) => {
      lib.todos[a.id] = next;
      if (a.status === 'done' && next.log) finishItem(lib, next.log.date, next.log.item);
    });
  }

  report(a: TodoReportArgs, session: string): string {
    const hit = this.runs()
      .filter(([, r]) => r.session === session && r.machine === this.d.self.name)
      .sort((x, y) => y[1].startedAt - x[1].startedAt)[0];
    if (!hit) throw new Error('todo_report chỉ dùng trong session trợ lý tự làm việc. Ở session thường, sửa việc bằng todo_update.');
    const [id, r] = hit;
    void this.save((lib) => {
      lib.runs[id] = {
        ...r,
        status: a.status,
        summary: a.summary.trim().slice(0, 3000),
        ...(a.output?.trim() ? { output: a.output.trim().slice(0, 400) } : {}),
        endedAt: Date.now(),
        updatedAt: nextStamp(r.updatedAt),
      };
    }).then(() => this.runEnded(id));
    return 'Đã ghi báo cáo. Người dùng sẽ duyệt khi thức dậy. Dừng ở đây, không làm gì thêm.';
  }

  brief(text: string, session: string): string {
    const long = briefProblem(text);
    if (long) throw new Error(long);
    const date = this.briefRun?.session === session ? this.briefRun.date : localDate();
    const prev = this.lib.briefs?.[date];
    void this.save((lib) => {
      lib.briefs[date] = { date, machine: this.d.self.name, session, text: text.trim().slice(0, 12000), createdAt: Date.now(), updatedAt: nextStamp(prev?.updatedAt) };
    }).then(() => {
      const first = text
        .split('\n')
        .map((l) => l.replace(/^[#>*\-\s]+/, '').trim())
        .find((l) => l && !/^hôm qua$/i.test(l));
      const pending = this.runs().filter(([, r]) => r.status !== 'running' && r.status !== 'failed' && !r.review).length;
      const day = new Date(date + 'T00:00:00');
      // Link xử lí: ba việc đang mở đứng đầu theo thứ tự trợ lý xếp.
      const todos = Object.entries(this.lib.todos ?? {}).filter(([, t]) => !t.deleted);
      const open = todos.filter(([, t]) => t.status === 'open').sort((a, b) => (a[1].rank || 999) - (b[1].rank || 999) || a[1].createdAt - b[1].createdAt);
      const pick = open.slice(0, 3).map(([id]) => id);
      this.notify(
        {
          title: `☀ Bản tin ${dm(day.getTime())}${pending ? ` · ${pending} việc chờ duyệt` : ''}`,
          body: clip(first ?? 'Bản tin sáng đã sẵn sàng', 160),
          tag: `brief:${date}`,
          url: '/#assistant',
        },
        {
          title: `☀ Bản tin ${WEEKDAY[day.getDay()]} ${dm(day.getTime())}${pending ? ` · ${pending} việc chờ duyệt` : ''}`,
          body: text,
          color: COLORS.brief,
          footer: `Máy ${this.d.self.name} · bấm "Xử lí" để mở session mới cho việc đó`,
          links: [...this.doLinks(pick), ...(this.d.baseUrl ? [{ label: 'Nhật ký hôm qua', url: `${this.d.baseUrl}/#worklog/${localDate(day.getTime() - DAY / 2)}` }] : [])],
        },
      );
    });
    return `Đã ghi bản tin ngày ${date}.`;
  }

  // Tư liệu cho bản tin: câu người dùng gõ (gom theo session), việc cá nhân, lượt tự làm, đánh giá.
  async digest(sinceHours?: number): Promise<string> {
    const now = Date.now();
    const lastBrief = Object.values(this.lib.briefs ?? {})
      .filter((b) => !b.deleted && b.date !== localDate(now))
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    // Hôm qua đã có nhật ký thì chat chỉ cần phần từ đầu hôm nay; chưa có thì lấy từ bản tin trước.
    const today = new Date(localDate(now) + 'T00:00:00').getTime();
    const covered = this.d.logCovered(localDate(today - DAY / 2));
    const since = sinceHours ? now - sinceHours * HOUR : covered ? today : Math.max(lastBrief?.createdAt ?? now - DAY, now - 4 * DAY);
    const { replies } = await this.d.outcomes(since, now);
    const { sources, missing } = await this.d.events(since);
    const mine = this.assistantSessions();
    const out: string[] = [`# Tư liệu từ ${dm(since)} ${hm(since)} tới ${dm(now)} ${hm(now)}`];
    if (missing.length) out.push(`(Không lấy được dữ liệu máy ${missing.join(', ')}: agent mất kết nối.)`);

    const days = this.logDays(5);
    out.push('', '## Nhật ký làm việc (nguồn sự thật: dòng không có dấu ĐANG LÀM là đã xong)');
    if (!days.length) out.push('(chưa có)');
    for (const w of days) {
      out.push(`### ${w.date}`);
      for (const i of w.items) out.push(isDoing(i) ? `- ĐANG LÀM [${w.date}/${i.id}] ${i.text}${i.next ? ` — còn: ${i.next}` : ''}` : `- ${i.star ? '★ ' : ''}${i.text}`);
    }
    if (!covered) out.push('(Hôm qua chưa có nhật ký hoặc không làm việc: xem phần chat bên dưới. Dòng ↳ là câu Claude trả lời.)');

    // Gom câu gõ theo session.
    type Sess = { machine: string; id: string; cwd: string; first: number; last: number; prompts: { t: number; x: string; u: string }[]; interrupts: number; cmds: string[] };
    const sess = new Map<string, Sess>();
    for (const src of sources)
      for (const e of src.events) {
        if (e.t < since || mine.has(e.s)) continue;
        if (e.k !== 'p' && e.k !== 'i' && !(e.k === 's' && e.o === 'user')) continue;
        const key = `${src.machine}:${e.s || e.c}`;
        let s = sess.get(key);
        if (!s) sess.set(key, (s = { machine: src.machine, id: e.s, cwd: e.c, first: e.t, last: e.t, prompts: [], interrupts: 0, cmds: [] }));
        s.first = Math.min(s.first, e.t);
        s.last = Math.max(s.last, e.t);
        if (e.k === 'p') s.prompts.push({ t: e.t, x: cleanPrompt(e.x), u: e.u });
        else if (e.k === 'i') s.interrupts++;
        else s.cmds.push(`/${e.x}${e.a ? ' ' + clip(oneLine(e.a), 60) : ''}`);
      }
    const list = [...sess.values()].filter((s) => s.prompts.length).sort((a, b) => a.first - b.first);
    const total = list.reduce((n, s) => n + s.prompts.length, 0);
    out.push('', `## Chat với Claude (${total} câu, ${list.length} session)`);
    let budget = 30_000;
    for (const s of list) {
      const title = this.lib.sessions?.[`${s.machine}:${s.id}`]?.title;
      const head = `### [${s.machine}] ${this.projectName(s.machine, s.cwd)}${title ? ` · ${title}` : ''} · ${dm(s.first)} ${hm(s.first)}–${hm(s.last)}${s.interrupts ? ` · ngắt ${s.interrupts} lần` : ''}`;
      const perPrompt = s.prompts.length > 12 ? 160 : 350;
      const shown = s.prompts.length > 12 ? [...s.prompts.slice(0, 4), ...s.prompts.slice(-8)] : s.prompts;
      const lines = shown.map((p) => `- ${hm(p.t)} ${clip(oneLine(p.x), perPrompt)}${replies[p.u] ? `\n  ↳ Claude: ${replies[p.u]}` : ''}`);
      if (s.prompts.length > shown.length) lines.splice(4, 0, `- … (${s.prompts.length - shown.length} câu nữa)`);
      if (s.cmds.length) lines.push(`- lệnh: ${[...new Set(s.cmds)].slice(0, 8).join(', ')}`);
      const block = [head, ...lines].join('\n');
      if (budget - block.length < 0) {
        out.push(`(… còn ${list.length - list.indexOf(s)} session, cắt bớt cho gọn)`);
        break;
      }
      budget -= block.length;
      out.push(block);
    }

    const todos = Object.entries(this.lib.todos ?? {}).filter(([, t]) => !t.deleted);
    const open = todos.filter(([, t]) => t.status === 'open');
    const suggested = todos.filter(([, t]) => t.status === 'suggested');
    const done = todos.filter(([, t]) => t.status === 'done' && (t.doneAt ?? 0) >= Math.min(since, now - DAY));
    out.push('', `## Việc cá nhân đang mở (${open.length}) — hôm nay ${localDate(now)}`);
    out.push(open.length ? open.sort((a, b) => (a[1].rank || 999) - (b[1].rank || 999)).map(([id, t]) => this.todoLine(id, t)).join('\n') : '(không có)');
    if (suggested.length) out.push('', '## Gợi ý chưa được nhận', suggested.map(([id, t]) => this.todoLine(id, t)).join('\n'));
    const gone = todos.filter(([, t]) => t.status === 'dropped' && now - (t.doneAt ?? 0) < 30 * DAY);
    if (gone.length) out.push('', '## Đã bỏ trong 30 ngày (đừng gợi ý lại việc tương tự)', ...gone.map(([, t]) => `- ${t.text}`));
    if (done.length) out.push('', '## Đã xong từ bản tin trước', done.map(([id, t]) => this.todoLine(id, t)).join('\n'));

    const runs = this.runs().filter(([, r]) => r.startedAt >= since || (!r.review && r.status !== 'running'));
    if (runs.length) {
      out.push('', '## Trợ lý tự làm');
      for (const [, r] of runs.sort((a, b) => a[1].startedAt - b[1].startedAt)) {
        const t = this.lib.todos?.[r.todo];
        out.push(
          `- ${dm(r.startedAt)} ${hm(r.startedAt)} [${r.machine}] "${t?.text ?? r.todo}" → ${r.status}${r.review ? `, người dùng: ${r.review}` : ', chờ duyệt'}${r.output ? ` · kết quả: ${r.output}` : ''}`,
          ...(r.summary ? [`  ${clip(oneLine(r.summary), 500)}`] : []),
        );
      }
    }
    const reviews = this.runs()
      .filter(([, r]) => r.reviewedAt && (r.rating || r.feedback))
      .sort((a, b) => b[1].reviewedAt! - a[1].reviewedAt!)
      .slice(0, 10);
    if (reviews.length) {
      out.push('', '## Đánh giá gần đây của người dùng cho trợ lý (để rút kinh nghiệm)');
      for (const [, r] of reviews)
        out.push(`- "${this.lib.todos?.[r.todo]?.text ?? r.todo}": ${r.review}${r.rating ? `, ${r.rating}/5` : ''}${r.feedback ? ` — ${oneLine(r.feedback)}` : ''}`);
    }
    return out.join('\n');
  }

  private projectName(machine: string, cwd: string): string {
    const lc = cwd.toLowerCase().replace(/[\\/]+$/, '');
    for (const p of Object.values(this.lib.projectDefs ?? {})) {
      if (p.deleted) continue;
      if (p.roots.some((r) => r.machine === machine && (lc === r.path.toLowerCase() || lc.startsWith(r.path.toLowerCase().replace(/[\\/]+$/, '') + '\\'))))
        return p.name;
    }
    if (/scratch-workspaces/i.test(cwd)) return 'session tự do';
    return basename(cwd) || cwd;
  }
}

export const ASSISTANT_TAG = TAG;
