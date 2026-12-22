# Call Before You Send

A real-time voice AI agent on an actual phone call that helps you check
whether a money transfer request looks like a scam, before you send.

Call the number, describe who is asking for money and what they asked you
to do, answer a few short questions, and get a plain English verdict
(likely scam, high risk, or probably fine) with the specific reasons, safe
next steps, and an optional Pidgin recap.

Built by Emmanuel Eni for the Twilio Voice AI Hackathon, Track 1: Voice AI
Agent. Emmanuel writes sourced fintech explainers about how money moves,
and this is that work turned into a phone line anyone can call, including
people with no smartphone and no app.

## How it works

```
Caller dials Twilio number
        |
        v
POST /voice  ->  TwiML <Connect><ConversationRelay welcomeGreeting=...>
        |
        v
Twilio handles speech-to-text and text-to-speech.
Websocket wss://your-host/relay exchanges JSON messages:
  Twilio -> app : setup, prompt, interrupt, dtmf, error
  app -> Twilio : text tokens (spoken), end
        |
        v
Caller-first dialogue engine hears the full complaint, reflects it back,
asks at least three follow-up checks, then gives verdict + reasons +
safe next steps + Pidgin recap. No verdict on the opening story alone.
```

Architecture:

- `src/server.js`: HTTP server. `POST /voice` returns TwiML, `GET /health`
  for host checks, websocket upgrade at `/relay`. Validates
  `X-Twilio-Signature` when `TWILIO_AUTH_TOKEN` is set.
- `src/twiml.js`: builds the `<Connect><ConversationRelay>` TwiML,
  including the welcome greeting with the not-a-bank disclaimer,
  `dtmfDetection`, `interruptible="any"`, voice/language/hints from env.
- `src/relay.js`: Conversation Relay websocket protocol handler. Final
  prompts drive the dialogue, partial prompts are promoted if no final
  arrives, interrupts hand the floor to the caller without advancing
  state, DTMF digits answer yes/no questions, and a patient silence
  timer reprompts because Conversation Relay sends no message while
  the caller is silent. Silence, provider errors and the verdict
  itself NEVER end the call: the relay only sends Twilio's `end`
  message on an explicit caller goodbye or an explicit close after a
  complete verdict, and `<Connect>` carries an `action` URL
  (`/voice/after`) so a dropped relay session reconnects the caller
  instead of hanging up.
- `src/engine.js`: transport-agnostic caller-first dialogue engine. Short
  greeting, full story intake with reflection and a chance to add more
  (say "that is all" to finish), then adaptive follow-up questions (who,
  channel, urgency/secrecy, payment method, amount, promised returns,
  stay-on-phone pressure, independent verification), at least three
  checks before any verdict, unclear-answer reprompts, silence handling.
- `src/patterns.js`: the scam red-flag library. 21 weighted patterns
  across payment methods, pressure tactics, impersonation, too-good
  offers, and access requests (codes, remote access, safe-account moves).
  Every flag has a reason written to be spoken aloud.
- `src/llm-adapter.js`: optional LLM enrichment behind an env var. See
  "No LLM key required" below.

Dialogue design choices for a phone call:

- One short question at a time, skippable by keypad (press 1 for yes,
  2 for no, 9 to repeat, 0 for the Pidgin recap after the verdict).
- Questions the caller already answered in their story are skipped.
- Interruptions are respected: the agent stops, does not advance, and
  treats the next utterance as the answer.
- Unclear answers reprompt with an example, then move on after three
  tries instead of trapping the caller in a loop.
- The agent never asks for account numbers, passwords, PINs or codes, and
  says so in the greeting. If money already went, advice switches to
  bank recall, freeze and reporting steps.

## No LLM key required

The agent runs fully on the rule engine: no paid LLM API, no per-call
model cost, deterministic and testable behaviour on a live call. This was
a deliberate constraint, and it is also a feature for a safety line: the
verdict logic can be audited line by line.

If an operator later gets an API key for an OpenAI-compatible endpoint,
setting `LLM_API_KEY` enables `src/llm-adapter.js`, which asks the model
to spot known red-flag ids the regexes may have missed in unusual wording.
The model can only return ids from the existing pattern library; the
engine discards anything else, so the model cannot invent reasons, change
weights, or override the verdict. Any LLM error or timeout is swallowed
and the rule engine continues. Note that enabling it sends caller text to
that endpoint, so only enable it if you are comfortable with that flow.

## Run locally

Requirements: Node.js 18 or newer.

```bash
npm install
npm test          # 16 tests: engine flows + simulated relay websocket calls
npm run simulate  # play a full call in your terminal, no Twilio needed
npm start         # HTTP + websocket server on PORT (default 8080)
```

To take a real call on your machine, expose the server with a tunnel and
point Twilio at it:

