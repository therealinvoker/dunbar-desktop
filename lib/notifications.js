'use strict';

// Desktop daily-nudge notifications: read the SAME person data the app view reads (the main-process
// sql.js appdb), compute the SAME content/count the mobile app does (see lib/nudge.js), and fire an
// Electron native Notification once a day at the user's configured local hour. Clicking it focuses
// the window and deep-links the embedded app view to Today (optionally focused on a person).
//
// This mirrors dunbar-app/src/lib/notifications.ts (`resolveNudgeContent`, `scheduleDailyNudge`,
// `syncDailyNudgeFromSettings`) and repository.ts (`getDailyNudgeNotificationData`). The phone uses
// an OS-scheduled repeating DAILY trigger; the desktop can't schedule while closed, so we run an
// in-process scheduler that fires at the hour when the app is open and CATCHES UP once per day if the
// app was launched/woke after the hour (guarded by a persisted per-day marker so it never repeats).

const nudge = require('./nudge');

// Settings keys — the mobile-synced daily-nudge settings we respect verbatim.
const SETTING_HOUR = 'daily_reachout_hour'; // local hour (0-23); mobile default 9
const SETTING_PAUSED = 'paused'; // '1' ⇒ nudges paused (global gate, mirrors mobile)
const SETTING_LAST_VARIANT = 'last_nudge_variant'; // single-person title no-repeat rotation
// Desktop-only guard so the once-per-day catch-up can't repeat across relaunches within a calendar
// day. Persisted (not just in-memory) because each cold launch would otherwise re-fire a missed day.
const SETTING_LAST_FIRED_DAY = 'desktop_last_nudge_fired_day';

const DEFAULT_HOUR = 9;

/**
 * Wrap the main-process appdb (lib/appdb.js `handle`) in the small read/write surface the nudge
 * logic needs. Kept tiny + injectable so tests can pass a fake.
 */
function makeDbApi(appdb) {
  const all = (sql, params) => appdb.handle({ op: 'all', sql, params: params || [] }).rows;
  return {
    /** Non-hidden people with just the columns the rhythm selectors need (mirrors `queryPeople`). */
    getPeople() {
      return all(
        'SELECT id, name, circle, cadence, last_contact_at, contact_anchor_real, ' +
          'anchor_phase_zero, score FROM people WHERE hidden = 0',
      );
    },
    /**
     * The LIVE circle registry rows (for per-circle cadence + closest→distant order).
     * Tombstoned rows are excluded — they keep a stale `position` that collides with a
     * live circle's once the delete re-sequenced the survivors, which would scramble
     * the ordering the nudge selectors rank by.
     */
    getCircles() {
      return all('SELECT key, cadence_days, position, is_terminal FROM circles WHERE deleted_at IS NULL');
    },
    getSetting(key) {
      const rows = all('SELECT value FROM settings WHERE key = ?', [key]);
      return rows.length > 0 ? rows[0].value : undefined;
    },
    setSetting(key, value) {
      appdb.handle({
        op: 'exec',
        sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        params: [key, String(value)],
      });
    },
  };
}

/**
 * Ordered circle keys, closest → most distant (intake "New" pinned first, terminal "Network" last),
 * mirroring `orderedKeys`/`sortCircles` in dunbar-app. Falls back to the built-in five when the
 * circles table is empty (a fresh, unsynced desktop DB).
 */
function orderedCircleKeys(circles) {
  if (!circles || circles.length === 0) return nudge.BUILTIN_CIRCLE_ORDER.slice();
  return [...circles]
    .sort((a, b) => {
      const ra = a.key === nudge.INTAKE_CIRCLE_KEY ? -1 : a.is_terminal ? 1 : 0;
      const rb = b.key === nudge.INTAKE_CIRCLE_KEY ? -1 : b.is_terminal ? 1 : 0;
      if (ra !== rb) return ra - rb;
      if (a.position !== b.position) return a.position - b.position;
      return String(a.key).localeCompare(String(b.key));
    })
    .map((c) => c.key);
}

/** Per-circle cadence-days map from the circles table (empty ⇒ built-in defaults applied per row). */
function cadenceDaysFromCircles(circles) {
  const map = {};
  for (const c of circles || []) map[c.key] = c.cadence_days;
  return map;
}

/**
 * Turn the stored person rows into the rhythm-input shape the selectors expect, computing the live
 * fields exactly like mobile's `rowToPerson`: `lastContactDays` from now, `intervalDays` from the
 * circle's cadence, and a deterministic `phase` for placeholder (non-real) anchors.
 */
