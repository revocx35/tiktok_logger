import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AutoMessageConfig, TtState } from '../../../shared/api.js';
import { AppError } from '../errors.js';
import { createLogger } from '../log.js';
import { makeHarness, type Harness, type TestClient } from '../testutil/harness.js';
import { NullTt } from '../context.js';
import { AutoMessenger, AutoMessageSchema, loadAutoKey, nextTimeOccurrence, sendsPerHour, startOfDay, zonedToUtc } from './autoMessages.js';
import { makeCtx } from './testutil.js';

const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;

const base: AutoMessageConfig = {
  name: 'Streaks',
  enabled: true,
  chatIds: ['c1', 'c2'],
  messages: ['🔥'],
  schedule: { kind: 'interval', every: 1, unit: 'hours' },
  timeZone: 'UTC',
  jitterSeconds: 0,
  skipIfSentToday: false,
};

describe('time zone helpers', () => {
  it('converts wall-clock times in a zone, across DST', () => {
    expect(zonedToUtc(2026, 12, 10, 9, 0, 'UTC')).toBe(Date.UTC(2026, 11, 10, 9, 0));
    expect(zonedToUtc(2026, 12, 10, 9, 0, 'Europe/Istanbul')).toBe(Date.UTC(2026, 11, 10, 6, 0)); // +03, no DST
    expect(zonedToUtc(2026, 7, 1, 9, 0, 'Europe/Berlin')).toBe(Date.UTC(2026, 6, 1, 7, 0)); // CEST
    expect(zonedToUtc(2026, 1, 1, 9, 0, 'Europe/Berlin')).toBe(Date.UTC(2026, 0, 1, 8, 0)); // CET
    expect(zonedToUtc(2026, 12, 10, 9, 0, 'America/New_York')).toBe(Date.UTC(2026, 11, 10, 14, 0));
  });

  it('finds the next time of day on allowed weekdays', () => {
    const wed = Date.UTC(2026, 11, 9, 10, 0); // Wednesday 2026-12-09 10:00 UTC
    expect(nextTimeOccurrence(wed, ['09:00', '21:30'], [0, 1, 2, 3, 4, 5, 6], 'UTC')).toBe(Date.UTC(2026, 11, 9, 21, 30));
    expect(nextTimeOccurrence(Date.UTC(2026, 11, 9, 21, 30), ['09:00', '21:30'], [0, 1, 2, 3, 4, 5, 6], 'UTC')).toBe(Date.UTC(2026, 11, 10, 9, 0));
    // only Mondays: next Monday is 2026-12-14
    expect(nextTimeOccurrence(wed, ['09:00'], [1], 'UTC')).toBe(Date.UTC(2026, 11, 14, 9, 0));
    // the zone decides the day: 23:30 UTC Wednesday is already Thursday 02:30 in Istanbul
    expect(nextTimeOccurrence(Date.UTC(2026, 11, 9, 23, 30), ['08:00'], [4], 'Europe/Istanbul')).toBe(Date.UTC(2026, 11, 10, 5, 0));
  });

  it('knows the start of the day in a zone', () => {
    expect(startOfDay(Date.UTC(2026, 11, 9, 23, 30), 'Europe/Istanbul')).toBe(Date.UTC(2026, 11, 9, 21, 0));
    expect(startOfDay(Date.UTC(2026, 11, 9, 23, 30), 'UTC')).toBe(Date.UTC(2026, 11, 9, 0, 0));
  });
});

