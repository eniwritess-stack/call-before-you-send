'use strict';

const { ScamCheckEngine } = require('./engine');
const { createLlmAdapter } = require('./llm-adapter');

/**
 * Twilio Conversation Relay websocket handler.
 *
 * Protocol (Twilio docs, "Getting and sending WebSocket messages"):
 *   Inbound : setup {callSid, from, to, customParameters}
 *             prompt {voicePrompt, lang, last}
 *             interrupt {utteranceUntilInterrupt, durationUntilInterruptMs}
 *             dtmf {digit}
 *             error {description}
 *   Outbound: text {token, last, interruptible}
 *             end {handoffData}
 *
 * Only final prompts (last === true) drive the dialogue. Partial prompts
 * are ignored unless partialPrompts is enabled in TwiML, which we do not do,
 * so every prompt we receive should already be final; the check is kept as
 * a guard.
 *
 * Silence: Conversation Relay sends no prompt at all while the caller is
 * silent, so this handler runs its own timer after every agent turn and
 * reprompts through the engine. The timer is deliberately patient and
 * starts counting only after the agent's own speech should have
 * finished, so it never talks over the greeting, a question, or a
 * caller who is gathering their thoughts before telling their story.
 */

// Base quiet time allowed after the agent finishes speaking, per stage.
// Story stages get the longest: the caller speaks first, in full.
const SILENCE_MS = Number(process.env.SILENCE_TIMEOUT_MS || 25000);
const STAGE_SILENCE_MS = {
  story: 25000,
  'story-more': 25000,
  questions: 18000,
  done: 20000,
};

/** Rough TTS duration, so silence timing starts after playback ends. */
function estimateSpeechMs(text) {
  const chars = String(text || '').length;
  // About 14 characters per second of spoken English, plus a beat.
  return Math.ceil((chars / 14) * 1000) + 600;
}

function sendText(ws, token, opts = {}) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(
    JSON.stringify({
      type: 'text',
      token,
      last: opts.last !== false,
      interruptible: opts.interruptible !== false,
    })
  );
}

function sendEnd(ws, handoffData) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ type: 'end', handoffData: JSON.stringify(handoffData || {}) }));
}

/** Split a long reply into sentence tokens so TTS can start sooner. */
function tokenize(text) {
  const sentences = String(text).match(/[^.!?]+[.!?]+["']?\s*/g);
  if (!sentences || sentences.join('').trim().length < String(text).trim().length - 2) {
    return [String(text)];
  }
  return sentences.map((s) => s.trim()).filter(Boolean);
}

function handleConnection(ws, req, options = {}) {
  const engine = options.engine || new ScamCheckEngine({ llm: createLlmAdapter() });
  const silenceMs = options.silenceMs || SILENCE_MS;
  let silenceTimer = null;
  let ended = false;
  let callSid = null;

  function clearSilence() {
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = null;
  }

  function baseSilenceMs() {
    if (options.silenceMs) return silenceMs;
    return STAGE_SILENCE_MS[engine.stage] || SILENCE_MS;
  }

  function armSilence(delayMs) {
    clearSilence();
    if (ended) return;
    const wait = typeof delayMs === 'number' ? delayMs : baseSilenceMs();
    silenceTimer = setTimeout(async () => {
      const result = engine.handleSilence();
      await speak(result);
    }, wait);
    if (silenceTimer.unref) silenceTimer.unref();
  }

  async function speak(result) {
    if (!result || ended) return;
    const replies = result.replies || [];
    for (const reply of replies) {
      const tokens = tokenize(reply);
      tokens.forEach((token, i) => {
        sendText(ws, token, { last: i === tokens.length - 1 });
      });
    }
    if (result.endCall) {
      ended = true;
      clearSilence();
      // Give TTS a moment to start the goodbye before ending the session.
      setTimeout(() => {
        sendEnd(ws, {
          reason: 'conversation-complete',
          verdict: engine.verdict ? engine.verdict.level : null,
          score: engine.score(),
        });
      }, 400).unref?.();
      return;
    }
    // Wait for our own speech to finish, then allow patient quiet time
    // for the caller to think and answer. Never reprompt over playback.
    armSilence(estimateSpeechMs(replies.join(' ')) + baseSilenceMs());
  }

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch (_err) {
      return; // Never crash a live call on a malformed frame.
    }

    try {
      switch (msg.type) {
        case 'setup': {
          callSid = msg.callSid || null;
          // The welcome greeting is spoken by Twilio from TwiML, so we do
          // not send another opening line here. Arm silence only for
          // after the greeting should have finished, plus patient time
          // for the caller to start telling their story.
          engine.lastSpoken = engine.greeting();
          armSilence(estimateSpeechMs(engine.lastSpoken) + baseSilenceMs());
          break;
        }
        case 'prompt': {
          clearSilence();
          if (msg.last === false) {
            // Caller is mid-story. Stay silent and keep waiting; only
            // the final transcript drives the dialogue.
            armSilence(30000);
            break;
          }
          const result = await engine.handleText(msg.voicePrompt || '');
          await speak(result);
          break;
        }
        case 'dtmf': {
          clearSilence();
          const result = await engine.handleDtmf(String(msg.digit || ''));
          await speak(result);
          break;
        }
        case 'interrupt': {
          // Twilio already stopped playback. The caller has the floor:
          // say nothing, do not advance, and wait patiently for their
          // words. Their next prompt is them speaking first.
          engine.handleInterrupt(msg.utteranceUntilInterrupt);
          armSilence(30000);
          break;
        }
        case 'error': {
          console.error('[relay] Twilio error:', msg.description || msg);
          break;
        }
        default:
          // Unknown message types are ignored. Twilio closes the socket
          // after 10 consecutive malformed messages FROM us, so we simply
          // never send anything we are not sure about.
          break;
      }
    } catch (err) {
      console.error('[relay] handler error:', err);
      sendText(ws, 'Sorry, something went wrong on my side. Please do not send any money until you have verified the request yourself.');
      armSilence();
    }
  });

  ws.on('close', () => {
    ended = true;
    clearSilence();
  });

  ws.on('error', (err) => {
    console.error('[relay] socket error:', err && err.message);
    clearSilence();
  });

  return { engine, getCallSid: () => callSid };
}

module.exports = { handleConnection, tokenize, sendText, sendEnd, estimateSpeechMs, STAGE_SILENCE_MS };
