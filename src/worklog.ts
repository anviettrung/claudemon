// Nhật ký làm việc: mỗi ngày người dùng đã làm gì, chia hai nhóm Cá nhân / Công ty, vẽ thành lưới cả năm như GitHub.
//
// - Số liệu (lưới): đếm câu người dùng gõ cho Claude mỗi ngày từ sự kiện thói quen (habits.ts) của từng máy. Mỗi máy tự
//   chia nhóm thư mục của nó (/api/worklog/stats): người dùng đặt nhóm cho dự án / thư mục (worklogGroups) thì theo đó, không
//   thì kho git có remote khớp `workRemotes` là Công ty, còn lại Cá nhân. Session do trợ lý mở (nhãn trợ-lý) không tính.
// - Nội dung: mỗi sáng (giờ `at`), máy trợ lý mở một session cho Claude đọc lịch sử chat của các ngày chưa tóm tắt
//   (worklog_digest: câu gõ, câu Claude trả lời, commit) rồi ghi mỗi ngày vài dòng "đã làm gì" theo nhóm (worklog_write). Người dùng sửa / thêm tay trên trang
//   Nhật ký; dòng người dùng ghi không bị lần tóm tắt sau xoá.
// - Nhật ký là nguồn sự thật cho trợ lý: worklog_write còn đóng các việc (todos, dòng "đang làm" cũ) mà tư liệu cho thấy đã
//   xong; bản tin sáng (assistant.ts) chờ nhật ký ghi xong rồi mới đọc từ đây. Nối hai bên ở worklink.ts.
// - Bản ghi ngày nằm trong library (worklog, khoá yyyy-mm-dd) nên mọi máy, điện thoại đều xem được; kèm số liệu chụp lúc
//   tóm tắt để lưới vẫn đủ khi máy tắt hoặc lịch sử thói quen (giữ 400 ngày) đã hết hạn.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { cleanPrompt } from './habits.ts';
import type { MachineEvents } from './habits-analyze.ts';
import { nextStamp, type LibraryStore } from './library.ts';
import { closeRef, isDoing } from './worklink.ts';
import type { HabitEvent, Library, LibraryWorklog, MachineInfo, Outcomes, WorkDayStats, WorkGroup, WorklogItem, WorklogStatsResponse } from './protocol.ts';

export interface WorklogConfig {
  // Phải bật rõ (true) thì mới tự tóm tắt mỗi sáng (mở session Claude). Lưới và tóm tắt bấm tay luôn dùng được.
  enabled?: boolean;
  // Giờ tóm tắt các ngày trước, "HH:MM". Nên sau giờ nghỉ của wakeup (mở session lúc đó làm lệch mốc reset hằng ngày).
  at?: string;
  // Tự tóm tắt bù tối đa bấy nhiêu ngày gần nhất còn thiếu.
  backfillDays?: number;
  model?: string;
  // Kho git có remote origin chứa một trong các chuỗi này thì là việc Công ty, vd ["github.com/my-company/"].
  workRemotes?: string[];
}

export interface WorklogDeps {
  self: MachineInfo;
  machines: MachineInfo[];
  // Hỏi thẳng agent máy khác được không (chỉ khi dùng Tailscale).
  canReachPeers: boolean;
  appRoot: string;
  library: LibraryStore;
  libraryChanged(): void;
  // Sự kiện thói quen của riêng máy này / của mọi máy.
  localEvents(since: number): Promise<HabitEvent[]>;
  events(since: number): Promise<{ sources: MachineEvents[]; missing: string[] }>;
  // Câu Claude trả lời và commit trong khoảng thời gian, gộp mọi máy; missing = máy không trả lời.
  outcomes(since: number, until: number): Promise<Outcomes & { missing: string[] }>;
  // Máy này đang là máy trợ lý.
  isLeader(): Promise<boolean>;
  // Lý do chưa được mở session lúc này (hạn mức, giờ nghỉ); null = được.
  blocker(): Promise<string | null>;
  start(cwd: string, text: string, opts: { title: string; model?: string }): string;
  live(id: string): { live: boolean; send(text: string): void; close(): void } | undefined;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SLOT = 15 * MIN;
const TAG = 'trợ-lý';
const WEEKDAY = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];
export const GROUP_LABEL: Record<WorkGroup, string> = { personal: 'Cá nhân', work: 'Công ty' };

