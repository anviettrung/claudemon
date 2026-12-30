// Đọc Crashlytics của dự án đang mở cho tool MCP (crashlytics_*), qua REST API v1alpha mà Firebase MCP chính thức
// (firebase-tools, src/crashlytics) dùng. Chỉ đọc, không đổi trạng thái issue.
//
// - App Firebase tự nhận từ thư mục làm việc của session: google-services.json (Android) và
//   GoogleService-Info.plist (iOS), như Assets/Resources của dự án Unity. Không cần cấu hình gì trong ClaudeMon.
// - Đăng nhập bằng Application Default Credentials của gcloud (`gcloud auth application-default login`), tức đúng
//   quyền Firebase của tài khoản đó. Token nằm ở thư mục gcloud của từng máy, không bao giờ vào kho.
import { createSign } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const API = 'https://firebasecrashlytics.googleapis.com/v1alpha';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const LOGIN_HINT = 'Chạy một lần trên máy này: gcloud auth application-default login (đăng nhập tài khoản có quyền xem Firebase của dự án).';

// ---------- Nhận app Firebase từ thư mục dự án ----------

export interface FirebaseApp {
  platform: 'android' | 'ios';
  appId: string; // 1:<số project>:android:<hash>
  projectNumber: string;
  projectId?: string;
  bundle?: string; // package Android / bundle id iOS
  file: string; // tệp cấu hình đọc ra app này
}

const CONFIG_NAMES = new Set(['google-services.json', 'GoogleService-Info.plist']);
// Thư mục không bao giờ chứa cấu hình thật (bản dựng, cache, gói tải về) — bỏ qua cho nhanh và khỏi nhận nhầm bản sao.
const SKIP_DIRS = new Set(['library', 'temp', 'obj', 'build', 'builds', 'logs', 'node_modules', 'packages', 'packagecache', 'serverdata', 'streamingassets', '__local']);
const appCache = new Map<string, { at: number; apps: FirebaseApp[] }>();

function parseConfig(file: string): FirebaseApp[] {
  try {
    const text = readFileSync(file, 'utf8');
    if (file.endsWith('.json')) {
      const j = JSON.parse(text);
      const projectId = j.project_info?.project_id as string | undefined;
      return (j.client ?? [])
        .map((c: any): FirebaseApp | undefined => {
          const appId = c.client_info?.mobilesdk_app_id as string | undefined;
          if (!appId) return;
          return { platform: 'android', appId, projectNumber: appId.split(':')[1], projectId, bundle: c.client_info?.android_client_info?.package_name, file };
        })
        .filter(Boolean) as FirebaseApp[];
    }
    const key = (k: string) => text.match(new RegExp(`<key>${k}</key>\\s*<string>([^<]*)</string>`))?.[1];
    const appId = key('GOOGLE_APP_ID');
    if (!appId) return [];
    return [{ platform: 'ios', appId, projectNumber: appId.split(':')[1], projectId: key('PROJECT_ID'), bundle: key('BUNDLE_ID'), file }];
  } catch {
    return [];
  }
}

// Gốc dự án: thư mục cha gần nhất có .git, không có thì chính cwd.
function projectRoot(cwd: string): string {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d;
    if (dirname(d) === d) return resolve(cwd);
  }
}

function findConfigs(root: string, depth: number, out: string[]) {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isFile() && CONFIG_NAMES.has(e.name)) out.push(join(root, e.name));
    else if (e.isDirectory() && depth > 0 && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name.toLowerCase())) findConfigs(join(root, e.name), depth - 1, out);
  }
}

export function detectApps(cwd: string): FirebaseApp[] {
  const root = projectRoot(cwd);
  const hit = appCache.get(root);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.apps;
  const files: string[] = [];
  findConfigs(root, 4, files);
  // Trùng app id (bản sao cấu hình ở nhiều chỗ): giữ tệp nằm nông nhất.
  const byId = new Map<string, FirebaseApp>();
  for (const f of files.sort((a, b) => a.split(/[\\/]/).length - b.split(/[\\/]/).length))
    for (const app of parseConfig(f)) if (!byId.has(app.appId)) byId.set(app.appId, app);
  const apps = [...byId.values()];
  appCache.set(root, { at: Date.now(), apps });
  return apps;
}

