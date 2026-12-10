/**
 * tiktok_logger HTTP API contract — shared by server (`server/`) and web UI (`web/`).
 * Type-only declaration file: never put runtime code here.
 * Timestamps are Unix epoch **milliseconds** unless stated otherwise.
 * See ARCHITECTURE.md §8 for the route table.
 */

/* ------------------------------------------------------------------ errors */

export interface ApiError {
  error: {
    /** Stable machine code, e.g. "unauthorized", "invalid_credentials", "rate_limited", "validation", "conflict", "not_found", "internal". */
    code: string;
    /** Human-readable, safe to show to the user. Never contains internals. */
    message: string;
    /** Seconds until retry is allowed (rate limit / lockout). */
    retryAfter?: number;
  };
}

/* ------------------------------------------------------------------- state */

export type TtState =
  | 'idle' //           no owner yet / client not started
  | 'starting' //       connecting to Chromium, loading TikTok
  | 'login' //          TikTok shows its login page: log in through the "TikTok" screen (VNC)
  | 'challenge' //      TikTok asks for a check (captcha, 2FA code, "verify it's you"): answer it on the TikTok screen
  | 'syncing' //        logged in, initial history import running
  | 'ready' //          logged in, inbox open and logging
  | 'error'; //         browser unreachable etc. (auto-retrying)

export interface TtStatus {
  state: TtState;
  /** Short safe description, e.g. "Chromium unreachable, retrying in 10s". */
  detail?: string;
  /** The logged-in account (only when logged in). */
  me?: { id: string; username: string | null; name: string | null };
  /** Initial sync / reconcile progress. */
  sync?: { phase: 'history' | 'reconcile'; chatsDone: number; chatsTotal: number } | null;
  /** Pending media downloads. */
  mediaQueue: number;
  /** When the last live update arrived from TikTok's message stream (null: none since start). */
  lastEventAt: number | null;
  since: number;
}

/** `GET /api/tt/diagnostics`: what the capture layer sees (counts and paths only, never content). */
export interface TtDiagnostics {
  state: TtState;
  detail?: string;
  watcher: { frames: number; bodies: number; lastFrameAt: number | null; sockets: number; recentPaths: string[] };
  chats: number;
  messages: number;
  meId: string | null;
}

/** `POST /api/tt/probe`: a structure outline of the messages page (tags, data-e2e, class stems; no text content). */
export interface PageProbe {
  url: string;
  title: string;
  nodes: { d: number; tag: string; cls: string[]; e2e: string | null; role: string | null; aria: string | null; h: number; w: number }[];
}

export interface AppState {
  hasOwner: boolean;
  authenticated: boolean;
  onboardingComplete: boolean;
  /** Present when authenticated: send as `X-CSRF-Token` on every non-GET request. */
  csrfToken?: string;
  username?: string;
  /** Whether TOTP two-factor authentication is enabled (authenticated only). */
  totpEnabled?: boolean;
  tt?: TtStatus;
  /** Authenticated only. The admin (the first account) manages the other users. */
  role?: UserRole;
}

export type UserRole = 'admin' | 'user';

/* -------------------------------------------------------------------- auth */

export interface SignupRequest { setupToken: string; username: string; password: string }
export interface SignupResponse { recoveryKey: string }

export interface LoginRequest { username: string; password: string; totp?: string }
/** On success: `{ ok: true }`. If TOTP is enabled and missing/invalid: `{ ok: false, needTotp: true }`. */
export interface LoginResponse {
  ok: boolean;
  needTotp?: boolean;
  /** The password was the temporary one an admin issued: the user must choose their own (POST /api/auth/claim). */
  mustChangePassword?: boolean;
  /** With `mustChangePassword`: this is a reset of an existing account, so the claim needs the account's recovery key. */
  needRecoveryKey?: boolean;
}

