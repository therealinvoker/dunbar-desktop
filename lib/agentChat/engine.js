'use strict';

// AGENT-CHAT ENGINE — the ReAct loop over the JSON tool-protocol (./protocol.js) and tool catalog
// (./tools.js). It is provider-agnostic: it only needs a provider with an async
// `chat({ system, messages, signal }) -> { text }`. READ tools run inline; a WRITE tool STOPS the
// loop and returns a `proposal` for the UI to confirm — main resumes via resumeAfterWrite() once the
// user decides. `onEvent` streams step-level progress (thinking / tool / tool-result / proposal /
// final / error) so the renderer can show a live trace. Pure aside from the injected provider/appdb.

const tools = require('./tools');
const { parseStep, observationTurn, describeWrite } = require('./protocol');

const DEFAULT_MAX_STEPS = 8;

function emitter(onEvent) {
  return (e) => {
    if (typeof onEvent === 'function') {
      try {
        onEvent(e);
      } catch {
        /* a listener error must never break the loop */
      }
    }
  };
}

/**
 * Run the loop until the model produces a final answer or asks for a write (which pauses for
 * confirmation). Mutates + returns `transcript` (the protocol message array) so a caller can resume.
 *
 * @returns {Promise<
 *   { status:'final', message:string, transcript:object[], exhausted?:boolean }
 *   | { status:'proposal', proposal:object, transcript:object[], nextStep:number }
 *   | { status:'error', error:string, transcript:object[] }
 *   | { status:'aborted', transcript:object[] }
 * >}
 */
async function runLoop({
  provider,
  appdb,
  system,
  transcript,
  onEvent,
  signal,
  maxSteps = DEFAULT_MAX_STEPS,
  startStep = 0,
}) {
  const emit = emitter(onEvent);
  if (!provider || typeof provider.chat !== 'function') {
    const error = 'This model can\'t chat. Pick a chat-capable model (a local server, OpenAI, or Claude) in Assistant settings.';
    emit({ type: 'error', error });
    return { status: 'error', error, transcript };
  }

  for (let step = startStep; step < maxSteps; step += 1) {
    if (signal && signal.aborted) return { status: 'aborted', transcript };
    emit({ type: 'thinking', step });

    let text;
    try {
      const res = await provider.chat({ system, messages: transcript, signal });
      text = res && typeof res.text === 'string' ? res.text : '';
    } catch (err) {
      const error = err && err.message ? err.message : String(err);
      emit({ type: 'error', error });
      return { status: 'error', error, transcript };
    }

    transcript.push({ role: 'assistant', content: text });
    const parsed = parseStep(text);

    if (parsed.kind === 'final') {
      emit({ type: 'final', message: parsed.message });
      return { status: 'final', message: parsed.message, transcript };
    }

    if (parsed.kind === 'invalid') {
      transcript.push(
        observationTurn({
          error:
            `Your last message was not a valid protocol JSON object (${parsed.reason}). Reply with a `
            + 'single JSON object: {"action":"tool","tool":"...","arguments":{...}} or '
            + '{"action":"final","message":"..."}.',
        }),
      );
      continue;
    }

    const { tool, arguments: args } = parsed;

    if (tools.isWriteTool(tool)) {
      const proposal = {
        id: `w${step}`,
        tool,
        op: tools.writeOp(tool),
        arguments: args,
        summary: describeWrite(tool, args),
      };
      emit({ type: 'proposal', proposal });
      return { status: 'proposal', proposal, transcript, nextStep: step + 1 };
    }

    if (!tools.isReadTool(tool)) {
      emit({ type: 'tool', tool, label: tool, unknown: true });
      transcript.push(observationTurn({ error: `Unknown tool '${tool}'. Use only the listed tools.` }));
      continue;
    }

    emit({ type: 'tool', tool, label: tools.toolLabel(tool, args) });
    const result = tools.runReadTool(appdb, tool, args);
    emit({ type: 'tool-result', tool, ok: result.ok });
    transcript.push(observationTurn(result.ok ? result.data : { error: result.error }));
  }

  const message = "I couldn't finish that in a reasonable number of steps — could you narrow the question a bit?";
  emit({ type: 'final', message });
  return { status: 'final', message, transcript, exhausted: true };
}

/**
 * Resume the loop after the user decides on a pending write proposal. `writeResult` is the structured
 * result of the actual write (from mcpWriteBridge.forwardWrite) when confirmed; ignored when declined.
 */
async function resumeAfterWrite({
  provider,
  appdb,
  system,
  transcript,
  decision,
  writeResult,
  onEvent,
  signal,
  maxSteps = DEFAULT_MAX_STEPS,
  nextStep = 0,
}) {
  if (decision === 'confirm') {
    const ok = Boolean(writeResult && writeResult.ok);
    transcript.push(
      observationTurn(
        ok
          ? { applied: true, ...writeResult }
          : { applied: false, error: (writeResult && writeResult.error) || 'the write failed' },
      ),
    );
  } else {
    transcript.push(
      observationTurn({
        applied: false,
        declined: true,
        note: 'The user declined this change. Do not retry it — acknowledge and continue.',
      }),
    );
  }
  return runLoop({ provider, appdb, system, transcript, onEvent, signal, maxSteps, startStep: nextStep });
}

module.exports = { runLoop, resumeAfterWrite, DEFAULT_MAX_STEPS };
