import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { AutoMessage, AutoMessageConfig, AutoMessageList, AutoMessageRun, AutoMessageSchedule, AutoMessageStatus, AutoMessageUnit, ChatSummary } from '../../../shared/api';
import { api, errorMessage } from '../api/client';
import { Icon } from '../components/Icon';
import { Avatar, ConfirmButton, EmptyState, ErrorNote, Modal, Spinner } from '../components/ui';
import { formatDateTime } from '../lib/format';
import { useAppState } from '../state/AppState';

/**
 * Auto messages / streak keeper (server: tt/autoMessages.ts). Jobs send one of their texts to their conversations at
 * set times of day or every N seconds/minutes/hours/days; "skip if already sent today" keeps streaks alive without
 * doubling up on days the owner wrote anyway. The server runs them with nobody logged in.
 */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const UNITS: AutoMessageUnit[] = ['seconds', 'minutes', 'hours', 'days'];
const UNIT_S: Record<AutoMessageUnit, number> = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function allZones(current: string): string[] {
  let zones: string[] = [];
  try {
    zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    zones = [];
  }
  return zones.includes(current) ? zones : [current, ...zones];
}

/** The streak-keeper preset a new job starts from. */
function preset(): AutoMessageConfig {
  return {
    name: 'Streak keeper',
    enabled: true,
    chatIds: [],
    messages: ['🔥'],
    schedule: { kind: 'times', times: ['20:00'], days: [0, 1, 2, 3, 4, 5, 6] },
    timeZone: browserZone(),
    jitterSeconds: 900,
    skipIfSentToday: true,
  };
}

export function describeSchedule(s: AutoMessageSchedule): string {
  if (s.kind === 'interval') return `Every ${s.every} ${s.every === 1 ? s.unit.replace(/s$/, '') : s.unit}`;
  const days = s.days.length === 7 ? 'every day' : s.days.length === 5 && [1, 2, 3, 4, 5].every((d) => s.days.includes(d)) ? 'on weekdays' : `on ${s.days.map((d) => DAYS[d]).join(', ')}`;
  return `At ${s.times.join(', ')} ${days}`;
}

function delayLabel(sec: number): string {
  if (!sec) return 'no random delay';
  return sec % 60 === 0 ? `up to ${sec / 60} min random delay` : `up to ${sec} s random delay`;
}

const STATUS_LABEL: Record<AutoMessageStatus, string> = { sent: 'Sent', partial: 'Partly sent', skipped: 'Skipped', failed: 'Failed', waiting: 'Waiting' };
const STATUS_TONE: Record<AutoMessageStatus, string> = { sent: 'ok', partial: 'warn', skipped: 'busy', failed: 'bad', waiting: 'busy' };

function StatusPill({ status }: { status: AutoMessageStatus | AutoMessageRun['status'] }) {
  return (
    <span className={`pill pill-${STATUS_TONE[status]}`}>
      <span className="dot" />
      {STATUS_LABEL[status]}
    </span>
  );
}

