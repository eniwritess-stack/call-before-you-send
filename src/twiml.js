'use strict';

const { GREETING } = require('./engine');

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * TwiML returned to Twilio's voice webhook for an incoming call.
 *
 * <Connect><ConversationRelay> hands the call to our websocket. Twilio
 * speaks welcomeGreeting, transcribes the caller, and streams prompt /
 * interrupt / dtmf messages to the relay handler.
 *
 * Voice and language are configurable by env vars. Defaults use Google
 * Neural2 with en-US, which is widely available on Conversation Relay.
 * Verify the exact voice name in the Twilio console for your account
 * before the demo call; an unsupported voice/language pair returns
 * error 64106 and the greeting will not play.
 */
const RECONNECT_GREETING =
  'Sorry, we got cut off for a moment. I am still here, and I will not decide anything until you finish. ' +
  'Please tell me what happened, in your own words. Take your time.';

function buildTwiml(env = process.env, host, options = {}) {
  const publicHost = env.PUBLIC_HOST || host || 'localhost:8080';
  const relayUrl = env.CONVERSATION_RELAY_URL || `wss://${publicHost}/relay`;
  const attempt = Number(options.attempt || 0);
  // The action URL is what keeps a dropped session from dropping the
  // call. Without it, ANY relay session end (provider error, socket
  // drop, our end message) simply hangs up. With it, Twilio asks
  // /voice/after what to do next: reconnect on failure, hang up only
  // on an explicit goodbye or when the caller already hung up.
  const actionUrl =
    env.CONVERSATION_RELAY_ACTION_URL ||
    `https://${publicHost}/voice/after?attempt=${attempt}`;
  const voice = env.TWILIO_VOICE || 'en-US-Wavenet-D';
  const ttsProvider = env.TWILIO_TTS_PROVIDER || 'Google';
  const language = env.TWILIO_LANGUAGE || 'en-US';
  const transcriptionProvider = env.TWILIO_TRANSCRIPTION_PROVIDER || 'Google';
  const speechModel = env.TWILIO_SPEECH_MODEL || 'telephony';
  const hints =
    env.TWILIO_HINTS ||
    'Zelle, gift card, wire transfer, Bitcoin, USDT, WhatsApp, one-time code, safe account, Pidgin';

  // Proven, minimal attribute set. Live test 22 Dec 2026: adding
  // speechTimeout 3500, interruptSensitivity high,
  // reportInputDuringAgentSpeech "any" (not a boolean) and
  // ignoreBackchannel false coincided with no final prompt ever being
  // processed. Those are removed. speechTimeout is short (1000ms) so
  // end-of-turn finalizes quickly, partialPrompts stays on, and the
  // relay promotes a buffered partial if no final arrives.
  const attrs = [
    ['url', relayUrl],
    ['welcomeGreeting', options.greeting || GREETING],
    ['welcomeGreetingInterruptible', 'any'],
    ['ttsProvider', ttsProvider],
    ['voice', voice],
    ['language', language],
    ['transcriptionProvider', transcriptionProvider],
    ['speechModel', speechModel],
    ['dtmfDetection', 'true'],
    ['interruptible', 'any'],
    ['partialPrompts', 'true'],
    ['speechTimeout', env.TWILIO_SPEECH_TIMEOUT_MS || '1000'],
    ['profanityFilter', 'false'],
    ['hints', hints],
  ]
    .map(([k, v]) => `${k}="${escapeXml(v)}"`)
    .join('\n      ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="${escapeXml(actionUrl)}" method="POST">
    <ConversationRelay
      ${attrs}>
      <Parameter name="app" value="call-before-you-send" />
    </ConversationRelay>
  </Connect>
</Response>`;
}

/** TwiML spoken after the relay session ends, if an action URL is set. */
function buildGoodbyeTwiml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Thank you for calling Call Before You Send. Stay safe. Goodbye.</Say>
  <Hangup />
</Response>`;
}

module.exports = { buildTwiml, buildGoodbyeTwiml, escapeXml, RECONNECT_GREETING };