export interface ClaimRequest { username: string; password: string; newPassword: string; recoveryKey?: string }
/** Both outcomes (new account, password reset) hand out a fresh recovery key. */
export interface ClaimResponse { recoveryKey: string }

export interface RecoverRequest { username: string; recoveryKey: string; newPassword: string }
export interface RecoverResponse { recoveryKey: string }

export interface ChangePasswordRequest { currentPassword: string; newPassword: string }

export interface SessionInfo {
  id: string; // opaque, safe to expose (hash prefix), used for DELETE
  current: boolean;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  ip: string | null;
  userAgent: string | null;
}

export interface TotpSetupResponse { secret: string; otpauthUrl: string }
export interface TotpEnableRequest { code: string; password: string }
export interface TotpDisableRequest { password: string; code: string }
export interface RotateRecoveryKeyRequest { password: string; totp?: string }
export interface RotateRecoveryKeyResponse { recoveryKey: string }

export interface VncCredentials { password: string }

/* -------------------------------------------------------------- chats etc. */

export type ChatKind = 'user' | 'group';

export interface ChatSummary {
  id: string;
  kind: ChatKind;
  name: string; // decrypted display name (falls back to the username / id)
  /** The other person's TikTok username in one-to-one chats. */
  username: string | null;
  avatarUrl: string | null; // "/api/media/<id>" or null
  lastTs: number | null;
  lastMessage: MessagePreview | null;
  /** Message requests and other non-primary folders. */
  folder: string | null;
  pinned: boolean;
  muted: boolean;
  /** Chat was deleted on TikTok (or left) but is kept in the log. */
  removed: boolean;
  messageCount: number;
  deletedCount: number;
}

export interface MessagePreview {
  id: string;
  type: MessageType;
  fromMe: boolean;
  senderName: string | null;
  text: string | null; // body or caption, truncated to ~120 chars
  deleted: boolean;
  ts: number;
}

/**
 * text · image · video · voice (voice message / audio) · sticker (TikTok's stickers and emoji) ·
 * share (a shared TikTok video/profile/live, or a link card; may carry a preview image) ·
 * system (TikTok's own lines: "message deleted", group changes, …) ·
 * unknown (a content type tiktok_logger does not know yet; the raw type name is kept in `meta`)
 */
export type MessageType = 'text' | 'image' | 'video' | 'voice' | 'sticker' | 'share' | 'system' | 'unknown';

/**
 * none: no media · pending: queued/downloading · downloaded: available at `url` · failed: download failed (retryable)
 * too_large: above the size cap (retryable after raising it) · skipped: history media not downloaded (setting)
 * view_once: view-once media, never logged · unavailable: TikTok no longer has it (expired/deleted before download)
 */
export type MediaStatus = 'none' | 'pending' | 'downloaded' | 'failed' | 'too_large' | 'skipped' | 'view_once' | 'unavailable';

export interface MediaInfo {
  status: MediaStatus;
  url: string | null; // "/api/media/<id>" when downloaded
  mime: string | null;
  filename: string | null;
  size: number | null; // bytes
  width: number | null;
  height: number | null;
  durationSec: number | null;
}

export interface QuotedSnapshot {
  id: string | null;
  senderName: string | null;
  fromMe: boolean;
  type: MessageType;
  text: string | null;
}

export interface Reaction {
  senderId: string;
  senderName: string | null;
  emoji: string;
  ts: number;
  /** The owner's own reaction. */
  fromMe?: boolean;
}

/** A shared TikTok video/profile/live/link, or a link preview TikTok rendered in the chat. */
export interface ShareInfo {
  /** e.g. "Video", "Profile", "Live", "Link" (TikTok's own header text when there is one). */
  kind: string | null;
  title: string | null;
  subtitle: string | null;
  /** Caption of the shared video (when TikTok sends it). */
  caption: string | null;
  /** Where it points (a tiktok.com video/profile/live page or an external link). */
  url: string | null;
  /** Small text above a reply ("Replied to a comment", "Shared with you"). */
  eyebrow: string | null;
  /**
   * TikTok's post id when the share is a video or photo post (from the IM card, or from the URL). The UI uses it to
   * show the post as a playable card (`GET /api/items/<id>`) instead of a bare link.
   */
  itemId?: string | null;
}

