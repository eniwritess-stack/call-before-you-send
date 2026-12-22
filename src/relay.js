'use strict';

const { ScamCheckEngine } = require('./engine');
const { createLlmAdapter } = require('./llm-adapter');

/**
 * Twilio Conversation Relay websocket handler.
 *
 * Inbound : setup, prompt {voicePrompt, lang, last}, interrupt, dtmf, error
 * Outbound: text {token, last, interruptible}, end {handoffData}
 *
 * Robust turn taking (live-test fix, 22 Dec 2026): a caller told his
 * full story and the agent only repeated its silence reprompt, meaning
 * no final prompt was ever processed. So this handler no longer depends
 * on a final transcript arriving:
 *   - Partial prompts (last === false) are buffered. If no newer
 *     partial and no final arrives within PARTIAL_PROMOTE_MS, the
 *     buffered partial is promoted and processed as the caller's turn.
 *   - A final prompt that then arrives with the same (or prefix) text
 *     is deduplicated, so the caller is never answered twice.
 *   - Alternate transcript field names are accepted defensively.
 *   - Turns are processed through a queue, never concurrently.
 * Diagnostics log message type, last flag, stage and transcript length
 * only, never the caller's words or phone number.
 */

const SILENCE_MS = Number(process.env.SILENCE_TIMEOUT_MS || 15000);
const STAGE_SILENCE_MS = {
  story: 15000,
  'story-more': 15000,
  questions: 15000,
  done: 20000,
};
const PARTIAL_PROMOTE_MS = Number(process.env.PARTIAL_PROMOTE_MS || 1800);
// The ONLY reasons this relay may send Twilio's end message. Anything
// else claiming endCall is a bug and is converted into a recovery
// prompt, because a call that "keeps ending" is the worst failure
// this hotline can have. Silence, errors and the verdict itself are
// never endings.
const ALLOWED_END_REASONS = new Set([
  'caller-goodbye',
  'verdict-complete-caller-close',
]);

function estimateSpeechMs(text) {
  const chars = String(text || '').length;
  return Math.ceil((chars / 14) * 1000) + 600;
}

function sendText(ws, token, opts = {}) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({
    type: 'text',
    token,
    last: opts.last !== false,
    interruptible: opts.interruptible !== false,
  }));
}

function sendEnd(ws, handoffData) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ type: 'end', handoffData: JSON.stringify(handoffData || {}) }));
}