describe('AutoMessageSchema', () => {
  it('accepts good configs and normalises them', () => {
    const r = AutoMessageSchema.parse({ ...base, chatIds: ['c1', 'c1'], schedule: { kind: 'times', times: ['21:00', '09:00', '09:00'], days: [3, 1] } });
    expect(r.chatIds).toEqual(['c1']);
    expect(r.schedule).toEqual({ kind: 'times', times: ['09:00', '21:00'], days: [1, 3] });
  });

  it('rejects junk', () => {
    const bad: unknown[] = [
      { ...base, extra: 1 },
      { ...base, name: '' },
      { ...base, messages: [] },
      { ...base, messages: ['   '] },
      { ...base, messages: ['x'.repeat(1001)] },
      { ...base, chatIds: [] },
      { ...base, chatIds: ['a/b'] },
      { ...base, timeZone: 'Mars/Olympus' },
      { ...base, timeZone: '../etc' },
      { ...base, schedule: { kind: 'interval', every: 10, unit: 'seconds' } }, // under 15 s
      { ...base, schedule: { kind: 'interval', every: 31, unit: 'days' } },
      { ...base, schedule: { kind: 'interval', every: 1.5, unit: 'hours' } },
      { ...base, schedule: { kind: 'interval', every: 1, unit: 'weeks' } },
      { ...base, schedule: { kind: 'interval', every: 30, unit: 'seconds' }, jitterSeconds: 30 }, // delay ≥ interval
      { ...base, schedule: { kind: 'times', times: ['24:00'], days: [1] } },
      { ...base, schedule: { kind: 'times', times: ['9:00'], days: [1] } },
      { ...base, schedule: { kind: 'times', times: ['09:00'], days: [] } },
      { ...base, schedule: { kind: 'times', times: ['09:00'], days: [7] } },
      { ...base, jitterSeconds: 3601 },
    ];
    for (const b of bad) expect(AutoMessageSchema.safeParse(b).success, JSON.stringify(b)).toBe(false);
    expect(AutoMessageSchema.safeParse({ ...base, schedule: { kind: 'interval', every: 15, unit: 'seconds' } }).success).toBe(true);
  });

  it('counts the most sends a job can make in an hour', () => {
    expect(sendsPerHour({ ...base, schedule: { kind: 'interval', every: 15, unit: 'seconds' } })).toBe(480);
    expect(sendsPerHour({ ...base, schedule: { kind: 'interval', every: 1, unit: 'days' } })).toBe(2);
    expect(sendsPerHour({ ...base, schedule: { kind: 'times', times: ['09:00', '09:30', '12:00'], days: [1] } })).toBe(4);
    expect(sendsPerHour({ ...base, schedule: { kind: 'times', times: ['23:50', '00:10'], days: [1] } })).toBe(4); // across midnight
  });
});

class FakeTt {
  state: TtState = 'ready';
  paused = false;
  sent: [string, string][] = [];
  failFor = new Set<string>();
  async sendText(chatId: string, text: string) {
    if (this.failFor.has(chatId)) throw new AppError(502, 'send', 'TikTok did not accept the message.');
    this.sent.push([chatId, text]);
    return { id: String(this.sent.length) };
  }
}

