import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AutoMessage, AutoMessageConfig, AutoMessageList, AutoMessageRun, AutoMessageStatus, TtState } from '../../../shared/api.js';
import { openGcm, sealGcm } from '../crypto/primitives.js';
import type { Repo } from '../db/repo.js';
import { AppError, Errors } from '../errors.js';
import type { Logger } from '../log.js';
import { secureRandom } from './schedule.js';

/*
 * Auto messages / streak keeper (v1.17). The owner sets up jobs: one or more texts that go to one or more
 * conversations either at fixed times of day (on chosen weekdays, in a time zone) or every N seconds/minutes/hours/days.
 * "Skip if sent today" turns a job into a streak keeper: it only sends where the owner has not written yet today.
 *
 * The worker sends with nobody logged in, so the texts cannot be sealed to the owner's public key like the rest of
 * the log. They are sealed with a per-tenant key file (`automsg.key`, 0600, next to the database): a copy of the
 * database alone does not reveal them, a copy of the whole data directory does (ARCHITECTURE §6).
 *
 * Runs go through the normal sender (IM protocol first). A failed send is recorded and never retried within the run
 * (a lost answer may mean TikTok has the message: AGENTS "Never send a message twice").
 */

export const AUTO_MAX_JOBS = 25;
export const AUTO_MAX_CHATS = 50;
export const AUTO_MAX_TEXTS = 10;
/** All enabled jobs together; TikTok restricts accounts that send in bulk. */
export const AUTO_MAX_PER_HOUR = 240;
export const AUTO_MIN_INTERVAL_S = 15;
export const AUTO_MAX_INTERVAL_S = 30 * 24 * 3600;
const TICK_MS = 5_000;
/** How long a due run may wait for TikTok (browser starting, reconnecting) before it counts as failed. */
const WAIT_MAX_MS = 15 * 60_000;
/** How long the session schedule is held on for one due run (renewed while waiting). */
const HOLD_MS = 5 * 60_000;
const RUNS_KEPT = 500;

const UNIT_S = { seconds: 1, minutes: 60, hours: 3600, days: 86400 } as const;
const ChatId = z.string().min(1).max(200).regex(/^[^\s/?#%]+$/);
const Text = z
  .string()
  .max(1000)
  .refine((t) => t.trim().length > 0, 'A message is empty.');
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Times are HH:MM (24 h).');

export function validTimeZone(tz: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const ScheduleSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('times'),
      times: z.array(Time).min(1).max(24),
      days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    })
    .strict(),
  z
    .object({
      kind: z.literal('interval'),
      every: z.number().int().min(1).max(AUTO_MAX_INTERVAL_S),
      unit: z.enum(['seconds', 'minutes', 'hours', 'days']),
    })
    .strict(),
]);

export const AutoMessageSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    enabled: z.boolean(),
    chatIds: z.array(ChatId).min(1).max(AUTO_MAX_CHATS),
    messages: z.array(Text).min(1).max(AUTO_MAX_TEXTS),
    schedule: ScheduleSchema,
    timeZone: z.string().refine(validTimeZone, 'Unknown time zone.'),
    jitterSeconds: z.number().int().min(0).max(3600),
    skipIfSentToday: z.boolean(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.schedule.kind === 'interval') {
      const s = intervalSeconds(c.schedule);
      if (s < AUTO_MIN_INTERVAL_S) ctx.addIssue({ code: 'custom', path: ['schedule', 'every'], message: `The interval must be at least ${AUTO_MIN_INTERVAL_S} seconds.` });
      if (s > AUTO_MAX_INTERVAL_S) ctx.addIssue({ code: 'custom', path: ['schedule', 'every'], message: 'The interval can be at most 30 days.' });
      if (c.jitterSeconds >= s) ctx.addIssue({ code: 'custom', path: ['jitterSeconds'], message: 'The random delay must be shorter than the interval.' });
    }
  })
  .transform((c) => ({
    ...c,
    chatIds: [...new Set(c.chatIds)],
    messages: c.messages.map((m) => m.trim()),
    schedule: c.schedule.kind === 'times' ? { ...c.schedule, times: [...new Set(c.schedule.times)].sort(), days: [...new Set(c.schedule.days)].sort() } : c.schedule,
  }));