/**
 * `GET /api/items/:id`: one TikTok post, resolved through the logged-in tab (the chat's shared videos and links).
 * `videoUrl`/`coverUrl` are this app's own routes (ranged, cached, proxied through the page) — the signed TikTok CDN
 * link never reaches the browser.
 */
export interface TtItem {
  id: string;
  /** Canonical https://www.tiktok.com/@user/video/<id>. */
  url: string;
  desc: string | null;
  author: { id: string | null; username: string | null; name: string | null; avatarUrl: string | null };
  stats: { likes: number | null; comments: number | null; shares: number | null; plays: number | null };
  durationSec: number | null;
  width: number | null;
  height: number | null;
  /** Playable video (null for a photo post, or when TikTok gave no play address). */
  videoUrl: string | null;
  coverUrl: string | null;
  /** True when the bytes are already cached (the card can show the cover without a download). */
  ready: boolean;
}

export interface MusicInfo { title: string | null; artist: string | null }

export interface Message {
  id: string;
  chatId: string;
  senderId: string | null;
  senderName: string | null;
  /** The sender's TikTok username, when known. */
  senderUsername: string | null;
  fromMe: boolean;
  ts: number;
  type: MessageType;
  /** Body text / caption / rendered system text. null for pure media. */
  text: string | null;
  media: MediaInfo | null;
  quoted: QuotedSnapshot | null;
  share: ShareInfo | null;
  music: MusicInfo | null;
  mentions: { id: string; name: string | null }[];
  forwarded: boolean;
  /** Part of a message with several photos/videos: 0-based position and count. */
  album: { index: number; count: number } | null;
  /** Disappearing message: when TikTok removes it (null when it doesn't). */
  expiresAt: number | null;
  /** 1 sent · 3 seen by the other side (own messages only). */
  ack: number | null;
  reactions: Reaction[];
  edited: boolean;
  editedAt: number | null;
  editCount: number;
  /** Unsent by the sender (or removed by TikTok) — content above is the logged copy. */
  deletedAt: number | null;
  /** "sender" (unsent live) · "missing" (gone from TikTok, noticed later by a re-check). */
  deletedBy: string | null;
  /** live: the message stream; history: a re-read of the conversation; dom: read off the page; sent: our own send. */
  source: 'live' | 'history' | 'dom' | 'sent';
  capturedAt: number;
}

export interface MessagePage {
  messages: Message[]; // ascending by ts within the page
  /** Pass as `before` to load older messages; null when no older messages exist. */
  nextBefore: string | null;
  /** For `around` pages: cursor for newer messages; null when at the newest message. */
  nextAfter?: string | null;
}

export interface MessageEdit { body: string | null; capturedAt: number }

export interface DeletedFeedItem { chat: { id: string; name: string; kind: ChatKind }; message: Message }
export interface DeletedFeedPage { items: DeletedFeedItem[]; nextBefore: string | null }

/**
 * `GET /api/media-feed?after=&limit=`: messages whose media finished downloading after `after`, oldest first.
 * Without `after` (or with a cursor from before a data wipe) there are no items, only the current cursor.
 * Pass `cursor` as the next `after`; `more` means another page is ready right away.
 */
export interface MediaFeedItem { chat: { id: string; name: string; kind: ChatKind }; message: Message }
export interface MediaFeedPage { items: MediaFeedItem[]; cursor: string; more: boolean }

export interface SearchHit { chat: { id: string; name: string; kind: ChatKind }; message: Message }
export interface SearchResponse { hits: SearchHit[]; truncated: boolean }

/* ----------------------------------------------------------------- sending */

