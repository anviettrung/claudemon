// Hạn mức ChatGPT (Codex) và tự đánh thức cửa sổ 5 giờ. Lịch và mốc neo dùng chung luật với Claude (src/wakeup.ts).
//
// Khác Claude: đọc hạn mức (account/rateLimits/read) không tốn hạn mức và không mở cửa sổ, nên đọc được cả lúc cửa sổ
// trống hay trong giờ nghỉ; mở cửa sổ là một lượt riêng (Codex.poke, khoảng 14 nghìn token input của model rẻ nhất).
//
// Khi chưa có cửa sổ nào, máy chủ vẫn trả 0% và mốc reset = "bây giờ + 5 giờ", trôi theo từng lần đọc. Đồng hồ máy có
// thể lệch máy chủ cả phút nên không so được với giờ máy: so hai lần đọc, mốc trôi theo thời gian là cửa sổ trống.
import type { Codex } from './codex.ts';
import type { CodexInfo } from './protocol.ts';
import { readJson, RETRY_MS, TICK_MS, Waker, type WakeConfig } from './wakeup.ts';

const CONFIRM_MS = 8000; // khoảng cách tối thiểu giữa hai lần đọc để so mốc reset
const NEAR_MS = 3 * 60_000; // mốc reset cách "bây giờ + 5 giờ" dưới mức này thì chưa chắc cửa sổ đã mở

export interface Reading {
  at: number;
  resetsAt: number;
  percent: number;
  windowMs: number;
}

const nearFull = (r: Reading) => r.percent === 0 && Math.abs(r.resetsAt - r.at - r.windowMs) < NEAR_MS;

// true = cửa sổ đang mở, false = trống, undefined = cần đọc thêm một lần nữa sau CONFIRM_MS.
export function windowState(r: Reading, prev?: Reading): boolean | undefined {
  if (r.resetsAt <= r.at) return false;
  if (!nearFull(r)) return true;
  const elapsed = prev ? r.at - prev.at : 0;
  if (!prev || elapsed < CONFIRM_MS || !nearFull(prev)) return undefined;
  return r.resetsAt - prev.resetsAt < elapsed - CONFIRM_MS / 2;
}

export class CodexWaker extends Waker {
  private prev: Reading | undefined;
  private undecided = false;
  // Gói có cửa sổ 5 giờ không (có gói chỉ có cửa sổ tuần / tháng).
  supported = false;

  constructor(
    cfg: WakeConfig,
    statePath: string,
    private codex: Codex,
    watched: () => boolean,
    running: () => boolean,
    private onChange: () => void,
  ) {
    super('codex', cfg, statePath, watched, running);
  }

  async init() {
    this.saved = (await readJson(this.statePath)) ?? {};
    if (this.enabled) this.logSchedule();
    setInterval(() => void this.tick(), TICK_MS);
  }

  // Codex vừa có số mới (đọc chủ động, hoặc nó tự báo sau mỗi lần model trả lời).
  observe(i: CodexInfo) {
    if (!i.available) {
      this.supported = false;
      return;
    }
    if (this.account.email && i.email && this.account.email !== i.email) {
      // Đăng nhập tài khoản khác: số cũ không còn nghĩa.
      this.saved = {};
      this.prev = undefined;
      this.account = { id: i.email, email: i.email };
      return;
    }
    this.account = { id: i.email, email: i.email };
    const five = i.windows.find((w) => w.mins === 300);
    this.supported = !!five;
    if (!five || !i.fetchedAt || i.fetchedAt === this.saved.snap?.fetchedAt) return;
    const week = i.windows.find((w) => w.mins === 7 * 1440);
    const r: Reading = { at: i.fetchedAt, resetsAt: five.resetsAt ?? 0, percent: five.percent, windowMs: 300 * 60_000 };
    const open = windowState(r, this.prev);
    this.undecided = open === undefined;
    if (!this.prev || !nearFull(this.prev) || r.at - this.prev.at >= CONFIRM_MS) this.prev = r;
    const old = this.saved.snap;
    this.saved.snap = {
      fetchedAt: r.at,
      // Chưa chắc thì giữ kết luận cũ; lần đọc sau quyết định.
      fiveHour: open === undefined ? (old?.fiveHour ?? null) : open ? r.percent : null,
      resetsAt: open === undefined ? (old?.resetsAt ?? null) : open ? r.resetsAt : null,
      weekly: week?.percent ?? null,
      weeklyResetsAt: week?.resetsAt ?? null,
      status: open && r.percent >= 100 ? 'rejected' : 'allowed',
    };
    void this.save();
  }

  private async tick() {
    if (this.busy || !this.supported) return;
    const now = Date.now();
    if (now < this.backoffUntil) return;
    if (this.undecided || this.stale(now)) return this.run('refresh');
    const why = this.enabled ? this.pokeReason(now) : null;
    if (why) await this.run('poke', why);
  }

  // Đọc số, đọc thêm lần nữa nếu chưa rõ cửa sổ đã mở hay chưa.
  private async read() {
    await this.codex.readLimits();
    if (!this.undecided) return;
    await Bun.sleep(CONFIRM_MS + 500);
    await this.codex.readLimits();
  }

  run(kind: 'refresh' | 'poke', why = 'tay'): Promise<void> {
    if (this.busy) return this.busy;
    this.busy = (async () => {
      try {
        // Cửa sổ có thể vừa được mở ở nơi khác (app Codex, máy kia): đọc lại rồi mới mở.
        await this.read();
        if (kind === 'poke' && !this.active(Date.now())) {
          this.saved.lastPoke = { at: Date.now(), ok: false, why };
          await this.codex.poke(this.cfg.probeModel);
          this.prev = undefined;
          await this.read();
          const ok = this.active(Date.now());
          this.saved.lastPoke.ok = ok;
          const r = this.saved.snap?.resetsAt;
          console.log(`[wakeup] codex: poke (${why}) → ${ok && r ? `reset ${new Date(r).toLocaleString('vi-VN')}` : 'chưa thấy cửa sổ mở'}`);
          if (!ok) this.backoffUntil = Date.now() + RETRY_MS;
        }
        this.lastError = undefined;
      } catch (e) {
        this.lastError = (e as Error).message;
        this.backoffUntil = Date.now() + RETRY_MS;
        console.log(`[wakeup] codex: lỗi (${kind}): ${this.lastError}`);
      }
      await this.save();
    })().finally(() => {
      this.busy = null;
      this.onChange();
    });
    return this.busy;
  }

  // Tắt tự đánh thức thì vẫn theo dõi hạn mức, chỉ không có lần poke kế tiếp.
  override info() {
    const u = super.info();
    return this.enabled ? u : { ...u, phase: u.phase === 'quiet' ? ('idle' as const) : u.phase, nextPokeAt: undefined, schedule: undefined };
  }
}