describe('AutoMessenger', () => {
  let h: Awaited<ReturnType<typeof makeCtx>>;
  let now: number;
  let tt: FakeTt;
  let mode: 'on' | 'off' | 'scheduled';
  let holds: number[];
  let releases: number;
  let rand: number;
  const make = () =>
    new AutoMessenger({
      repo: h.ctx.repo,
      log: createLogger('silent'),
      key: () => loadAutoKey(h.dir),
      tt: () => tt,
      schedule: {
        mode: () => mode,
        hold: async (until) => {
          if (mode === 'off') return false;
          holds.push(until);
          return true;
        },
        release: () => void releases++,
      },
      gapMs: 0,
      clock: () => now,
      rand: () => rand,
    });

  beforeEach(async () => {
    h = await makeCtx();
    now = Date.UTC(2026, 11, 9, 10, 0);
    tt = new FakeTt();
    mode = 'on';
    holds = [];
    releases = 0;
    rand = 0;
    for (const id of ['c1', 'c2', 'c3']) h.ctx.repo.upsertChat({ id, kind: 'user', now });
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('stores the texts sealed (not in the database file) and reads them back', () => {
    const a = make();
    const job = a.create({ ...base, name: 'secret-name-xyz', messages: ['secret-text-xyz'] });
    expect(a.get(job.id)).toMatchObject({ name: 'secret-name-xyz', messages: ['secret-text-xyz'], chatIds: ['c1', 'c2'] });
    h.ctx.repo.db.pragma('wal_checkpoint(TRUNCATE)');
    const raw = fs.readFileSync(h.ctx.config.dbPath);
    expect(raw.includes(Buffer.from('secret-text-xyz'))).toBe(false);
    expect(raw.includes(Buffer.from('secret-name-xyz'))).toBe(false);
    expect(fs.statSync(path.join(h.dir, 'automsg.key')).mode & 0o777).toBe(0o600);
  });

  it('sends on an interval, to every chat, and plans the next run from the schedule', async () => {
    const a = make();
    const job = a.create(base);
    expect(job.nextRunAt).toBe(now + H);
    await a.tick();
    expect(tt.sent).toEqual([]);
    now += H;
    await a.tick();
    expect(tt.sent).toEqual([
      ['c1', '🔥'],
      ['c2', '🔥'],
    ]);
    const after = a.get(job.id);
    expect(after).toMatchObject({ lastStatus: 'sent', lastDetail: '2 sent', nextRunAt: now + H });
    expect(a.list().runs.map((r) => r.status)).toEqual(['sent', 'sent']);
    // a long downtime does not replay the missed runs
    now += 10 * H;
    await a.tick();
    expect(tt.sent).toHaveLength(4);
    expect(a.get(job.id).nextRunAt).toBe(now + H);
  });

  it('sends at the chosen times of day in the job zone and adds the random delay', async () => {
    const a = make();
    rand = 0.5;
    const job = a.create({ ...base, schedule: { kind: 'times', times: ['12:00'], days: [0, 1, 2, 3, 4, 5, 6] }, timeZone: 'Europe/Istanbul', jitterSeconds: 600 });
    // 12:00 in Istanbul = 09:00 UTC, already past at 10:00 UTC → tomorrow, plus 300 s
    expect(job.nextRunAt).toBe(Date.UTC(2026, 11, 10, 9, 0) + 300 * S);
    now = Date.UTC(2026, 11, 10, 9, 4);
    await a.tick();
    expect(tt.sent).toEqual([]);
    now = Date.UTC(2026, 11, 10, 9, 5);
    await a.tick();
    expect(tt.sent).toHaveLength(2);
    expect(a.get(job.id).nextRunAt).toBe(Date.UTC(2026, 11, 11, 9, 0) + 300 * S);
  });

  it('streak mode skips a chat the owner already wrote to today', async () => {
    const a = make();
    a.create({ ...base, skipIfSentToday: true });
    h.ctx.repo.db
      .prepare("INSERT INTO messages (id, chat_id, from_me, ts, type, source, captured_at, updated_at) VALUES ('m1', 'c1', 1, ?, 'text', 'test', ?, ?)")
      .run(now - 30 * MIN, now, now);
    // the other side writing does not count
    h.ctx.repo.db
      .prepare("INSERT INTO messages (id, chat_id, from_me, ts, type, source, captured_at, updated_at) VALUES ('m2', 'c2', 0, ?, 'text', 'test', ?, ?)")
      .run(now - 30 * MIN, now, now);
    now += H;
    await a.tick();
    expect(tt.sent).toEqual([['c2', '🔥']]);
    expect(a.list().jobs[0]).toMatchObject({ lastStatus: 'sent', lastDetail: '1 sent, 1 skipped (already sent today)' });
  });

  it('records failures per chat and never retries a failed send', async () => {
    const a = make();
    const job = a.create(base);
    tt.failFor.add('c1');
    now += H;
    await a.tick();
    await a.tick();
    expect(tt.sent).toEqual([['c2', '🔥']]);
    expect(a.get(job.id)).toMatchObject({ lastStatus: 'partial' });
    expect(a.get(job.id).lastDetail).toContain('TikTok did not accept the message.');
  });

  it('wakes a scheduled-off session, waits, then sends and releases it', async () => {
    const a = make();
    const job = a.create(base);
    mode = 'scheduled';
    tt.paused = true;
    tt.state = 'idle';
    now += H;
    await a.tick();
    expect(holds).toHaveLength(1);
    expect(tt.sent).toEqual([]);
    expect(a.get(job.id)).toMatchObject({ lastStatus: 'waiting' });
    tt.paused = false;
    tt.state = 'ready';
    now += 30 * S;
    await a.tick();
    expect(tt.sent).toHaveLength(2);
    expect(releases).toBeGreaterThan(0);
  });

  it('does not wake a session the admin switched off, and gives up after a while', async () => {
    const a = make();
    const job = a.create(base);
    mode = 'off';
    tt.paused = true;
    tt.state = 'idle';
    now += H;
    await a.tick();
    expect(holds).toEqual([]);
    expect(a.get(job.id).lastDetail).toContain('switched off');
    now += 16 * MIN;
    await a.tick();
    expect(tt.sent).toEqual([]);
    expect(a.get(job.id)).toMatchObject({ lastStatus: 'failed' });
    expect(a.get(job.id).nextRunAt).toBe(job.nextRunAt! + H); // keeps its cadence
  });

  it('send now works outside the schedule, refuses while disconnected', async () => {
    const a = make();
    const job = a.create(base);
    await a.runNow(job.id);
    expect(tt.sent).toHaveLength(2);
    expect(a.get(job.id).nextRunAt).toBe(job.nextRunAt);
    tt.state = 'login';
    await expect(a.runNow(job.id)).rejects.toThrow('not connected');
  });

  it('refuses unknown chats and more than the hourly cap', () => {
    const a = make();
    expect(() => a.create({ ...base, chatIds: ['nope'] })).toThrow('does not exist');
    a.create({ ...base, chatIds: ['c1'], schedule: { kind: 'interval', every: 30, unit: 'seconds' } }); // 120/h
    expect(() => a.create({ ...base, chatIds: ['c1', 'c2'], schedule: { kind: 'interval', every: 50, unit: 'seconds' } })).toThrow('limit is 240'); // +144
    expect(a.create({ ...base, enabled: false, chatIds: ['c1', 'c2'], schedule: { kind: 'interval', every: 60, unit: 'seconds' } }).nextRunAt).toBeNull(); // disabled jobs do not count
  });

  it('disabled jobs do not run; deleting removes the job and its runs; a data wipe removes all', async () => {
    const a = make();
    const job = a.create({ ...base, enabled: false });
    now += 5 * H;
    await a.tick();
    expect(tt.sent).toEqual([]);
    const on = a.update(job.id, { ...base });
    now += H;
    await a.tick();
    expect(a.list().runs).toHaveLength(2);
    a.remove(on.id);
    expect(a.list()).toMatchObject({ jobs: [], runs: [] });
    a.create(base);
    h.ctx.repo.wipeLoggedData();
    expect(a.list().jobs).toEqual([]);
  });
});

describe('auto message routes', () => {
  let h: Harness;
  let c: TestClient;
  beforeEach(async () => {
    h = await makeHarness({}, { tt: () => new NullTt() });
    c = h.client();
    await c.signup();
    h.ctx.repo.upsertChat({ id: 'c1', kind: 'user', now: Date.now() });
  });
  afterEach(async () => {
    await h.close();
  });

  it('needs a session and the CSRF token, validates, and round-trips', async () => {
    const body = { ...base, chatIds: ['c1'] };
    expect((await h.client().req('GET', '/api/auto-messages')).status).toBe(401);
    expect((await c.req('POST', '/api/auto-messages', body, { csrf: null })).status).toBe(403);
    expect((await c.req('POST', '/api/auto-messages', { ...body, schedule: { kind: 'interval', every: 1, unit: 'seconds' } })).status).toBe(400);
    const created = await c.req('POST', '/api/auto-messages', body);
    expect(created.status).toBe(200);
    const id = created.body.id as string;
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    const list = await c.req('GET', '/api/auto-messages');
    expect(list.body).toMatchObject({ jobs: [{ id, messages: ['🔥'] }], sessionMode: 'on', sendsPerHour: 1, maxSendsPerHour: 240 });
    expect((await c.req('PUT', `/api/auto-messages/${id}`, { ...body, enabled: false })).body.enabled).toBe(false);
    // TikTok is not connected in this harness
    expect((await c.req('POST', `/api/auto-messages/${id}/run`, {})).status).toBe(503);
    expect((await c.req('DELETE', `/api/auto-messages/${id}`)).status).toBe(200);
    expect((await c.req('DELETE', `/api/auto-messages/${id}`)).status).toBe(404);
    expect((await c.req('PUT', '/api/auto-messages/../x', body)).status).toBe(404);
    // the audit log has no text
    const audit = h.ctx.repo.db.prepare("SELECT detail FROM audit_log WHERE event LIKE 'auto_message%'").all() as { detail: string | null }[];
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain('🔥');
  });
});
