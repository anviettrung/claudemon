// claudemon-agent: phục vụ giao diện web và điều khiển các session Claude Code và Codex trên máy này.
import { getSessionMessages, listSessions, query, renameSession, type SDKSessionInfo, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { documents } from './documents.ts';
import index from '../web/index.html';
import { filePath, getMedia, mergeShell, toChatMessage, toCommandInfo } from './normalize.ts';
import { Shells } from './shell.ts';
import {
  EFFORT_LEVELS,
  HABIT_MARK_STATUSES,
  PERMISSION_MODES,
  CHECK_RESULTS,
  PATCH_STATUSES,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Attachment,
  type CheckResult,
  type ChecklistItem,
  type HabitMarkStatus,
  type LibraryHabitMark,
  type LibraryWorklog,
  type Outcomes,
  type LibraryPatch,
  type PatchStatus,
  type TaskPriority,
  type TaskStatus,
  type ChatMessage,
  type DeleteResult,
  type Effort,
  type MachineInfo,
  type McpListResponse,
  type McpServerInfo,
  type ModelOption,
  type ServerEvent,
  type SessionMeta,
  type SessionSummary,
  type SlashCommandInfo,
  type UiPermissionMode,
  type CodexInfo,
  type Provider,
  type UsageInfo,
} from './protocol.ts';
import { askJson } from './refine.ts';
import { cleanRoute, routePrompt, routeSchema, ROUTE_SYSTEM, ROUTE_TIMEOUT_MS, type RoutePick } from './route.ts';
import { DEFAULT_EFFORT, defaultModel } from './pick.ts';
import { LibraryStore, nextStamp } from './library.ts';
import { readTranscript, recycle, sessionFiles } from './transcript.ts';
import { codexCost, sessionCost } from './cost.ts';
import { Codex, CodexSession } from './codex.ts';
import { CLAUDE_PATH, contextFromUsage, LiveSession, toMcpInfo, type Decision, setAssistantHooks, setChecklistHooks, setHabitHooks, setPatchHooks, setWorklogHooks } from './sessions.ts';
import { validDay, Worklog, type WorklogConfig } from './worklog.ts';
import { closeLinked, finishItem, isDoing, statusPatch } from './worklink.ts';
import { localOutcomes } from './outcomes.ts';
import { Assistant, ASSISTANT_TAG, parseLocalTime, validDate, type AssistantConfig } from './assistant.ts';
import { COLORS, Discord } from './discord.ts';
import { HabitStore } from './habits.ts';
import { analyzeHabits, habitsReportText, type MachineEvents } from './habits-analyze.ts';
import {
  applyPatchItems,
  carryOverItems,
  cleanPatchItems,
  copyAllItems,
  normPatchItems,
  patchForClaude,
  PATCH_STATUS_LABEL,
  renumberItems,
  reorderItems,
} from './patch.ts';
import { ClaudeWaker, type WakeConfig } from './wakeup.ts';
import { CodexWaker } from './wakeup-codex.ts';
import { AutoPause, validThreshold } from './autopause.ts';
import { PushHub } from './push.ts';
import { configureGuard } from './guard.ts';
import { accessMode, isAllowed, isLocal, isOriginAllowed, type AccessConfig } from './access.ts';

interface MachinesFile {
  owner: string;
  port: number;
  access?: AccessConfig;
  machines: MachineInfo[];
  wakeup?: { claude?: WakeConfig; codex?: WakeConfig };
  // Model đọc tin đầu để tự chọn model cho session mới (src/route.ts). Codex bỏ trống = model rẻ nhất.
  route?: { claudeModel?: string; codexModel?: string };
  assistant?: AssistantConfig;
  worklog?: WorklogConfig;
}

const ROOT = resolve(import.meta.dir, '..');
const config: MachinesFile = await Bun.file(resolve(ROOT, 'machines.json')).json();
const computer = (process.env.COMPUTERNAME ?? '').toUpperCase();
const self: MachineInfo = config.machines.find((m) => m.computer.toUpperCase() === computer) ?? {
  name: computer || 'local',
  computer,
};
const PORT = Number(process.env.CLAUDEMON_PORT ?? config.port);

const ACCESS = accessMode(config.access);

// Hậu tố MagicDNS của tailnet (vd tailxxxxxx.ts.net), lấy từ `tailscale status`.
async function tailnetSuffix(): Promise<string | null> {
  const exe = Bun.which('tailscale') ?? 'C:\\Program Files\\Tailscale\\tailscale.exe';
  try {
    const p = Bun.spawn([exe, 'status', '--json'], { stdout: 'pipe', stderr: 'ignore' });
    const status = JSON.parse(await new Response(p.stdout).text());
    return status.MagicDNSSuffix || null;
  } catch {
    return null;
  }
}
// Địa chỉ HTTPS của từng máy: `url` khai trong machines.json (Cloudflare Tunnel, proxy...), hoặc tự tính từ tailnet.
const suffix = ACCESS === 'tailscale' ? await tailnetSuffix() : null;
const machines: MachineInfo[] = config.machines.map((m) => ({
  ...m,
  url: m.url?.replace(/\/+$/, '') || (suffix && m.host ? `https://${m.host}.${suffix}` : undefined),
}));
if (ACCESS === 'local') for (const m of machines) m.url = undefined;
// Agent hỏi thẳng agent máy khác được chỉ khi qua Tailscale: Cloudflare Access hay proxy khác đòi đăng nhập trình duyệt.
const canReachPeers = ACCESS === 'tailscale';
const me = machines.find((m) => m.computer === self.computer);
if (me) self.url = me.url;
// Tệp lịch sử được ghi trong khoảng này mà không phải do agent giữ thì coi như đang mở ở nơi khác.
const ELSEWHERE_MS = 3 * 60_000;
// Lần ghi trước khi agent này chạy có thể do chính agent trước đó (vừa khởi động lại) nên không tính.
const AGENT_START = Date.now();

const live = new Map<string, LiveSession | CodexSession>();
const codexLive = () => [...live.values()].filter((s): s is CodexSession => s instanceof CodexSession);
const claudeLive = () => [...live.values()].filter((s): s is LiveSession => s instanceof LiveSession);
// Lúc agent nhả session; tệp sửa trước mốc này là do chính agent ghi, không phải nơi khác.
const released = new Map<string, number>();
const sockets = new Set<Bun.ServerWebSocket<unknown>>();
// Trợ lý (khởi tạo ở dưới, sau library và hạn mức); broadcast báo sự kiện session cho nó.
let assistant: Assistant | undefined;
let worklog: Worklog | undefined;

function broadcast(e: ServerEvent) {
  const data = JSON.stringify(e);
  for (const ws of sockets) ws.send(data);
  push?.onLocal(e);
  assistant?.onEvent(e);
  worklog?.onEvent(e as { type: string; sessionId?: string });
}

// Lệnh terminal người dùng tự chạy trong thư mục session ("!lệnh"), src/shell.ts.
const shells = new Shells(broadcast);

const libraryEvent = (): ServerEvent => ({ type: 'library', library: library.lib, sync: library.sync, syncError: library.syncError });
const library = new LibraryStore(ROOT, self.name, resolve(ROOT, 'library.cache.json'), () =>
  broadcast(libraryEvent()),
);
await library.init();

// Nút nhanh mặc định. Gieo khi library chưa từng có nút nào (kể cả nút đã xoá). id cố định và updatedAt nhỏ (SEED_STAMP)
// nên hai máy gieo ra cùng một bản, gộp không trùng; người dùng sửa là bản của họ thắng.
if (!Object.keys(library.lib.quickActions ?? {}).length) {
  const SEED_STAMP = 1;
  const seed: [id: string, label: string, text: string, desc: string, send: boolean][] = [
    ['seed-commit', 'Commit', 'commit phần sửa lên nhánh này, chưa push', 'Commit phần sửa của Claude lên nhánh hiện tại, chưa push.', true],
    ['seed-pr', 'Tạo PR', 'commit phần sửa, push nhánh này rồi tạo pull request', 'Commit, push nhánh hiện tại và tạo pull request.', true],
    ['seed-check', 'Kiểm lại', 'chạy test và typecheck của dự án, có lỗi thì sửa', 'Chạy các bước kiểm tra của dự án và sửa lỗi tìm thấy.', true],
    ['seed-explain', 'Giải thích', 'giải thích ngắn gọn: ', 'Gõ tiếp thứ cần giải thích rồi gửi.', false],
  ];
  await library.update((lib) => {
    lib.quickActions ??= {};
    seed.forEach(([id, label, text, desc, send], order) => {
      lib.quickActions[id] = { label, text, desc, send, order, updatedAt: SEED_STAMP };
    });
  });
}

// ---------- Checklist ----------

const shortId = () => crypto.randomUUID().slice(0, 8);

// Mục checklist từ client: giữ id cũ nếu hợp lệ và chưa trùng, không thì cấp id mới.
function cleanItems(raw: unknown): ChecklistItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ChecklistItem[] = [];
  for (const i of raw.slice(0, 300)) {
    const text = str((i as any)?.text, 500);
    if (!text) continue;
    let id = str((i as any)?.id, 16);
    if (!id || !/^[\w-]+$/.test(id) || seen.has(id)) id = shortId();
    seen.add(id);
    out.push((i as any)?.heading ? { id, text, heading: true } : { id, text });
  }
  return out;
}

function liveRun(run: string) {
  const r = library.lib.checklistRuns?.[run];
  if (!r || r.deleted) throw new Error(`Không có lượt chạy checklist ${run}`);
  return r;
}

// Ném lỗi nếu lượt chạy không có hoặc có id mục không thuộc lượt chạy (mục heading không kiểm được).
function checkItems(run: string, results: { item: string }[]) {
  const r = liveRun(run);
  const ids = new Set(r.items.filter((i) => !i.heading).map((i) => i.id));
  const bad = results.filter((x) => !ids.has(x.item)).map((x) => x.item);
  if (bad.length) throw new Error(`Lượt chạy không có mục: ${bad.join(', ')}. Gọi checklist_get để xem id các mục.`);
}

async function setCheckResults(
  run: string,
  results: { item: string; result: CheckResult; note?: string }[],
  by: 'claude' | 'user',
  session?: string,
) {
  checkItems(run, results);
  await library.update((lib) => {
    for (const x of results) {
      const key = `${run}:${x.item}`;
      const prev = lib.checkResults[key];
      lib.checkResults[key] = {
        run,
        item: x.item,
        result: x.result,
        note: x.note?.trim().slice(0, 2000) || undefined,
        by,
        session,
        updatedAt: nextStamp(prev?.updatedAt),
      };
    }
  });
  broadcast(libraryEvent());
}

const RESULT_LABEL: Record<CheckResult, string> = { pass: 'đạt', fail: 'lỗi', skip: 'bỏ qua', todo: 'chưa kiểm' };

setChecklistHooks({
  get(run) {
    const r = liveRun(run);
    const lines = [`Checklist: ${r.name}`, `Phiên bản: ${r.version || '(chưa ghi)'}`, `Lượt chạy: ${run}`];
    if (r.notes.trim()) lines.push('', 'Hướng dẫn:', r.notes.trim());
    lines.push('', 'Các mục ([id] nội dung — kết quả hiện có):');
    for (const i of r.items) {
      if (i.heading) {
        lines.push('', `## ${i.text}`);
        continue;
      }
      const res = library.lib.checkResults?.[`${run}:${i.id}`];
      const cur = res && res.result !== 'todo' ? ` — ${RESULT_LABEL[res.result]}${res.note ? `: ${res.note}` : ''}` : '';
      lines.push(`- [${i.id}] ${i.text}${cur}`);
    }
    return lines.join('\n');
  },
  report(run, results, sessionId) {
    // Ghi nền: tool trả lời ngay, library tự đẩy lên git sau.
    checkItems(run, results);
    void setCheckResults(run, results, 'claude', `${self.name}:${sessionId}`).catch((e) => console.error('checklist_report', e));
    const counts = results.reduce<Record<string, number>>((a, x) => ((a[x.result] = (a[x.result] ?? 0) + 1), a), {});
    return `Đã ghi ${results.length} mục (${Object.entries(counts).map(([k, n]) => `${n} ${RESULT_LABEL[k as CheckResult]}`).join(', ')}).`;
  },
});

// ---------- Patch note theo phiên bản ----------

function livePatch(id: string): LibraryPatch {
  const p = library.lib.patches?.[id];
  if (!p || p.deleted) throw new Error(`Không có patch ${id}`);
  return p;
}

async function savePatch(id: string, fields: Partial<LibraryPatch>) {
  await library.update((lib) => {
    const prev = lib.patches[id];
    lib.patches[id] = { ...prev, ...fields, updatedAt: nextStamp(prev?.updatedAt) } as LibraryPatch;
  });
  broadcast(libraryEvent());
}

// Dự án theo mã, tên hoặc mã task (không phân biệt hoa thường).
function findProject(q: string): string {
  const k = q.trim().toLowerCase();
  const defs = Object.entries(library.lib.projectDefs).filter(([, d]) => !d.deleted);
  const hit = defs.find(([id]) => id.toLowerCase() === k) ?? defs.find(([, d]) => d.name.toLowerCase() === k || d.code.toLowerCase() === k);
  if (!hit) throw new Error(`Không có dự án "${q}". Có: ${defs.map(([id, d]) => `${d.name} (${id})`).join(', ') || '(trống)'}`);
  return hit[0];
}