// Chọn app theo tham số: android / ios / app id đầy đủ; bỏ trống = mọi app của dự án.
export function pickApps(cwd: string, app?: string): FirebaseApp[] {
  if (app && /^\d+:\d+:(android|ios|web):/.test(app)) {
    const known = detectApps(cwd).find((a) => a.appId === app);
    return [known ?? { platform: app.includes(':ios:') ? 'ios' : 'android', appId: app, projectNumber: app.split(':')[1], file: '(truyền tay)' }];
  }
  const apps = detectApps(cwd);
  if (!apps.length)
    throw new Error(
      `Không thấy google-services.json hay GoogleService-Info.plist trong ${projectRoot(cwd)} (quét sâu 4 cấp). ` +
        'Truyền app = app id đầy đủ (1:<số project>:android:<hash>) để đọc app khác.',
    );
  if (!app) return apps;
  const sel = apps.filter((a) => a.platform === app.toLowerCase());
  if (!sel.length) throw new Error(`Dự án không có app ${app}. Các app: ${apps.map((a) => `${a.platform} ${a.appId}`).join(', ')}`);
  return sel;
}

// ---------- Token Google (Application Default Credentials) ----------

interface AdcFile {
  type: 'authorized_user' | 'service_account' | string;
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  quota_project_id?: string;
  client_email?: string;
  private_key?: string;
  token_uri?: string;
  project_id?: string;
}

function adcPath(): string {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const base = process.platform === 'win32' ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'gcloud') : join(homedir(), '.config', 'gcloud');
  return join(base, 'application_default_credentials.json');
}

let token: { value: string; exp: number; file: string; mtime: number } | undefined;

function readAdc(): { adc: AdcFile; file: string; mtime: number } {
  const file = adcPath();
  if (!existsSync(file)) throw new Error(`Chưa đăng nhập Google cho Crashlytics (không thấy ${file}). ${LOGIN_HINT}`);
  return { adc: JSON.parse(readFileSync(file, 'utf8')), file, mtime: statSync(file).mtimeMs };
}

async function tokenRequest(url: string, body: Record<string, string>): Promise<{ access_token: string; expires_in: number }> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) {
    const why = [j.error, j.error_description, j.error_subtype].filter(Boolean).join(' — ') || `HTTP ${res.status}`;
    throw new Error(`Không lấy được token Google (${why}). Phiên đăng nhập có thể đã hết hạn hoặc tổ chức bắt đăng nhập lại. ${LOGIN_HINT}`);
  }
  return j;
}

export async function accessToken(): Promise<{ token: string; quotaProject?: string; account: string }> {
  const { adc, file, mtime } = readAdc();
  const account = adc.type === 'service_account' ? (adc.client_email ?? 'service account') : 'tài khoản gcloud ADC';
  if (token && token.file === file && token.mtime === mtime && Date.now() < token.exp) return { token: token.value, quotaProject: adc.quota_project_id, account };
  let got: { access_token: string; expires_in: number };
  if (adc.type === 'authorized_user') {
    got = await tokenRequest('https://oauth2.googleapis.com/token', {
      grant_type: 'refresh_token',
      client_id: adc.client_id ?? '',
      client_secret: adc.client_secret ?? '',
      refresh_token: adc.refresh_token ?? '',
    });
  } else if (adc.type === 'service_account') {
    const uri = adc.token_uri ?? 'https://oauth2.googleapis.com/token';
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: adc.client_email, scope: SCOPE, aud: uri, iat: now, exp: now + 3600 })}`;
    const sig = createSign('RSA-SHA256').update(unsigned).sign(adc.private_key ?? '').toString('base64url');
    got = await tokenRequest(uri, { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` });
  } else {
    throw new Error(`Kiểu thông tin đăng nhập "${adc.type}" trong ${file} chưa hỗ trợ (chỉ authorized_user, service_account). ${LOGIN_HINT}`);
  }
  token = { value: got.access_token, exp: Date.now() + (got.expires_in - 120) * 1000, file, mtime };
  return { token: got.access_token, quotaProject: adc.quota_project_id, account };
}

// ---------- Gọi API ----------

type Params = Record<string, string | number | string[] | undefined>;