export function AutoMessagesPage() {
  const { tt } = useAppState();
  const [data, setData] = useState<AutoMessageList | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<AutoMessage | 'new' | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [d, c] = await Promise.all([api.autoMessages(), api.chats()]);
      setData(d);
      setChats(c);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(t);
  }, [load]);

  const chatById = useMemo(() => new Map(chats.map((c) => [c.id, c])), [chats]);
  const chatName = (id: string) => chatById.get(id)?.name ?? 'Unknown conversation';
  const jobName = (id: string) => data?.jobs.find((j) => j.id === id)?.name ?? 'Deleted auto message';

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const toggle = (j: AutoMessage) => act(j.id, () => api.autoMessageUpdate(j.id, toConfig({ ...j, enabled: !j.enabled })));
  const connected = tt?.state === 'ready' || tt?.state === 'syncing';

  return (
    <div className="page auto-page">
      <header className="page-head row between wrap">
        <div>
          <h1>
            <Icon name="flameFill" size={28} /> Streaks &amp; auto messages
          </h1>
          <p className="muted">Send messages on a schedule to keep TikTok streaks alive. The server sends them, even while you are logged out.</p>
        </div>
        <button className="btn primary" onClick={() => setEditing('new')}>
          <Icon name="plus" size={18} /> New auto message
        </button>
      </header>

      {data?.sessionMode === 'off' ? (
        <div className="banner warn">
          <Icon name="warning" size={18} />
          <span>The TikTok session is switched off by the admin (Admin → Users → Session…). Auto messages cannot go out until it is on or scheduled.</span>
        </div>
      ) : null}
      {data?.sessionMode === 'scheduled' ? (
        <p className="muted small">The TikTok session runs on a schedule; when a message is due during an off time, the session is switched on for it and off again afterwards.</p>
      ) : null}
      {!connected && data?.sessionMode !== 'off' ? <p className="muted small">TikTok is not connected right now: due messages wait up to 15 minutes for it.</p> : null}
      <ErrorNote error={error} />

      {!data ? (
        <Spinner />
      ) : data.jobs.length === 0 ? (
        <EmptyState icon="flame" title="No auto messages yet">
          Start with the streak keeper: it sends 🔥 every evening to the people you pick, unless you already wrote to them that day.
        </EmptyState>
      ) : (
        <div className="auto-list">
          {data.jobs.map((j) => (
            <article key={j.id} className={j.enabled ? 'auto-job' : 'auto-job off'}>
              <div className="auto-job-head">
                <label className="switch" title={j.enabled ? 'On' : 'Off'}>
                  <input type="checkbox" checked={j.enabled} disabled={busyId === j.id} onChange={() => void toggle(j)} aria-label={j.enabled ? 'Turn off' : 'Turn on'} />
                </label>
                <h2 className="auto-job-name">{j.name}</h2>
                {j.lastStatus ? <StatusPill status={j.lastStatus} /> : null}
              </div>
              <p className="auto-job-when">
                <Icon name="clock" size={16} /> {describeSchedule(j.schedule)} · {delayLabel(j.jitterSeconds)}
                {j.skipIfSentToday ? ' · skips chats you already wrote to today' : ''}
              </p>
              <div className="auto-job-chats">
                {j.chatIds.map((id) => {
                  const c = chatById.get(id);
                  return (
                    <span key={id} className="auto-chip">
                      <Avatar id={id} name={c?.name ?? '?'} url={c?.avatarUrl} kind={c?.kind} size={20} />
                      {chatName(id)}
                    </span>
                  );
                })}
              </div>
              <p className="auto-job-texts muted small">
                {j.messages.length === 1 ? `“${j.messages[0]}”` : `${j.messages.length} texts, one picked at random: “${j.messages[0]}”, …`}
              </p>
              <p className="muted small">
                {j.enabled && j.nextRunAt ? `Next: ${formatDateTime(j.nextRunAt)}` : 'Off'}
                {j.lastRunAt ? ` · Last: ${formatDateTime(j.lastRunAt)}` : ''}
                {j.lastDetail ? ` · ${j.lastDetail}` : ''}
              </p>
              <div className="row gap wrap">
                <button className="btn tiny" disabled={busyId === j.id || !connected} onClick={() => void act(j.id, () => api.autoMessageRun(j.id))} title={connected ? undefined : 'TikTok is not connected'}>
                  {busyId === j.id ? <Spinner size={14} /> : <Icon name="send" size={14} />} Send now
                </button>
                <button className="btn tiny" onClick={() => setEditing(j)}>
                  <Icon name="edit" size={14} /> Edit
                </button>
                <ConfirmButton className="btn tiny" confirmLabel="Delete" onConfirm={() => act(j.id, () => api.autoMessageDelete(j.id))}>
                  Delete
                </ConfirmButton>
              </div>
            </article>
          ))}
          <p className="muted small">
            Up to {data.sendsPerHour} of {data.maxSendsPerHour} messages an hour across all auto messages (the limit protects the TikTok account).
          </p>
        </div>
      )}

      {data && data.runs.length ? (
        <section className="auto-runs">
          <h2>Recent activity</h2>
          <ul className="auto-run-list">
            {data.runs.slice(0, 40).map((r, i) => (
              <li key={`${r.at}-${r.chatId}-${i}`} className="auto-run">
                <StatusPill status={r.status} />
                <span className="auto-run-what">
                  <strong>{chatName(r.chatId)}</strong> <span className="muted">· {jobName(r.jobId)}</span>
                  {r.detail ? <span className="muted"> · {r.detail}</span> : null}
                </span>
                <span className="muted small">{formatDateTime(r.at)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {editing ? (
        <EditModal
          job={editing === 'new' ? null : editing}
          chats={chats}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await load();
          }}
        />
      ) : null}
    </div>
  );
}

function toConfig(j: AutoMessageConfig): AutoMessageConfig {
  return {
    name: j.name,
    enabled: j.enabled,
    chatIds: j.chatIds,
    messages: j.messages,
    schedule: j.schedule,
    timeZone: j.timeZone,
    jitterSeconds: j.jitterSeconds,
    skipIfSentToday: j.skipIfSentToday,
  };
}

function EditModal({ job, chats, onClose, onSaved }: { job: AutoMessage | null; chats: ChatSummary[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const [cfg, setCfg] = useState<AutoMessageConfig>(() => (job ? toConfig(job) : preset()));
  // the other schedule kind's values survive switching back and forth
  const [times, setTimes] = useState(cfg.schedule.kind === 'times' ? cfg.schedule : { kind: 'times' as const, times: ['20:00'], days: [0, 1, 2, 3, 4, 5, 6] });
  const [interval, setInterval_] = useState(cfg.schedule.kind === 'interval' ? cfg.schedule : { kind: 'interval' as const, every: 1, unit: 'hours' as AutoMessageUnit });
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const patch = (p: Partial<AutoMessageConfig>) => setCfg((c) => ({ ...c, ...p }));
  const zones = useMemo(() => allZones(cfg.timeZone), [cfg.timeZone]);
  const kind = cfg.schedule.kind;
  const schedule: AutoMessageSchedule = kind === 'times' ? times : interval;

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = chats.filter((c) => !c.removed && (!q || c.name.toLowerCase().includes(q) || (c.username ?? '').toLowerCase().includes(q)));
    // chosen ones first
    return [...list.filter((c) => cfg.chatIds.includes(c.id)), ...list.filter((c) => !cfg.chatIds.includes(c.id))].slice(0, 200);
  }, [chats, filter, cfg.chatIds]);

  const everyS = interval.every * UNIT_S[interval.unit];
  const problem = !cfg.name.trim()
    ? 'Give it a name.'
    : cfg.chatIds.length === 0
      ? 'Pick at least one conversation.'
      : cfg.messages.every((m) => !m.trim())
        ? 'Write at least one message.'
        : kind === 'times' && (times.times.length === 0 || times.days.length === 0)
          ? 'Pick at least one time and one day.'
          : kind === 'interval' && everyS < 15
            ? 'The interval must be at least 15 seconds.'
            : kind === 'interval' && cfg.jitterSeconds >= everyS
              ? 'The random delay must be shorter than the interval.'
              : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (problem) return;
    setBusy(true);
    setError(null);
    const body: AutoMessageConfig = { ...cfg, schedule, messages: cfg.messages.map((m) => m.trim()).filter(Boolean) };
    try {
      if (job) await api.autoMessageUpdate(job.id, body);
      else await api.autoMessageCreate(body);
      await onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleChat = (id: string) => patch({ chatIds: cfg.chatIds.includes(id) ? cfg.chatIds.filter((x) => x !== id) : [...cfg.chatIds, id].slice(0, 50) });
  const setText = (i: number, v: string) => patch({ messages: cfg.messages.map((m, k) => (k === i ? v : m)) });

  return (
    <Modal title={job ? `Edit · ${job.name}` : 'New auto message'} onClose={onClose} wide>
      <form className="form auto-form" onSubmit={submit}>
        <label>
          Name
          <input value={cfg.name} maxLength={60} onChange={(e) => patch({ name: e.target.value })} required />
        </label>

        <fieldset className="auto-fieldset">
          <legend>Send to ({cfg.chatIds.length} picked)</legend>
          <input type="search" placeholder="Search conversations" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div className="auto-picker">
            {shown.length === 0 ? <p className="muted small">No conversations.</p> : null}
            {shown.map((c) => (
              <label key={c.id} className="auto-pick">
                <input type="checkbox" checked={cfg.chatIds.includes(c.id)} onChange={() => toggleChat(c.id)} />
                <Avatar id={c.id} name={c.name} url={c.avatarUrl} kind={c.kind} size={28} />
                <span>
                  {c.name}
                  {c.username ? <span className="muted small"> @{c.username}</span> : null}
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="auto-fieldset">
          <legend>Message{cfg.messages.length > 1 ? 's (one is picked at random each time)' : ''}</legend>
          {cfg.messages.map((m, i) => (
            <div key={i} className="row gap auto-text-row">
              <textarea rows={2} maxLength={1000} value={m} onChange={(e) => setText(i, e.target.value)} placeholder="🔥" />
              {cfg.messages.length > 1 ? (
                <button type="button" className="icon-btn" aria-label="Remove this text" onClick={() => patch({ messages: cfg.messages.filter((_, k) => k !== i) })}>
                  <Icon name="close" size={18} />
                </button>
              ) : null}
            </div>
          ))}
          {cfg.messages.length < 10 ? (
            <button type="button" className="btn tiny ghost" onClick={() => patch({ messages: [...cfg.messages, ''] })}>
              <Icon name="plus" size={14} /> Add another text
            </button>
          ) : null}
        </fieldset>

        <fieldset className="auto-fieldset">
          <legend>When</legend>
          <div className="radio-group">
            <label className="radio">
              <input type="radio" name="kind" checked={kind === 'times'} onChange={() => patch({ schedule: times })} />
              <span>
                <strong>At set times of day.</strong> For example every evening at 20:00.
              </span>
            </label>
            <label className="radio">
              <input type="radio" name="kind" checked={kind === 'interval'} onChange={() => patch({ schedule: interval })} />
              <span>
                <strong>Every so often.</strong> Every N seconds, minutes, hours or days, starting from when you save.
              </span>
            </label>
          </div>
          {kind === 'times' ? (
            <>
              <div className="auto-times">
                {times.times.map((t, i) => (
                  <span key={i} className="auto-time">
                    <input
                      type="time"
                      value={t}
                      required
                      onChange={(e) => {
                        const next = { ...times, times: times.times.map((x, k) => (k === i ? e.target.value : x)) };
                        setTimes(next);
                        patch({ schedule: next });
                      }}
                    />
                    {times.times.length > 1 ? (
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label="Remove this time"
                        onClick={() => {
                          const next = { ...times, times: times.times.filter((_, k) => k !== i) };
                          setTimes(next);
                          patch({ schedule: next });
                        }}
                      >
                        <Icon name="close" size={16} />
                      </button>
                    ) : null}
                  </span>
                ))}
                {times.times.length < 24 ? (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    onClick={() => {
                      const next = { ...times, times: [...times.times, '12:00'] };
                      setTimes(next);
                      patch({ schedule: next });
                    }}
                  >
                    <Icon name="plus" size={14} /> Add a time
                  </button>
                ) : null}
              </div>
              <div className="auto-days" role="group" aria-label="Days">
                {DAYS.map((d, i) => (
                  <button
                    key={d}
                    type="button"
                    className={times.days.includes(i) ? 'chip active' : 'chip'}
                    aria-pressed={times.days.includes(i)}
                    onClick={() => {
                      const days = times.days.includes(i) ? times.days.filter((x) => x !== i) : [...times.days, i].sort();
                      const next = { ...times, days };
                      setTimes(next);
                      patch({ schedule: next });
                    }}
                  >
                    {d}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="row gap auto-every">
              <label>
                Every
                <input
                  type="number"
                  min={1}
                  max={2_592_000}
                  value={interval.every}
                  onChange={(e) => {
                    const next = { ...interval, every: Math.max(1, Math.floor(Number(e.target.value) || 1)) };
                    setInterval_(next);
                    patch({ schedule: next });
                  }}
                />
              </label>
              <label>
                Unit
                <select
                  value={interval.unit}
                  onChange={(e) => {
                    const next = { ...interval, unit: e.target.value as AutoMessageUnit };
                    setInterval_(next);
                    patch({ schedule: next });
                  }}
                >
                  {UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          <div className="row gap wrap auto-every">
            <label>
              Random delay (seconds, 0 = none)
              <input type="number" min={0} max={3600} value={cfg.jitterSeconds} onChange={(e) => patch({ jitterSeconds: Math.max(0, Math.min(3600, Math.floor(Number(e.target.value) || 0))) })} />
            </label>
            <label>
              Time zone
              <select value={cfg.timeZone} onChange={(e) => patch({ timeZone: e.target.value })}>
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {kind === 'interval' && everyS < 60 ? <p className="muted small">Very short intervals look like spam to TikTok and can get the account restricted.</p> : null}
        </fieldset>

        <label className="check">
          <input type="checkbox" checked={cfg.skipIfSentToday} onChange={(e) => patch({ skipIfSentToday: e.target.checked })} />
          <span>
            <strong>Streak mode:</strong> skip a conversation when I already sent it a message today
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={cfg.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
          <span>On</span>
        </label>

        <ErrorNote error={error ?? problem} />
        <div className="row gap">
          <button className="btn primary" disabled={busy || !!problem}>
            {busy ? <Spinner size={18} /> : 'Save'}
          </button>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