function tokenize(text) {
  const sentences = String(text).match(/[^.!?]+[.!?]+["']?\s*/g);
  if (!sentences || sentences.join('').trim().length < String(text).trim().length - 2) {
    return [String(text)];
  }
  return sentences.map((s) => s.trim()).filter(Boolean);
}

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function isSubstantive(text) {
  const t = String(text || '').trim();
  return t.split(/\s+/).filter(Boolean).length >= 2 || t.length >= 8;
}

function promptText(msg) {
  return String(msg.voicePrompt || msg.prompt || msg.transcript || msg.text || '').trim();
}

function handleConnection(ws, req, options = {}) {
  const engine = options.engine || new ScamCheckEngine({ llm: createLlmAdapter() });
  const silenceMs = options.silenceMs || SILENCE_MS;
  const partialPromoteMs = options.partialPromoteMs || PARTIAL_PROMOTE_MS;
  let silenceTimer = null;
  let partialTimer = null;
  let pendingPartial = '';
  let lastProcessed = { normalized: '', at: 0 };
  let ended = false;
  let callSid = null;
  let queue = Promise.resolve();
  let lastErrorAt = 0;

  function log(event, extra = {}) {
    console.log('[relay]', JSON.stringify({
      event, stage: engine.stage,
      call: callSid ? String(callSid).slice(-4) : null, ...extra,
    }));
  }

  function clearSilence() {
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = null;
  }
  function clearPartial() {
    if (partialTimer) clearTimeout(partialTimer);
    partialTimer = null;
    pendingPartial = '';
  }
  function baseSilenceMs() {
    if (options.silenceMs) return silenceMs;
    return STAGE_SILENCE_MS[engine.stage] || SILENCE_MS;
  }
  function armSilence(delayMs) {
    clearSilence();
    if (ended) return;
    const wait = typeof delayMs === 'number' ? delayMs : baseSilenceMs();
    silenceTimer = setTimeout(() => {
      enqueue(async () => {
        // A buffered partial beats a silence reprompt, always.
        if (pendingPartial && isSubstantive(pendingPartial)) {
          const text = pendingPartial;
          clearPartial();
          await processTurn(text, 'partial-silence');
          return;
        }
        log('silence-reprompt');
        await speak(engine.handleSilence());
      });
    }, wait);
    if (silenceTimer.unref) silenceTimer.unref();
  }

  function silenceBackoffMs() {
    // Repeated silence reprompts get further apart, never terminal.
    return Math.min(engine.silences || 0, 4) * 5000;
  }

  async function speak(result) {
    if (!result || ended) return;
    let replies = result.replies || [];
    let endCall = Boolean(result.endCall);
    if (endCall && !ALLOWED_END_REASONS.has(result.endReason)) {
      // Defence in depth: an unapproved ending becomes a recovery
      // prompt and the call stays up.
      log('blocked-unapproved-end', { endReason: String(result.endReason || 'none') });
      endCall = false;
      replies = [engine.recoveryPrompt()];
    }
    for (const reply of replies) {
      const tokens = tokenize(reply);
      tokens.forEach((token, i) => sendText(ws, token, { last: i === tokens.length - 1 }));
    }
    if (endCall) {
      ended = true;
      clearSilence();
      clearPartial();
      log('ending', { endReason: result.endReason });
      // Let the closing words actually play before ending the
      // session. The old fixed 400ms cut the goodbye off, which
      // sounded like the call dropping.
      const delay =
        typeof options.endDelayMs === 'number'
          ? options.endDelayMs
          : estimateSpeechMs(replies.join(' '));
      const timer = setTimeout(() => {
        sendEnd(ws, {
          reason: result.endReason,
          verdict: engine.verdict ? engine.verdict.level : null,
          score: engine.score(),
        });
      }, delay);
      if (timer.unref) timer.unref();
      return;
    }
    armSilence(estimateSpeechMs(replies.join(' ')) + baseSilenceMs() + silenceBackoffMs());
  }

  /** Provider/transport error: recover out loud, never end. */
  function recoverFromError(kind) {
    if (ended) return;
    const now = Date.now();
    log('error-recovery', { kind });
    if (now - lastErrorAt < 10000) {
      // Throttle: a burst of errors must not talk over the caller.
      armSilence();
      return;
    }
    lastErrorAt = now;
    enqueue(async () => speak({ replies: [engine.recoveryPrompt()], endCall: false }));
  }

  function enqueue(fn) {
    queue = queue.then(fn).catch((err) => {
      console.error('[relay] handler error:', err && err.message);
      if (!ended) {
        // Recover in place: say so, re-prompt for the current stage,
        // and keep listening. An internal error never ends the call.
        const text =
          engine.recoveryPrompt() +
          ' Please do not send any money until you have verified the request yourself.';
        sendText(ws, text);
        armSilence(estimateSpeechMs(text) + baseSilenceMs());
      }
    });
    return queue;
  }

  async function processTurn(text, source) {
    const normalized = normalize(text);
    const now = Date.now();
    // Dedupe: final arriving after its partial was promoted, or the
    // same transcript delivered twice, must not be answered twice.
    const longEnough = normalized.split(' ').filter(Boolean).length >= 4;
    if (longEnough && normalized && normalized === lastProcessed.normalized && now - lastProcessed.at < 15000) {
      log('duplicate-prompt-ignored', { source, chars: text.length });
      return;
    }
    if (
      longEnough && normalized && lastProcessed.normalized &&
      now - lastProcessed.at < 15000 &&
      (normalized.startsWith(lastProcessed.normalized) || lastProcessed.normalized.startsWith(normalized)) &&
      Math.abs(normalized.length - lastProcessed.normalized.length) <= 12
    ) {
      log('duplicate-prompt-ignored', { source, chars: text.length });
      return;
    }
    lastProcessed = { normalized, at: now };
    log('prompt-processed', { source, chars: text.length, words: text.split(/\s+/).filter(Boolean).length });
    const result = await engine.handleText(text);
    await speak(result);
  }

  function armPartialPromotion() {
    if (partialTimer) clearTimeout(partialTimer);
    partialTimer = setTimeout(() => {
      const text = pendingPartial;
      clearPartial();
      if (text && isSubstantive(text) && !ended) {
        enqueue(() => processTurn(text, 'partial-promoted'));
      }
    }, partialPromoteMs);
    if (partialTimer.unref) partialTimer.unref();
  }

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch (_err) {
      return;
    }
    switch (msg.type) {
      case 'setup': {
        callSid = msg.callSid || null;
        engine.lastSpoken = engine.greeting();
        log('setup');
        armSilence(estimateSpeechMs(engine.lastSpoken) + baseSilenceMs());
        break;
      }
      case 'prompt': {
        const text = promptText(msg);
        const isFinal = msg.last !== false; // missing flag counts as final
        log('prompt-received', { last: msg.last === undefined ? 'missing' : msg.last, chars: text.length });
        clearSilence();
        if (!isFinal) {
          if (text) pendingPartial = text;
          if (isSubstantive(pendingPartial)) {
            armPartialPromotion();
          } else {
            // Tiny fragment: wait briefly for more, then silence flow.
            armSilence(8000);
          }
          break;
        }
        const finalText = text || pendingPartial;
        clearPartial();
        enqueue(() => processTurn(finalText, 'final'));
        break;
      }
      case 'dtmf': {
        clearSilence();
        clearPartial();
        enqueue(async () => speak(await engine.handleDtmf(String(msg.digit || ''))));
        break;
      }
      case 'interrupt': {
        engine.handleInterrupt(msg.utteranceUntilInterrupt);
        log('interrupt');
        // Caller has the floor. If we already hold their words as a
        // partial, promote them shortly; otherwise wait for speech.
        if (pendingPartial && isSubstantive(pendingPartial)) armPartialPromotion();
        else armSilence(20000);
        break;
      }
      case 'error': {
        // Mid-call TTS/provider failure: Twilio keeps the call up and
        // expects the server to decide. We recover out loud and stay
        // on the line instead of ending or going silent.
        console.error('[relay] Twilio error:', msg.description || 'unknown');
        recoverFromError('twilio-error');
        break;
      }
      case 'info': {
        // agentSpeaking / clientSpeaking / tokensPlayed notices.
        log('info', { name: String(msg.name || '').slice(0, 30) });
        break;
      }
      default:
        log('unknown-message', { type: String(msg.type || '').slice(0, 30) });
        break;
    }
  });

  ws.on('close', () => {
    ended = true;
    clearSilence();
    clearPartial();
    log('close');
  });
  ws.on('error', (err) => {
    console.error('[relay] socket error:', err && err.message);
    // Do not tear down timers or mark ended on a socket error. If the
    // socket is still open, recover out loud; if Twilio closes it,
    // the <Connect> action URL reconnects the caller (see twiml.js).
    if (!ended && ws.readyState === ws.OPEN) recoverFromError('socket-error');
  });

  return { engine, getCallSid: () => callSid };
}

module.exports = {
  handleConnection, tokenize, sendText, sendEnd,
  estimateSpeechMs, STAGE_SILENCE_MS, PARTIAL_PROMOTE_MS, normalize, isSubstantive,
  ALLOWED_END_REASONS,
};