/** `POST /api/chats/:chatId/send`. The sent message arrives like any other (SSE `message`). */
export interface SendTextRequest { text: string; quotedId?: string | null }
/** The id of the sent message when TikTok reported it (null otherwise; it still appears through SSE). */
export interface SendResult { id: string | null }

/**
 * `POST /api/uploads` with the raw file as the body (`Content-Type: application/octet-stream`) and the file name in
 * `X-Filename` (percent-encoded). Kept in memory for 10 minutes until it is sent with `POST /api/chats/:chatId/send-media`.
 */
export interface UploadResponse { uploadId: string; size: number }
/** auto: photo/video/audio by type · voice: voice message */
export type SendMediaKind = 'auto' | 'voice';
export interface SendMediaRequest { uploadId: string; kind: SendMediaKind; quotedId?: string | null }

/** `POST /api/messages/:messageId/react`: an empty `emoji` removes the owner's reaction. */
export interface ReactRequest { emoji: string }
/** `POST /api/messages/:messageId/edit` (own text messages, within TikTok's time limit). */
export interface EditRequest { text: string }

/* ------------------------------------------------------------------ events */

export type ServerEvent =
  | { type: 'tt_state'; status: TtStatus }
  | { type: 'message'; chatId: string; messageId: string }
  | { type: 'message_update'; chatId: string; messageId: string; reason: 'deleted' | 'edited' | 'reaction' | 'ack' | 'media' }
  | { type: 'chat_update'; chatId: string }
  | { type: 'sync_progress'; sync: TtStatus['sync'] }
  | { type: 'session_revoked' };

/* ---------------------------------------------------------------- settings */

export interface Settings {
  downloadHistoryMedia: boolean;
  mediaMaxMb: number; // 1..2000
  historyPerChat: number; // 0..2000
  /** Mark a chat as seen on TikTok ("Seen" for the sender) when it is opened here. Default false. */
  readReceipts: boolean;
  /** Reload the TikTok tab in the background every `sessionRefreshHours` (± up to 10 minutes, random). */
  sessionRefresh: boolean;
  sessionRefreshHours: number; // 1..24
  /**
   * After the initial import, re-read the newest conversations this often (minutes) to notice unsent messages.
   * Opening a conversation in the browser marks it seen on TikTok; that is what the import has to do (see README).
   */
  reconcileMinutes: number;
  /** Log the stories of the accounts the owner follows (off by default), like insta_logger. */
  storyLogging: boolean;
  /** How often the stories bar is read, in minutes (± up to a quarter of it, random). */
  storyIntervalMinutes: number; // 15..240
  /** Stories older than this are deleted with their media. */
  storyRetentionDays: number; // 1..365
  /** TikTok user ids whose stories are logged; empty = every author seen in the stories bar. */
  storySelected: string[]; // 5..240
}

export interface AuditEntry { id: number; ts: number; event: string; ip: string | null; detail: string | null }

export interface WipeRequest { password: string; totp?: string }

/* -------------------------------------------------------------------- feed */
// TikTok's For You feed, browsed through the server's browser (nothing is stored).
// `video.src` / `poster` / `author.avatar` are app URLs (/api/feed/media/<ref>), never TikTok's.

export interface FeedAuthor {
  username: string | null;
  name: string | null;
  avatar: string | null;
  /** Whether the owner follows the author (null when TikTok did not say). Since v1.15. */
  following?: boolean | null;
}

export interface FeedStats {
  likes: number | null;
  comments: number | null;
  shares: number | null;
  plays: number | null;
}

export interface FeedVideo {
  /** App URL streaming the video through the browser, or null when TikTok rendered no source. */
  src: string | null;
  poster: string | null;
  muted: boolean;
  playing: boolean;
  /** WebVTT caption tracks (app URLs), TikTok's own auto-captions. Since v1.15. */
  captions?: FeedCaption[];
  /** App URL that downloads the video as a file (`Content-Disposition: attachment`). Since v1.15. */
  download?: string | null;
}