async function api(app: FirebaseApp, path: string, params: Params = {}): Promise<any> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue;
    for (const x of Array.isArray(v) ? v : [v]) qs.append(k, String(x));
  }
  const url = `${API}/projects/${app.projectNumber}/apps/${app.appId}/${path}${qs.size ? `?${qs}` : ''}`;
  const auth = await accessToken();
  // Token người dùng của gcloud cần một project tính quota: lấy quota_project_id của ADC, không có thì chính project
  // Firebase. Bị từ chối vì project quota (không có serviceusage.services.use) thì thử lại không gửi header.
  const quota = auth.quotaProject ?? app.projectId;
  const call = (withQuota: boolean) =>
    fetch(url, { headers: { Authorization: `Bearer ${auth.token}`, ...(withQuota && quota ? { 'x-goog-user-project': quota } : {}) } });
  let res = await call(true);
  let body: any = await res.json().catch(() => ({}));
  if (res.status === 403 && quota && /USER_PROJECT_DENIED|serviceusage|quota project/i.test(JSON.stringify(body))) {
    res = await call(false);
    body = await res.json().catch(() => ({}));
  }
  if (!res.ok) {
    const msg = body.error?.message ?? `HTTP ${res.status}`;
    if (res.status === 401) throw new Error(`Crashlytics từ chối token (${msg}). ${LOGIN_HINT}`);
    if (res.status === 403) throw new Error(`Không có quyền đọc Crashlytics của app ${app.appId} (${msg}). Tài khoản đăng nhập cần vai trò xem Firebase/Crashlytics của project.`);
    throw new Error(`Crashlytics lỗi ${res.status} ở ${path}: ${msg}`);
  }
  return body;
}

// ---------- Định dạng cho Claude đọc ----------

const ERROR_TYPES = { fatal: 'FATAL', non_fatal: 'NON_FATAL', anr: 'ANR' } as const;
const SIGNALS = { fresh: 'SIGNAL_FRESH', regressed: 'SIGNAL_REGRESSED', early: 'SIGNAL_EARLY', repetitive: 'SIGNAL_REPETITIVE' } as const;
export type ErrorTypeArg = keyof typeof ERROR_TYPES;
export type SignalArg = keyof typeof SIGNALS;

const num = (v: unknown) => (v === undefined || v === null ? 0 : Number(v));
const pct = (v: unknown) => (v === undefined || v === null ? '—' : `${Number(v).toFixed(2)}%`);
const appLabel = (a: FirebaseApp) => `${a.platform === 'ios' ? 'iOS' : 'Android'} ${a.bundle ?? ''} (${a.appId})`.replace('  ', ' ');

function interval(days: number) {
  const end = new Date();
  const start = new Date(end.getTime() - days * 86_400_000);
  return { 'filter.interval.start_time': start.toISOString(), 'filter.interval.end_time': end.toISOString() };
}

const ver = (v: any) => (v == null ? '?' : typeof v === 'string' ? v : (v.displayName ?? v.displayVersion ?? '?'));
const shortSignal = (s: string) => s.replace('SIGNAL_', '').toLowerCase();

export async function listAppsText(cwd: string): Promise<string> {
  const apps = detectApps(cwd);
  const lines = [`Dự án: ${projectRoot(cwd)}`];
  if (!apps.length) lines.push('Không thấy tệp cấu hình Firebase (google-services.json / GoogleService-Info.plist).');
  for (const a of apps) lines.push(`- ${appLabel(a)} · project ${a.projectId ?? a.projectNumber} · ${a.file}`);
  try {
    const t = await accessToken();
    lines.push(`Đăng nhập Google: có (${t.account}${t.quotaProject ? `, quota project ${t.quotaProject}` : ''}).`);
  } catch (e) {
    lines.push(`Đăng nhập Google: chưa — ${(e as Error).message}`);
  }
  return lines.join('\n');
}

export interface IssuesArgs {
  app?: string;
  days?: number;
  errorTypes?: ErrorTypeArg[];
  signals?: SignalArg[];
  versions?: string[];
  limit?: number;
}

export async function topIssuesText(cwd: string, a: IssuesArgs): Promise<string> {
  const days = Math.min(Math.max(a.days ?? 7, 1), 90);
  const limit = Math.min(Math.max(a.limit ?? 15, 1), 100);
  const out: string[] = [];
  for (const app of pickApps(cwd, a.app)) {
    const r = await api(app, 'reports/topIssues', {
      page_size: limit,
      ...interval(days),
      'filter.issue.error_types': a.errorTypes?.map((t) => ERROR_TYPES[t]),
      'filter.issue.signals': a.signals?.map((s) => SIGNALS[s]),
      'filter.version.display_names': a.versions,
    });
    const groups: any[] = r.groups ?? [];
    out.push(`## ${appLabel(app)} — ${days} ngày gần nhất, ${groups.length} issue${r.totalSize ? ` / tổng ${r.totalSize}` : ''}`);
    if (!groups.length) out.push('(không có issue khớp bộ lọc)');
    for (const g of groups) {
      const i = g.issue ?? {};
      const m = g.metrics?.[0] ?? {};
      const sig = (i.signals ?? []).map((s: any) => shortSignal(s.signal ?? String(s))).join(',');
      out.push(
        `- [${i.errorType ?? '?'}] ${i.title ?? '(không tên)'}${i.subtitle ? ` — ${i.subtitle}` : ''}\n` +
          `  id ${i.id} · ${num(m.eventsCount)} sự kiện · ${num(m.impactedUsersCount)} user · bản ${ver(i.firstSeenVersion)} → ${ver(i.lastSeenVersion)}` +
          `${i.state && i.state !== 'OPEN' ? ` · ${i.state}` : ''}${sig ? ` · tín hiệu: ${sig}` : ''}${i.uri ? `\n  ${i.uri}` : ''}`,
      );
    }
    out.push('');
  }
  out.push('Xem stack trace: crashlytics_issue với id (và app nếu dự án có nhiều app).');
  return out.join('\n');
}

