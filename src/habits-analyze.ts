// Phân tích thói quen từ sự kiện của mọi máy (habits.ts): câu hay hỏi lại, cụm từ hay gõ, chuỗi lệnh Claude hay chạy,
// việc làm tay, lần duyệt quyền bằng tay. Không gọi model: gom nhóm bằng tập từ (Jaccard) sau khi bỏ dấu, số, đường dẫn.
// Chạy cả trong giao diện (trang Thói quen) lẫn trên agent (tool habits_report cho Claude).
import type { HabitEvent, HabitMarkStatus, LibraryHabitLog, LibraryHabitMark } from './protocol.ts';

export type HabitKind = LibraryHabitMark['kind'];

export interface MachineEvents {
  machine: string;
  events: HabitEvent[];
}

export interface HabitExample {
  t: number;
  x: string;
  machine: string;
  s: string;
  c: string;
}

export interface HabitGroup {
  // Khoá ổn định trong một lần phân tích (dùng cho giao diện), không lưu.
  key: string;
  kind: HabitKind | 'approval' | 'confirm';
  label: string;
  // Mẫu để đánh dấu: chữ đã chuẩn hoá (prompt, manual), cụm từ (phrase) hoặc chuỗi lệnh (command).
  pattern: string;
  count: number;
  sessions: number;
  days: number;
  firstAt: number;
  lastAt: number;
  machines: string[];
  projects: string[];
  // Số lần theo tuần, WEEKS tuần gần nhất, cũ trước.
  weeks: number[];
  examples: HabitExample[];
  minutes?: number;
  mark?: LibraryHabitMark & { id: string };
  // Đã đánh dấu: số lần trung bình mỗi tuần trước và sau mốc đánh dấu.
  perWeekBefore?: number;
  perWeekAfter?: number;
  score: number;
}

export interface HabitUsage {
  name: string;
  count: number;
  sessions: number;
  lastAt: number;
  by?: string;
}

export interface HabitReport {
  from: number;
  to: number;
  days: number;
  totals: { prompts: number; sessions: number; commands: number; manual: number; approvals: number; interrupts: number; machines: string[] };
  prompts: HabitGroup[];
  confirms: HabitGroup | null;
  phrases: HabitGroup[];
  commands: HabitGroup[];
  manual: HabitGroup[];
  approvals: HabitGroup[];
  slash: HabitUsage[];
  mcp: HabitUsage[];
  projects: { name: string; prompts: number; sessions: number; interrupts: number }[];
}

export const WEEKS = 12;
const DAY = 86_400_000;
const WEEK = 7 * DAY;

// ---------- Chuẩn hoá chữ ----------

export const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd');

// Từ hư (đã bỏ dấu): bỏ khi so nhóm, nhưng vẫn giữ trong cụm từ để đọc được.
const STOP = new Set(
  (
    'toi ban cho la va cua co cac nhung nay do the thi de voi trong mot duoc khong nhe nha giup hay di a oi roi vao ra len xem minh em anh cung can muon se da dang ' +
    'nao gi sao vay day kia nua thoi ma neu khi luc o tu tai vi nen hon hoac moi cai chi cu ' +
    'the a an to of and or in on for is it this that with please me my i you be are was can do does at by from as so if then just'
  ).split(' '),
);

// Câu trả lời xác nhận ngắn: hay phải gõ nghĩa là Claude hỏi lại quá nhiều.
const CONFIRM = new Set(
  'ok oke okay yes y co uh u um dong y duoc tiep tuc lam di chay di go continue proceed dung roi chuan thuc hien dong y nhe nha di luon ok luon tiep tiep di'.split(' '),
);