export interface FeedCaption {
  /** BCP-47-ish language code TikTok gives (e.g. `eng-US`, `tur-TR`). */
  lang: string;
  src: string;
}

export interface FeedItem {
  /** TikTok item id (numeric), or a synthetic id when the page did not show one. */
  id: string;
  /** Canonical https://www.tiktok.com/@user/video/<id> — what a chat message links to. */
  url: string;
  author: FeedAuthor;
  caption: string | null;
  music: string | null;
  stats: FeedStats;
  /** The owner's like on this video, as TikTok shows it. */
  liked: boolean;
  video: FeedVideo | null;
  /** The owner's repost of this video (null when not known yet: TikTok's lists do not say). Since v1.15. */
  reposted?: boolean | null;
  /** False when the author turned reposts off. Since v1.15. */
  canRepost?: boolean;
}

export interface FeedComment {
  id: string;
  author: { username: string | null; name: string | null };
  text: string;
  likes: number | null;
  replies: FeedComment[];
  /** The owner's like on this comment. Since v1.15. */
  liked?: boolean;
  /** How many replies the comment has in total (`replies` holds at most the first few). Since v1.15. */
  replyCount?: number | null;
}

export interface FeedStepRequest { dir: 'next' | 'prev' }
export interface FeedLikeRequest { like: boolean }
export interface FeedCommentRequest { text: string }
export interface FeedCommentPage { comments: FeedComment[] }
/** `GET /api/feed/:id/comments/:cid/replies?cursor=` and `POST /api/feed/:id/comments/:cid/reply`. */
export interface FeedReplyPage { comments: FeedComment[]; cursor: string | null; more: boolean }
/** `POST /api/feed/:id/comments/:cid/reply`; [toReply] = the reply being answered inside the thread. */
export interface FeedReplyRequest { text: string; toReply?: string }
/** `POST /api/feed/:id/comments/:cid/like` → `{ liked }`. */
export interface FeedCommentLikeRequest { like: boolean }
/** `POST /api/feed/:id/repost` → `{ reposted }`. */
export interface FeedRepostRequest { repost: boolean }

/* ---------------------------------------------------------------- profiles */
// TikTok accounts, read through the web API (nothing is stored). `avatar` is an app URL like the feed's media.
// Any video in a profile's lists can be played, liked, reposted, commented, shared and downloaded with the
// /api/feed/:id/* routes once the list was loaded.

export type ProfileTab = 'videos' | 'reposts' | 'liked' | 'favorites';

export interface TtProfile {
  id: string;
  username: string;
  name: string | null;
  avatar: string | null;
  bio: string | null;
  link: string | null;
  verified: boolean;
  private: boolean;
  /** The owner's own account. */
  me: boolean;
  /** The owner follows this account (null for the owner's own profile). */
  following: boolean | null;
  /** Both follow each other (TikTok's "Friends"). */
  friends: boolean;
  stats: { followers: number | null; following: number | null; likes: number | null; videos: number | null };
  /** The lists that can be opened: the owner sees all four, others only what TikTok shows publicly. */
  tabs: ProfileTab[];
  /** https://www.tiktok.com/@username */
  url: string;
}

/** `GET /api/profiles/:username/videos?tab=&cursor=`. */
export interface ProfileVideoPage { items: FeedItem[]; cursor: string | null; more: boolean }
/** `POST /api/profiles/:username/follow` → `{ following }`. */
export interface FollowRequest { follow: boolean }

/* --------------------------------------------------------- user management */
// Served by the gateway under /api/admin/* (admin only). Nothing here exposes a user's data: the admin sees names,
// the port each user signs in on and whether their TikTok is linked, never chats, messages or contacts.

