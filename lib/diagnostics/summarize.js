'use strict';

// PURE reducer + formatter for a recorded diagnostics session. `scripts/diagnose.mjs` does the file
// I/O and hands the parsed JSON-lines records here; everything below is deterministic and testable.
//
// The output is written for someone skimming for TEN SECONDS during an active incident, so it leads
// with the answer to "which process was hot, and what was firing too often" and puts any captured
// `.cpuprofile` paths where they can be copied straight into Chrome DevTools.

const { sqlOp } = require('./redact');

/** Round to one decimal without dragging in float noise. */
function round1(n) {
  return Math.round(n * 10) / 10;
}

/** Merge windowed counter records (`t:'ipc'|'db'|'write'`) into per-key totals + peak observed rate. */
function foldCounterRecords(records, type) {
  /** @type {Map<string, { key: string, count: number, totalMs: number, peakRatePerSec: number, windows: number }>} */
  const byKey = new Map();
  for (const rec of records) {
    if (!rec || rec.t !== type || !Array.isArray(rec.rows)) continue;
    for (const row of rec.rows) {
      if (!row || typeof row.key !== 'string') continue;
      const existing = byKey.get(row.key) || {
        key: row.key,
        count: 0,
        totalMs: 0,
        peakRatePerSec: 0,
        windows: 0,
      };
      existing.count += row.count || 0;
      existing.totalMs += row.totalMs || 0;
      existing.peakRatePerSec = Math.max(existing.peakRatePerSec, row.ratePerSec || 0);
      existing.windows += 1;
      byKey.set(row.key, existing);
    }
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
}

/** Per-process-role CPU/memory roll-up from the `t:'proc'` samples. */
function foldProcessSamples(records) {
  /** @type {Map<string, { role: string, samples: number, peakCpu: number, cpuSum: number, peakMemMb: number, pids: Set<number> }>} */
  const byRole = new Map();
  for (const rec of records) {
    if (!rec || rec.t !== 'proc') continue;
    const role = typeof rec.role === 'string' ? rec.role : 'unknown';
    const entry = byRole.get(role) || {
      role,
      samples: 0,
      peakCpu: 0,
      cpuSum: 0,
      peakMemMb: 0,
      pids: new Set(),
    };
    entry.samples += 1;
    entry.cpuSum += rec.cpu || 0;
    entry.peakCpu = Math.max(entry.peakCpu, rec.cpu || 0);
    entry.peakMemMb = Math.max(entry.peakMemMb, rec.memMb || 0);
    if (Number.isFinite(rec.pid)) entry.pids.add(rec.pid);
    byRole.set(role, entry);
  }
  return [...byRole.values()]
    .map((e) => ({
      role: e.role,
      samples: e.samples,
      peakCpu: round1(e.peakCpu),
      meanCpu: round1(e.samples > 0 ? e.cpuSum / e.samples : 0),
      peakMemMb: round1(e.peakMemMb),
      pids: [...e.pids].sort((a, b) => a - b),
    }))
    .sort((a, b) => b.peakCpu - a.peakCpu);
}

/**
 * Reduce a session's records into the summary shape `formatSummary` renders.
 *
 * @param {{ records: object[], dirName?: string }} input
 */
function summarizeSession({ records, dirName = '' }) {
  const rows = Array.isArray(records) ? records.filter(Boolean) : [];
  const header = rows.find((r) => r.t === 'session') || null;
  const stamps = rows.map((r) => r.at).filter((a) => typeof a === 'string').sort();
  const startedAt = stamps[0] || null;
  const endedAt = stamps[stamps.length - 1] || null;
  const durationMs =
    startedAt && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : 0;

  const db = foldCounterRecords(rows, 'db').map((r) => {
    const { verb, table } = sqlOp(r.key);
    return { ...r, verb, table, meanMs: r.count > 0 ? round1(r.totalMs / r.count) : 0 };
  });

  const pollRecords = rows.filter((r) => r.t === 'poll');
  const contactsPasses = pollRecords.filter((r) => r.kind === 'contacts');
  const poll = {
    passes: rows.filter((r) => r.t === 'pollpass').length,
    contactsPasses: contactsPasses.length,
    createdTotal: contactsPasses.reduce((sum, r) => sum + (r.created || 0), 0),
    editedTotal: contactsPasses.reduce((sum, r) => sum + (r.edited || 0), 0),
    createdPerPass: contactsPasses.map((r) => r.created || 0),
    interactionsTotal: pollRecords
      .filter((r) => r.kind === 'interactions')
      .reduce((sum, r) => sum + (r.applied || 0), 0),
  };

  const longTaskRecords = rows.filter((r) => r.t === 'longtask');
  const longTasks = {
    windows: longTaskRecords.length,
    count: longTaskRecords.reduce((sum, r) => sum + (r.count || 0), 0),
    totalMs: Math.round(longTaskRecords.reduce((sum, r) => sum + (r.totalMs || 0), 0)),
    maxMs: longTaskRecords.reduce((max, r) => Math.max(max, r.maxMs || 0), 0),
  };

  return {
    dirName,
    session: {
      pid: header ? header.pid : null,
      version: header ? header.version : null,
      config: header ? header.config : null,
      cpuCores: header ? header.cpuCores : null,
      startedAt,
      endedAt,
      durationMs,
      records: rows.length,
    },
    processes: foldProcessSamples(rows),
    ipc: foldCounterRecords(rows, 'ipc'),
    db,
    writes: foldCounterRecords(rows, 'write'),
    poll,
    longTasks,
    rafLoops: rows.filter((r) => r.t === 'raf'),
    storeBumps: rows.filter((r) => r.t === 'bump'),
    breaches: rows.filter((r) => r.t === 'breach'),
    profiles: rows.filter((r) => r.t === 'profile'),
  };
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(s % 60).padStart(2, '0')}s`;
}

function section(title, lines) {
  if (lines.length === 0) return [];
  return [`${title}`, ...lines.map((l) => `  ${l}`), ''];
}

/**
 * Render a summary as the terminal report. Ordered by what an incident reader needs first: verdict,
 * then which process was hot, then what was firing, then the artifacts to open.
 *
 * @param {ReturnType<typeof summarizeSession>} summary
 * @param {{ topN?: number }} [opts]
 * @returns {string}
 */
function formatSummary(summary, { topN = 6 } = {}) {
  const out = [];
  const s = summary.session;

  out.push(`Dunbar diagnostics — ${summary.dirName || '(unknown session)'}`);
  out.push(
    `  ${s.startedAt || '?'} → ${s.endedAt || '?'}  (${fmtDuration(s.durationMs)}, ${s.records} records` +
      `${s.pid ? `, main pid ${s.pid}` : ''}${s.version ? `, v${s.version}` : ''}` +
      `${s.cpuCores ? `, ${s.cpuCores} cores` : ''})`,
  );
  out.push('');

  // Verdict first. A clean session should say so in one line so you can move on.
  const hot = summary.processes.filter((p) => p.peakCpu >= 70);
  const verdict = [];
  if (summary.breaches.length > 0) verdict.push(`${summary.breaches.length} threshold breach(es)`);
  if (hot.length > 0) verdict.push(`${hot.map((p) => `${p.role} peaked ${p.peakCpu}% CPU`).join(', ')}`);
  if (summary.storeBumps.length > 0) verdict.push(`${summary.storeBumps.length} runaway store-bump report(s)`);
  if (summary.rafLoops.length > 0) verdict.push(`${summary.rafLoops.length} runaway rAF report(s)`);
  if (summary.profiles.length > 0) verdict.push(`${summary.profiles.length} CPU profile(s) captured`);
  out.push(verdict.length > 0 ? `VERDICT: ${verdict.join(' · ')}` : 'VERDICT: nothing anomalous recorded.');
  out.push('');

  out.push(
    ...section(
      'CPU / memory by process (CPU is % of ONE core — 100% = a fully pegged JS thread)',
      summary.processes.map(
        (p) =>
          `${p.role.padEnd(9)} peak ${String(p.peakCpu).padStart(6)}%  mean ${String(p.meanCpu).padStart(6)}%` +
          `  peak RSS ${String(p.peakMemMb).padStart(7)} MB  (${p.samples} samples, pid ${p.pids.join('/') || '?'})`,
      ),
    ),
  );

  out.push(
    ...section(
      'Top IPC channels (by count · peak rate)',
      summary.ipc
        .slice(0, topN)
        .map((r) => `${String(r.count).padStart(8)}  ${String(r.peakRatePerSec).padStart(8)}/s  ${r.key}`),
    ),
  );

  out.push(
    ...section(
      'Top DB queries (by count · total ms)',
      summary.db
        .slice(0, topN)
        .map(
          (r) =>
            `${String(r.count).padStart(8)}  ${String(Math.round(r.totalMs)).padStart(7)}ms  ` +
            `${String(r.meanMs).padStart(6)}ms avg  ${r.verb}${r.table ? ` ${r.table}` : ''}  ${r.key}`,
        ),
    ),
  );

  out.push(
    ...section(
      'Write-bridge ops (create/update churn)',
      summary.writes.slice(0, topN).map((r) => `${String(r.count).padStart(8)}  ${r.key}`),
    ),
  );

  if (summary.poll.passes > 0 || summary.poll.contactsPasses > 0) {
    const trend = summary.poll.createdPerPass.slice(-12).join(' → ') || '(none)';
    out.push(
      ...section('Self-update poll', [
        `${summary.poll.passes} pass(es); contacts passes ${summary.poll.contactsPasses}, ` +
          `created ${summary.poll.createdTotal}, edited ${summary.poll.editedTotal}, ` +
          `interactions ${summary.poll.interactionsTotal}`,
        `created per contacts pass: ${trend}   (should decay to 0 — a flat line is duplicate creation)`,
      ]),
    );
  }

  if (summary.longTasks.count > 0) {
    out.push(
      ...section('App-view main thread', [
        `${summary.longTasks.count} long task(s), ${summary.longTasks.totalMs}ms total, ` +
          `worst ${Math.round(summary.longTasks.maxMs)}ms`,
      ]),
    );
  }

  out.push(
    ...section(
      'Threshold breaches',
      summary.breaches
        .slice(-topN * 2)
        .map((b) => `${b.at}  ${b.kind}  ${typeof b.detail === 'string' ? b.detail : JSON.stringify(b.detail)}`),
    ),
  );

  const loopReports = [...summary.storeBumps, ...summary.rafLoops];
  out.push(
    ...section(
      'Runaway loop reports (with call stack)',
      loopReports.slice(-3).flatMap((r) => {
        const head =
          r.t === 'bump'
            ? `${r.at}  store version bumps: ${r.bumps}/s`
            : `${r.at}  requestAnimationFrame: ${r.ratePerSec}/s`;
        const stack = typeof r.stack === 'string' && r.stack ? r.stack.split('\n').slice(0, 6) : [];
        return [head, ...stack.map((f) => `    ${f}`)];
      }),
    ),
  );

  out.push(
    ...section(
      'Captured CPU profiles (open in Chrome DevTools ▸ Performance ▸ Load profile)',
      summary.profiles.map((p) => `${p.label} (${p.reason}, ${p.durationMs}ms)  ${p.path}`),
    ),
  );

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

module.exports = { summarizeSession, formatSummary, foldCounterRecords, foldProcessSamples };