function toRhythmPeople(rows, cadenceDays, now) {
  return rows.map((row) => {
    const intervalDays = cadenceDays[row.circle];
    return {
      id: row.id,
      name: row.name,
      circle: row.circle,
      cadence: row.cadence,
      lastContactDays: nudge.daysSince(row.last_contact_at, now),
      intervalDays,
      phase: row.anchor_phase_zero ? 0 : nudge.hashUnit(row.id),
      hasRealContact: !!row.contact_anchor_real,
      score: row.score,
    };
  });
}

/**
 * The daily-notification target set, computed from the SAME `selectDailyNudgeTargets` that feeds
 * Today's rhythm section — a faithful port of repository.ts `getDailyNudgeNotificationData`.
 * @returns {{ dueNames: string[], fallbackPerson: { id: string, name: string } | null }}
 */
function getDailyNudgeNotificationData(dbApi, now = Date.now()) {
  const circles = dbApi.getCircles();
  const people = toRhythmPeople(dbApi.getPeople(), cadenceDaysFromCircles(circles), now);
  const circleOrder = orderedCircleKeys(circles);
  const { due, fallback } = nudge.selectDailyNudgeTargets(people, { circleOrder, now: new Date(now) });
  return {
    dueNames: due.map((p) => p.name),
    fallbackPerson: fallback ? { id: fallback.id, name: fallback.name } : null,
  };
}

/**
 * Build the daily nudge's title/body/deep-link from the DB, rotating the single-person variant with
 * no immediate repeat (persisted in settings). Faithful port of `resolveNudgeContent`; falls back to
 * the generic title on any read error.
 * @returns {{ title: string, body: string, data?: { focusPerson: string } }}
 */
function resolveNudgeContent(dbApi, now = Date.now()) {
  try {
    const data = getDailyNudgeNotificationData(dbApi, now);
    const lastRaw = dbApi.getSetting(SETTING_LAST_VARIANT);
    const parsed = lastRaw !== undefined ? Number(lastRaw) : NaN;
    const lastVariantIndex = Number.isFinite(parsed) ? parsed : undefined;
    const content = nudge.buildNudgeContent(data, lastVariantIndex);
    if (content.variantIndexToPersist !== null) {
      dbApi.setSetting(SETTING_LAST_VARIANT, content.variantIndexToPersist);
    }
    const out = { title: content.title, body: content.body };
    if (content.data) out.data = content.data;
    return out;
  } catch {
    return { title: nudge.NUDGE_FALLBACK_TITLE, body: nudge.NUDGE_BODY };
  }
}

/** The user's configured local reach-out hour (0-23), defaulting to 9 like mobile's seed. */
function getReachoutHour(dbApi) {
  const raw = dbApi.getSetting(SETTING_HOUR);
  const n = raw !== undefined ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_HOUR;
  return Math.max(0, Math.min(23, Math.floor(n)));
}

/** Whether nudges are globally paused (mirrors mobile's `paused` gate). */
function isPaused(dbApi) {
  return dbApi.getSetting(SETTING_PAUSED) === '1';
}

/** Today's scheduled fire moment (local `hour`:00:00.000). */
function scheduledForDay(hour, now) {
  const d = new Date(now);
  d.setHours(hour, 0, 0, 0);
  return d;
}

/**
 * The next fire moment at local `hour`:00 strictly after `now` — used when today's slot has already
 * passed (and been handled). Mirrors the phone's repeating DAILY trigger cadence.
 */