export type UserStatus =
  /** Created by the admin; waiting for the first sign-in with the temporary password. */
  | 'pending'
  /** The admin reset the password; the user must sign in with the new temporary password and their recovery key. */
  | 'reset'
  | 'active'
  | 'unknown';

export interface AdminUser {
  id: number;
  username: string;
  role: UserRole;
  disabled: boolean;
  /** Port the user signs in on; null = the default port. */
  port: number | null;
  createdAt: number;
  lastLoginAt: number | null;
  status: UserStatus;
  /** State of the user's TikTok link; null when the user's worker could not be asked. */
  tt: TtState | null;
  /** The admin's TikTok session schedule for this user; null when the worker could not be asked. */
  ttSchedule: TtScheduleView | null;
}

/**
 * When the user's TikTok session (the browser tab and the logging) is running.
 * 'on' = always, 'off' = never (browser stopped), 'scheduled' = alternates: off for offMinutes, then on for onMinutes.
 * With randomize each phase lasts its length ± a random amount up to the jitter (uniform, at least 1 minute).
 */
export type TtScheduleMode = 'on' | 'off' | 'scheduled';
export interface TtScheduleConfig {
  mode: TtScheduleMode;
  /** Scheduled mode: how long the session stays off / on, in minutes (1–10080). */
  offMinutes: number;
  onMinutes: number;
  randomize: boolean;
  /** ± minutes added to the off / on length when randomize is on (0–offMinutes-1 / 0–onMinutes-1). */
  offJitterMinutes: number;
  onJitterMinutes: number;
}
export interface TtScheduleView extends TtScheduleConfig {
  /** Whether the session is running or switched off right now. */
  phase: 'on' | 'off';
  /** When the current phase ends (ms since epoch); null unless mode is 'scheduled'. */
  phaseUntil: number | null;
}

export interface AdminPort {
  port: number;
  /** The browser origin on this port (for the Origin check); null = derived from the Host header. */
  origin: string | null;
  usernames: string[];
}

export interface AdminOverview {
  currentUserId: number;
  users: AdminUser[];
  /** The default port (the admin's). */
  defaultPort: number;
  /** Origin configured for the default port (PUBLIC_ORIGIN), if any. */
  defaultOrigin: string | null;
  /** Extra ports that are open for users. */
  ports: AdminPort[];
  /** Extra ports the admin may open (what the reverse proxy publishes: EXTRA_PORTS). */
  availablePorts: number[];
  maxUsers: number;
}

export interface CreateUserRequest {
  username: string;
  /** Temporary password; generated when omitted. */
  password?: string;
  port: number | null;
}
export interface CreateUserResponse { user: AdminUser; temporaryPassword: string }

export interface UpdateUserRequest { port?: number | null; disabled?: boolean }
export type SetTtScheduleRequest = TtScheduleConfig;

/** 'recovery': keep the data, the user needs their recovery key. 'wipe': delete everything of the account and start over. */
export type ResetMode = 'recovery' | 'wipe';
export interface ResetUserRequest {
  mode: ResetMode;
  /** Temporary password; generated when omitted. */
  password?: string;
  /** The admin's own password (and 2FA code) — destructive actions ask for it again. */
  adminPassword: string;
  totp?: string;
}
export interface ResetUserResponse { temporaryPassword: string; mode: ResetMode | 'new' }

export interface DeleteUserRequest { adminPassword: string; totp?: string }

export interface PutPortRequest { origin: string | null }

export interface AdminAuditEntry {
  id: number;
  ts: number;
  event: string;
  actor: string | null;
  target: string | null;
  ip: string | null;
  detail: string | null;
}

/* ------------------------------------------------------------------ stories */

export interface StoryStatus {
  logging: boolean;
  lastCheckAt: number | null;
  nextCheckAt: number | null;
  lastResult: string | null;
  /** Authors known from the stories bar, and stories stored (with how many still need their media). */
  authors: number;
  items: number;
  pending: number;
  downloaded: number;
}

