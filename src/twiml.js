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
function buildTwiml(env = process.env, host) {
  const publicHost = env.PUBLIC_HOST || host || 'localhost:8080';
  const relayUrl = env.CONVERSATION_RELAY_URL || `wss://${publicHost}/relay`;
  const voice = env.TWILIO_VOICE || 'en-US-Wavenet-D';
  const ttsProvider = env.TWILIO_TTS_PROVIDER || 'Google';
  const language = env.TWILIO_LANGUAGE || 'en-US';
  const transcriptionProvider = env.TWILIO_TRANSCRIPTION_PROVIDER || 'Google';
  const speechModel = env.TWILIO_SPEECH_MODEL || 'telephony';
  const hints =
    env.TWILIO_HINTS ||
    'Zelle, gift card, wire transfer, Bitcoin, USDT, WhatsApp, one-time code, safe account, Pidgin';

  // Caller-first turn taking: the caller can interrupt the greeting and
  // any agent speech at any time, end-of-turn waits patiently through
  // pauses while they tell their story (speechTimeout 3500ms, within
  // Twilio's 600 to 5000 range), partial transcripts keep our silence
  // timer from firing mid-story, and input during agent speech is
  // reported so barging in is always heard.
  const attrs = [
    ['url', relayUrl],
    ['welcomeGreeting', GREETING],
    ['welcomeGreetingInterruptible', 'any'],
    ['ttsProvider', ttsProvider],
    ['voice', voice],
    ['language', language],
    ['transcriptionProvider', transcriptionProvider],
    ['speechModel', speechModel],
    ['dtmfDetection', 'true'],
    ['interruptible', 'any'],
    ['interruptSensitivity', env.TWILIO_INTERRUPT_SENSITIVITY || 'high'],
    ['reportInputDuringAgentSpeech', 'any'],
    ['ignoreBackchannel', 'false'],
    ['partialPrompts', 'true'],
    ['speechTimeout', env.TWILIO_SPEECH_TIMEOUT_MS || '3500'],
    ['profanityFilter', 'false'],
    ['hints', hints],
  ]
    .map(([k, v]) => `${k}="${escapeXml(v)}"`)
    .join('\n      ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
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

module.exports = { buildTwiml, buildGoodbyeTwiml, escapeXml };