// Thay URL, đường dẫn, số dài, mã băm bằng nhãn chung để câu khác nhau ở chỗ đó vẫn gom được.
function masked(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, ' ‹url› ')
    .replace(/[a-z]:[\\/][^\s"'`]*/gi, ' ‹path› ')
    .replace(/[^\s"'`]*[\\/][^\s"'`]*[\\/.][^\s"'`]*/g, ' ‹path› ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, ' ‹id› ')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi, ' ‹id› ')
    .replace(/\b\d{3,}\b/g, ' ‹số› ');
}

// Các từ theo thứ tự: orig (chữ thường, giữ dấu) và key (bỏ dấu).
export function wordsOf(text: string): { orig: string[]; key: string[] } {
  const orig = masked(text.toLowerCase()).match(/‹[^›]+›|[\p{L}\p{N}_]+/gu) ?? [];
  return { orig, key: orig.map(fold) };
}

// Tập từ có nghĩa để so nhóm.
export function tokenSet(text: string): Set<string> {
  return new Set(wordsOf(text).key.filter((w) => !STOP.has(w) && !w.startsWith('‹') && (w.length > 1 || /\d/.test(w))));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const w of small) if (big.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

function isConfirm(text: string): boolean {
  const { key } = wordsOf(text);
  return (
    key.length > 0 && key.length <= 4 && key.some((w) => CONFIRM.has(w)) && !key.some((w) => w === 'khong' || w === 'chua' || w === 'no') && key.every((w) => CONFIRM.has(w) || STOP.has(w))
  );
}

// ---------- Lệnh Bash ----------

// Lệnh chỉ để đọc / dò, không nói lên việc gì: bỏ khi đếm.
const TRIVIAL = new Set(
  (
    'cd echo ls cat head tail grep rg sed awk find wc sort uniq pwd sleep true false test [ printf mkdir cp mv rm which export set source . tr cut xargs jq date du diff ' +
    'file stat touch chmod basename dirname realpath less more tee read type env time timeout exit for do done if then fi while sha1sum md5sum dir where cls clear ' +
    // Dòng code lọt ra từ chuỗi nhiều dòng (python -c "...").
    'import from def class return print const let var function await async try except with rev-parse'
  ).split(' '),
);
// Lệnh có lệnh con: lấy thêm một từ (git pull, bun run, gh pr...).
const MULTI = new Set('git bun npm npx pnpm yarn gh glab dotnet docker tailscale cargo go pip pip3 winget scoop choco kubectl az gcloud firebase claude adb'.split(' '));
// Lệnh con chỉ đọc: Claude dò trạng thái, không phải một bước việc.
const READ_ONLY = new Set(
  'status log diff show rev-parse ls-remote ls-files ls-tree remote config blame describe cat-file grep shortlog reflog branch symbolic-ref merge-base name-rev for-each-ref worktree version help --version'
    .split(' ')
    .map((x) => 'git ' + x)
    .concat(['gh auth', 'bun --version', 'npm view', 'tailscale status', 'gh api', 'glab api']),
);
const SCRIPT = new Set('python python3 py node deno pwsh powershell bash sh cmd'.split(' '));
const RUNSUB = new Set(['run', 'exec', 'x', 'test']);

const base = (w: string) => w.replace(/^["']|["']$/g, '').split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();

// Chuỗi lệnh có nghĩa trong một lệnh Bash: "cd x && git pull && bun run smoke.ts" → ["git pull", "bun run smoke.ts"].
export function commandHeads(cmd: string): string[] {
  const out: string[] = [];
  // Bỏ thân heredoc (<<'EOF' ... EOF): đó là nội dung tệp / script, không phải lệnh.
  const lines = cmd.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    const m = lines[i].match(/<<-?\s*['"]?(\w+)['"]?/);
    if (m) while (i + 1 < lines.length && lines[++i].trim() !== m[1]);
  }
  for (const seg of kept.join('\n').split(/&&|\|\||;|\n/)) {
    const first = seg.split(/(?<!\|)\|(?!\|)/)[0];
    const words = first.trim().split(/\s+/).filter(Boolean);
    while (words.length && /^\w+=/.test(words[0])) words.shift();
    if (words[0] === 'timeout' || words[0] === 'time') words.splice(0, words[0] === 'timeout' ? 2 : 1);
    if (!words.length) continue;
    const head = base(words[0]);
    if (!head || TRIVIAL.has(head) || !/^[a-z][\w.-]*$/.test(head)) continue;
    let rest = words.slice(1);
    let name = head;
    if (MULTI.has(head)) {
      // Bỏ cờ và giá trị của cờ đi kèm (git -C <dir>, gh -R <repo>).
      while (rest.length && rest[0].startsWith('-')) rest = rest.slice(/^-[A-Za-z]$/.test(rest[0]) && rest.length > 1 ? 2 : 1);
      if (rest[0]) {
        name += ' ' + rest[0].toLowerCase();
        if (RUNSUB.has(rest[0]) && rest[1] && !rest[1].startsWith('-')) name += ' ' + base(rest[1]);
        else if (head === 'gh' || head === 'glab') if (rest[1] && !rest[1].startsWith('-')) name += ' ' + rest[1].toLowerCase();
      }
    } else if (SCRIPT.has(head)) {
      const script = rest.find((w) => !w.startsWith('-'));
      if (script && /\.\w{1,4}["']?$/.test(script)) name += ' ' + base(script);
      else if (rest.includes('-Command') || rest.includes('-c')) continue;
    }
    if (READ_ONLY.has(name)) continue;
    if (out[out.length - 1] !== name) out.push(name);
  }
  return out;
}

// ---------- Gom nhóm ----------

interface Item {
  e: HabitEvent;
  machine: string;
  tokens: Set<string>;
}

const projectName = (cwd: string) => {
  if (!cwd) return '(không rõ)';
  if (/[\\/]scratch-workspaces[\\/]/i.test(cwd)) return '(tự do)';
  return cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop()!.toLowerCase() || cwd;
};
// Session không có id (lịch sử CLI cũ) thì tính mỗi ngày một session.
const sessionKey = (machine: string, e: HabitEvent) => `${machine}:${e.s || 'd' + Math.floor(e.t / DAY)}`;

function weeksOf(times: number[], now: number): number[] {
  const w = new Array(WEEKS).fill(0);
  for (const t of times) {
    const i = WEEKS - 1 - Math.floor((now - t) / WEEK);
    if (i >= 0 && i < WEEKS) w[i]++;
  }
  return w;
}

// Mốc thời gian đầy đủ của từng nhóm (examples chỉ giữ vài câu), để so trước / sau khi đánh dấu.
const groupTimes = new WeakMap<HabitGroup, number[]>();

function summarize(
  key: string,
  kind: HabitGroup['kind'],
  label: string,
  pattern: string,
  members: { e: HabitEvent; machine: string; x?: string }[],
  now: number,
): HabitGroup {
  const times = members.map((m) => m.e.t);
  const sessions = new Set(members.map((m) => sessionKey(m.machine, m.e))).size;
  const days = new Set(times.map((t) => Math.floor(t / DAY))).size;
  // Câu mẫu: mới nhất trước, bỏ câu trùng nguyên văn (vd "tạo mr" gõ 11 lần chỉ hiện một).
  const seenX = new Set<string>();
  const examples: HabitExample[] = [];
  for (const m of [...members].sort((a, b) => b.e.t - a.e.t)) {
    const x = m.x ?? m.e.x;
    const k = fold(x).replace(/\s+/g, ' ').trim();
    if (seenX.has(k)) continue;
    seenX.add(k);
    examples.push({ t: m.e.t, x, machine: m.machine, s: m.e.s, c: m.e.c });
    if (examples.length >= 6) break;
  }
  const g: HabitGroup = {
    key,
    kind,
    label,
    pattern,
    count: members.length,
    sessions,
    days,
    firstAt: Math.min(...times),
    lastAt: Math.max(...times),
    machines: [...new Set(members.map((m) => m.machine))].sort(),
    projects: [...new Set(members.map((m) => projectName(m.e.c)))].sort(),
    weeks: weeksOf(times, now),
    examples,
    score: sessions * 3 + days * 2 + members.length,
  };
  groupTimes.set(g, times);
  return g;
}

// Gom câu giống nhau: lần lượt theo thời gian, mỗi câu vào nhóm có thành viên giống nhất (Jaccard ≥ ngưỡng).
function clusterTexts(items: Item[], threshold: number): Item[][] {
  const groups: { members: Item[]; reps: Set<string>[] }[] = [];
  const index = new Map<string, number[]>();
  for (const it of items) {
    if (!it.tokens.size) continue;
    const cand = new Map<number, true>();
    for (const w of it.tokens) for (const g of index.get(w) ?? []) cand.set(g, true);
    let best = -1;
    let bestSim = threshold;
    for (const g of cand.keys()) {
      for (const r of groups[g].reps) {
        const sim = jaccard(it.tokens, r);
        // Câu một hai từ: phải gần trùng hẳn, không thì "của claude" lọt vào nhóm "logout claude".
        if (Math.min(it.tokens.size, r.size) <= 2 && sim < 0.66) continue;
        if (sim >= bestSim) {
          bestSim = sim;
          best = g;
        }
      }
    }
    if (best < 0) {
      best = groups.length;
      groups.push({ members: [], reps: [] });
    }
    const g = groups[best];
    g.members.push(it);
    // Giữ vài câu đại diện (câu đầu và vài câu khác hẳn) để nhóm không trôi dần sang chủ đề khác.
    if (g.reps.length < 4 && !g.reps.some((r) => jaccard(r, it.tokens) > 0.85)) {
      g.reps.push(it.tokens);
      for (const w of it.tokens) {
        const l = index.get(w) ?? [];
        if (l[l.length - 1] !== best) l.push(best);
        index.set(w, l);
      }
    }
  }
  return groups.map((g) => g.members);
}

// Nhãn nhóm: câu lặp đúng nguyên văn nhiều nhất, không có thì câu ngắn nhất.
function groupLabel(xs: string[]): string {
  const freq = new Map<string, { n: number; x: string }>();
  for (const x of xs) {
    const k = fold(x.trim()).replace(/\s+/g, ' ');
    const f = freq.get(k) ?? { n: 0, x };
    f.n++;
    freq.set(k, f);
  }
  const top = [...freq.values()].sort((a, b) => b.n - a.n || a.x.length - b.x.length)[0];
  const pick = top.n > 1 ? top.x : [...xs].sort((a, b) => a.length - b.length)[0];
  const one = pick.replace(/\s+/g, ' ').trim();
  return one.length > 180 ? one.slice(0, 179) + '…' : one;
}

// Cụm từ 4–7 tiếng lặp lại ở nhiều session (vd "về dev, tạo branch mới" nằm trong nhiều câu dài khác nhau).
function phrases(items: Item[], now: number, minSessions: number): HabitGroup[] {
  const grams = new Map<string, { orig: Map<string, number>; sessions: Set<string>; members: Item[] }>();
  for (const it of items) {
    const { orig, key } = wordsOf(it.e.x);
    const seenHere = new Set<string>();
    // Tiếng Việt: một từ thường hai tiếng, nên cụm 3 tiếng hay chỉ là từ chung ("kiểm tra lại"); lấy từ 4 tiếng.
    for (let n = 4; n <= 7; n++) {
      for (let i = 0; i + n <= key.length; i++) {
        const k = key.slice(i, i + n);
        if (STOP.has(k[0]) || STOP.has(k[n - 1]) || k.some((w) => w.startsWith('‹'))) continue;
        if (k.filter((w) => !STOP.has(w)).length < 2) continue;
        const ks = k.join(' ');
        if (seenHere.has(ks)) continue;
        seenHere.add(ks);
        const g = grams.get(ks) ?? { orig: new Map<string, number>(), sessions: new Set<string>(), members: [] as Item[] };
        const o = orig.slice(i, i + n).join(' ');
        g.orig.set(o, (g.orig.get(o) ?? 0) + 1);
        g.sessions.add(sessionKey(it.machine, it.e));
        g.members.push(it);
        grams.set(ks, g);
      }
    }
  }
  const kept = [...grams.entries()].filter(([, g]) => g.sessions.size >= minSessions);
  // Dài trước: cụm ngắn nằm trong cụm dài đã giữ, với số session gần bằng, thì bỏ (chỉ là mảnh của cụm dài).
  kept.sort((a, b) => b[0].split(' ').length - a[0].split(' ').length || b[1].sessions.size - a[1].sessions.size);
  const out: [string, (typeof kept)[number][1]][] = [];
  for (const [k, g] of kept) {
    if (out.some(([lk, lg]) => ` ${lk} `.includes(` ${k} `) && lg.sessions.size >= g.sessions.size * 0.7)) continue;
    // Cụm gối lên cụm đã giữ (cùng một câu dán nhiều lần, vd thông báo lỗi dài): gần cùng các session thì bỏ.
    const memberIds = new Set(g.members.map((m) => m.e.u));
    if (out.some(([, lg]) => lg.members.filter((m) => memberIds.has(m.e.u)).length >= memberIds.size * 0.8)) continue;
    // Cụm gần như luôn là cả câu thì đã có trong nhóm câu hỏi.
    const whole = g.members.filter((m) => tokenSet(m.e.x).size <= k.split(' ').filter((w) => !STOP.has(w)).length + 1).length;
    if (whole >= g.members.length * 0.8) continue;
    out.push([k, g]);
  }
  return out.map(([k, g]) => {
    const label = [...g.orig.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return summarize(`phrase:${k}`, 'phrase', label, k, g.members, now);
  });
}

// Chuỗi lệnh Claude chạy liền nhau trong một lượt (giữa hai câu của người dùng), lặp lại ở nhiều session.
function commandChains(byTurn: { machine: string; heads: { name: string; e: HabitEvent }[] }[], now: number, minSessions: number): HabitGroup[] {
  const grams = new Map<string, { sessions: Set<string>; members: { e: HabitEvent; machine: string; x: string }[] }>();
  for (const turn of byTurn) {
    const names = turn.heads.map((h) => h.name);
    const seenHere = new Set<string>();
    for (let n = 1; n <= 5; n++) {
      for (let i = 0; i + n <= names.length; i++) {
        const seq = names.slice(i, i + n);
        if (new Set(seq).size < Math.min(n, 2)) continue;
        const k = seq.join(' → ');
        if (seenHere.has(k)) continue;
        seenHere.add(k);
        const g = grams.get(k) ?? { sessions: new Set(), members: [] };
        const h = turn.heads[i];
        g.sessions.add(sessionKey(turn.machine, h.e));
        g.members.push({ e: h.e, machine: turn.machine, x: turn.heads.slice(i, i + n).map((y) => y.e.x.split('\n')[0]).join('\n') });
        grams.set(k, g);
      }
    }
  }
  // Lệnh lẻ chỉ giữ khi lặp rất nhiều và nói lên một việc (không phải git thường ngày hay chạy script tạm không tên).
  const single = (k: string) => !k.includes(' → ');
  const kept = [...grams.entries()].filter(
    ([k, g]) => g.sessions.size >= minSessions && (!single(k) || (g.sessions.size >= 5 && !k.startsWith('git ') && !SCRIPT.has(k))),
  );
  kept.sort((a, b) => b[0].split(' → ').length - a[0].split(' → ').length || b[1].sessions.size - a[1].sessions.size);
  const out: [string, (typeof kept)[number][1]][] = [];
  for (const [k, g] of kept) {
    if (out.some(([lk, lg]) => ` → ${lk} → `.includes(` → ${k} → `) && lg.sessions.size >= g.sessions.size * 0.7)) continue;
    out.push([k, g]);
  }
  return out.map(([k, g]) => {
    const grp = summarize(`command:${k}`, 'command', k, k, g.members, now);
    // Chuỗi nhiều bước đáng gói thành script / skill hơn một lệnh lẻ.
    grp.score += (k.split(' → ').length - 1) * grp.sessions * 3;
    return grp;
  });
}

function usage(list: { e: HabitEvent; machine: string }[], name: (e: HabitEvent) => string): HabitUsage[] {
  const m = new Map<string, { count: number; sessions: Set<string>; lastAt: number; by: Set<string> }>();
  for (const { e, machine } of list) {
    const k = name(e);
    const u = m.get(k) ?? { count: 0, sessions: new Set(), lastAt: 0, by: new Set() };
    u.count++;
    u.sessions.add(sessionKey(machine, e));
    u.lastAt = Math.max(u.lastAt, e.t);
    if (e.o) u.by.add(e.o);
    m.set(k, u);
  }
  return [...m.entries()]
    .map(([k, u]) => ({ name: k, count: u.count, sessions: u.sessions.size, lastAt: u.lastAt, by: [...u.by].sort().join('+') || undefined }))
    .sort((a, b) => b.count - a.count);
}

// ---------- Đánh dấu ----------

function attachMark(g: HabitGroup, marks: [string, LibraryHabitMark][], times: number[]) {
  const kind = g.kind === 'confirm' ? 'prompt' : g.kind;
  let hit: [string, LibraryHabitMark] | undefined;
  if (kind === 'phrase' || kind === 'command') hit = marks.find(([, m]) => m.kind === kind && m.pattern === g.pattern);
  else if (kind === 'prompt' || kind === 'manual') {
    const sets = [tokenSet(g.label), ...g.examples.map((x) => tokenSet(x.x))];
    hit = marks.find(([, m]) => m.kind === kind && sets.some((s) => jaccard(s, tokenSet(m.pattern)) >= 0.6));
  }
  if (!hit) return;
  const [id, m] = hit;
  g.mark = { ...m, id };
  const before = times.filter((t) => t < m.at);
  const after = times.length - before.length;
  const first = Math.min(...times);
  const weeksBefore = Math.max(1, (m.at - first) / WEEK);
  const weeksAfter = Math.max(1, (Math.max(...times, m.at) - m.at) / WEEK);
  g.perWeekBefore = Math.round((before.length / weeksBefore) * 10) / 10;
  g.perWeekAfter = Math.round((after / weeksAfter) * 10) / 10;
  // Đã tự động hoá hay bỏ qua thì xuống cuối; đang theo dõi thì lên đầu.
  if (m.status === 'watch') g.score += 1000;
  else g.score -= 100_000;
}

// ---------- Báo cáo ----------

export function analyzeHabits(
  sources: MachineEvents[],
  log: Record<string, LibraryHabitLog>,
  marks: Record<string, LibraryHabitMark>,
  days: number,
  now = Date.now(),
): HabitReport {
  const from = now - days * DAY;
  const liveMarks = Object.entries(marks ?? {}).filter(([, m]) => !m.deleted);
  const all: { e: HabitEvent; machine: string }[] = [];
  for (const src of sources) for (const e of src.events) if (e.t >= from && e.t <= now + DAY) all.push({ e, machine: src.machine });
  all.sort((a, b) => a.e.t - b.e.t);

  const prompts = all.filter((a) => a.e.k === 'p');
  const confirmItems = prompts.filter((p) => isConfirm(p.e.x));
  const textItems: Item[] = prompts.filter((p) => !isConfirm(p.e.x)).map((p) => ({ ...p, tokens: tokenSet(p.e.x) }));

  const minSessions = 2;
  const promptGroups = clusterTexts(textItems, 0.5)
    .map((members, i) => {
      const g = summarize(`prompt:${i}`, 'prompt', groupLabel(members.map((m) => m.e.x)), '', members, now);
      g.pattern = g.label;
      return g;
    })
    .filter((g) => g.sessions >= minSessions && g.count >= 2);

  // Cụm từ gần như trùng một nhóm câu hỏi đã có (vd "gắn resolve cho qa") thì bỏ, tránh hiện hai lần.
  const phraseGroups = phrases(textItems, now, 3).filter((ph) => {
    const t = tokenSet(ph.pattern);
    return !promptGroups.some((pg) => pg.sessions >= ph.sessions * 0.7 && jaccard(t, tokenSet(pg.label)) >= 0.6);
  });

  // Lượt: chuỗi lệnh Bash giữa hai câu của người dùng trong cùng session.
  const turns = new Map<string, { machine: string; heads: { name: string; e: HabitEvent }[] }>();
  const turnOf = new Map<string, number>();
  let commandsTotal = 0;
  for (const a of all) {
    const sk = sessionKey(a.machine, a.e);
    if (a.e.k === 'p') turnOf.set(sk, (turnOf.get(sk) ?? 0) + 1);
    if (a.e.k !== 'c') continue;
    commandsTotal++;
    const tk = `${sk}#${turnOf.get(sk) ?? 0}`;
    const t = turns.get(tk) ?? { machine: a.machine, heads: [] };
    for (const name of commandHeads(a.e.x)) if (t.heads[t.heads.length - 1]?.name !== name) t.heads.push({ name, e: a.e });
    turns.set(tk, t);
  }
  const commandGroups = commandChains([...turns.values()], now, 3);

  // Việc làm tay ghi nhanh.
  const logItems: Item[] = Object.entries(log ?? {})
    .filter(([, l]) => !l.deleted && l.at >= from)
    .sort((a, b) => a[1].at - b[1].at)
    .map(([id, l]) => ({ e: { k: 'p', t: l.at, s: id, c: '', x: l.text, u: id, ...(l.minutes ? { a: String(l.minutes) } : {}) }, machine: l.machine, tokens: tokenSet(l.text) }));
  const manualGroups = clusterTexts(logItems, 0.45).map((members, i) => {
    const g = summarize(`manual:${i}`, 'manual', groupLabel(members.map((m) => m.e.x)), '', members, now);
    g.pattern = g.label;
    g.minutes = members.reduce((n, m) => n + (Number(m.e.a) || 0), 0) || undefined;
    return g;
  });

  // Duyệt quyền bằng tay: gom theo tool và lệnh đầu.
  const appr = new Map<string, { e: HabitEvent; machine: string }[]>();
  for (const a of all) {
    if (a.e.k !== 'a') continue;
    const [tool, rest = ''] = a.e.x.split(/:\s(.*)/s);
    const k = tool === 'Bash' ? `Bash: ${commandHeads(rest)[0] ?? rest.split(/\s+/)[0]}` : tool;
    appr.set(k, [...(appr.get(k) ?? []), a]);
  }
  const approvalGroups = [...appr.entries()].map(([k, ms]) => summarize(`approval:${k}`, 'approval', k, k, ms, now));

  const sortGroups = (gs: HabitGroup[]) => {
    for (const g of gs) attachMark(g, liveMarks, groupTimes.get(g) ?? [g.lastAt]);
    return gs.sort((a, b) => b.score - a.score);
  };

  const sessionsAll = new Set(prompts.map((p) => sessionKey(p.machine, p.e)));
  const proj = new Map<string, { prompts: number; sessions: Set<string>; interrupts: number }>();
  for (const a of all) {
    if (a.e.k !== 'p' && a.e.k !== 'i') continue;
    const n = projectName(a.e.c);
    const p = proj.get(n) ?? { prompts: 0, sessions: new Set(), interrupts: 0 };
    if (a.e.k === 'p') {
      p.prompts++;
      p.sessions.add(sessionKey(a.machine, a.e));
    } else p.interrupts++;
    proj.set(n, p);
  }

  const confirms = confirmItems.length ? summarize('confirm', 'confirm', 'Trả lời xác nhận ngắn (ok, tiếp tục, yes…)', 'confirm', confirmItems, now) : null;

  return {
    from,
    to: now,
    days,
    totals: {
      prompts: prompts.length,
      sessions: sessionsAll.size,
      commands: commandsTotal,
      manual: logItems.length,
      approvals: all.filter((a) => a.e.k === 'a').length,
      interrupts: all.filter((a) => a.e.k === 'i').length,
      machines: sources.map((s) => s.machine),
    },
    prompts: sortGroups(promptGroups),
    confirms,
    phrases: sortGroups(phraseGroups),
    commands: sortGroups(commandGroups),
    manual: sortGroups(manualGroups),
    approvals: approvalGroups.sort((a, b) => b.count - a.count),
    slash: usage(all.filter((a) => a.e.k === 's'), (e) => e.x),
    mcp: usage(all.filter((a) => a.e.k === 'm'), (e) => e.x.replace(/^mcp__/, '').replace(/__/, ' · ')),
    projects: [...proj.entries()]
      .map(([name, p]) => ({ name, prompts: p.prompts, sessions: p.sessions.size, interrupts: p.interrupts }))
      .sort((a, b) => b.prompts - a.prompts),
  };
}

// ---------- Bản chữ cho Claude (tool habits_report) ----------

const STATUS_LABEL: Record<HabitMarkStatus, string> = { watch: 'đang theo dõi', automated: 'đã tự động hoá', ignored: 'bỏ qua' };
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

function groupText(g: HabitGroup, examples: number): string[] {
  const lines = [
    `- ${g.label}`,
    `  ${g.count} lần · ${g.sessions} session · ${g.days} ngày · ${day(g.firstAt)} → ${day(g.lastAt)} · máy ${g.machines.join(', ')} · dự án ${g.projects.slice(0, 5).join(', ')}` +
      (g.minutes ? ` · tổng ${g.minutes} phút` : ''),
  ];
  if (g.mark)
    lines.push(
      `  Đánh dấu: ${STATUS_LABEL[g.mark.status]} từ ${day(g.mark.at)}${g.mark.note ? ` (${g.mark.note})` : ''} · trước ${g.perWeekBefore}/tuần, sau ${g.perWeekAfter}/tuần`,
    );
  for (const x of g.examples.slice(0, examples)) lines.push(`  > [${day(x.t)} ${x.machine} ${projectName(x.c)}] ${x.x.replace(/\s+/g, ' ').slice(0, 300)}`);
  return lines;
}

export function habitsReportText(r: HabitReport, opts: { top?: number; examples?: number; section?: string } = {}): string {
  const top = opts.top ?? 25;
  const ex = opts.examples ?? 3;
  const want = (s: string) => !opts.section || opts.section === s;
  const out: string[] = [
    `# Thói quen làm việc với Claude, ${r.days} ngày gần nhất (${day(r.from)} → ${day(r.to)})`,
    `Máy: ${r.totals.machines.join(', ')} · ${r.totals.prompts} câu gõ trong ${r.totals.sessions} session · ${r.totals.commands} lệnh Bash Claude chạy · ` +
      `${r.totals.manual} việc tay ghi nhanh · ${r.totals.approvals} lần duyệt quyền tay · ${r.totals.interrupts} lần ngắt lượt`,
    '',
  ];
  const section = (key: string, title: string, note: string, groups: HabitGroup[]) => {
    if (!want(key)) return;
    out.push(`## ${title}`, note);
    if (!groups.length) out.push('(chưa có)');
    for (const g of groups.slice(0, top)) out.push(...groupText(g, ex));
    out.push('');
  };
  section('prompts', 'Câu hỏi / yêu cầu lặp lại', 'Câu gần giống nhau ở ≥ 2 session.', r.prompts);
  section('phrases', 'Cụm từ hay gõ', 'Cụm 4–7 tiếng lặp ở ≥ 3 session, thường là một bước làm tay nằm trong yêu cầu dài.', r.phrases);
  section('commands', 'Chuỗi lệnh Claude hay chạy', 'Lệnh Bash (bỏ lệnh chỉ đọc như ls, cat, grep) chạy liền nhau trong một lượt, lặp ở ≥ 3 session.', r.commands);
  section('manual', 'Việc làm tay ngoài Claude (người dùng tự ghi)', '', r.manual);
  if (want('prompts') && r.confirms) out.push(`## Trả lời xác nhận ngắn`, ...groupText(r.confirms, ex), '');
  if (want('approvals')) {
    out.push('## Duyệt quyền bằng tay');
    if (!r.approvals.length) out.push('(không có)');
    for (const g of r.approvals.slice(0, top)) out.push(`- ${g.label}: ${g.count} lần, ${g.sessions} session`);
    out.push('');
  }
  if (want('usage')) {
    out.push('## Lệnh / và skill đã dùng', ...r.slash.slice(0, top).map((u) => `- /${u.name}: ${u.count} lần, ${u.sessions} session (${u.by ?? ''})`), '');
    out.push('## Tool MCP Claude gọi nhiều', ...r.mcp.slice(0, 15).map((u) => `- ${u.name}: ${u.count} lần, ${u.sessions} session`), '');
    out.push('## Theo dự án', ...r.projects.slice(0, 15).map((p) => `- ${p.name}: ${p.prompts} câu, ${p.sessions} session, ${p.interrupts} lần ngắt`), '');
  }
  return out.join('\n').trim();
}