setPatchHooks({
  list(project) {
    const only = project ? findProject(project) : undefined;
    const lines: string[] = [];
    for (const [pid, d] of Object.entries(library.lib.projectDefs).sort((a, b) => a[1].order - b[1].order)) {
      if (d.deleted || (only && pid !== only)) continue;
      lines.push(`## ${d.name} (mã dự án ${pid}, mã task ${d.code})`);
      const mine = Object.entries(library.lib.patches ?? {}).filter(([, x]) => !x.deleted && x.project === pid);
      if (!mine.length) lines.push('(chưa có patch)');
      for (const [id, x] of mine.sort((a, b) => b[1].createdAt - a[1].createdAt))
        lines.push(`- [${id}] ${x.version} · ${PATCH_STATUS_LABEL[x.status]}${x.releaseDate ? ` · phát hành ${x.releaseDate}` : ''} · ${x.items.length} mục`);
      lines.push('');
    }
    return lines.join('\n').trim() || 'Chưa có dự án nào.';
  },
  create(a) {
    const src = a.from ? livePatch(a.from) : undefined;
    const project = a.project ? findProject(a.project) : src?.project;
    if (!project) throw new Error('Cần project hoặc from');
    if (src && src.project !== project) throw new Error('Patch nguồn thuộc dự án khác');
    const version = a.version.trim().slice(0, 40);
    if (!version) throw new Error('Patch cần có số phiên bản');
    const clash = Object.entries(library.lib.patches ?? {}).find(
      ([k, x]) => !x.deleted && x.project === project && x.version === version && !(a.retireFrom && k === a.from),
    );
    if (clash) throw new Error(`Dự án đã có patch ${version} (mã ${clash[0]}). Muốn chép lại bản đó thì truyền from: ${clash[0]} và retireFrom: true.`);
    if (a.releaseDate && !/^\d{4}-\d{2}-\d{2}$/.test(a.releaseDate)) throw new Error('Ngày phát hành dạng yyyy-mm-dd');
    const all = a.copy === 'all';
    const items = src ? (all ? copyAllItems(src.items) : carryOverItems(src.items)) : [];
    const id = crypto.randomUUID().slice(0, 13);
    // Ghi nền như patch_write: bản trong bộ nhớ đổi ngay nên patch_get / patch_write gọi tiếp thấy được.
    void library
      .update((lib) => {
        lib.patches[id] = {
          project,
          version,
          status: a.status ?? (all && src ? src.status : 'planning'),
          releaseDate: a.releaseDate ?? (all ? src?.releaseDate : undefined),
          notes: (a.notes ?? (all ? src?.notes : '') ?? '').slice(0, 20_000),
          items,
          createdAt: Date.now(),
          updatedAt: nextStamp(),
        };
        if (src && a.retireFrom) lib.patches[a.from!] = { ...src, deleted: true, updatedAt: nextStamp(src.updatedAt) };
      })
      .then(() => broadcast(libraryEvent()))
      .catch((e) => console.error('patch_create', e));
    const name = library.lib.projectDefs[project]?.name ?? project;
    const parts = [`Đã tạo patch ${version} cho dự án ${name}, mã patch ${id}, ${items.length} mục.`];
    if (src) parts.push(`Chép ${all ? 'trọn' : 'các mục còn dang dở của'} bản ${src.version} (${a.from}).`);
    if (src && a.retireFrom) parts.push(`Đã xoá patch nguồn ${a.from}.`);
    return parts.join(' ');
  },
  get(id) {
    const p = livePatch(id);
    return patchForClaude(id, p, library.lib.projectDefs[p.project]?.name ?? p.project);
  },
  write(id, changes, replace, opts) {
    const p = livePatch(id);
    const r = applyPatchItems(p.items, changes, replace);
    let items = r.items;
    if (opts?.order?.length) items = reorderItems(items, opts.order);
    if (opts?.renumber) items = renumberItems(items);
    // Ghi nền: tool trả lời ngay, library tự đẩy lên git sau.
    void savePatch(id, { items }).catch((e) => console.error('patch_write', e));
    const extra = [opts?.order?.length ? ' Đã xếp lại thứ tự.' : '', opts?.renumber ? ' Đã đánh số lại từ #1.' : ''].join('');
    return `Đã ghi: thêm ${r.added}, sửa ${r.changed}, xoá ${r.removed} mục. Patch hiện có ${items.length} mục.${extra}`;
  },
});

// ---------- Thói quen (src/habits.ts) ----------

// Sự kiện rút từ lịch sử Claude Code của máy này, lưu riêng (gitignore). Quét lần đầu sau khi agent ổn định, rồi mỗi 15 phút.
const habits = new HabitStore(resolve(ROOT, 'habits.state.json'));
await habits.init();
setTimeout(() => void habits.scan().catch((e) => console.error('[habits]', e)), 20_000);
setInterval(() => void habits.scan().catch((e) => console.error('[habits]', e)), 15 * 60_000);

// Sự kiện của máy này, quét thêm nếu lần quét trước đã cũ.
async function habitEvents(since: number) {
  if (Date.now() - habits.scannedAt > 2 * 60_000) await habits.scan();
  return { machine: self.name, scannedAt: habits.scannedAt, events: habits.events(since) };
}

// Gộp sự kiện mọi máy: máy này đọc thẳng, máy khác hỏi agent của nó (chỉ khi dùng Tailscale). Máy không hỏi được thì bỏ qua.
async function allHabitEvents(since: number): Promise<{ sources: MachineEvents[]; missing: string[] }> {
  const sources: MachineEvents[] = [await habitEvents(since)];
  const missing: string[] = [];
  await Promise.all(
    machines
      .filter((m) => m.computer !== self.computer)
      .map(async (m) => {
        try {
          if (!canReachPeers || !m.url) throw new Error('không hỏi thẳng được máy này');
          const res = await fetch(`${m.url}/api/habits/events?since=${since}`, { signal: AbortSignal.timeout(30_000) });
          if (!res.ok) throw new Error(String(res.status));
          const j = (await res.json()) as MachineEvents;
          sources.push({ machine: m.name, events: j.events });
        } catch {
          missing.push(m.name);
        }
      }),
  );
  return { sources, missing };
}

// Câu Claude trả lời và commit trong khoảng [since, until) của riêng máy này / gộp mọi máy.
async function ownOutcomes(since: number, until: number): Promise<Outcomes> {
  const { events } = await habitEvents(since);
  return localOutcomes([...new Set(events.filter((e) => e.t < until && e.k === 'p').map((e) => e.c))], since, until);
}
async function allOutcomes(since: number, until: number): Promise<Outcomes & { missing: string[] }> {
  const out: Outcomes & { missing: string[] } = { ...(await ownOutcomes(since, until)), missing: [] };
  await Promise.all(
    machines
      .filter((m) => m.computer !== self.computer)
      .map(async (m) => {
        try {
          if (!canReachPeers || !m.url) throw new Error('không hỏi thẳng được máy này');
          const res = await fetch(`${m.url}/api/worklog/outcomes?since=${since}&until=${until}`, { signal: AbortSignal.timeout(60_000) });
          if (!res.ok) throw new Error(String(res.status));
          const j = (await res.json()) as Outcomes;
          Object.assign(out.replies, j.replies);
          // Kho đã kéo về cả hai máy thì cùng một commit chỉ kể một lần.
          const have = new Set(out.commits.map((c) => `${c.t}|${c.x}`));
          out.commits.push(...j.commits.filter((c) => !have.has(`${c.t}|${c.x}`)));
        } catch {
          out.missing.push(m.name);
        }
      }),
  );
  out.commits.sort((a, b) => a.t - b.t);
  return out;
}

function saveHabitMark(a: { id?: string; kind: LibraryHabitMark['kind']; pattern: string; status: HabitMarkStatus; note?: string; label?: string; by: 'user' | 'claude'; deleted?: boolean }) {
  const pattern = a.pattern.trim().slice(0, 400);
  // Đánh dấu lại cùng mẫu thì sửa bản cũ, không tạo bản trùng.
  const id =
    a.id ??
    Object.entries(library.lib.habitMarks ?? {}).find(([, m]) => !m.deleted && m.kind === a.kind && m.pattern === pattern)?.[0] ??
    crypto.randomUUID().slice(0, 12);
  const prev = library.lib.habitMarks?.[id];
  return library
    .update((lib) => {
      lib.habitMarks ??= {};
      lib.habitMarks[id] = {
        kind: a.kind,
        pattern,
        status: a.status,
        ...(a.note?.trim() ? { note: a.note.trim().slice(0, 500) } : {}),
        ...((a.label ?? prev?.label)?.trim() ? { label: (a.label ?? prev!.label)!.trim().slice(0, 120) } : {}),
        // Đổi trạng thái thì mốc so trước / sau tính lại từ bây giờ.
        at: prev && prev.status === a.status && !prev.deleted ? prev.at : Date.now(),
        by: a.by,
        ...(a.deleted ? { deleted: true } : {}),
        updatedAt: nextStamp(prev?.updatedAt),
      };
    })
    .then(() => {
      broadcast(libraryEvent());
      return id;
    });
}

setHabitHooks({
  async report(a) {
    const days = a.days ?? 90;
    const { sources, missing } = await allHabitEvents(Date.now() - days * 86_400_000);
    const r = analyzeHabits(sources, library.lib.habitLog ?? {}, library.lib.habitMarks ?? {}, days);
    const text = habitsReportText(r, { section: a.section, top: a.top, examples: a.examples });
    return missing.length ? `(Không lấy được dữ liệu máy ${missing.join(', ')}: agent mất kết nối.)\n\n${text}` : text;
  },
  mark(a) {
    void saveHabitMark({ ...a, by: 'claude' }).catch((e) => console.error('habits_mark', e));
    return `Đã đánh dấu nhóm ${a.kind} "${a.pattern.slice(0, 80)}": ${a.status}${a.note ? ` (${a.note})` : ''}.`;
  },
});

// Tự đánh thức cửa sổ 5 giờ của Claude và theo dõi hạn mức (gộp từ ai-wake-up).
// Tự dừng session khi hạn mức 5 giờ chạm ngưỡng (src/autopause.ts).
const autopause = new AutoPause(
  resolve(ROOT, 'autopause.state.json'),
  () => waker.info(),
  // Hạn mức Claude: session ChatGPT không liên quan.
  () => claudeLive(),
  (id, why) => {
    broadcast({ type: 'error', sessionId: id, error: `${why} Bấm "Chạy vượt giới hạn" nếu muốn session này chạy tiếp.` });
    broadcastUsage();
  },
);
await autopause.init();
const usageInfo = (): UsageInfo => {
  const u = waker.info();
  return { ...u, autoPause: autopause.info(u) };
};
const broadcastUsage = () => broadcast({ type: 'usage', usage: usageInfo() });

const waker = new ClaudeWaker(
  config.wakeup?.claude ?? {},
  resolve(ROOT, 'wakeup.state.json'),
  CLAUDE_PATH,
  () => sockets.size > 0,
  () => {
    broadcastUsage();
    void autopause.check();
  },
  () => claudeLive().some((s) => s.state !== 'idle'),
);
await waker.init();
// Lượt Claude Code tự mở (không qua send) cũng phải bị dừng khi đang chạm ngưỡng.
setInterval(() => void autopause.check(), 15_000);

// Thông báo đẩy tới thiết bị đã bật (src/push.ts). Khoá VAPID và danh sách thiết bị là riêng của máy, không vào kho.
let push: PushHub | undefined;
push = new PushHub(
  resolve(ROOT, 'push.keys.json'),
  resolve(ROOT, 'push.subs.json'),
  self,
  canReachPeers ? machines.filter((m) => m.computer.toUpperCase() !== computer) : [],
  (machine, id, fallback) => library.lib.sessions[`${machine}:${id}`]?.title || fallback || 'Session',
  () => summaries(),
);

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);