function computeNextFireTime(hour, now = new Date()) {
  const base = now instanceof Date ? now : new Date(now);
  const next = scheduledForDay(hour, base);
  if (next.getTime() <= base.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

/**
 * Create the in-process daily-nudge scheduler. Injectable clock/timers keep it unit-testable.
 *
 * @param {object} opts
 * @param {object} opts.dbApi           the makeDbApi() surface
 * @param {(content: {title:string, body:string, data?:object}) => void} opts.showNotification
 * @param {() => number} [opts.now]     current epoch ms (default Date.now)
 * @param {(fn:Function, ms:number) => any} [opts.setTimeoutFn]
 * @param {(handle:any) => void} [opts.clearTimeoutFn]
 */
function createScheduler(opts) {
  const dbApi = opts.dbApi;
  const showNotification = opts.showNotification;
  const nowMs = opts.now || (() => Date.now());
  const setTimer = opts.setTimeoutFn || setTimeout;
  const clearTimer = opts.clearTimeoutFn || clearTimeout;

  let handle = null;
  let nextFireAt = null;

  const firedDayKey = () => dbApi.getSetting(SETTING_LAST_FIRED_DAY);
  const markFired = (key) => dbApi.setSetting(SETTING_LAST_FIRED_DAY, key);

  /** Fire the nudge for `dayKey`: mark the day handled first (so it never repeats), then notify. */
  function fire(dayKey) {
    markFired(dayKey);
    // Even when paused we've marked the day handled, so unpausing later that day won't retro-fire —
    // matching the phone, where unpausing reschedules to the NEXT occurrence, not the missed one.
    if (isPaused(dbApi)) return;
    try {
      showNotification(resolveNudgeContent(dbApi, nowMs()));
    } catch {
      // A notification failure must never crash the scheduler; the next day still schedules below.
    }
  }

  function scheduleNext() {
    if (handle !== null) clearTimer(handle);
    const now = new Date(nowMs());
    const hour = getReachoutHour(dbApi);
    const todaySlot = scheduledForDay(hour, now);
    const todayKey = todaySlot.toDateString();

    // Catch-up: launched/woke after today's slot and haven't nudged today yet → fire now, then set
    // up tomorrow. Guarded by the persisted marker so repeated launches within a day fire once.
    if (now.getTime() >= todaySlot.getTime() && firedDayKey() !== todayKey) {
      fire(todayKey);
      scheduleNext();
      return;
    }

    const fireAt = now.getTime() < todaySlot.getTime() ? todaySlot : computeNextFireTime(hour, now);
    nextFireAt = fireAt.getTime();
    const dayKey = fireAt.toDateString();
    const delay = Math.max(0, fireAt.getTime() - now.getTime());
    handle = setTimer(() => {
      handle = null;
      fire(dayKey);
      scheduleNext();
    }, delay);
  }

  return {
    /** Begin scheduling (fires a missed-today catch-up if applicable). */
    start() {
      scheduleNext();
    },
    /** Recompute the next fire time — call on wake/resume or after a settings/data change. */
    reschedule() {
      scheduleNext();
    },
    /** Cancel the pending timer. */
    stop() {
      if (handle !== null) clearTimer(handle);
      handle = null;
    },
    /** The next scheduled fire epoch-ms (null before start). Exposed for diagnostics/tests. */
    getNextFireAt() {
      return nextFireAt;
    },
  };
}

/**
 * Wire the daily-nudge scheduler to Electron: build the DB surface from the main-process appdb, show
 * a native Notification at fire time, and on click focus/raise the window and deep-link the embedded
 * app view to Today (optionally focused on a person). `electron` is required lazily so this module
 * stays require-able under plain `node --test`.
 *
 * @param {object} opts
 * @param {object} opts.appdb            the lib/appdb module (has `handle`)
 * @param {() => import('electron').BrowserWindow | null} opts.getMainWindow
 * @param {(route: string) => void} opts.navigate  send an in-app route to the embedded app view
 * @returns {{ scheduler: object, dispose: () => void }}
 */
function initDesktopNudges(opts) {
  const { Notification, powerMonitor } = require('electron');
  const dbApi = makeDbApi(opts.appdb);

  function showNotification(content) {
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    const n = new Notification({ title: content.title, body: content.body, silent: false });
    n.on('click', () => {
      const win = opts.getMainWindow ? opts.getMainWindow() : null;
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      try {
        opts.navigate(nudge.routeForNudge(content.data));
      } catch {
        // Navigation is best-effort; the window is already focused above.
      }
    });
    n.show();
  }

  const scheduler = createScheduler({ dbApi, showNotification });

  // NOTE: the app is named "Dunbar" centrally + early in main.js (app.setName before whenReady), so
  // notification banners already read "Dunbar". No per-module setName needed here. (First fire prompts
  // for notification permission on macOS.)

  const onResume = () => scheduler.reschedule();
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerMonitor.on('resume', onResume);
  }

  scheduler.start();

  return {
    scheduler,
    dispose() {
      scheduler.stop();
      if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
        powerMonitor.removeListener('resume', onResume);
      }
    },
  };
}

module.exports = {
  makeDbApi,
  orderedCircleKeys,
  cadenceDaysFromCircles,
  toRhythmPeople,
  getDailyNudgeNotificationData,
  resolveNudgeContent,
  getReachoutHour,
  isPaused,
  computeNextFireTime,
  scheduledForDay,
  createScheduler,
  initDesktopNudges,
  // setting keys (exported for tests + main wiring)
  SETTING_HOUR,
  SETTING_PAUSED,
  SETTING_LAST_VARIANT,
  SETTING_LAST_FIRED_DAY,
  DEFAULT_HOUR,
};