```bash
npm start
ngrok http 8080
# Note the https host, e.g. abc123.ngrok-free.app
PUBLIC_HOST=abc123.ngrok-free.app npm start
```

Then set your Twilio number voice webhook to
`https://abc123.ngrok-free.app/voice` (HTTP POST) and call the number.
The TwiML points Conversation Relay back at `wss://<PUBLIC_HOST>/relay`.

## Environment variables

See `.env.example`. The important ones:

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP + websocket port (hosts usually set this) |
| `PUBLIC_HOST` | Public host used to build the `wss://` relay URL |
| `CONVERSATION_RELAY_URL` | Optional full websocket URL override |
| `TWILIO_ACCOUNT_SID` | Twilio account SID (not required by the code) |
| `TWILIO_AUTH_TOKEN` | Enables `X-Twilio-Signature` validation. Set in production |
| `TWILIO_TTS_PROVIDER`, `TWILIO_VOICE`, `TWILIO_LANGUAGE` | Text-to-speech settings |
| `TWILIO_TRANSCRIPTION_PROVIDER`, `TWILIO_SPEECH_MODEL` | Speech-to-text settings |
| `SILENCE_TIMEOUT_MS` | Base caller silence before a reprompt (default 25000; story stages 25s, questions 18s) |
| `LLM_API_KEY`, `LLM_API_URL`, `LLM_MODEL` | Optional LLM enrichment, off by default |

## Twilio console setup

1. Create or sign in to a Twilio account. A trial account works for
   testing; note trial calls play a trial message and can only call
   verified numbers until the account is upgraded.
2. Buy a voice-capable phone number (Console, Phone Numbers, Buy a
   number). This is the number judges and callers will dial.
3. Deploy this server somewhere with a public HTTPS host (see Deploy),
   or run it locally behind ngrok for testing.
4. On the number, set Voice Configuration: "A call comes in" webhook to
   `https://your-host/voice`, HTTP POST.
5. Set `PUBLIC_HOST=your-host` and `TWILIO_AUTH_TOKEN` in the server
   environment, then restart.
6. Call the number. You should hear the short greeting inviting your
   story. Describe a test request in full, for example: "A man called
   saying he is from my bank and told me to move money to a safe account
   right now and keep it secret." The agent reflects it back and asks if
   there is more. Say "that is all", then answer the follow-up checks.
7. If the greeting does not play, check the voice and language pair in
   the console and in Twilio error logs (error 64106 means an unsupported
   voice/language combination for the chosen provider).

## Deploy

Config files are included, nothing is deployed yet:

- `render.yaml`: Render blueprint for a free web service with health
  check at `/health`. Note free services sleep when idle, which adds
  cold-start delay to the first call; a paid always-on instance or
  `min_machines_running = 1` on Fly avoids that for judging.
- `fly.toml`: Fly.io config, one always-on machine, HTTPS forced.
- `Procfile`: Railway or any Procfile-based host (`web: npm start`).
- `Dockerfile`: container build for any Docker host.

Whichever host is used, the relay websocket must be reachable at
`wss://your-host/relay` and `PUBLIC_HOST` must match that host.

## Tests

```bash
npm test
```

16 tests, all passing at time of writing:

- Engine: likely-scam verdict with reasons and next steps, gift-card
  scam, probably-fine family request, unclear-answer reprompts, silence
  handling, interrupt not advancing dialogue, DTMF answers/repeat/Pidgin,
  already-sent recall advice, never-asks-for-secrets guard, no em dashes
  in spoken copy.
- Relay: full scam and safe calls simulated as Conversation Relay
  websocket messages (`setup`, `prompt`, `interrupt`, `dtmf`, `end` with
  handoff verdict), partial prompts ignored, TwiML webhook shape.

## Honest scope

What is real: the full Conversation Relay integration (TwiML, websocket
protocol, interrupts, DTMF, silence), the dialogue engine, scoring,
verdicts, tests, and deploy configs.

What is not done yet: the server is not deployed, no Twilio number has
been bought for it, and no live phone call has been made through it yet.
The rule engine is not a bank, not a fraud department, and not a
guarantee; it says so on the call and always pushes callers to verify
through channels they already trust. Pidgin support is a recap line, not
full Pidgin dialogue, and speech recognition is configured for English.

## Twilio documentation used

- Conversation Relay websocket messages (setup, prompt, interrupt, dtmf,
  error inbound; text, play, sendDigits, language, config, hints, end
  outbound): https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
- ConversationRelay voice configuration (ttsProvider and voice attributes,
  Google voice IDs such as en-US-Wavenet-D):
  https://www.twilio.com/docs/voice/conversationrelay/voice-configuration
- Request signature validation:
  https://www.twilio.com/docs/usage/security#validating-requests

## Licence

MIT, see `LICENSE`. Copyright (c) 2026 Emmanuel Eni.