// Tên rút gọn từ câu hỏi đầu: bỏ markdown và xuống dòng, lấy câu đầu, tối đa 50 ký tự cắt ở ranh giới từ.
// Dùng khi session chưa có tiêu đề (Claude Code chưa kịp sinh ai-title, hoặc phiên Claude desktop không có).
function shortTitle(text: string, max = 50): string {
  let t = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[`*_#>\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentence = t.match(/^.{12,}?[.?!。](?=\s|$)/);
  if (sentence) t = sentence[0];
  t = t.replace(/[.。]$/, '');
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[,;:\s]+$/, '') + '…';
}

// ---------- ChatGPT qua Codex (src/codex.ts) ----------

const codex: Codex = new Codex(
  (info) => {
    codexWaker.observe(info);
    broadcastCodex();
    void codexPause.check();
  },
  () => void pushSessions(),
  (t) => shortTitle(t),
);
// Hạn mức ChatGPT: tự đánh thức cửa sổ 5 giờ và tự dừng theo ngưỡng, như Claude nhưng ngưỡng và mốc neo riêng.
const codexWaker: CodexWaker = new CodexWaker(
  config.wakeup?.codex ?? { enabled: false },
  resolve(ROOT, 'wakeup.codex.state.json'),
  codex,
  () => sockets.size > 0,
  () => codexLive().some((s) => s.state !== 'idle'),
  () => {
    broadcastCodex();
    void codexPause.check();
  },
);
const codexPause: AutoPause = new AutoPause(
  resolve(ROOT, 'autopause.codex.state.json'),
  () => codexWaker.info(),
  () => codexLive(),
  (id, why) => {
    broadcast({ type: 'error', sessionId: id, error: `${why} Bấm "Chạy vượt giới hạn" nếu muốn session này chạy tiếp.` });
    broadcastCodex();
  },
  'ChatGPT',
);
await codexPause.init();
await codexWaker.init();
setInterval(() => void codexPause.check(), 15_000);
function codexInfo(): CodexInfo {
  const info = codex.info();
  if (!codexWaker.supported) return info;
  const u = codexWaker.info();
  return { ...info, usage: { ...u, autoPause: codexPause.info(u) } };
}
const broadcastCodex = () => broadcast({ type: 'codex', codex: codexInfo() });
const pauseOf = (id: string) => (codex.owns(id) ? codexPause : autopause);

// Tài khoản, gói: đổi hiếm nên đọc thưa; số hạn mức do codexWaker đọc.
const CODEX_REFRESH_MS = 10 * 60_000;
void codex.refresh().then((i) => (i.available ? pushSessions() : undefined));
setInterval(() => void codex.refresh(), CODEX_REFRESH_MS);

async function openCodex(o: { id?: string; cwd: string; mode: UiPermissionMode; model?: string; effort?: Effort }): Promise<CodexSession> {
  const s = await codex.open(o, sessionEmit, sessionEnded);
  live.set(s.id, s);
  return s;
}

// Thư mục làm việc của một session bất kỳ (Claude hoặc Codex), kể cả khi chưa chạy.
async function cwdOf(id: string): Promise<string | undefined> {
  const l = live.get(id);
  if (l) return l.cwd;
  if (codex.owns(id)) return codex.cwdOf(id).catch(() => undefined);
  return (await sessionInfos()).find((i) => i.sessionId === id)?.cwd;
}

// Session mới mở từ ClaudeMon: tên tạm từ tin đầu, dùng tới khi tệp lịch sử có tiêu đề.
const draftTitles = new Map<string, string>();

let listCache: { at: number; items: SDKSessionInfo[] } | null = null;
async function sessionInfos(fresh = false): Promise<SDKSessionInfo[]> {
  if (!fresh && listCache && Date.now() - listCache.at < 3000) return listCache.items;
  const items = await listSessions({ limit: 300 });
  listCache = { at: Date.now(), items };
  return items;
}

async function summaries(fresh = false): Promise<SessionSummary[]> {
  const infos = await sessionInfos(fresh);
  const now = Date.now();
  const out: SessionSummary[] = infos.map((i) => {
    const l = live.get(i.sessionId);
    return {
      id: i.sessionId,
      // summary trùng firstPrompt nghĩa là chưa có tiêu đề (tự đặt hay ai-title): rút gọn câu hỏi đầu.
      title:
        i.customTitle ||
        (i.summary && i.summary !== i.firstPrompt ? i.summary : '') ||
        draftTitles.get(i.sessionId) ||
        (i.firstPrompt ? shortTitle(i.firstPrompt) : '') ||
        '(chưa có tiêu đề)',
      cwd: i.cwd ?? '',
      gitBranch: i.gitBranch,
      lastModified: i.lastModified,
      createdAt: i.createdAt,
      live: !!l?.live,
      state: l?.state ?? 'idle',
      turnStartedAt: l?.turnStartedAt,
      elsewhere: !l && now - i.lastModified < ELSEWHERE_MS && i.lastModified > Math.max(released.get(i.sessionId) ?? 0, AGENT_START),
    };
  });
  for (const t of await codex.threads(fresh)) {
    const l = live.get(t.id);
    out.push({
      id: t.id,
      provider: 'codex',
      title: t.title,
      cwd: t.cwd,
      gitBranch: t.gitBranch,
      lastModified: t.updatedAt,
      createdAt: t.createdAt,
      live: !!l?.live,
      state: l?.state ?? 'idle',
      turnStartedAt: l?.turnStartedAt,
      elsewhere: !l && now - t.updatedAt < ELSEWHERE_MS && t.updatedAt > Math.max(released.get(t.id) ?? 0, AGENT_START),
    });
  }
  // Session mới tạo có thể chưa kịp có tệp lịch sử.
  for (const l of live.values()) {
    if (!out.some((s) => s.id === l.id))
      out.unshift({ id: l.id, ...(l instanceof CodexSession ? { provider: 'codex' as const } : {}), title: draftTitles.get(l.id) ?? '(session mới)', cwd: l.cwd, lastModified: now, live: true, state: l.state, turnStartedAt: l.turnStartedAt, elsewhere: false });
  }
  return out.sort((a, b) => b.lastModified - a.lastModified);
}

async function pushSessions() {
  broadcast({ type: 'sessions', sessions: await summaries(true) });
}

function sessionEmit(e: ServerEvent) {
  broadcast(e);
  // Hết một lượt thì tiêu đề và thời gian trong danh sách có thể đã đổi.
  if (e.type === 'result') void pushSessions();
}

function sessionEnded(ended: LiveSession | CodexSession) {
  if (live.get(ended.id) === ended) live.delete(ended.id);
  // Chừa vài giây cho lần ghi cuối của tiến trình vừa tắt.
  released.set(ended.id, Date.now() + 5000);
  void pushSessions();
}

function startLive(id: string, cwd: string, resume: boolean, mode: UiPermissionMode, model?: string, effort?: Effort, unattended = false) {
  const s = new LiveSession(id, cwd, { resume, mode, model, effort, unattended }, sessionEmit, sessionEnded);
  live.set(id, s);
  return s;
}

// Người dùng tự đổi model / effort: thắng lựa chọn tự động, kể cả khi đang chọn dở.
async function changeModel(s: LiveSession | CodexSession, model?: string, effort?: Effort) {
  if (!model && !effort) return;
  await s.route.override(async () => {
    if (model) await s.setModel(model);
    if (effort) await s.setEffort(effort);
  });
}

function parseMode(v: unknown): UiPermissionMode {
  return PERMISSION_MODES.includes(v as UiPermissionMode) ? (v as UiPermissionMode) : 'default';
}

const parseEffort = (v: unknown): Effort | undefined => (EFFORT_LEVELS.includes(v as Effort) ? (v as Effort) : undefined);
const parseModel = (v: unknown) => (typeof v === 'string' && /^[\w.\-\[\]:]{1,80}$/.test(v) ? v : undefined);

// Ảnh tối đa 5 MB mỗi tấm (giới hạn của API), tổng tối đa 40 MB mỗi tin.
function parseAttachments(v: unknown): Attachment[] {
  if (!Array.isArray(v)) return [];
  const out: Attachment[] = [];
  let total = 0;
  for (const a of v.slice(0, 10)) {
    if (typeof a?.data !== 'string' || typeof a?.name !== 'string') continue;
    const bytes = Math.floor((a.data.length * 3) / 4);
    total += bytes;
    if (total > 40 * 1024 * 1024) throw new Error('Tệp đính kèm quá lớn (tối đa 40 MB mỗi tin)');
    if (String(a.type).startsWith('image/') && bytes > 5 * 1024 * 1024) throw new Error(`Ảnh ${a.name} lớn quá 5 MB`);
    out.push({ name: a.name.slice(0, 120), type: String(a.type || 'application/octet-stream').slice(0, 80), data: a.data });
  }
  return out;
}

// Hỏi Claude Code trên máy này danh sách model và lệnh slash ở một thư mục: mở một query tạm
// (không gọi API, không lưu session) rồi đóng. Lệnh đổi theo thư mục (skill, lệnh riêng của dự án) nên lưu đệm theo cwd.
const PROBE_TTL = 10 * 60_000;
let modelsCache: { at: number; models: ModelOption[] } | null = null;
const commandsCache = new Map<string, { at: number; commands: SlashCommandInfo[] }>();
const probing = new Map<string, Promise<void>>();

function probe(cwd: string): Promise<void> {
  const key = cwd.toLowerCase();
  const running = probing.get(key);
  if (running) return running;
  const job = (async () => {
    const idle: AsyncIterable<SDKUserMessage> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
    const q = query({ prompt: idle, options: { cwd, persistSession: false, pathToClaudeCodeExecutable: CLAUDE_PATH } });
    const timeout = Bun.sleep(30_000).then(() => Promise.reject(new Error('Claude Code không trả lời')));
    try {
      const [models, commands] = await Promise.race([Promise.all([q.supportedModels(), q.supportedCommands()]), timeout]);
      modelsCache = { at: Date.now(), models: models.map(toModelOption) };
      commandsCache.set(key, { at: Date.now(), commands: commands.map(toCommandInfo) });
    } finally {
      q.close();
    }
  })().finally(() => probing.delete(key));
  probing.set(key, job);
  return job;
}

// MCP server ở một thư mục khi session chưa chạy: mở tiến trình thử (không gọi API) rồi chờ các server
// kết nối xong (tối đa ~20 giây). act: tắt / bật một server trước khi đọc (Claude Code nhớ theo dự án).
async function probeMcp(cwd: string, act?: { name: string; enabled: boolean }): Promise<McpServerInfo[]> {
  const idle: AsyncIterable<SDKUserMessage> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
  const q = query({ prompt: idle, options: { cwd, persistSession: false, pathToClaudeCodeExecutable: CLAUDE_PATH } });
  try {
    if (act) await q.toggleMcpServer(act.name, act.enabled);
    return await waitMcp(() => q.mcpServerStatus().then((l) => l.map(toMcpInfo)));
  } finally {
    q.close();
  }
}

function mcpError(msg: string): string {
  if (/needs-auth/i.test(msg)) return 'Server cần đăng nhập: mở /mcp trong Claude Code trên máy, hoặc cài đặt connector trên claude.ai';
  if (/not found/i.test(msg)) return 'Không có server này trong session';
  return msg;
}

// Đọc lại tới khi không còn server nào đang kết nối, hoặc hết giờ thì trả danh sách lúc đó.
async function waitMcp(read: () => Promise<McpServerInfo[]>, ms = 20_000): Promise<McpServerInfo[]> {
  const until = Date.now() + ms;
  for (;;) {
    const list = await read();
    if (!list.some((s) => s.status === 'pending') || Date.now() > until) return list;
    await Bun.sleep(800);
  }
}

function toModelOption(m: any): ModelOption {
  return {
    value: m.value,
    displayName: m.displayName,
    description: m.description,
    efforts: m.supportsEffort ? ((m.supportedEffortLevels ?? []) as Effort[]) : [],
  };
}


// Effort mặc định của Claude Code trên máy này: effortLevel trong ~/.claude/settings.json (không có thì theo model).
async function defaultEffort(): Promise<Effort | undefined> {
  try {
    const s = await Bun.file(resolve(homedir(), '.claude', 'settings.json')).json();
    return parseEffort(s?.effortLevel);
  } catch {
    return undefined;
  }
}

async function listModels(): Promise<ModelOption[]> {
  if (!modelsCache || Date.now() - modelsCache.at > 60 * 60_000) await probe(homedir());
  return modelsCache!.models;
}

// Đọc tin đầu của session mới, chọn model và effort hợp nhất (src/route.ts). Mỗi bên dùng model rẻ của chính bên đó.
async function pickRoute(provider: Provider, cwd: string, text: string, files: string[]): Promise<RoutePick> {
  const at = Date.now();
  const models = provider === 'codex' ? await codex.models() : await listModels();
  // "/review -fix": model chọn không biết skill đó làm gì, gửi kèm mô tả. Lấy danh sách lệnh lâu quá thì thôi.
  const slash = /^\/([\w:.-]+)/.exec(text)?.[1];
  const commands = slash ? await Promise.race([(provider === 'codex' ? codex.commands(cwd) : listCommands(cwd)).catch(() => []), Bun.sleep(8000).then(() => [])]) : [];
  const hit = commands.find((c) => c.name === slash);
  const prompt = routePrompt(models, { text, cwd, files, command: hit && `/${hit.name}: ${hit.description}` });
  const schema = routeSchema(models);
  const out =
    provider === 'codex'
      ? JSON.parse(await codex.oneshot(prompt, { system: ROUTE_SYSTEM, schema, model: config.route?.codexModel, timeoutMs: ROUTE_TIMEOUT_MS }))
      : await askJson(prompt, { cwd: homedir(), model: config.route?.claudeModel ?? 'haiku', system: ROUTE_SYSTEM, schema, timeoutMs: ROUTE_TIMEOUT_MS, claudePath: CLAUDE_PATH });
  const pick = cleanRoute(out, models);
  console.log(`[route] ${provider} ${pick.model} ${pick.effort ?? ''} (${Date.now() - at} ms): ${pick.reason}`);
  return pick;
}

async function listCommands(cwd: string): Promise<SlashCommandInfo[]> {
  const hit = commandsCache.get(cwd.toLowerCase());
  if (hit && Date.now() - hit.at < PROBE_TTL) return hit.commands;
  await probe(cwd);
  return commandsCache.get(cwd.toLowerCase())?.commands ?? [];
}

// Model và mức context của session chưa chạy: lấy từ lượt trả lời cuối trong lịch sử.
function metaFromTranscript(raw: { message: unknown }[]): SessionMeta {
  for (let i = raw.length - 1; i >= 0; i--) {
    const m: any = raw[i].message;
    if (m?.role === 'assistant' && m.usage && m.model && m.model !== '<synthetic>') return { model: m.model, context: contextFromUsage(m.usage, m.model) };
  }
  return {};
}

// Xoá session trên máy này: đóng tiến trình nếu đang giữ, rồi chuyển lịch sử vào Thùng rác.
async function deleteSessions(ids: string[]): Promise<DeleteResult> {
  const result: DeleteResult = { deleted: [], failed: [] };
  for (const id of ids) {
    const l = live.get(id);
    if (!l) continue;
    l.close();
    // Chờ tiến trình tắt hẳn để nó không ghi lại tệp vừa xoá.
    for (let i = 0; i < 50 && live.get(id) === l; i++) await Bun.sleep(100);
  }
  for (const id of ids) {
    try {
      if (codex.owns(id)) {
        await codex.archive(id);
        result.deleted.push(id);
        continue;
      }
      const files = sessionFiles(id);
      if (!files.length) throw new Error('Không thấy tệp lịch sử trên máy này');
      await recycle(files);
      result.deleted.push(id);
    } catch (err) {
      result.failed.push({ id, error: (err as Error).message });
    }
  }
  listCache = null;
  await pushSessions();
  return result;
}

// Chỉ nhận request từ chính máy này, hoặc qua lớp chuyển tiếp (access.mode) từ đúng tài khoản chủ. Xem src/access.ts.
const allowed = (req: Request) => isAllowed(req, config.owner, config.access);
const originAllowed = (req: Request) => isOriginAllowed(req, machines.map((m) => m.url));

// Session tự do (không thuộc dự án): mỗi session một thư mục riêng ~/ClaudeMon/scratch-workspaces/scratch-<ngày giờ>,
// để tệp nó tạo ra (báo cáo, ảnh) không lẫn vào nhau. Giao diện nhận ra nhóm này qua đoạn "scratch-workspaces".
const SCRATCH_ROOT = resolve(homedir(), 'ClaudeMon', 'scratch-workspaces');
function newScratchDir(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  let dir = resolve(SCRATCH_ROOT, `scratch-${stamp}`);
  for (let i = 2; existsSync(dir); i++) dir = resolve(SCRATCH_ROOT, `scratch-${stamp}-${i}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Kiểu ảnh theo mấy byte đầu (ảnh task lưu trong git không kèm kiểu).
function imageType(b: Uint8Array): string {
  const hex = Buffer.from(b.subarray(0, 12)).toString('hex');
  if (hex.startsWith('89504e47')) return 'image/png';
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex.startsWith('47494638')) return 'image/gif';
  if (hex.startsWith('52494646') && hex.slice(16, 24) === '57454250') return 'image/webp';
  return 'application/octet-stream';
}

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (error: string, status = 400) => json({ error }, status);

async function body(req: Request): Promise<any> {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

// Giao diện mở từ máy khác (hoặc từ localhost của máy khác) gọi sang agent này: cần CORS.
function withCors(req: Request, res: Response): Response {
  const origin = req.headers.get('origin');
  if (origin && originAllowed(req)) {
    res.headers.set('access-control-allow-origin', origin);
    res.headers.set('access-control-allow-credentials', 'true');
    res.headers.set('vary', 'origin');
  }
  return res;
}

type Handler = (req: Bun.BunRequest<any>) => Response | Promise<Response>;

function guard(handler: Handler): Handler {
  return async (req) => {
    if (!(await allowed(req)) || !originAllowed(req)) return fail('forbidden', 403);
    try {
      return withCors(req, await handler(req));
    } catch (err) {
      return withCors(req, fail((err as Error).message, 500));
    }
  };
}

// Route API: bọc từng method bằng guard và trả lời preflight OPTIONS.
function api(methods: { GET?: Handler; POST?: Handler }) {
  const out: Record<string, Handler> = {
    OPTIONS: (req) => {
      if (!originAllowed(req)) return new Response(null, { status: 403 });
      const res = new Response(null, { status: 204 });
      res.headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.headers.set('access-control-allow-headers', 'content-type');
      res.headers.set('access-control-max-age', '600');
      return withCors(req, res);
    },
  };
  for (const [m, h] of Object.entries(methods)) if (h) out[m] = guard(h);
  return out;
}

// Tệp tĩnh cho PWA (manifest, service worker, icon) nằm ở web/public, phục vụ ở gốc.
function staticFiles(): Record<string, () => Response> {
  const dir = resolve(ROOT, 'web', 'public');
  const out: Record<string, () => Response> = {};
  for (const name of new Bun.Glob('*').scanSync(dir)) {
    const type = name.endsWith('.webmanifest') ? 'application/manifest+json' : undefined;
    out[`/${name}`] = () =>
      new Response(Bun.file(resolve(dir, name), type ? { type } : undefined), {
        headers: { 'cache-control': name === 'sw.js' ? 'no-cache' : 'public, max-age=3600' },
      });
  }
  return out;
}

// ---------- Trợ lý (src/assistant.ts): việc cá nhân, bản tin sáng, tự làm vào giờ trống ----------

// Session do trợ lý mở (bản tin, tự làm, tóm tắt nhật ký): tự chạy, có nhãn trợ-lý. resume: chạy tiếp session cũ.
function startAssistantSession(cwd: string, text: string, o: { resume?: string; title: string; model?: string }): string {
  const id = o.resume ?? crypto.randomUUID();
  const prev = live.get(id);
  if (prev) prev.close();
  draftTitles.set(id, o.title);
  setTimeout(() => draftTitles.delete(id), 10 * 60_000);
  // Chế độ default: mọi tool không được cho sẵn đều qua canUseTool, ở đó guard.ts quyết thay người dùng.
  startLive(id, cwd, !!o.resume, 'default', o.model, undefined, true).send(text);
  void library.update((lib) => {
    const key = `${self.name}:${id}`;
    const cur = lib.sessions[key];
    lib.sessions[key] = { ...cur, title: o.title, tags: [...new Set([...(cur?.tags ?? []), ASSISTANT_TAG])], updatedAt: nextStamp(cur?.updatedAt) };
  }).then(() => broadcast(libraryEvent()));
  void pushSessions();
  return id;
}

// Webhook Discord riêng từng máy (gitignore); chỉ máy trợ lý gửi, nhưng đặt ở mọi máy để máy dự phòng cũng gửi được.
const discord = new Discord(resolve(ROOT, 'discord.json'));

configureGuard(config.assistant?.block);
assistant = new Assistant(config.assistant ?? {}, {
  self,
  discord,
  // Link trong tin Discord: địa chỉ HTTPS của máy này, không có thì của máy đầu tiên có (cùng giao diện, đủ mọi máy).
  canReachPeers,
  baseUrl: (self.url ?? machines.find((m) => m.url)?.url ?? '').replace(/\/+$/, ''),
  machines,
  appRoot: ROOT,
  outRoot: resolve(homedir(), 'ClaudeMon', 'assistant'),
  library,
  libraryChanged: () => broadcast(libraryEvent()),
  broadcast,
  events: (since) => allHabitEvents(since),
  logReady: () => worklog?.ready() ?? true,
  logCovered: (date) => worklog?.covered(date) ?? false,
  outcomes: (since, until) => allOutcomes(since, until),
  usage: () => waker.info(),
  paused: () => autopause.hit(),
  sessions: () => live.values(),
  live: (id) => claudeLive().find((s) => s.id === id),
  scratch: () => newScratchDir(),
  start: (cwd, text, o) => startAssistantSession(cwd, text, o),
  claudePath: CLAUDE_PATH,
});
assistant.init();

// Nhật ký làm việc (src/worklog.ts): lưới hoạt động cả năm, mỗi sáng máy trợ lý tóm tắt các ngày trước.
worklog = new Worklog(config.worklog ?? {}, {
  self,
  machines,
  canReachPeers,
  appRoot: ROOT,
  library,
  libraryChanged: () => broadcast(libraryEvent()),
  localEvents: async (since) => (await habitEvents(since)).events,
  events: (since) => allHabitEvents(since),
  outcomes: (since, until) => allOutcomes(since, until),
  isLeader: async () => !!assistant?.cfg.enabled && (await assistant.leader()) === self.name,
  blocker: () => assistant!.budgetBlocker(),
  start: (cwd, text, o) => startAssistantSession(cwd, text, o),
  live: (id) => claudeLive().find((s) => s.id === id),
});
worklog.init();
setWorklogHooks({
  digest: (date) => worklog!.digest(date),
  write: (date, items, o) => worklog!.write(date, items, o),
});

setAssistantHooks({
  list: (all) => assistant!.listText(all),
  add(a, sessionId) {
    const { id, saved } = assistant!.add(a, 'claude');
    saved.catch((e) => console.error('todo_add', e));
    void sessionId;
    return a.suggest ? `Đã thêm gợi ý [${id}], chờ người dùng nhận.` : `Đã thêm việc [${id}] vào trang Trợ lý.`;
  },
  update(a) {
    void assistant!.update(a).catch((e) => console.error('todo_update', e));
    return `Đã sửa việc [${a.id}].`;
  },
  report: (a, sessionId) => assistant!.report(a, sessionId),
  brief: (text, sessionId) => assistant!.brief(text, sessionId),
  digest: (h) => assistant!.digest(h),
});

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  // Bun mặc định cắt kết nối rảnh sau 10 giây; trình duyệt dùng lại kết nối đã cắt thì request treo.
  idleTimeout: 0,
  development: process.env.CLAUDEMON_DEV === '1',
  routes: {
    '/': index,
    ...staticFiles(),
    '/documents': api({ GET: () => new Response(Bun.file(resolve(ROOT, 'web/documents.html')), {headers: {'content-type':'text/html; charset=utf-8','cache-control':'no-store'}}) }),
    '/api/documents': api({ GET: documents(library).list, POST: documents(library).save }),
    '/api/documents/:id': api({ GET: req => documents(library).read(req.params.id) }),

    '/api/library': api({
      GET: () => json(libraryEvent()),
    }),

    // Sắp xếp session: { key: "<máy>:<id>" hoặc keys: [...], folder?, tags?, pinned?, title? }; null hoặc '' để xoá.
    '/api/library/session': api({
      POST: async (req) => {
        const b = await body(req);
        const keys = (Array.isArray(b.keys) ? b.keys.slice(0, 500) : [b.key]).map((k: unknown) => str(k));
        if (!keys.length || keys.some((k: string | undefined) => !k || !/^[^:]+:[0-9a-f-]{36}$/i.test(k))) return fail('Khoá session không hợp lệ');
        await library.update((lib) => {
          for (const key of keys as string[]) {
            const e = { ...(lib.sessions[key] ?? {}), updatedAt: nextStamp(lib.sessions[key]?.updatedAt) };
            if ('folder' in b) e.folder = str(b.folder) || null;
            if ('pinned' in b) e.pinned = !!b.pinned;
            if ('title' in b) e.title = str(b.title) || undefined;
            if ('tags' in b && Array.isArray(b.tags))
              e.tags = [...new Set(b.tags.map((t: unknown) => str(t, 40)?.replace(/^#+/, '').trim()).filter(Boolean) as string[])].slice(0, 20);
            lib.sessions[key] = e;
          }
        });
        return json(libraryEvent());
      },
    }),

    // Tạo / đổi tên / xoá thư mục: { id?, name?, order?, deleted? }
    '/api/library/folder': api({
      POST: async (req) => {
        const b = await body(req);
        const id = str(b.id) || crypto.randomUUID();
        if (!str(b.name, 80) && !library.lib.folders[id]) return fail('Thư mục cần có tên');
        await library.update((lib) => {
          const prev = lib.folders[id];
          const name = str(b.name, 80) || prev?.name;
          if (!name) throw new Error('Thư mục cần có tên');
          lib.folders[id] = {
            name,
            order: typeof b.order === 'number' ? b.order : (prev?.order ?? Object.keys(lib.folders).length),
            deleted: 'deleted' in b ? !!b.deleted : prev?.deleted,
            updatedAt: nextStamp(prev?.updatedAt),
          };
        });
        return json({ id, ...libraryEvent() });
      },
    }),

    // Đặt tên hiển thị cho một dự án (nhóm theo tên thư mục làm việc): { key, name }; name rỗng để về tên gốc.
    '/api/library/project': api({
      POST: async (req) => {
        const b = await body(req);
        const key = str(b.key, 200)?.toLowerCase();
        if (!key) return fail('Thiếu khoá dự án');
        await library.update((lib) => {
          lib.projects[key] = { name: str(b.name, 80) || undefined, updatedAt: nextStamp(lib.projects[key]?.updatedAt) };
        });
        return json(libraryEvent());
      },
    }),

    // Tạo / sửa / xoá dự án tự tạo: { id?, name?, code?, roots?: [{ machine, path }], pinned?, order?, deleted? }
    '/api/library/projectdef': api({
      POST: async (req) => {
        const b = await body(req);
        const id = str(b.id, 64) || crypto.randomUUID();
        const prev = library.lib.projectDefs[id];
        const name = str(b.name, 80) || prev?.name;
        if (!name) return fail('Dự án cần có tên');
        let code = 'code' in b ? str(b.code, 12)?.toUpperCase().replace(/[^A-Z0-9]/g, '') : prev?.code;
        if (!code) code = name.normalize('NFD').replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase() || 'P';
        if (!/^[A-Z][A-Z0-9]{0,7}$/.test(code)) return fail('Mã dự án: 1–8 chữ cái hoặc số, bắt đầu bằng chữ');
        const clash = Object.entries(library.lib.projectDefs).find(([k, p]) => k !== id && !p.deleted && p.code === code);
        if (clash && !b.deleted) return fail(`Mã ${code} đã dùng cho dự án ${clash[1].name}`);
        let roots = prev?.roots ?? [];
        if (Array.isArray(b.roots)) {
          const names = new Set(config.machines.map((m) => m.name));
          roots = [];
          for (const r of b.roots.slice(0, 20)) {
            const machine = str(r?.machine, 40);
            const path = str(r?.path, 400)?.replace(/^"(.*)"$/, '$1').replace(/[\\/]+$/, '');
            if (!machine || !path) continue;
            if (!names.has(machine)) return fail(`Không có máy ${machine}`);
            if (/[\x00-\x1f]/.test(path)) return fail('Đường dẫn có ký tự không hợp lệ');
            if (!roots.some((x) => x.machine === machine && x.path.toLowerCase() === path.toLowerCase())) roots.push({ machine, path });
          }
        }
        await library.update((lib) => {
          lib.projectDefs[id] = {
            name,
            code: code!,
            roots,
            pinned: 'pinned' in b ? !!b.pinned : prev?.pinned,
            order: typeof b.order === 'number' ? b.order : (prev?.order ?? Object.keys(lib.projectDefs).length),
            deleted: 'deleted' in b ? !!b.deleted : prev?.deleted,
            updatedAt: nextStamp(prev?.updatedAt),
          };
        });
        return json({ id, ...libraryEvent() });
      },
    }),

    // Tạo / sửa / xoá task: { id?, project?, title?, body?, images?, status?, priority?, version?, deleted? }. Task mới (hoặc chuyển dự án)
    // nhận số kế tiếp trong dự án: mã hiển thị <mã dự án>-<số>.
    '/api/library/task': api({
      POST: async (req) => {
        const b = await body(req);
        const id = str(b.id, 64) || crypto.randomUUID();
        const prev = library.lib.tasks[id];
        const project = str(b.project, 64) || prev?.project;
        if (!project || !library.lib.projectDefs[project] || library.lib.projectDefs[project].deleted) return fail('Không có dự án này');
        const title = 'title' in b ? (str(b.title, 200) ?? '') : (prev?.title ?? '');
        if (!title && !prev) return fail('Task cần có tiêu đề');
        let images = prev?.images ?? [];
        if (Array.isArray(b.images))
          images = b.images
            .slice(0, 30)
            .filter((i: any) => typeof i?.sha === 'string' && /^[0-9a-f]{40}$/.test(i.sha))
            .map((i: any) => ({ sha: i.sha, type: /^image\/[\w.+-]+$/.test(i.type) ? i.type : 'image/png', name: str(i.name, 120) }));
        const status = TASK_STATUSES.includes(b.status) ? (b.status as TaskStatus) : (prev?.status ?? 'todo');
        const priority = TASK_PRIORITIES.includes(b.priority) ? (b.priority as TaskPriority) : (prev?.priority ?? 'medium');
        const version = 'version' in b ? (str(b.version, 40) ?? '') : (prev?.version ?? '');
        await library.update((lib) => {
          const nextNum = () => 1 + Math.max(0, ...Object.values(lib.tasks).filter((t) => t.project === project).map((t) => t.num));
          lib.tasks[id] = {
            project,
            num: prev && prev.project === project ? prev.num : nextNum(),
            title: title || prev!.title,
            body: 'body' in b ? (typeof b.body === 'string' ? b.body.slice(0, 50_000) : '') : (prev?.body ?? ''),
            images,
            status,
            priority,
            version: version || undefined,
            createdAt: prev?.createdAt ?? Date.now(),
            deleted: 'deleted' in b ? !!b.deleted : prev?.deleted,
            updatedAt: nextStamp(prev?.updatedAt),
          };
        });
        return json({ id, ...libraryEvent() });
      },
    }),

    // Tạo / sửa / xoá checklist mẫu: { id?, project?, name?, notes?, items?, deleted? }.
    '/api/library/checklist': api({
      POST: async (req) => {
        const b = await body(req);
        const id = str(b.id, 64) || crypto.randomUUID();
        const prev = library.lib.checklists?.[id];
        const project = str(b.project, 64) || prev?.project;
        if (!project || !library.lib.projectDefs[project] || library.lib.projectDefs[project].deleted) return fail('Không có dự án này');
        const name = 'name' in b ? (str(b.name, 120) ?? '') : (prev?.name ?? '');
        if (!name) return fail('Checklist cần có tên');
        await library.update((lib) => {
          lib.checklists[id] = {
            project,
            name,
            notes: 'notes' in b ? (typeof b.notes === 'string' ? b.notes.slice(0, 10_000) : '') : (prev?.notes ?? ''),
            items: 'items' in b ? cleanItems(b.items) : (prev?.items ?? []),
            createdAt: prev?.createdAt ?? Date.now(),
            deleted: 'deleted' in b ? !!b.deleted : prev?.deleted,
            updatedAt: nextStamp(prev?.updatedAt),
          };
        });
        return json({ id, ...libraryEvent() });
      },
    }),

    // Lượt chạy checklist. Tạo: { checklist, version? } (chụp lại các mục của mẫu). Sửa: { id, version?, deleted? }.
    '/api/library/checklist-run': api({
      POST: async (req) => {
        const b = await body(req);
        const prevId = str(b.id, 64);
        const prev = prevId ? library.lib.checklistRuns?.[prevId] : undefined;
        if (prevId && !prev) return fail('Không có lượt chạy này');
        const id = prevId || crypto.randomUUID().slice(0, 13);
        let base = prev;
        if (!prev) {
          const c = library.lib.checklists?.[str(b.checklist, 64) ?? ''];
          if (!c || c.deleted) return fail('Không có checklist này');
          if (!c.items.some((i) => !i.heading)) return fail('Checklist chưa có mục nào');
          base = { project: c.project, checklist: str(b.checklist, 64)!, name: c.name, notes: c.notes, items: c.items, createdAt: Date.now(), updatedAt: 0 };
        }
        await library.update((lib) => {
          lib.checklistRuns[id] = {
            ...base!,
            version: 'version' in b ? str(b.version, 40) || undefined : base!.version,
            deleted: 'deleted' in b ? !!b.deleted : base!.deleted,
            updatedAt: nextStamp(prev?.updatedAt),
          };
        });
        return json({ id, ...libraryEvent() });
      },
    }),

    // Người dùng đánh dấu một mục: { run, item, result, note? }.
    '/api/library/check-result': api({
      POST: async (req) => {
        const b = await body(req);
        if (!CHECK_RESULTS.includes(b.result)) return fail('Kết quả không hợp lệ');
        try {
          await setCheckResults(str(b.run, 64) ?? '', [{ item: str(b.item, 16) ?? '', result: b.result, note: typeof b.note === 'string' ? b.note : undefined }], 'user');
        } catch (e) {
          return fail((e as Error).message);
        }
        return json(libraryEvent());
      },
    }),

    // Tạo / sửa / xoá patch: { id?, project?, version?, status?, releaseDate?, notes?, items?, deleted? }.
    // Phiên bản không trùng trong một dự án. Tạo mới có thể truyền from (id patch khác) để chép các mục còn dang dở.
    '/api/library/patch': api({
      POST: async (req) => {
        const b = await body(req);
        const id = str(b.id, 64) || crypto.randomUUID().slice(0, 13);
        const prev = library.lib.patches?.[id];
        const project = str(b.project, 64) || prev?.project;
        if (!project || !library.lib.projectDefs[project] || library.lib.projectDefs[project].deleted) return fail('Không có dự án này');
        const version = 'version' in b ? (str(b.version, 40) ?? '') : (prev?.version ?? '');
        if (!version) return fail('Patch cần có số phiên bản');
        const clash = Object.entries(library.lib.patches ?? {}).find(([k, x]) => k !== id && !x.deleted && x.project === project && x.version === version);
        if (clash && !b.deleted) return fail(`Dự án đã có patch ${version}`);
        const status: PatchStatus = PATCH_STATUSES.includes(b.status) ? b.status : (prev?.status ?? 'planning');
        const releaseDate = 'releaseDate' in b ? str(b.releaseDate, 10) || undefined : prev?.releaseDate;
        if (releaseDate && !/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) return fail('Ngày phát hành dạng yyyy-mm-dd');
        let items = 'items' in b ? cleanPatchItems(b.items) : (prev?.items ?? []);
        if (!prev && b.from) {
          const src = library.lib.patches?.[str(b.from, 64) ?? ''];
          if (src) items = carryOverItems(src.items);
        }
        await library.update((lib) => {
          lib.patches[id] = {
            project,
            version,
            status,
            releaseDate,
            notes: 'notes' in b ? (typeof b.notes === 'string' ? b.notes.slice(0, 20_000) : '') : (prev?.notes ?? ''),
            items,
            createdAt: prev?.createdAt ?? Date.now(),
            deleted: 'deleted' in b ? !!b.deleted : prev?.deleted,
            updatedAt: nextStamp(prev?.updatedAt),
          };
        });
        return json({ id, ...libraryEvent() });
      },
    }),

    // Sửa từng mục của patch, áp trên bản agent đang giữ (không gửi cả danh sách, đỡ đè sửa đổi của nơi khác):
    // { patch, items: [{ id?, section?, text?, note?, state?, roles?, hidden?, remove? }] }, { patch, move: { id, dir: -1 | 1 } }
    // hoặc { patch, task: { id, task } } (task rỗng để bỏ gắn).
    '/api/library/patch-item': api({
      POST: async (req) => {
        const b = await body(req);
        const pid = str(b.patch, 64) ?? '';
        let p: LibraryPatch;
        try {
          p = livePatch(pid);
        } catch (e) {
          return fail((e as Error).message);
        }
        let items = normPatchItems(p.items);
        if (b.move) {
          const at = items.findIndex((i) => i.id === b.move.id);
          if (at < 0) return fail('Không có mục này');
          const dir = b.move.dir < 0 ? -1 : 1;
          // Đổi chỗ với mục kề trong cùng nhóm.
          let j = at + dir;
          while (j >= 0 && j < items.length && items[j].section !== items[at].section) j += dir;
          if (j >= 0 && j < items.length) [items[at], items[j]] = [items[j], items[at]];
        } else if (b.task) {
          const i = items.find((x) => x.id === b.task.id);
          if (!i) return fail('Không có mục này');
          const t = str(b.task.task, 64);
          if (t && (!library.lib.tasks[t] || library.lib.tasks[t].project !== p.project)) return fail('Không có task này trong dự án');
          if (t) i.task = t;
          else delete i.task;
        } else {
          try {
            items = applyPatchItems(items, Array.isArray(b.items) ? b.items.slice(0, 200) : [], false).items;
          } catch (e) {
            return fail((e as Error).message);
          }
        }
        await savePatch(pid, { items });
        return json(libraryEvent());
      },
    }),

    // Thói quen: sự kiện của riêng máy này (giao diện và agent máy khác gộp lại rồi phân tích).
    '/api/habits/events': api({
      GET: async (req) => {
        const since = Number(new URL(req.url).searchParams.get('since') ?? 0) || 0;
        return json(await habitEvents(since));
      },
    }),
    '/api/habits/rescan': api({
      POST: async () => {
        await habits.scan();
        return json({ machine: self.name, scannedAt: habits.scannedAt, count: habits.events().length });
      },
    }),
    // Việc làm tay ghi nhanh: { id?, text, minutes?, deleted? }
    '/api/library/habit-log': api({
      POST: async (req) => {
        const b = await body(req);
        const id = str(b.id, 20) || crypto.randomUUID().slice(0, 12);
        const prev = library.lib.habitLog?.[id];
        const text = str(b.text, 300) ?? prev?.text ?? '';
        if (!text && b.deleted !== true) return fail('Chưa có nội dung');
        const minutes = Number(b.minutes);
        await library.update((lib) => {
          lib.habitLog ??= {};
          lib.habitLog[id] = {
            text,
            ...(Number.isFinite(minutes) && minutes > 0 ? { minutes: Math.min(600, Math.round(minutes)) } : prev?.minutes ? { minutes: prev.minutes } : {}),
            machine: prev?.machine ?? (str(b.machine, 20) || self.name),
            at: prev?.at ?? Date.now(),
            ...(b.deleted === true ? { deleted: true } : {}),
            updatedAt: nextStamp(prev?.updatedAt),
          };
        });
        broadcast(libraryEvent());
        return json({ id, ...libraryEvent() });
      },
    }),
    // Đánh dấu nhóm thói quen: { id?, kind, pattern, status, note?, label?, deleted? }
    '/api/library/habit-mark': api({
      POST: async (req) => {
        const b = await body(req);
        const kind = b.kind as LibraryHabitMark['kind'];
        if (!['prompt', 'phrase', 'command', 'manual'].includes(kind)) return fail('Loại nhóm không hợp lệ');
        if (!HABIT_MARK_STATUSES.includes(b.status)) return fail('Trạng thái không hợp lệ');
        const pattern = str(b.pattern, 400);
        if (!pattern) return fail('Thiếu mẫu');
        const id = await saveHabitMark({
          id: str(b.id, 20),
          kind,
          pattern,
          status: b.status,
          note: typeof b.note === 'string' ? b.note : undefined,
          label: typeof b.label === 'string' ? b.label : undefined,
          by: 'user',
          deleted: b.deleted === true,
        });
        return json({ id, ...libraryEvent() });
      },
    }),

    // Claude soạn lại việc người dùng tự gõ (src/refine.ts), chạy nền trên máy này:
    // { text } thêm việc mới rồi soạn · { id } soạn lại · { id, answers: [{ q, a }] } trả lời câu hỏi · { id, skip: true } giữ nguyên.
    '/api/library/todo-refine': api({
      POST: async (req) => {
        const b = await body(req);
        let id = str(b.id, 20);
        const raw = typeof b.text === 'string' ? b.text.trim() : undefined;
        if (!id) {
          const r = assistant!.add({ text: raw ?? '' }, 'user');
          id = r.id;
          await r.saved;
        } else if (!library.lib.todos?.[id] || library.lib.todos[id].deleted) return fail('Không có việc này', 404);
        if (b.skip === true) await assistant!.skipRefine(id);
        else {
          const answers = (Array.isArray(b.answers) ? b.answers : [])
            .map((x: any) => ({ q: String(x?.q ?? '').slice(0, 200), a: String(x?.a ?? '').trim().slice(0, 1000) }))
            .filter((x: { q: string; a: string }) => x.a)
            .slice(0, 4);
          await assistant!.refine(id, { raw, answers });
        }
        return json({ id, ...libraryEvent() });
      },
    }),

    // Việc cá nhân: { id?, text?, notes?, status?, priority?, due?, remindAt? (epoch ms | null), auto?, project?, machine?, cwd?, rank?, deleted? }
    '/api/library/todo': api({
      POST: async (req) => {
        const b = await body(req);
        let id = str(b.id, 20);
        if (!id) {
          const r = assistant!.add({ text: String(b.text ?? ''), notes: str(b.notes, 4000), due: str(b.due, 10), priority: TASK_PRIORITIES.includes(b.priority) ? b.priority : undefined, auto: ['auto', 'yes', 'no'].includes(b.auto) ? b.auto : undefined }, 'user');
          id = r.id;
          await r.saved;
        }
        const prev = library.lib.todos?.[id];
        if (!prev) return fail('Không có việc này', 404);
        const patch: Record<string, unknown> = {};
        if (typeof b.text === 'string' && b.text.trim()) patch.text = b.text.replace(/\s+/g, ' ').trim().slice(0, 300);
        if ('notes' in b) patch.notes = typeof b.notes === 'string' && b.notes.trim() ? b.notes.trim().slice(0, 4000) : undefined;
        if (['suggested', 'open', 'done', 'dropped'].includes(b.status)) {
          Object.assign(patch, statusPatch(prev, b.status));
        }
        if ('priority' in b) patch.priority = TASK_PRIORITIES.includes(b.priority) ? b.priority : undefined;
        if ('due' in b) patch.due = validDate(typeof b.due === 'string' ? b.due : '');
        if ('remindAt' in b) {
          patch.remindAt = typeof b.remindAt === 'number' && Number.isFinite(b.remindAt) ? b.remindAt : typeof b.remindAt === 'string' ? (parseLocalTime(b.remindAt) ?? undefined) : undefined;
          patch.reminded = undefined;
        }
        if (['auto', 'yes', 'no'].includes(b.auto)) patch.auto = b.auto;
        if ('project' in b) {
          const p = str(b.project, 40);
          if (p && !library.lib.projectDefs?.[p]) return fail('Không có dự án này');
          patch.project = p || undefined;
        }
        if ('machine' in b) patch.machine = str(b.machine, 20) || undefined;
        if ('cwd' in b) patch.cwd = str(b.cwd, 400) || undefined;
        if ('rank' in b) patch.rank = typeof b.rank === 'number' && b.rank > 0 ? Math.round(b.rank) : undefined;
        if (b.deleted === true) patch.deleted = true;
        // link: { machine, session } — session vừa mở để xử lí việc này (giữ 10 session gần nhất).
        const link = b.link && typeof b.link === 'object' ? { machine: str(b.link.machine, 20), session: str(b.link.session, 64) } : null;
        if (link?.machine && link.session)
          patch.sessions = [...(prev.sessions ?? []), { machine: link.machine, session: link.session, at: Date.now() }].slice(-10);
        await library.update((lib) => {
          lib.todos ??= {};
          const cur = lib.todos[id!];
          lib.todos[id!] = { ...cur, ...patch, updatedAt: nextStamp(cur.updatedAt) } as typeof cur;
          // Xong việc thì dòng nhật ký nguồn cũng hết "đang làm".
          if (b.status === 'done' && cur.log) finishItem(lib, cur.log.date, cur.log.item);
        });
        broadcast(libraryEvent());
        return json({ id, ...libraryEvent() });
      },
    }),

    // Duyệt một lượt tự làm: { id, review?: approved | redo | rejected | null, rating?: 1..5 | 0, feedback? }
    '/api/library/run-review': api({
      POST: async (req) => {
        const b = await body(req);
        const id = str(b.id, 20) ?? '';
        const prev = library.lib.runs?.[id];
        if (!prev || prev.deleted) return fail('Không có lượt này', 404);
        if (prev.status === 'running') return fail('Lượt này còn đang chạy');
        await library.update((lib) => {
          const r = { ...lib.runs[id] };
          if ('review' in b) r.review = ['approved', 'redo', 'rejected'].includes(b.review) ? b.review : undefined;
          if ('rating' in b) r.rating = typeof b.rating === 'number' && b.rating >= 1 && b.rating <= 5 ? Math.round(b.rating) : undefined;
          if ('feedback' in b) r.feedback = typeof b.feedback === 'string' && b.feedback.trim() ? b.feedback.trim().slice(0, 2000) : undefined;
          r.reviewedAt = Date.now();
          r.updatedAt = nextStamp(r.updatedAt);
          lib.runs[id] = r;
          // Duyệt lượt đã xong: việc thành xong. Làm lại: việc mở lại (nếu đã đóng).
          const t = lib.todos?.[r.todo];
          if (t && !t.deleted) {
            if (b.review === 'approved' && r.status === 'done' && t.status !== 'done')
              lib.todos[r.todo] = { ...t, status: 'done', doneAt: Date.now(), updatedAt: nextStamp(t.updatedAt) };
            if (b.review === 'redo' && t.status !== 'open') lib.todos[r.todo] = { ...t, status: 'open', doneAt: undefined, updatedAt: nextStamp(t.updatedAt) };
          }
        });
        broadcast(libraryEvent());
        return json({ id, ...libraryEvent() });
      },
    }),

    '/api/assistant/status': api({
      GET: async () => json(await assistant!.status()),
    }),

    // Webhook Discord của máy này: { webhook: string | null } lưu / gỡ · { test: true } gửi tin thử.
    '/api/assistant/discord': api({
      POST: async (req) => {
        const b = await body(req);
        if ('webhook' in b) {
          try {
            discord.set(typeof b.webhook === 'string' ? b.webhook : null);
          } catch (e) {
            return fail((e as Error).message);
          }
        }
        if (b.test === true) {
          if (!discord.enabled) return fail('Máy này chưa có webhook Discord');
          const ok = await discord.send({
            title: `✅ ClaudeMon máy ${self.name} đã nối Discord`,
            body: 'Kênh này sẽ nhận bản tin sáng, nhắc việc và kết quả trợ lý tự làm (tin tự làm gửi im lặng, không kêu).',
            color: COLORS.done,
            links: assistant!.link() ? [{ label: 'Mở trang Trợ lý', url: assistant!.link() }] : [],
          });
          if (!ok) return fail('Discord từ chối hoặc không gửi được, xem agent.err.log');
        }
        return json({ discord: discord.enabled });
      },
    }),

    // Chạy ngay trên máy này: { what: 'brief' } soạn (lại) bản tin hôm nay · { what: 'run', todo } tự làm một việc ngay.
    '/api/assistant/trigger': api({
      POST: async (req) => {
        const b = await body(req);
        if (b.what === 'brief') return json({ session: assistant!.startBrief() });
        if (b.what === 'run') return json({ run: await assistant!.runNow(str(b.todo, 20) ?? '') });
        return fail('what phải là brief hoặc run');
      },
    }),

    // Nhật ký: số liệu mỗi ngày của riêng máy này (giao diện gộp mọi máy).
    '/api/worklog/stats': api({
      GET: async (req) => {
        const since = Number(new URL(req.url).searchParams.get('since') ?? 0) || Date.now() - 371 * 86_400_000;
        return json(await worklog!.stats(since));
      },
    }),
    // Kết quả session (câu Claude trả lời, commit) của riêng máy này: ?since=&until= (epoch ms).
    '/api/worklog/outcomes': api({
      GET: async (req) => {
        const q = new URL(req.url).searchParams;
        const since = Number(q.get('since') ?? 0) || Date.now() - 86_400_000;
        return json(await ownOutcomes(since, Number(q.get('until') ?? 0) || Date.now()));
      },
    }),
    // Tóm tắt ngay (trên máy này): { dates: yyyy-mm-dd[] } (tối đa 14 ngày).
    '/api/worklog/trigger': api({
      POST: async (req) => {
        const b = await body(req);
        const dates = Array.isArray(b.dates) ? b.dates.filter(validDay) : [];
        if (!dates.length) return fail('Chưa chọn ngày nào');
        return json({ session: worklog!.summarize(dates) });
      },
    }),
    // Sửa nhật ký một ngày bằng tay: { date, items: [{ id?, group, text, project?, by?, star? }] } thay cả danh sách; { date, deleted: true } xoá ngày.
    '/api/library/worklog': api({
      POST: async (req) => {
        const b = await body(req);
        const date = b.date;
        if (!validDay(date)) return fail('Ngày không hợp lệ');
        const prev = library.lib.worklog?.[date];
        const items = (Array.isArray(b.items) ? b.items : [])
          .slice(0, 60)
          .map((i: any) => ({
            id: str(i?.id, 12) || crypto.randomUUID().slice(0, 8),
            group: i?.group === 'work' ? 'work' : 'personal',
            text: (str(i?.text, 300) ?? '').replace(/\s+/g, ' '),
            ...(str(i?.project, 60) ? { project: str(i?.project, 60) } : {}),
            by: i?.by === 'claude' ? 'claude' : 'user',
            ...(i?.star === true ? { star: true } : {}),
            ...(i?.doing === true ? { doing: true, ...(str(i?.next, 160) ? { next: str(i?.next, 160) } : {}) } : {}),
          }))
          .filter((i: { text: string }) => i.text) as LibraryWorklog['items'];
        await library.update((lib) => {
          lib.worklog ??= {};
          lib.worklog[date] = {
            ...(prev ?? {}),
            date,
            items: b.deleted === true ? [] : items,
            ...(b.deleted === true ? { deleted: true } : { deleted: undefined }),
            updatedAt: nextStamp(prev?.updatedAt),
          };
          // Dòng vừa hết "đang làm" thì đóng luôn việc rút ra từ nó.
          if (b.deleted !== true)
            for (const i of items) {
              const old = prev?.items.find((x) => x.id === i.id);
              if (old && isDoing(old) && !isDoing(i)) closeLinked(lib, date, i.id, 'Bạn đánh dấu xong trong Nhật ký');
            }
        });
        broadcast(libraryEvent());
        return json({ date, ...libraryEvent() });
      },
    }),
    // Nhóm của một dự án / thư mục: { key: "p:<id>" | "d:<tên>", group: personal | work | null (bỏ, về tự nhận) }.
    '/api/library/worklog-group': api({
      POST: async (req) => {
        const b = await body(req);
        const key = str(b.key, 120);
        if (!key || !/^[pd]:/.test(key)) return fail('Khoá không hợp lệ');
        const prev = library.lib.worklogGroups?.[key];
        await library.update((lib) => {
          lib.worklogGroups ??= {};
          lib.worklogGroups[key] =
            b.group === 'work' || b.group === 'personal'
              ? { group: b.group, updatedAt: nextStamp(prev?.updatedAt) }
              : { group: prev?.group ?? 'personal', deleted: true, updatedAt: nextStamp(prev?.updatedAt) };
        });
        broadcast(libraryEvent());
        return json({ key, ...libraryEvent() });
      },
    }),

    // Nút nhanh trên thanh prompt: { id?, label, text, send, project?, order?, deleted? }
    '/api/library/quick-action': api({
      POST: async (req) => {
        const b = await body(req);
        const id = str(b.id, 20) || crypto.randomUUID().slice(0, 12);
        const prev = library.lib.quickActions?.[id];
        const label = str(b.label, 24) ?? prev?.label ?? '';
        const desc = typeof b.desc === 'string' ? b.desc.trim().slice(0, 200) : (prev?.desc ?? '');
        const text = (typeof b.text === 'string' ? b.text.trim().slice(0, 4000) : undefined) ?? prev?.text ?? '';
        if (b.deleted !== true && (!label || !text)) return fail('Nút cần có nhãn và nội dung');
        const project = 'project' in b ? str(b.project, 40) || undefined : prev?.project;
        if (project && !library.lib.projectDefs?.[project]) return fail('Không có dự án này');
        await library.update((lib) => {
          lib.quickActions ??= {};
          const orders = Object.values(lib.quickActions).filter((q) => !q.deleted).map((q) => q.order);
          lib.quickActions[id] = {
            label,
            text,
            ...(desc ? { desc } : {}),
            send: typeof b.send === 'boolean' ? b.send : (prev?.send ?? false),
            ...(project ? { project } : {}),
            order: typeof b.order === 'number' && Number.isFinite(b.order) ? b.order : (prev?.order ?? (orders.length ? Math.max(...orders) + 1 : 0)),
            ...(b.deleted === true ? { deleted: true } : {}),
            updatedAt: nextStamp(prev?.updatedAt),
          };
        });
        broadcast(libraryEvent());
        return json({ id, ...libraryEvent() });
      },
    }),

    // Tải ảnh của task lên: { type, data (base64) } -> { sha, type }. Ảnh nằm trong nhánh claudemon-library nên máy nào cũng xem được.
    '/api/library/image': api({
      POST: async (req) => {
        const b = await body(req);
        const type = String(b.type ?? '');
        if (!/^image\/[\w.+-]+$/.test(type) || typeof b.data !== 'string') return fail('Chỉ nhận ảnh');
        const bytes = Buffer.from(b.data, 'base64');
        if (!bytes.length) return fail('Ảnh trống');
        if (bytes.length > 8 * 1024 * 1024) return fail('Ảnh lớn quá 8 MB');
        return json({ sha: await library.storeImage(new Uint8Array(bytes)), type });
      },
    }),
    '/api/library/image/:sha': api({
      GET: async (req) => {
        const data = await library.readImage(req.params.sha);
        if (!data) return fail('Không có ảnh này', 404);
        return new Response(data, { headers: { 'content-type': imageType(data), 'cache-control': 'private, max-age=31536000, immutable' } });
      },
    }),

    // Ảnh base64 nằm trong tin nhắn (đã gặp khi đọc transcript hoặc luồng trực tiếp).
    '/api/media/:id': api({
      GET: (req) => {
        const m = getMedia(req.params.id);
        if (!m) return fail('Ảnh không còn trong bộ nhớ, tải lại session', 404);
        return new Response(new Uint8Array(m.data), { headers: { 'content-type': m.type, 'cache-control': 'private, max-age=86400, immutable' } });
      },
    }),

    // Tệp Claude gửi bằng SendUserFile. Chỉ phục vụ tệp đã có tên trong transcript; hỗ trợ Range để tua video.
    // Tệp HTML (báo cáo) thì phục vụ thêm tài nguyên nằm cùng thư mục hoặc thư mục con của nó (ảnh, css, js
    // theo đường dẫn tương đối): /api/file/<token>/<đường dẫn tương đối>.
    '/api/file/:token/*': api({
      GET: (req) => {
        const sent = filePath(req.params.token);
        if (!sent) return fail('Không có tệp này', 404);
        let rest: string;
        try {
          rest = decodeURIComponent(new URL(req.url).pathname.split('/').slice(4).join('/'));
        } catch {
          return fail('Đường dẫn không hợp lệ');
        }
        let path = sent;
        if (rest !== basename(sent) && /\.html?$/i.test(sent)) {
          const dir = dirname(sent);
          const p = resolve(dir, rest);
          const rel = relative(dir, p);
          if (!rel || rel.startsWith('..') || rel.includes(':') || p.startsWith(sep + sep)) return fail('Không có tệp này', 404);
          path = p;
        }
        if (!existsSync(path) || !statSync(path).isFile()) return fail('Không có tệp này', 404);
        const file = Bun.file(path);
        const size = file.size;
        const headers: Record<string, string> = {
          'content-type': file.type || 'application/octet-stream',
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=300',
        };
        // ?download=1: ép tải về. Thuộc tính download của thẻ <a> bị bỏ qua khi tệp nằm ở máy khác (khác origin)
        // hoặc trong PWA, nên HTML bị mở thẳng ra; chỉ header attachment mới chắc chắn tải về.
        if (new URL(req.url).searchParams.get('download') === '1') {
          const name = basename(path);
          const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
          headers['content-disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
          headers['content-type'] = 'application/octet-stream';
        }
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '');
        if (range && size > 0) {
          let start = range[1] ? Number(range[1]) : size - Number(range[2]);
          let end = range[1] && range[2] ? Number(range[2]) : size - 1;
          start = Math.max(0, start);
          end = Math.min(size - 1, end);
          if (start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
          headers['content-range'] = `bytes ${start}-${end}/${size}`;
          return new Response(file.slice(start, end + 1), { status: 206, headers });
        }
        return new Response(file, { headers });
      },
    }),

    // Lưu / bỏ / ghim một thư mục làm việc: { machine, path, pinned?, deleted? }. Kiểm tồn tại do agent của máy đó lo.
    '/api/library/path': api({
      POST: async (req) => {
        const b = await body(req);
        const machine = str(b.machine, 40);
        const path = str(b.path, 400);
        if (!machine || !path) return fail('Thiếu máy hoặc đường dẫn');
        if (/[\x00-\x1f]/.test(path)) return fail('Đường dẫn có ký tự không hợp lệ');
        const key = `${machine}:${path.toLowerCase()}`;
        await library.update((lib) => {
          lib.paths[key] = { machine, path, pinned: 'pinned' in b ? !!b.pinned : lib.paths[key]?.pinned, deleted: !!b.deleted, updatedAt: nextStamp(lib.paths[key]?.updatedAt) };
        });
        return json(libraryEvent());
      },
    }),

    // Đường dẫn có phải thư mục trên máy này không: { path } -> { ok, path }
    // App desktop (cửa sổ Chrome/Edge --app ở 127.0.0.1) mở link bằng trình duyệt mặc định của máy.
    // Chỉ nhận từ chính máy này (không qua lớp chuyển tiếp nào) và chỉ link http(s)/mailto.
    '/api/open-url': api({
      POST: async (req) => {
        if (!isLocal(req)) return fail('chỉ dùng trên chính máy này', 403);
        const origin = req.headers.get('origin');
        if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return fail('forbidden', 403);
        const raw = str((await body(req)).url, 4000);
        let url: URL;
        try {
          url = new URL(raw ?? '');
        } catch {
          return fail('link không hợp lệ');
        }
        if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return fail('chỉ mở link http(s)/mailto');
        // FileProtocolHandler giao link cho trình duyệt mặc định, không qua shell nên không bị chèn lệnh.
        Bun.spawn(['rundll32.exe', 'url.dll,FileProtocolHandler', url.href], { stdout: 'ignore', stderr: 'ignore' });
        return json({ ok: true });
      },
    }),

    '/api/path-check': api({
      POST: async (req) => {
        const b = await body(req);
        const path = str(b.path, 400)?.replace(/^"(.*)"$/, '$1').replace(/[\\/]+$/, '');
        const ok = !!path && existsSync(path) && statSync(path).isDirectory();
        return json({ ok, path: ok ? resolve(path!) : path });
      },
    }),

    '/api/usage': api({
      GET: () => json(usageInfo()),
      // { action: 'refresh' | 'poke' }. refresh chỉ chạy khi cửa sổ đang mở (probe lúc cửa sổ hết sẽ mở cửa sổ mới).
      POST: async (req) => {
        const b = await body(req);
        if (!waker.enabled) return fail('Tự đánh thức Claude đang tắt trên máy này');
        if (b.action === 'poke') await waker.run('poke', 'bấm tay');
        else if (waker.isActive()) await waker.run('refresh');
        return json(usageInfo());
      },
    }),

    // Thông báo đẩy: khoá công khai VAPID, đăng ký / huỷ, báo đang mở app (để khỏi đẩy trùng), gửi thử.
    '/api/push/key': api({
      GET: (req) => {
        const endpoint = new URL(req.url).searchParams.get('endpoint') ?? '';
        return json({ publicKey: push!.publicKey, subscribed: !!endpoint && push!.has(endpoint) });
      },
    }),
    '/api/push/subscribe': api({
      POST: async (req) => {
        const b = await body(req);
        push!.subscribe(b.subscription, str(b.device, 80) ?? '');
        return json({ ok: true });
      },
    }),
    '/api/push/unsubscribe': api({
      POST: async (req) => {
        push!.unsubscribe(str((await body(req)).endpoint, 2000) ?? '');
        return json({ ok: true });
      },
    }),
    '/api/push/presence': api({
      POST: async (req) => {
        const b = await body(req);
        push!.setPresence(str(b.endpoint, 2000) ?? '', !!b.visible);
        return json({ ok: true });
      },
    }),
    '/api/push/test': api({
      POST: async (req) => {
        await push!.test(str((await body(req)).endpoint, 2000) ?? '');
        return json({ ok: true });
      },
    }),

    // Khởi động lại agent (nút trong menu Hệ thống, chỉ trên máy tính): kéo code mới của kho claudemon (chỉ fast-forward),
    // cài lại gói nếu bun.lock đổi, đóng các session đang mở rồi thoát. Vòng lặp scripts/run-agent.ps1 bật lại agent
    // sau 5 giây với code mới. Lịch sử session còn nguyên, gửi tin là chạy tiếp.
    '/api/agent/restart': api({
      POST: () => {
        const repo = resolve(import.meta.dir, '..');
        const git = (...args: string[]) => {
          const r = Bun.spawnSync(['git', '-C', repo, ...args], { stdout: 'pipe', stderr: 'pipe' });
          return { ok: r.exitCode === 0, out: (r.stdout.toString() + r.stderr.toString()).trim() };
        };
        const before = git('rev-parse', '--short', 'HEAD').out;
        // fetch + merge @{u} (chỉ tua nhanh), không dùng pull: pull đọc FETCH_HEAD, mà đồng bộ thư viện (library.ts)
        // fetch song song có thể ghi chồng vào đó -> "Cannot fast-forward to multiple branches".
        const fetched = git('fetch', '--quiet', 'origin');
        const pull = fetched.ok ? git('merge', '--ff-only', '--quiet', '@{u}') : fetched;
        const after = git('rev-parse', '--short', 'HEAD').out;
        if (before !== after && !git('diff', '--quiet', before, after, '--', 'bun.lock').ok)
          Bun.spawnSync([process.execPath, 'install'], { cwd: resolve(import.meta.dir, '..'), stdout: 'ignore', stderr: 'ignore' });
        // Ghi lại phiên bản đã chạy để install.ps1 lần sau không khởi động lại thêm lần nữa.
        const tree = git('rev-parse', 'HEAD^{tree}');
        if (tree.ok) {
          const dir = join(homedir(), '.claudemon');
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'claudemon-tree.txt'), tree.out + '\n');
        }
        console.log(`[claudemon] khởi động lại theo yêu cầu (${before} -> ${after})`);
        setTimeout(() => {
          for (const l of live.values()) l.close();
          setTimeout(() => process.exit(0), 800);
        }, 300);
        return json({ before, after, pulled: pull.ok, pullError: pull.ok ? undefined : pull.out.slice(0, 300) });
      },
    }),

    '/api/info': api({
      GET: () => json({ self, machines, modes: PERMISSION_MODES, startedAt: AGENT_START, appRoot: ROOT }),
    }),

    '/api/sessions': api({
      GET: async () => json(await summaries()),
      // Mở session mới: { cwd, text, provider?, mode?, model?, effort?, auto?, attachments? }; scratch: true = session tự do (bỏ qua cwd)
      // auto: true = mở bằng model / effort gửi kèm (không gửi thì Opus / Astra mới nhất · Medium), đọc tin đầu rồi tự đổi cho hợp.
      POST: async (req) => {
        const b = await body(req);
        let cwd = typeof b.cwd === 'string' ? b.cwd.trim() : '';
        const text = typeof b.text === 'string' ? b.text.trim() : '';
        const attachments = parseAttachments(b.attachments);
        if (!text && !attachments.length) return fail('Chưa có nội dung tin nhắn');
        if (b.scratch === true) cwd = newScratchDir();
        else if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) return fail('Thư mục không tồn tại trên máy này');
        const title = shortTitle(text) || attachments[0]?.name || '(session mới)';
        const auto = b.auto === true;
        const provider: Provider = b.provider === 'codex' ? 'codex' : 'claude';
        const first = async () => {
          let model = parseModel(b.model);
          if (auto && !model) model = defaultModel(await (provider === 'codex' ? codex.models() : listModels()).catch(() => []), provider)?.value;
          return { model, effort: parseEffort(b.effort) ?? (auto ? DEFAULT_EFFORT : undefined) };
        };
        const route = () => pickRoute(provider, cwd, text, attachments.map((a) => a.name));
        if (provider === 'codex') {
          const over = codexPause.hit();
          if (over && b.overLimit !== true) return json({ error: codexPause.blockReason(), code: 'auto_paused' }, 409);
          const s = await openCodex({ cwd, mode: parseMode(b.mode), ...(await first()) });
          if (over) {
            codexPause.setOverride(s.id, true);
            broadcastCodex();
          }
          draftTitles.set(s.id, title);
          setTimeout(() => draftTitles.delete(s.id), 10 * 60_000);
          if (auto) s.route.start(route());
          s.send(text, str(b.clientId, 64), attachments);
          void pushSessions();
          return json({ id: s.id });
        }
        const id = crypto.randomUUID();
        if (autopause.hit()) {
          if (b.overLimit !== true) return json({ error: autopause.blockReason(), code: 'auto_paused' }, 409);
          autopause.setOverride(id, true);
        }
        draftTitles.set(id, title);
        const f = await first();
        const s = startLive(id, cwd, false, parseMode(b.mode), f.model, f.effort);
        if (auto) s.route.start(route());
        s.send(text, str(b.clientId, 64), attachments);
        void pushSessions();
        // Claude Code tự sinh ai-title vài giây sau tin đầu; làm mới danh sách để tên đó hiện sớm, không chờ hết lượt.
        for (const ms of [4000, 12_000, 30_000]) setTimeout(() => void pushSessions(), ms);
        setTimeout(() => draftTitles.delete(id), 10 * 60_000);
        return json({ id });
      },
    }),

    '/api/sessions/:id/messages': api({
      GET: async (req) => {
        if (codex.owns(req.params.id)) {
          const id = req.params.id;
          const l = live.get(id);
          return json({
            messages: await codex.messages(id),
            pending: l?.pendingAsks ?? [],
            meta: l?.meta() ?? { context: codex.contexts.get(id) },
            shells: shells.pending(id),
          });
        }
        const info = (await sessionInfos()).find((i) => i.sessionId === req.params.id);
        // Tự đọc .jsonl để có cả lịch sử trước các lần compact; không thấy tệp thì nhờ SDK.
        const raw =
          (await readTranscript(req.params.id)) ??
          (await getSessionMessages(req.params.id, { dir: info?.cwd })).filter((m) => m.parent_tool_use_id === null);
        const messages = mergeShell(raw.map((m) => toChatMessage(m.uuid, m.message, info?.cwd, (m as { at?: number }).at)).filter((m): m is ChatMessage => m !== null));
        const l = live.get(req.params.id);
        const meta = l ? { ...metaFromTranscript(raw), ...Object.fromEntries(Object.entries(l.meta()).filter(([, v]) => v !== undefined)) } : metaFromTranscript(raw);
        return json({ messages, pending: l?.pendingAsks ?? [], meta, shells: shells.pending(req.params.id) });
      },
    }),

    // Gửi tin vào session: chạy tiếp nếu chưa có tiến trình. { text, mode?, model?, effort?, attachments? }
    '/api/sessions/:id/send': api({
      POST: async (req) => {
        const b = await body(req);
        const text = typeof b.text === 'string' ? b.text.trim() : '';
        const attachments = parseAttachments(b.attachments);
        if (!text && !attachments.length) return fail('Chưa có nội dung tin nhắn');
        const isCodex = codex.owns(req.params.id);
        const pause = pauseOf(req.params.id);
        if (!pause.allowed(req.params.id)) {
          if (b.overLimit !== true) return json({ error: pause.blockReason(), code: 'auto_paused' }, 409);
          pause.setOverride(req.params.id, true);
          if (isCodex) broadcastCodex();
          else broadcastUsage();
        }
        const model = parseModel(b.model);
        const effort = parseEffort(b.effort);
        let s = live.get(req.params.id);
        if (!s && isCodex) {
          const cwd = await cwdOf(req.params.id);
          if (!cwd) return fail('Không tìm thấy session trên máy này', 404);
          s = await openCodex({ id: req.params.id, cwd, mode: parseMode(b.mode), model, effort });
          void pushSessions();
        } else if (!s) {
          const info = (await sessionInfos(true)).find((i) => i.sessionId === req.params.id);
          if (!info?.cwd) return fail('Không tìm thấy session trên máy này', 404);
          s = startLive(info.sessionId, info.cwd, true, parseMode(b.mode), model, effort);
          void pushSessions();
        } else {
          await changeModel(s, model !== s.model ? model : undefined, effort !== s.effort ? effort : undefined);
        }
        s.send(text, str(b.clientId, 64), attachments, shells.take(req.params.id));
        return json({ ok: true });
      },
    }),

    // Mở / tắt quyền chạy vượt ngưỡng tự dừng cho một session: { on: boolean }. Trả hạn mức của bên chạy session đó.
    '/api/sessions/:id/overlimit': api({
      POST: async (req) => {
        const b = await body(req);
        pauseOf(req.params.id).setOverride(req.params.id, b.on === true);
        if (codex.owns(req.params.id)) {
          broadcastCodex();
          return json(codexInfo().usage ?? null);
        }
        broadcastUsage();
        return json(usageInfo());
      },
    }),

    // Ngưỡng tự dừng mặc định của máy này: { threshold: 1..100 | null (tắt), provider?: 'codex' }
    '/api/autopause': api({
      POST: async (req) => {
        const b = await body(req);
        const t = b.threshold === null ? null : validThreshold(b.threshold);
        if (t === null && b.threshold !== null) return fail('Ngưỡng phải từ 1 đến 100, hoặc null để tắt');
        if (b.provider === 'codex') {
          codexPause.setThreshold(t);
          broadcastCodex();
          return json(codexInfo().usage ?? null);
        }
        autopause.setThreshold(t);
        broadcastUsage();
        return json(usageInfo());
      },
    }),

    // Chạy lệnh terminal trong thư mục của session: { command }. Không cần session đang chạy.
    '/api/sessions/:id/shell': api({
      POST: async (req) => {
        const b = await body(req);
        const command = typeof b.command === 'string' ? b.command.trim() : '';
        if (!command) return fail('Chưa có lệnh');
        if (command.length > 20_000) return fail('Lệnh quá dài');
        const cwd = await cwdOf(req.params.id);
        if (!cwd || !existsSync(cwd)) return fail('Không tìm thấy thư mục của session trên máy này', 404);
        return json({ run: shells.start(req.params.id, cwd, command) });
      },
    }),

    // Dừng lệnh terminal đang chạy / bỏ kết quả khỏi context (không gửi kèm cho Claude).
    '/api/shell/:id/kill': api({
      POST: (req) => json({ ok: shells.kill(req.params.id) }),
    }),
    '/api/shell/:id/drop': api({
      POST: (req) => json({ ok: shells.drop(req.params.id) }),
    }),

    // MCP server của session (như /mcp): ?session=<id> hoặc ?cwd=<thư mục> (session mới).
    // Session đang chạy thì là đúng các server của nó; chưa chạy thì thử ở cùng thư mục.
    '/api/mcp': api({
      GET: async (req) => {
        const u = new URL(req.url);
        const sid = u.searchParams.get('session') ?? '';
        const s = live.get(sid);
        if (s) return json({ servers: await waitMcp(() => s.mcpStatus(), 10_000), live: true } satisfies McpListResponse);
        let cwd = u.searchParams.get('cwd') ?? '';
        if (sid) cwd = (await sessionInfos()).find((i) => i.sessionId === sid)?.cwd ?? cwd;
        if (!cwd || !existsSync(cwd)) cwd = homedir();
        return json({ servers: await probeMcp(cwd), live: false } satisfies McpListResponse);
      },
      // { session?, cwd?, name, action: 'reconnect' | 'enable' | 'disable' }
      POST: async (req) => {
        const b = await body(req);
        const name = typeof b.name === 'string' ? b.name : '';
        const action = b.action;
        if (!name || !['reconnect', 'enable', 'disable'].includes(action)) return fail('Thiếu tên server hoặc thao tác');
        const sid = typeof b.session === 'string' ? b.session : '';
        const s = live.get(sid);
        try {
          if (s) {
            if (action === 'reconnect') await s.mcpReconnect(name);
            else await s.mcpToggle(name, action === 'enable');
            return json({ servers: await waitMcp(() => s.mcpStatus(), 15_000), live: true } satisfies McpListResponse);
          }
          if (action === 'reconnect') return fail('Session chưa chạy: MCP tự kết nối khi gửi tin');
          let cwd = typeof b.cwd === 'string' ? b.cwd : '';
          if (sid) cwd = (await sessionInfos()).find((i) => i.sessionId === sid)?.cwd ?? cwd;
          if (!cwd || !existsSync(cwd)) cwd = homedir();
          return json({ servers: await probeMcp(cwd, { name, enabled: action === 'enable' }), live: false } satisfies McpListResponse);
        } catch (err) {
          return fail(mcpError((err as Error).message));
        }
      },
    }),

    '/api/sessions/:id/interrupt': api({
      POST: async (req) => {
        await live.get(req.params.id)?.interrupt();
        return json({ ok: true });
      },
    }),

    '/api/sessions/:id/close': api({
      POST: (req) => {
        live.get(req.params.id)?.close();
        return json({ ok: true });
      },
    }),

    // Xoá session trên máy này (chuyển lịch sử vào Thùng rác): { ids: string[] } -> DeleteResult
    '/api/sessions/delete': api({
      POST: async (req) => {
        const b = await body(req);
        const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((x: unknown) => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)))] as string[] : [];
        if (!ids.length) return fail('Chưa chọn session hợp lệ');
        if (ids.length > 200) return fail('Xoá tối đa 200 session mỗi lần');
        return json(await deleteSessions(ids));
      },
    }),

    // Đổi model / effort của session đang chạy: { model?, effort? }. Session chưa chạy thì giao diện giữ lựa chọn và gửi kèm lúc gửi tin.
    '/api/sessions/:id/settings': api({
      POST: async (req) => {
        const b = await body(req);
        const s = live.get(req.params.id);
        if (!s) return json({ ok: true, live: false });
        const model = parseModel(b.model);
        const effort = parseEffort(b.effort);
        await changeModel(s, model, effort);
        return json({ ok: true, live: true, meta: s.meta() });
      },
    }),

    // Chi tiết context như lệnh /context: chính xác khi session đang chạy, ước tính khi chưa.
    '/api/sessions/:id/context': api({
      GET: async (req) => {
        const s = live.get(req.params.id);
        if (codex.owns(req.params.id)) {
          const id = req.params.id;
          const cost = await codex
            .rollouts(id)
            .then((files) => codexCost(id, files))
            .catch((e) => (console.error('[codex] quy ra giá', (e as Error).message), undefined));
          return json({ context: codex.contexts.get(id), model: s?.model, cost });
        }
        const cost = await sessionCost(req.params.id).catch(() => undefined);
        if (s) return json({ context: await s.contextUsage(), model: s.model, cost });
        const raw = (await readTranscript(req.params.id)) ?? [];
        const meta = metaFromTranscript(raw);
        return json({ context: meta.context, model: meta.model, cost });
      },
    }),

    // Lệnh slash dùng được trong một session (hoặc một thư mục, cho session mới): ?session=<id> hoặc ?cwd=<thư mục>&provider=
    '/api/commands': api({
      GET: async (req) => {
        const u = new URL(req.url);
        const sid = u.searchParams.get('session') ?? '';
        const s = live.get(sid);
        if (s) return json({ commands: await s.commands() });
        let cwd = u.searchParams.get('cwd') ?? '';
        if (sid) cwd = (await cwdOf(sid)) ?? cwd;
        if (!cwd || !existsSync(cwd)) cwd = homedir();
        if (u.searchParams.get('provider') === 'codex' || (sid && codex.owns(sid))) return json({ commands: await codex.commands(cwd) });
        return json({ commands: await listCommands(cwd) });
      },
    }),

    // Codex: GET tài khoản, hạn mức và model; POST đọc lại từ Codex, { action: 'poke' } mở cửa sổ 5 giờ ngay.
    '/api/codex': api({
      GET: async () => json({ codex: codexInfo(), models: codex.info().available ? await codex.models() : [] }),
      POST: async (req) => {
        const b = await body(req);
        await codex.refresh();
        if (codexWaker.supported) await codexWaker.run(b.action === 'poke' ? 'poke' : 'refresh', 'bấm tay');
        return json({ codex: codexInfo() });
      },
    }),

    '/api/models': api({
      GET: async () => json({ models: await listModels(), defaultEffort: await defaultEffort() }),
    }),

    '/api/sessions/:id/mode': api({
      POST: async (req) => {
        const b = await body(req);
        await live.get(req.params.id)?.setMode(parseMode(b.mode));
        return json({ ok: true });
      },
    }),

    '/api/sessions/:id/rename': api({
      POST: async (req) => {
        const b = await body(req);
        const title = typeof b.title === 'string' ? b.title.trim() : '';
        if (!title) return fail('Tiêu đề trống');
        if (codex.owns(req.params.id)) {
          await codex.rename(req.params.id, title);
          void pushSessions();
          return json({ ok: true });
        }
        const info = (await sessionInfos()).find((i) => i.sessionId === req.params.id);
        await renameSession(req.params.id, title, { dir: info?.cwd });
        void pushSessions();
        return json({ ok: true });
      },
    }),

    // Trả lời yêu cầu duyệt quyền: { sessionId, allow, always?, answers?, message? }
    '/api/permissions/:requestId': api({
      POST: async (req) => {
        const b = await body(req);
        const s = live.get(b.sessionId);
        const d: Decision = { allow: !!b.allow, always: !!b.always, answers: b.answers, message: b.message };
        if (!s?.answer(req.params.requestId, d)) return fail('Yêu cầu không còn chờ', 404);
        return json({ ok: true });
      },
    }),
  },

  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') {
      if (!(await allowed(req)) || !originAllowed(req)) return new Response('forbidden', { status: 403 });
      if (srv.upgrade(req)) return;
      return new Response('upgrade failed', { status: 400 });
    }
    return new Response('not found', { status: 404 });
  },

  websocket: {
    async open(ws) {
      sockets.add(ws);
      ws.send(JSON.stringify({ type: 'sessions', sessions: await summaries() } satisfies ServerEvent));
      ws.send(JSON.stringify(libraryEvent()));
      ws.send(JSON.stringify({ type: 'usage', usage: usageInfo() } satisfies ServerEvent));
      ws.send(JSON.stringify({ type: 'codex', codex: codexInfo() } satisfies ServerEvent));
      for (const l of live.values()) for (const ask of l.pendingAsks) ws.send(JSON.stringify({ type: 'permission', ask } satisfies ServerEvent));
    },
    message() {},
    close(ws) {
      sockets.delete(ws);
    },
  },
});

// Nạp sẵn danh sách model (lần đầu mất ~10 giây vì phải mở Claude Code).
void listModels().catch(() => {});

console.log(`claudemon-agent ${self.name} (${self.computer}) tại http://${server.hostname}:${server.port}`);