export function intervalSeconds(s: { every: number; unit: keyof typeof UNIT_S }): number {
  return s.every * UNIT_S[s.unit];
}

/* ------------------------------------------------------------------ time zones */

interface Zoned {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function zoned(ms: number, tz: string): Zoned {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    fmtCache.set(tz, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { y: p.year!, mo: p.month!, d: p.day!, h: p.hour! % 24, mi: p.minute!, s: p.second! };
}

function offsetMs(ms: number, tz: string): number {
  const z = zoned(ms, tz);
  return Date.UTC(z.y, z.mo - 1, z.d, z.h, z.mi, z.s) - Math.floor(ms / 1000) * 1000;
}

/** The instant of a wall-clock time in a zone. A time skipped by a DST jump lands just after the jump. */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - offsetMs(guess, tz);
  const o2 = offsetMs(t, tz);
  if (o2 !== offsetMs(guess, tz)) t = guess - o2;
  return t;
}

/** Midnight of the day `ms` falls on, in the zone. */
export function startOfDay(ms: number, tz: string): number {
  const z = zoned(ms, tz);
  return zonedToUtc(z.y, z.mo, z.d, 0, 0, tz);
}

/** The first of `times` on one of `days` (0 = Sunday) strictly after `after`, in the zone. */
export function nextTimeOccurrence(after: number, times: string[], days: number[], tz: string): number {
  const z = zoned(after, tz);
  for (let k = 0; k <= 8; k++) {
    const cal = new Date(Date.UTC(z.y, z.mo - 1, z.d + k));
    if (!days.includes(cal.getUTCDay())) continue;
    let best = Infinity;
    for (const t of times) {
      const [h, mi] = t.split(':').map(Number) as [number, number];
      const at = zonedToUtc(cal.getUTCFullYear(), cal.getUTCMonth() + 1, cal.getUTCDate(), h, mi, tz);
      if (at > after && at < best) best = at;
    }
    if (best !== Infinity) return best;
  }
  throw new Error('no next occurrence'); // days is never empty (schema)
}

/** The most sends one job can make in any hour (for the account-wide cap). */
export function sendsPerHour(c: Pick<AutoMessageConfig, 'schedule' | 'chatIds'>): number {
  const chats = c.chatIds.length;
  if (c.schedule.kind === 'interval') return Math.ceil(3600 / intervalSeconds(c.schedule)) * chats;
  const mins = c.schedule.times.map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))).sort((a, b) => a - b);
  let most = 0;
  for (const m of mins) most = Math.max(most, mins.filter((x) => (x - m + 1440) % 1440 < 60).length);
  return most * chats;
}

/* ------------------------------------------------------------------ storage */

interface Row {
  id: string;
  payload_enc: Buffer;
  chat_ids: string;
  config: string;
  enabled: number;
  next_base_at: number | null;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string | null;
  last_detail: string | null;
  created_at: number;
  updated_at: number;
}

/** The tenant's auto-message key: 32 random bytes in a 0600 file next to the database, created on first use. */
export function loadAutoKey(dataDir: string): Buffer {
  const file = path.join(dataDir, 'automsg.key');
  try {
    const k = fs.readFileSync(file);
    if (k.length === 32) return k;
  } catch {
    /* create below */
  }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, k, { mode: 0o600 });
  return k;
}

const aad = (id: string) => `ttl/v1|auto_messages|payload|${id}`;