export async function topVersionsText(cwd: string, a: { app?: string; days?: number; limit?: number }): Promise<string> {
  const days = Math.min(Math.max(a.days ?? 7, 1), 90);
  const out: string[] = [];
  for (const app of pickApps(cwd, a.app)) {
    const r = await api(app, 'reports/topVersions', { page_size: Math.min(Math.max(a.limit ?? 10, 1), 50), ...interval(days) });
    out.push(`## ${appLabel(app)} — ${days} ngày gần nhất`);
    const groups: any[] = r.groups ?? [];
    if (!groups.length) out.push('(chưa có dữ liệu phiên bản)');
    for (const g of groups) {
      const v = g.version ?? {};
      const m = g.metrics?.[0] ?? {};
      out.push(
        `- ${v.displayName ?? v.displayVersion ?? '?'}${v.buildVersion ? ` (${v.buildVersion})` : ''}: ${num(m.eventsCount)} sự kiện lỗi · ${num(m.impactedUsersCount)}` +
          `${m.totalUsersCount ? `/${num(m.totalUsersCount)}` : ''} user dính · crash-free user ${pct(m.crashFreeUsersPercentage)} · crash-free session ${pct(m.crashFreeSessionsPercentage)}`,
      );
    }
    out.push('');
  }
  return out.join('\n');
}

function frameLine(f: any): string {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : f.library ? `${f.library}${f.offset ? ` +${f.offset}` : ''}` : (f.address ?? '');
  return `    ${f.blamed ? '►' : ' '} ${f.symbol ?? '?'}${where ? `  (${where})` : ''}`;
}

function framesBlock(frames: any[] | undefined, max: number): string[] {
  const fs = frames ?? [];
  const lines = fs.slice(0, max).map(frameLine);
  if (fs.length > max) lines.push(`    … thêm ${fs.length - max} frame`);
  return lines;
}