const pad = (n: number) => String(n).padStart(2, '0');
export const localDate = (t = Date.now()) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const dayStart = (date: string) => new Date(date + 'T00:00:00').getTime();
const hm = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
// Dòng tóm tắt lại không được thay: người dùng tự ghi, hoặc dòng Claude ghi mà người dùng đã gắn sao.
const keptItem = (i: WorklogItem) => i.by === 'user' || !!i.star;
export const validDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(dayStart(s));
const dayTitle = (date: string) => {
  const d = new Date(date + 'T00:00:00');
  return `${WEEKDAY[d.getDay()]} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
};

function minutesOf(text: string | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec((text ?? '').trim());
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 24 * 60 ? v : null;
}

// URL remote chính của kho git chứa thư mục (kể cả worktree); rỗng = không phải kho git / không có remote.
function gitRemotes(cwd: string): string {
  let dir = resolve(cwd);
  for (let i = 0; i < 12; i++) {
    const dot = join(dir, '.git');
    try {
      if (existsSync(dot)) {
        let gitDir = dot;
        if (statSync(dot).isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'));
          if (!m) return '';
          gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(dir, m[1].trim());
          const common = join(gitDir, 'commondir');
          gitDir = existsSync(common) ? resolve(gitDir, readFileSync(common, 'utf8').trim()) : resolve(gitDir, '..', '..');
        }
        const cfg = join(gitDir, 'config');
        if (!existsSync(cfg)) return '';
        // Chỉ xét remote origin (không có thì remote đầu tiên): kho cá nhân có thể có thêm remote phụ của công ty.
        const remotes: { name: string; url: string }[] = [];
        let cur: { name: string; url: string } | null = null;
        for (const line of readFileSync(cfg, 'utf8').split(/\r?\n/)) {
          const sec = /^\s*\[(.+?)\]\s*$/.exec(line);
          if (sec) {
            const r = /^remote\s+"(.+)"$/.exec(sec[1].trim());
            cur = r ? { name: r[1], url: '' } : null;
            if (cur) remotes.push(cur);
            continue;
          }
          const u = cur && !cur.url ? /^\s*url\s*=\s*(.+)$/.exec(line) : null;
          if (u && cur) cur.url = u[1].trim();
        }
        return (remotes.find((r) => r.name === 'origin') ?? remotes[0])?.url ?? '';
      }
    } catch {
      return '';
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return '';
}

// Dự án / thư mục của một session: dự án tự tạo (theo thư mục gốc trên máy đó), session tự do, hay tên thư mục.
export function scopeOf(lib: Library, machine: string, cwd: string): { key: string; name: string } {
  const lc = cwd.toLowerCase().replace(/[\\/]+$/, '');
  for (const [id, p] of Object.entries(lib.projectDefs ?? {})) {
    if (p.deleted) continue;
    if (p.roots.some((r) => r.machine === machine && (lc === r.path.toLowerCase().replace(/[\\/]+$/, '') || lc.startsWith(r.path.toLowerCase().replace(/[\\/]+$/, '') + '\\'))))
      return { key: `p:${id}`, name: p.name };
  }
  if (!cwd || /scratch-workspaces/i.test(cwd)) return { key: 'd:scratch', name: 'Session tự do' };
  const base = basename(cwd.replace(/[\\/]+$/, '')) || cwd;
  return { key: `d:${base.toLowerCase()}`, name: base };
}

type DayStats = Partial<Record<WorkGroup, WorkDayStats>>;

export class Worklog {
  readonly cfg: { enabled: boolean; at: string; backfillDays: number; model?: string; workRemotes: string[] };
  private remotes = new Map<string, string>();
  private job: { session: string; dates: string[]; startedAt: number; nudged: boolean } | null = null;
  private tries = new Map<string, number>();
  private ticking = false;
  // Ngày đã kiểm xong (không còn ngày nào thiếu tóm tắt).
  private checked = '';
  // Hôm nay không còn gì để tóm tắt nữa (xong, hoặc đã thử đủ số lần).
  private settled = '';
  lastError?: string;

  constructor(
    config: WorklogConfig,
    private d: WorklogDeps,
  ) {
    this.cfg = {
      enabled: config.enabled === true,
      at: minutesOf(config.at) !== null ? config.at! : '08:00',
      backfillDays: Math.max(1, Math.min(14, config.backfillDays ?? 3)),
      model: config.model ?? 'sonnet',
      workRemotes: (config.workRemotes ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
    };
  }

  private get lib(): Library {
    return this.d.library.lib;
  }

  init() {
    if (!this.cfg.enabled) return;
    setTimeout(() => void this.tick(), 2 * MIN);
    setInterval(() => void this.tick(), 5 * MIN);
  }

  // ---------- Phân nhóm ----------

  private remoteOf(cwd: string): string {
    const k = cwd.toLowerCase();
    let r = this.remotes.get(k);
    if (r === undefined) {
      r = cwd && existsSync(cwd) ? gitRemotes(cwd) : '';
      this.remotes.set(k, r);
    }
    return r;
  }

  private isWorkRemote(cwd: string): boolean {
    if (!this.cfg.workRemotes.length) return false;
    const url = this.remoteOf(cwd).toLowerCase();
    return this.cfg.workRemotes.some((s) => url.includes(s));
  }

  // Nhóm của một thư mục trên máy này và lý do.
  groupOf(machine: string, cwd: string): { key: string; name: string; group: WorkGroup; why: 'set' | 'git' | 'default' } {
    const scope = scopeOf(this.lib, machine, cwd);
    const set = this.lib.worklogGroups?.[scope.key];
    if (set && !set.deleted) return { ...scope, group: set.group, why: 'set' };
    if (machine === this.d.self.name && this.isWorkRemote(cwd)) return { ...scope, group: 'work', why: 'git' };
    return { ...scope, group: 'personal', why: 'default' };
  }

  // Session trợ lý mở (bản tin, tự làm, tóm tắt nhật ký) của máy này: không phải người dùng làm việc.
  private assistantSessions(): Set<string> {
    const out = new Set<string>();
    const prefix = `${this.d.self.name}:`;
    for (const [k, e] of Object.entries(this.lib.sessions ?? {})) if (k.startsWith(prefix) && e.tags?.includes(TAG)) out.add(k.slice(prefix.length));
    return out;
  }

  // Số liệu mỗi ngày của máy này, chia nhóm.
  async stats(since: number): Promise<WorklogStatsResponse> {
    const skip = this.assistantSessions();
    const events = (await this.d.localEvents(since)).filter((e) => e.k === 'p' && e.t >= since && !(e.s && skip.has(e.s)));
    // Lượt 1: nhóm của từng khoá dự án / thư mục. Một thư mục có remote công ty thì cả khoá là công ty.
    const byCwd = new Map<string, ReturnType<Worklog['groupOf']>>();
    const scopes = new Map<string, WorklogStatsResponse['scopes'][number]>();
    for (const e of events) {
      let g = byCwd.get(e.c);
      if (!g) byCwd.set(e.c, (g = this.groupOf(this.d.self.name, e.c)));
      const sc = scopes.get(g.key);
      if (!sc) scopes.set(g.key, { key: g.key, name: g.name, group: g.group, why: g.why, prompts: 1 });
      else {
        sc.prompts++;
        if (sc.why === 'default' && g.why === 'git') Object.assign(sc, { group: g.group, why: g.why });
      }
    }
    // Lượt 2: đếm theo ngày và nhóm của khoá.
    type Acc = { prompts: number; sessions: Set<string>; slots: Set<number> };
    const acc = new Map<string, Record<WorkGroup, Acc>>();
    const blank = (): Acc => ({ prompts: 0, sessions: new Set(), slots: new Set() });
    for (const e of events) {
      const group = scopes.get(byCwd.get(e.c)!.key)!.group;
      const date = localDate(e.t);
      let day = acc.get(date);
      if (!day) acc.set(date, (day = { personal: blank(), work: blank() }));
      const x = day[group];
      x.prompts++;
      x.sessions.add(e.s || e.c);
      x.slots.add(Math.floor(e.t / SLOT));
    }
    const days: WorklogStatsResponse['days'] = {};
    for (const [date, day] of acc) {
      const out: DayStats = {};
      for (const g of ['personal', 'work'] as WorkGroup[])
        if (day[g].prompts) out[g] = { prompts: day[g].prompts, sessions: day[g].sessions.size, minutes: day[g].slots.size * 15 };
      days[date] = out;
    }
    return {
      machine: this.d.self.name,
      days,
      scopes: [...scopes.values()].sort((a, b) => b.prompts - a.prompts),
      ...(this.job ? { job: { session: this.job.session, dates: this.job.dates } } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  // Số liệu gộp mọi máy (máy khác hỏi qua Tailscale); máy mất kết nối thì thiếu phần của máy đó.
  private async allStats(since: number): Promise<{ days: Record<string, DayStats>; groups: Map<string, WorkGroup>; missing: string[] }> {
    const parts: WorklogStatsResponse[] = [await this.stats(since)];
    const missing: string[] = [];
    await Promise.all(
      this.d.machines
        .filter((m) => m.computer !== this.d.self.computer)
        .map(async (m) => {
          try {
            if (!this.d.canReachPeers || !m.url) throw new Error('không hỏi thẳng được máy này');
            const r = await fetch(`${m.url}/api/worklog/stats?since=${since}`, { signal: AbortSignal.timeout(30_000) });
            if (!r.ok) throw new Error(String(r.status));
            parts.push((await r.json()) as WorklogStatsResponse);
          } catch {
            missing.push(m.name);
          }
        }),
    );
    const days: Record<string, DayStats> = {};
    const groups = new Map<string, WorkGroup>();
    for (const p of parts) {
      for (const [date, s] of Object.entries(p.days)) {
        const day = (days[date] ??= {});
        for (const g of ['personal', 'work'] as WorkGroup[]) {
          const x = s[g];
          if (!x) continue;
          const cur = (day[g] ??= { prompts: 0, sessions: 0, minutes: 0 });
          cur.prompts += x.prompts;
          cur.sessions += x.sessions;
          cur.minutes += x.minutes;
        }
      }
      for (const s of p.scopes) if (s.why !== 'default' || !groups.has(s.key)) groups.set(s.key, s.group);
    }
    return { days, groups, missing };
  }

  // ---------- Tóm tắt tự động ----------

  // Ngày còn thiếu tóm tắt trong backfillDays ngày trước hôm nay, có làm việc (có câu gõ cho Claude).
  private async pendingDates(): Promise<string[]> {
    const today = localDate();
    const since = dayStart(today) - this.cfg.backfillDays * DAY;
    const { days, missing } = await this.allStats(since);
    const out: string[] = [];
    for (let i = this.cfg.backfillDays; i >= 1; i--) {
      const date = localDate(dayStart(today) - i * DAY + 12 * HOUR);
      const s = days[date];
      if (!s || !((s.personal?.prompts ?? 0) + (s.work?.prompts ?? 0))) continue;
      const w = this.lib.worklog?.[date];
      // Đã tóm tắt sau khi ngày đó hết thì thôi (tóm tắt giữa ngày bằng nút "Tóm tắt ngay" thì làm lại cho đủ).
      if (w && !w.deleted && w.summarizedAt && w.summarizedAt >= dayStart(date) + DAY) continue;
      if ((this.tries.get(date) ?? 0) >= 2) continue;
      out.push(date);
    }
    // Đủ rồi và mọi máy đều trả lời: hôm nay khỏi kiểm lại (các ngày trước không đổi nữa).
    if (!out.length) this.settled = today;
    if (!out.length && !missing.length) this.checked = today;
    return out;
  }

  // Bản tin sáng chờ tới khi nhật ký các ngày trước đã ghi xong.
  ready(): boolean {
    return !this.cfg.enabled || (!this.job && this.settled === localDate());
  }

  // Ngày đã được tóm tắt trọn (sau khi ngày đó hết).
  covered(date: string): boolean {
    const w = this.lib.worklog?.[date];
    return !!w && !w.deleted && (w.summarizedAt ?? 0) >= dayStart(date) + DAY;
  }

  async tick() {
    // Session tóm tắt đã tắt mà không qua onEvent (agent đóng, lỗi): bỏ để lịch chạy tiếp.
    if (this.job && !this.d.live(this.job.session)?.live && Date.now() - this.job.startedAt > 2 * MIN) this.job = null;
    if (!this.cfg.enabled || this.ticking || this.job) return;
    this.ticking = true;
    try {
      const now = Date.now();
      const m = minutesOf(this.cfg.at)!;
      const d = new Date(now);
      if (d.getHours() * 60 + d.getMinutes() < m || this.checked === localDate(now)) return;
      if (!(await this.d.isLeader())) return;
      const dates = await this.pendingDates();
      if (!dates.length) return;
      const why = await this.d.blocker();
      if (why) {
        this.lastError = `Chờ: ${why}`;
        return;
      }
      for (const date of dates) this.tries.set(date, (this.tries.get(date) ?? 0) + 1);
      this.summarize(dates);
    } catch (e) {
      console.error('[worklog]', e);
    } finally {
      this.ticking = false;
    }
  }

  // Mở session tóm tắt các ngày (tối đa 14). Trả sessionId.
  summarize(dates: string[]): string {
    const list = [...new Set(dates.filter(validDay))].sort().slice(-14);
    if (!list.length) throw new Error('Chưa chọn ngày nào');
    if (this.job && this.d.live(this.job.session)?.live) throw new Error('Đang có một lượt tóm tắt nhật ký chạy, chờ nó xong');
    const prompt = [
      `Ghi nhật ký làm việc của người dùng cho ${list.length === 1 ? `ngày ${list[0]}` : `các ngày ${list.join(', ')}`}. Họ dùng nhật ký này để nhớ lại mình đã làm được gì (xem lại theo tuần, tháng, năm), nên ghi kết quả công việc, không ghi câu hỏi.`,
      '',
      'Với từng ngày, theo thứ tự:',
      '1. Gọi worklog_digest(date) để đọc tư liệu: câu người dùng gõ cho Claude trên mọi máy (gom theo session), câu Claude trả lời cuối lượt (dòng ↳), commit trong ngày, việc đang mở và việc dở từ trước, các dòng nhật ký đã có.',
      '2. Gọi worklog_write(date, items) một lần. Mỗi item là một việc đã làm:',
      '   - group: "work" (việc công ty: dự án, tool nội bộ của nơi người dùng làm việc) hoặc "personal" (việc riêng: dự án cá nhân, học, việc nhà, tài chính…). Theo nhóm gợi ý của session; session tự do hay nhóm gợi ý sai rõ ràng thì tự xếp theo nội dung.',
      '   - text: một dòng tiếng Việt, bắt đầu bằng động từ, nói kết quả cụ thể (vd "Sửa lỗi crash khi mở túi đồ trên Android", "Viết trang cài đặt cho web quản trị"), tối đa ~100 ký tự. Gộp nhiều câu cùng một việc thành một dòng; bỏ chuyện vặt (hỏi nhanh, tra cứu, lệnh git thường ngày) trừ khi cả ngày chỉ có vậy.',
      '   - doing + next: chỉ đặt khi có bằng chứng việc còn dở: Claude nói còn phần chưa làm / bị lỗi, lượt bị ngắt mà không làm tiếp, hoặc người dùng hẹn làm sau. Claude đã trả lời là làm xong, có commit hay PR thì là xong. Không thấy người dùng xác nhận KHÔNG phải là dở. Không rõ thì coi là xong.',
      '   - project: tên dự án ngắn (theo tư liệu), bỏ trống nếu không rõ.',
      '   - done: xét từng việc trong mục "Việc đang mở và việc dở"; việc nào tư liệu ngày này cho thấy đã xong (hoặc đã được làm tiếp và ghi thành dòng mới của ngày này với kết quả xong) thì đưa mã vào done kèm why. Việc nào không liên quan thì để yên.',
      '   Tối đa 5 dòng mỗi nhóm; ngày ít việc thì ít dòng. Không lặp lại dòng người dùng đã tự ghi (có trong tư liệu). Chỉ ghi điều có trong tư liệu, không bịa.',
      '',
      'Ghi xong mọi ngày thì dừng, không cần trả lời gì thêm.',
    ].join('\n');
    const title = `Trợ lý · Nhật ký ${list.length === 1 ? list[0].slice(5).split('-').reverse().join('/') : `${list.length} ngày`}`;
    const session = this.d.start(this.d.appRoot, prompt, { title, model: this.cfg.model });
    this.job = { session, dates: list, startedAt: Date.now(), nudged: false };
    this.lastError = undefined;
    console.log(`[worklog] tóm tắt ${list.join(', ')} (session ${session})`);
    return session;
  }

  // Sự kiện session của máy này (agent.ts gọi): xong lượt mà còn ngày chưa ghi thì nhắc một lần, rồi đóng.
  onEvent(e: { type: string; sessionId?: string }) {
    if (e.type !== 'result' || !this.job || e.sessionId !== this.job.session) return;
    const left = this.job.dates.filter((date) => (this.lib.worklog?.[date]?.summarizedAt ?? 0) < this.job!.startedAt);
    const s = this.d.live(this.job.session);
    if (left.length && !this.job.nudged) {
      this.job.nudged = true;
      s?.send(`Còn ngày chưa ghi: ${left.join(', ')}. Gọi worklog_digest rồi worklog_write cho từng ngày đó.`);
      return;
    }
    if (left.length) this.lastError = `Lượt tóm tắt bỏ sót ngày ${left.join(', ')}`;
    this.job = null;
    setTimeout(() => s?.close(), 3000);
  }

  // ---------- Tool cho Claude ----------

  // Tư liệu một ngày cho Claude.
  async digest(date: string): Promise<string> {
    if (!validDay(date)) throw new Error(`Ngày sai định dạng "${date}", cần yyyy-mm-dd`);
    const from = dayStart(date);
    const to = from + DAY;
    const [{ sources, missing }, all, results] = await Promise.all([this.d.events(from), this.allStats(from), this.d.outcomes(from, to)]);
    const out = [`# Tư liệu nhật ký ${dayTitle(date)}`];
    if (missing.length) out.push(`(Không lấy được dữ liệu máy ${missing.join(', ')}: agent mất kết nối.)`);
    if (results.missing.length) out.push(`(Máy ${results.missing.join(', ')} không gửi được câu trả lời của Claude và commit: thiếu dòng ↳ ở máy đó không có nghĩa là việc chưa xong.)`);

    // Session do trợ lý mở (mọi máy): bỏ.
    const skip = new Set(Object.entries(this.lib.sessions ?? {}).filter(([, e]) => e.tags?.includes(TAG)).map(([k]) => k));
    type Sess = { machine: string; id: string; cwd: string; first: number; last: number; prompts: { t: number; x: string; u: string }[]; cmds: string[]; interrupts: number };
    const sess = new Map<string, Sess>();
    for (const src of sources)
      for (const e of src.events) {
        if (e.t < from || e.t >= to || skip.has(`${src.machine}:${e.s}`)) continue;
        if (e.k !== 'p' && e.k !== 'i' && !(e.k === 's' && e.o === 'user')) continue;
        const key = `${src.machine}:${e.s || e.c}`;
        let s = sess.get(key);
        if (!s) sess.set(key, (s = { machine: src.machine, id: e.s, cwd: e.c, first: e.t, last: e.t, prompts: [], cmds: [], interrupts: 0 }));
        s.first = Math.min(s.first, e.t);
        s.last = Math.max(s.last, e.t);
        if (e.k === 'p') s.prompts.push({ t: e.t, x: cleanPrompt(e.x), u: e.u });
        else if (e.k === 'i') s.interrupts++;
        else s.cmds.push(`/${e.x}${e.a ? ' ' + clip(oneLine(e.a), 60) : ''}`);
      }
    const list = [...sess.values()].filter((s) => s.prompts.length).sort((a, b) => a.first - b.first);
    const groupFor = (s: Sess): WorkGroup => {
      const scope = scopeOf(this.lib, s.machine, s.cwd);
      const set = this.lib.worklogGroups?.[scope.key];
      if (set && !set.deleted) return set.group;
      if (s.machine === this.d.self.name) return this.groupOf(s.machine, s.cwd).group;
      return all.groups.get(scope.key) ?? 'personal';
    };
    const total = list.reduce((n, s) => n + s.prompts.length, 0);
    out.push('', `## Chat với Claude (${total} câu, ${list.length} session)`);
    if (!list.length) out.push('(không có)');
    let budget = 60_000;
    for (const s of list) {
      const scope = scopeOf(this.lib, s.machine, s.cwd);
      const title = this.lib.sessions?.[`${s.machine}:${s.id}`]?.title;
      const head = `### [${GROUP_LABEL[groupFor(s)]}] ${scope.name}${title ? ` · ${title}` : ''} · máy ${s.machine} · ${hm(s.first)}–${hm(s.last)}${s.interrupts ? ` · ngắt ${s.interrupts} lần` : ''}`;
      const per = s.prompts.length > 15 ? 180 : 400;
      const shown = s.prompts.length > 15 ? [...s.prompts.slice(0, 5), ...s.prompts.slice(-10)] : s.prompts;
      const lines = shown.map((p) => `- ${hm(p.t)} ${clip(oneLine(p.x), per)}${results.replies[p.u] ? `\n  ↳ ${results.replies[p.u]}` : ''}`);
      if (s.prompts.length > shown.length) lines.splice(5, 0, `- … (${s.prompts.length - shown.length} câu nữa)`);
      if (s.cmds.length) lines.push(`- lệnh: ${[...new Set(s.cmds)].slice(0, 8).join(', ')}`);
      const block = [head, ...lines].join('\n');
      if (budget - block.length < 0) {
        out.push(`(… còn ${list.length - list.indexOf(s)} session, cắt bớt cho gọn)`);
        break;
      }
      budget -= block.length;
      out.push(block);
    }

    if (results.commits.length) out.push('', '## Commit của người dùng trong ngày', ...results.commits.map((c) => `- ${hm(c.t)} [${c.repo}] ${c.x}`));

    // Việc có thể đóng: việc cá nhân đang mở / gợi ý đã có trước khi ngày này hết, và dòng đang làm của 7 ngày trước.
    const todos = Object.entries(this.lib.todos ?? {}).filter(([, t]) => !t.deleted && (t.status === 'open' || t.status === 'suggested') && !(t.reopenedAt && t.reopenedAt >= to));
    const doing = Object.values(this.lib.worklog ?? {})
      .filter((x) => !x.deleted && x.date < date && dayStart(x.date) >= from - 7.5 * DAY)
      .flatMap((x) => x.items.filter(isDoing).map((i) => `- [${x.date}/${i.id}] ${i.text}${i.next ? ` — còn: ${i.next}` : ''}`));
    if (todos.length || doing.length)
      out.push('', '## Việc đang mở và việc dở từ trước (đã xong thì đưa mã vào done)', ...todos.map(([id, t]) => `- [${id}] ${t.text}${t.status === 'suggested' ? ' (gợi ý)' : ''}${t.why ? ` — ${clip(oneLine(t.why), 160)}` : ''}`), ...doing);

    const inDay = (t?: number) => !!t && t >= from && t < to;
    const done = Object.values(this.lib.todos ?? {}).filter((t) => !t.deleted && t.status === 'done' && !t.doneLog && inDay(t.doneAt));
    if (done.length) out.push('', '## Việc cá nhân đánh dấu xong trong ngày', ...done.map((t) => `- ${t.text}`));
    const runs = Object.values(this.lib.runs ?? {}).filter((r) => !r.deleted && inDay(r.endedAt) && (r.status === 'done' || r.status === 'partial'));
    if (runs.length)
      out.push('', '## Trợ lý tự làm trong ngày (chỉ ghi nếu người dùng đã duyệt)', ...runs.map((r) => `- "${this.lib.todos?.[r.todo]?.text ?? r.todo}" → ${r.status}${r.review ? `, người dùng: ${r.review}` : ', chưa duyệt'}`));
    const manual = Object.values(this.lib.habitLog ?? {}).filter((h) => !h.deleted && inDay(h.at));
    if (manual.length) out.push('', '## Việc làm tay người dùng tự ghi', ...manual.map((h) => `- ${hm(h.at)} ${h.text}${h.minutes ? ` (${h.minutes} phút)` : ''}`));
    const w = this.lib.worklog?.[date];
    const mine = (w?.items ?? []).filter(keptItem);
    if (mine.length) out.push('', '## Dòng người dùng đã tự ghi hoặc gắn sao (giữ nguyên, đừng ghi trùng)', ...mine.map((i) => `- [${GROUP_LABEL[i.group]}] ${i.star ? '★ ' : ''}${i.text}`));
    const old = (w?.items ?? []).filter((i) => !keptItem(i));
    if (old.length) out.push('', '## Bản tóm tắt trước (sẽ được thay bằng bản bạn ghi)', ...old.map((i) => `- [${GROUP_LABEL[i.group]}] ${i.text}`));
    return out.join('\n');
  }

  // Ghi nhật ký một ngày. append = false: thay mọi dòng Claude ghi trước đó (giữ dòng người dùng ghi hoặc gắn sao).
  // append = true: thêm dòng (người dùng nhờ Claude ghi giữa chừng), tính là dòng người dùng ghi.
  async write(date: string, items: { group: WorkGroup; text: string; project?: string; doing?: boolean; next?: string }[], o: { session?: string; append?: boolean; done?: { id: string; why: string }[] }): Promise<string> {
    if (!validDay(date)) throw new Error(`Ngày sai định dạng "${date}", cần yyyy-mm-dd`);
    if (date > localDate()) throw new Error('Không ghi nhật ký cho ngày chưa tới');
    const clean = items
      .map((i) => ({ group: i.group === 'work' ? 'work' : 'personal', text: oneLine(i.text ?? '').slice(0, 300), project: i.project ? oneLine(i.project).slice(0, 60) : undefined, doing: !!i.doing, next: i.doing && i.next ? oneLine(i.next).slice(0, 160) : undefined }) as const)
      .filter((i) => i.text)
      .slice(0, 40);
    const stats = o.append ? undefined : (await this.allStats(dayStart(date)).catch(() => null))?.days[date];
    const prev = this.lib.worklog?.[date];
    const by = o.append ? 'user' : 'claude';
    const fresh: WorklogItem[] = clean.map((i) => ({ id: crypto.randomUUID().slice(0, 8), group: i.group, text: i.text, ...(i.project ? { project: i.project } : {}), by, ...(i.doing ? { doing: true } : {}), ...(i.next ? { next: i.next } : {}) }));
    const kept = (prev && !prev.deleted ? prev.items : []).filter((i) => o.append || keptItem(i));
    const next: LibraryWorklog = {
      date,
      items: [...kept, ...fresh],
      ...(stats ? { stats } : prev?.stats ? { stats: prev.stats } : {}),
      ...(o.append
        ? { summarizedAt: prev?.summarizedAt, machine: prev?.machine, session: prev?.session }
        : { summarizedAt: Date.now(), machine: this.d.self.name, ...(o.session ? { session: o.session } : {}) }),
      updatedAt: nextStamp(prev?.updatedAt),
    };
    let closed = 0;
    await this.d.library.update((lib) => {
      lib.worklog ??= {};
      lib.worklog[date] = next;
      for (const x of o.done ?? []) if (closeRef(lib, x.id, oneLine(x.why), date)) closed++;
    });
    this.d.libraryChanged();
    const also = o.done?.length ? ` Đã đóng ${closed}/${o.done.length} việc.` : '';
    if (o.append) return `Đã thêm ${fresh.length} dòng vào nhật ký ngày ${date}.${also}`;
    return `Đã ghi ${fresh.length} dòng nhật ký ngày ${date}${kept.length ? ` (giữ ${kept.length} dòng người dùng ghi)` : ''}.${also}`;
  }

  status() {
    return { enabled: this.cfg.enabled, at: this.cfg.at, running: this.job ? { session: this.job.session, dates: this.job.dates } : undefined, lastError: this.lastError };
  }
}