export interface AutoDeps {
  repo: Repo;
  log: Logger;
  key: () => Buffer;
  /** The TikTok side: state, paused, sending. */
  tt: () => {
    state: TtState;
    paused: boolean;
    sendText(chatId: string, text: string): Promise<unknown>;
  };
  /** The admin's session schedule (wake a 'scheduled' session for a due run). */
  schedule: { mode(): 'on' | 'off' | 'scheduled'; hold(until: number): Promise<boolean>; release(): void };
  gapMs: number;
  clock?: () => number;
  rand?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class AutoMessenger {
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<void> = Promise.resolve();
  /** Job id → when it first waited for TikTok in its current run. */
  private waitingSince = new Map<string, number>();
  private readonly clock: () => number;
  private readonly rand: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly d: AutoDeps) {
    this.clock = d.clock ?? Date.now;
    this.rand = d.rand ?? secureRandom;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private get db() {
    return this.d.repo.db;
  }

  /* ------------------------------------------------------------ reads */

  private rows(): Row[] {
    return this.db.prepare('SELECT * FROM auto_messages ORDER BY created_at').all() as Row[];
  }

  private row(id: string): Row {
    const r = this.db.prepare('SELECT * FROM auto_messages WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw Errors.notFound('Auto message');
    return r;
  }

  private decode(r: Row): AutoMessage {
    let payload: { name: string; messages: string[] } = { name: '(unreadable)', messages: [] };
    try {
      payload = JSON.parse(openGcm(this.d.key(), r.payload_enc, aad(r.id)).toString('utf8'));
    } catch {
      this.d.log.warn('auto message payload could not be decrypted (key file replaced?)');
    }
    const cfg = JSON.parse(r.config) as Pick<AutoMessageConfig, 'schedule' | 'timeZone' | 'jitterSeconds' | 'skipIfSentToday'>;
    return {
      id: r.id,
      name: payload.name,
      messages: payload.messages,
      enabled: !!r.enabled,
      chatIds: JSON.parse(r.chat_ids) as string[],
      ...cfg,
      nextRunAt: r.enabled ? r.next_run_at : null,
      lastRunAt: r.last_run_at,
      lastStatus: r.last_status as AutoMessageStatus | null,
      lastDetail: r.last_detail,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  list(): AutoMessageList {
    const jobs = this.rows().map((r) => this.decode(r));
    const runs = (this.db.prepare('SELECT job_id, at, chat_id, status, detail FROM auto_message_runs ORDER BY id DESC LIMIT 100').all() as { job_id: string; at: number; chat_id: string; status: AutoMessageRun['status']; detail: string | null }[]).map(
      (r): AutoMessageRun => ({ jobId: r.job_id, at: r.at, chatId: r.chat_id, status: r.status, detail: r.detail }),
    );
    return {
      jobs,
      runs,
      sessionMode: this.d.schedule.mode(),
      sendsPerHour: jobs.filter((j) => j.enabled).reduce((n, j) => n + sendsPerHour(j), 0),
      maxSendsPerHour: AUTO_MAX_PER_HOUR,
    };
  }

  get(id: string): AutoMessage {
    return this.decode(this.row(id));
  }

  /* ------------------------------------------------------------ writes */

  /** Validates the config against the chats that exist and the account-wide cap. `id` = the job being replaced. */
  private check(c: AutoMessageConfig, id: string | null): void {
    for (const chatId of c.chatIds) if (!this.d.repo.getChat(chatId)) throw Errors.validation('One of the conversations does not exist (any more).');
    if (!c.enabled) return;
    const others = this.rows()
      .filter((r) => r.enabled && r.id !== id)
      .map((r) => this.decode(r))
      .reduce((n, j) => n + sendsPerHour(j), 0);
    const total = others + sendsPerHour(c);
    if (total > AUTO_MAX_PER_HOUR)
      throw Errors.validation(`That would be up to ${total} messages an hour across your auto messages; the limit is ${AUTO_MAX_PER_HOUR} to keep the TikTok account safe. Use a longer interval or fewer conversations.`);
  }

  /** The next scheduled time after `after` and the run time (with the random delay). */
  private plan(c: AutoMessageConfig, after: number, from: number | null): { base: number; run: number } {
    let base: number;
    if (c.schedule.kind === 'times') base = nextTimeOccurrence(after, c.schedule.times, c.schedule.days, c.timeZone);
    else {
      const every = intervalSeconds(c.schedule) * 1000;
      base = (from ?? after) + every;
      if (base <= after) base = after + every; // a long downtime does not replay the missed runs
    }
    const delay = c.jitterSeconds > 0 ? Math.floor(this.rand() * (c.jitterSeconds + 1)) * 1000 : 0;
    return { base, run: base + delay };
  }

  private payload(id: string, c: AutoMessageConfig): Buffer {
    return sealGcm(this.d.key(), Buffer.from(JSON.stringify({ name: c.name, messages: c.messages }), 'utf8'), aad(id));
  }

  private configJson(c: AutoMessageConfig): string {
    return JSON.stringify({ schedule: c.schedule, timeZone: c.timeZone, jitterSeconds: c.jitterSeconds, skipIfSentToday: c.skipIfSentToday });
  }

  create(input: unknown): AutoMessage {
    const c = AutoMessageSchema.parse(input) as AutoMessageConfig;
    if ((this.db.prepare('SELECT COUNT(*) AS n FROM auto_messages').get() as { n: number }).n >= AUTO_MAX_JOBS) throw Errors.conflict(`At most ${AUTO_MAX_JOBS} auto messages.`);
    this.check(c, null);
    const id = crypto.randomBytes(12).toString('hex');
    const now = this.clock();
    const p = this.plan(c, now, null);
    this.db
      .prepare('INSERT INTO auto_messages (id, payload_enc, chat_ids, config, enabled, next_base_at, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, this.payload(id, c), JSON.stringify(c.chatIds), this.configJson(c), c.enabled ? 1 : 0, p.base, p.run, now, now);
    return this.get(id);
  }

  /** Replaces a job. The schedule starts over from now (the next time of day, or one interval from now). */
  update(id: string, input: unknown): AutoMessage {
    this.row(id);
    const c = AutoMessageSchema.parse(input) as AutoMessageConfig;
    this.check(c, id);
    const now = this.clock();
    const p = this.plan(c, now, null);
    this.waitingSince.delete(id);
    this.db
      .prepare('UPDATE auto_messages SET payload_enc = ?, chat_ids = ?, config = ?, enabled = ?, next_base_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?')
      .run(this.payload(id, c), JSON.stringify(c.chatIds), this.configJson(c), c.enabled ? 1 : 0, p.base, p.run, now, id);
    return this.get(id);
  }

  remove(id: string): void {
    this.row(id);
    this.waitingSince.delete(id);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM auto_messages WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM auto_message_runs WHERE job_id = ?').run(id);
    })();
  }

  /* ------------------------------------------------------------ running */

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over the due jobs; passes never overlap. */
  tick(): Promise<void> {
    this.busy = this.busy.then(() => this.pass()).catch((err: unknown) => {
      this.d.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'auto messages pass failed');
    });
    return this.busy;
  }

  /** "Send now": one run of the job, outside its schedule (the schedule is not moved; "skip if sent today" applies). */
  async runNow(id: string): Promise<AutoMessage> {
    const job = this.get(id);
    const tt = this.d.tt();
    if (tt.paused) throw Errors.unavailable('The TikTok session is switched off by the session schedule right now.');
    if (tt.state !== 'ready' && tt.state !== 'syncing') throw Errors.unavailable('TikTok is not connected.');
    await (this.busy = this.busy.then(() => this.send(job, false)).catch(() => undefined));
    return this.get(id);
  }

  private async pass(): Promise<void> {
    if (!this.d.repo.hasOwner()) return;
    const now = this.clock();
    const due = this.db.prepare('SELECT * FROM auto_messages WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at').all(now) as Row[];
    if (!due.length) {
      if (this.waitingSince.size) {
        this.waitingSince.clear();
        this.d.schedule.release();
      }
      return;
    }
    for (const r of due) {
      const job = this.decode(r);
      const tt = this.d.tt();
      if (tt.state === 'ready' || tt.state === 'syncing') {
        await this.send(job, true);
        continue;
      }
      // TikTok is not connected: wake a scheduled-off session, or wait for a reconnect, for a while.
      const since = this.waitingSince.get(job.id) ?? now;
      this.waitingSince.set(job.id, since);
      let detail = 'Waiting for TikTok to connect…';
      if (tt.paused) {
        const woke = this.d.schedule.mode() === 'scheduled' && (await this.d.schedule.hold(now + HOLD_MS));
        detail = woke ? 'Switching the TikTok session on for this message…' : 'The TikTok session is switched off (Admin → Session).';
      }
      if (now - since >= WAIT_MAX_MS) {
        this.record(job, job.chatIds.map((chatId) => ({ chatId, status: 'failed' as const, detail: 'TikTok was not connected' })), true);
      } else {
        this.db.prepare('UPDATE auto_messages SET last_status = ?, last_detail = ? WHERE id = ?').run('waiting', detail, job.id);
      }
    }
  }

  /** Sends one run of the job to each of its conversations, records it and (scheduled runs) plans the next one. */
  private async send(job: AutoMessage, scheduled: boolean): Promise<void> {
    const out: { chatId: string; status: AutoMessageRun['status']; detail: string | null }[] = [];
    const today = startOfDay(this.clock(), job.timeZone);
    let first = true;
    for (const chatId of job.chatIds) {
      if (!this.d.repo.getChat(chatId)) {
        out.push({ chatId, status: 'failed', detail: 'Conversation not found' });
        continue;
      }
      if (job.skipIfSentToday && this.sentSince(chatId, today)) {
        out.push({ chatId, status: 'skipped', detail: 'Already sent today' });
        continue;
      }
      if (!first && this.d.gapMs > 0) await this.sleep(this.d.gapMs);
      first = false;
      const text = job.messages[Math.floor(this.rand() * job.messages.length)] ?? job.messages[0]!;
      try {
        await this.d.tt().sendText(chatId, text);
        out.push({ chatId, status: 'sent', detail: null });
      } catch (e) {
        // AppError messages are written for the owner; anything else is not shown.
        out.push({ chatId, status: 'failed', detail: e instanceof AppError ? e.message.slice(0, 200) : 'Sending failed' });
      }
    }
    this.record(job, out, scheduled);
  }

  private sentSince(chatId: string, since: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM messages WHERE chat_id = ? AND from_me = 1 AND ts >= ? LIMIT 1').get(chatId, since);
  }

  private record(job: AutoMessage, out: { chatId: string; status: AutoMessageRun['status']; detail: string | null }[], scheduled: boolean): void {
    const now = this.clock();
    const sent = out.filter((o) => o.status === 'sent').length;
    const skipped = out.filter((o) => o.status === 'skipped').length;
    const failed = out.length - sent - skipped;
    const status: AutoMessageStatus = failed === 0 ? (sent ? 'sent' : 'skipped') : sent ? 'partial' : 'failed';
    const parts = [sent ? `${sent} sent` : '', skipped ? `${skipped} skipped (already sent today)` : '', failed ? `${failed} failed${out.find((o) => o.status === 'failed')?.detail ? `: ${out.find((o) => o.status === 'failed')!.detail}` : ''}` : ''];
    const detail = parts.filter(Boolean).join(', ') || 'Nothing to do';
    this.waitingSince.delete(job.id);
    this.db.transaction(() => {
      const ins = this.db.prepare('INSERT INTO auto_message_runs (job_id, at, chat_id, status, detail) VALUES (?, ?, ?, ?, ?)');
      for (const o of out) ins.run(job.id, now, o.chatId, o.status, o.detail);
      this.db.prepare('DELETE FROM auto_message_runs WHERE id <= (SELECT id FROM auto_message_runs ORDER BY id DESC LIMIT 1 OFFSET ?)').run(RUNS_KEPT);
      if (scheduled) {
        const r = this.row(job.id);
        const p = this.plan(job, now, r.next_base_at);
        this.db.prepare('UPDATE auto_messages SET last_run_at = ?, last_status = ?, last_detail = ?, next_base_at = ?, next_run_at = ? WHERE id = ?').run(now, status, detail, p.base, p.run, job.id);
      } else {
        this.db.prepare('UPDATE auto_messages SET last_run_at = ?, last_status = ?, last_detail = ? WHERE id = ?').run(now, status, detail, job.id);
      }
    })();
    if (sent) this.d.repo.audit('auto_message_sent', null, `${sent} sent${skipped ? `, ${skipped} skipped` : ''}${failed ? `, ${failed} failed` : ''}`);
    if (scheduled && !this.waitingSince.size) this.d.schedule.release();
  }
}

