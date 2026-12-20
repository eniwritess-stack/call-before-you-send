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
 * reprompts through the engine.
 */

const SILENCE_MS = Number(process.env.SILENCE_TIMEOUT_MS || 12000);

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

  function armSilence() {
    clearSilence();
    if (ended) return;
    silenceTimer = setTimeout(async () => {
      const result = engine.handleSilence();
      await speak(result);
    }, silenceMs);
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
    armSilence();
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
          // not send another opening line here. We only arm the silence
          // timer in case the caller says nothing after the greeting.
          engine.lastSpoken = engine.greeting();
          armSilence();
          break;
        }
        case 'prompt': {
          clearSilence();
          if (msg.last === false) break; // partial transcript, wait for final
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
          // Twilio already stopped playback. Do not advance the dialogue;
          // the caller's next prompt is their answer. Rearm silence in
          // case they interrupted and then say nothing.
          engine.handleInterrupt(msg.utteranceUntilInterrupt);
          armSilence();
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

module.exports = { handleConnection, tokenize, sendText, sendEnd };