export type StoryType = 'image' | 'video';
export type StoryMediaStatus = 'pending' | 'downloaded' | 'failed' | 'too_large';

/** One author with logged stories. */
export interface StoryAuthor {
  id: string;
  username: string | null;
  name: string | null;
  avatarUrl: string | null;
  count: number;
  latest: number | null;
}

/** Every account seen in the stories bar, for choosing whose stories are logged. */
export interface StoryAccount {
  id: string;
  username: string | null;
  name: string | null;
  avatarUrl: string | null;
  count: number;
  selected: boolean;
}

/** A single logged story. [url] is the app's own media route once its media was downloaded. */
export interface StoryItem {
  id: string;
  userId: string;
  username: string | null;
  name: string | null;
  type: StoryType;
  takenAt: number;
  expiresAt: number | null;
  status: StoryMediaStatus;
  url: string | null;
  /** The logged media id behind [url] (the number in `/api/media/<id>`), for a ZIP download. */
  mediaId: number | null;
  mime: string | null;
  /** The item's own numbers, when TikTok reported them. */
  likes: number | null;
  plays: number | null;
}

export interface StoryPage {
  items: StoryItem[];
  /** Cursor for the next page (a story time in ms), or null at the end. */
  nextBefore: number | null;
}

/* ------------------------------------------------------------------ Auto messages / streak keeper (v1.17) */

/** Units of an interval schedule. */
export type AutoMessageUnit = 'seconds' | 'minutes' | 'hours' | 'days';

/**
 * When an auto message goes out.
 *  - 'times':    every selected weekday at each "HH:MM" (24 h clock) in the job's time zone.
 *  - 'interval': every `every` `unit`s (at least 15 seconds, at most 30 days), counted from when the job is saved.
 */
export type AutoMessageSchedule =
  | { kind: 'times'; times: string[]; days: number[] }
  | { kind: 'interval'; every: number; unit: AutoMessageUnit };

export interface AutoMessageConfig {
  /** A label for the owner (1–60 characters). */
  name: string;
  enabled: boolean;
  /** Conversations it sends to (1–50 chat ids from GET /api/chats). */
  chatIds: string[];
  /** 1–10 texts (≤1000 characters each); every send picks one at random. */
  messages: string[];
  schedule: AutoMessageSchedule;
  /** IANA time zone for 'times' and for "today" (e.g. "Europe/Istanbul"; the browser's own by default). */
  timeZone: string;
  /** Each run is delayed by a random 0–jitterSeconds (0–3600; shorter than an interval), so it looks less robotic. */
  jitterSeconds: number;
  /** Streak mode: skip a conversation when the owner already sent it a message today (in timeZone). */
  skipIfSentToday: boolean;
}

export type AutoMessageStatus = 'sent' | 'partial' | 'skipped' | 'failed' | 'waiting';

export interface AutoMessage extends AutoMessageConfig {
  id: string;
  /** When it sends next (ms since epoch, includes the random delay); null while disabled. */
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: AutoMessageStatus | null;
  /** A short, content-free explanation of the last result (e.g. "2 sent, 1 skipped (already sent today)"). */
  lastDetail: string | null;
  createdAt: number;
  updatedAt: number;
}

/** One send attempt to one conversation (no message text). */
export interface AutoMessageRun {
  jobId: string;
  at: number;
  chatId: string;
  status: 'sent' | 'skipped' | 'failed';
  detail: string | null;
}

export interface AutoMessageList {
  jobs: AutoMessage[];
  /** The newest 100 attempts, newest first. */
  runs: AutoMessageRun[];
  /** The admin's session schedule: 'off' means auto messages cannot go out; 'scheduled' wakes the session for a send. */
  sessionMode: TtScheduleMode;
  /** Sends per hour all enabled jobs can make at most, and the limit (protects the TikTok account). */
  sendsPerHour: number;
  maxSendsPerHour: number;
}
