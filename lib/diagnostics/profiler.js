'use strict';

// V8 CPU-profile capture. This is the single highest-value tool in the diagnostics kit: it produces a
// real `.cpuprofile` that drops straight into Chrome DevTools ▸ Performance ▸ "Load profile", which
// names the hot function instead of leaving you to infer it from symptoms.
//
// Two targets, two native mechanisms — no hand-rolled sampling anywhere:
//
//   • A RENDERER (in particular the embedded app-view <webview>, which is where both past spikes lived)
//     is profiled through Chrome DevTools Protocol over `webContents.debugger`: attach, then
//     Profiler.enable → Profiler.start → …wait… → Profiler.stop. This is the same machinery DevTools
//     itself uses, so the output is byte-for-byte a DevTools profile.
//
//   • The MAIN process is profiled with Node's built-in `inspector` Session against the same Profiler
//     domain, which is the equivalent mechanism for a Node-side V8 isolate.
//
// Both entry points take injected clock/`sleep` seams and, for the renderer path, a plain debugger-like
// object — so the orchestration (attach exactly once, always stop, always detach even on failure) is
// unit-testable without launching Electron.

/** Default resolution of the V8 sampler, in MICROSECONDS. 100µs matches DevTools' own default. */
const SAMPLING_INTERVAL_US = 100;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Capture a `.cpuprofile` from a renderer via CDP.
 *
 * @param {{ isAttached: () => boolean, attach: (v?: string) => void, detach: () => void, sendCommand: (m: string, p?: object) => Promise<any> }} dbg
 *   normally `webContents.debugger`
 * @param {{ durationMs: number, sleep?: (ms: number) => Promise<void>, samplingIntervalUs?: number }} opts
 * @returns {Promise<{ ok: true, json: string, samples: number } | { ok: false, error: string }>}
 *   Never throws: a capture failing is a diagnostics miss, never a reason to disturb the app.
 */
async function captureRendererProfile(dbg, { durationMs, sleep = defaultSleep, samplingIntervalUs = SAMPLING_INTERVAL_US }) {
  // Only detach if WE attached. Something else (an open DevTools window) may already own the debugger,
  // and yanking its session out from under it would close the user's DevTools mid-investigation.
  let weAttached = false;
  try {
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      weAttached = true;
    }
    await dbg.sendCommand('Profiler.enable');
    await dbg.sendCommand('Profiler.setSamplingInterval', { interval: samplingIntervalUs });
    await dbg.sendCommand('Profiler.start');
    await sleep(durationMs);
    const result = await dbg.sendCommand('Profiler.stop');
    const profile = result && result.profile;
    if (!profile || !Array.isArray(profile.nodes)) {
      return { ok: false, error: 'Profiler.stop returned no profile' };
    }
    return {
      ok: true,
      json: JSON.stringify(profile),
      samples: Array.isArray(profile.samples) ? profile.samples.length : 0,
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    // Disable + detach in a nested try so a failure here can't mask the real result above.
    try {
      await dbg.sendCommand('Profiler.disable');
    } catch {
      // session already gone
    }
    if (weAttached) {
      try {
        dbg.detach();
      } catch {
        // already detached
      }
    }
  }
}

/**
 * Capture a `.cpuprofile` from THIS (main) process via node:inspector.
 *
 * @param {{ durationMs: number, sleep?: (ms: number) => Promise<void>, createSession?: () => object, samplingIntervalUs?: number }} opts
 * @returns {Promise<{ ok: true, json: string, samples: number } | { ok: false, error: string }>}
 */
async function captureMainProfile({
  durationMs,
  sleep = defaultSleep,
  createSession = () => {
    // eslint-disable-next-line global-require -- only load the inspector when a capture actually runs
    const inspector = require('node:inspector');
    return new inspector.Session();
  },
  samplingIntervalUs = SAMPLING_INTERVAL_US,
}) {
  let session = null;
  try {
    session = createSession();
    session.connect();
    const post = (method, params) =>
      new Promise((resolve, reject) => {
        session.post(method, params, (err, result) => (err ? reject(err) : resolve(result)));
      });
    await post('Profiler.enable');
    await post('Profiler.setSamplingInterval', { interval: samplingIntervalUs });
    await post('Profiler.start');
    await sleep(durationMs);
    const result = await post('Profiler.stop');
    const profile = result && result.profile;
    if (!profile || !Array.isArray(profile.nodes)) {
      return { ok: false, error: 'Profiler.stop returned no profile' };
    }
    return {
      ok: true,
      json: JSON.stringify(profile),
      samples: Array.isArray(profile.samples) ? profile.samples.length : 0,
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    if (session) {
      try {
        session.disconnect();
      } catch {
        // already disconnected
      }
    }
  }
}

module.exports = { SAMPLING_INTERVAL_US, captureRendererProfile, captureMainProfile };