function eventText(e: any, maxFrames: number): string {
  const L: string[] = [];
  const dev = [e.device?.manufacturer, e.device?.model ?? e.device?.displayName].filter(Boolean).join(' ');
  const os = e.operatingSystem?.displayName ?? [e.operatingSystem?.os, e.operatingSystem?.displayVersion].filter(Boolean).join(' ');
  L.push(`### Sự kiện ${e.eventId ?? ''} · ${e.eventTime ?? ''}`);
  L.push(`Bản ${e.version?.displayName ?? e.version?.displayVersion ?? '?'} · ${dev || 'thiết bị ?'} · ${os || 'OS ?'}${e.processState ? ` · ${e.processState}` : ''}`);
  if (e.memory) L.push(`Bộ nhớ: dùng ${e.memory.used ?? '?'} / trống ${e.memory.free ?? '?'}`);
  for (const x of e.exceptions ?? []) {
    L.push(`${x.nested ? 'Caused by' : 'Exception'}: ${x.type ?? x.title ?? ''}${x.exceptionMessage ? `: ${x.exceptionMessage}` : ''}`);
    L.push(...framesBlock(x.frames, maxFrames));
  }
  for (const x of e.errors ?? []) {
    L.push(`Error: ${x.title ?? ''}${x.code !== undefined ? ` (code ${x.code})` : ''}${x.subtitle ? ` — ${x.subtitle}` : ''}`);
    L.push(...framesBlock(x.frames, maxFrames));
  }
  // Native/ANR: luồng bị crash (hoặc luồng chính khi ANR) là phần cần đọc; luồng khác chỉ liệt kê tên.
  const threads: any[] = e.threads ?? [];
  const main = threads.filter((t) => t.crashed || t.blamed);
  const show = main.length ? main : threads.slice(0, 1);
  for (const t of show) {
    L.push(`Thread ${t.name ?? t.threadId ?? ''}${t.crashed ? ' (crashed)' : ''}${t.signal ? ` ${t.signal}${t.signalCode ? `/${t.signalCode}` : ''}` : ''}${t.title ? ` — ${t.title}` : ''}`);
    L.push(...framesBlock(t.frames, maxFrames));
  }
  if (threads.length > show.length) L.push(`(còn ${threads.length - show.length} luồng khác)`);
  if (!e.exceptions?.length && !e.errors?.length && !threads.length && e.blameFrame) L.push('Blame frame:', frameLine(e.blameFrame));
  const keys = Object.entries(e.customKeys ?? {});
  if (keys.length) L.push(`Custom keys: ${keys.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  const logs: any[] = e.logs ?? [];
  if (logs.length) L.push(`Log (${Math.min(logs.length, 20)} dòng cuối):`, ...logs.slice(-20).map((l) => `    ${l.logTime ?? ''} ${l.message ?? ''}`));
  const crumbs: any[] = e.breadcrumbs ?? [];
  if (crumbs.length)
    L.push(
      `Breadcrumb (${Math.min(crumbs.length, 15)} cuối):`,
      ...crumbs.slice(-15).map((b) => `    ${b.eventTime ?? ''} ${b.title ?? ''} ${b.params ? JSON.stringify(b.params) : ''}`.trimEnd()),
    );
  return L.join('\n');
}

export async function issueText(cwd: string, a: { issue: string; app?: string; events?: number; days?: number; maxFrames?: number }): Promise<string> {
  const apps = pickApps(cwd, a.app);
  // Không nói app thì thử từng app của dự án tới khi gặp issue (id issue không mang nền tảng).
  let app: FirebaseApp | undefined;
  let issue: any;
  const errs: string[] = [];
  for (const cand of apps) {
    try {
      issue = await api(cand, `issues/${encodeURIComponent(a.issue)}`);
      app = cand;
      break;
    } catch (e) {
      errs.push(`${cand.platform}: ${(e as Error).message}`);
    }
  }
  if (!app || !issue) throw new Error(`Không đọc được issue ${a.issue}.\n${errs.join('\n')}`);
  const L: string[] = [];
  L.push(`# [${issue.errorType ?? '?'}] ${issue.title ?? ''}${issue.subtitle ? ` — ${issue.subtitle}` : ''}`);
  L.push(`${appLabel(app)} · id ${issue.id} · trạng thái ${issue.state ?? '?'}`);
  L.push(`Bản đầu ${ver(issue.firstSeenVersion)} (${issue.firstSeenTime ?? '?'}) → bản cuối ${ver(issue.lastSeenVersion)} (${issue.lastSeenTime ?? '?'})`);
  const sig = (issue.signals ?? []).map((s: any) => `${shortSignal(s.signal ?? '')}${s.description ? ` (${s.description})` : ''}`);
  if (sig.length) L.push(`Tín hiệu: ${sig.join('; ')}`);
  if (issue.variants?.length) L.push(`Biến thể: ${issue.variants.length}`);
  if (issue.uri) L.push(issue.uri);

  const n = Math.min(Math.max(a.events ?? 1, 1), 5);
  try {
    const ev = await api(app, 'events', { 'filter.issue.id': issue.id ?? a.issue, page_size: n, ...interval(Math.min(Math.max(a.days ?? 30, 1), 90)) });
    const events: any[] = ev.events ?? [];
    if (!events.length) L.push('', '(không có sự kiện mẫu trong khoảng thời gian này — thử days lớn hơn)');
    for (const e of events) L.push('', eventText(e, Math.min(Math.max(a.maxFrames ?? 40, 5), 200)));
  } catch (e) {
    L.push('', `Không đọc được sự kiện mẫu: ${(e as Error).message}`);
  }
  if (issue.notesCount) {
    try {
      const notes: any[] = (await api(app, `issues/${encodeURIComponent(issue.id ?? a.issue)}/notes`, { page_size: 10 })).notes ?? [];
      if (notes.length) L.push('', 'Ghi chú:', ...notes.map((x) => `- ${x.createTime ?? ''} ${x.author ?? ''}: ${x.body ?? ''}`));
    } catch {
      /* ghi chú chỉ là phụ */
    }
  }
  return L.join('\n');
}
