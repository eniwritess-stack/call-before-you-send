'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createServer } = require('../src/server');

/**
 * Simulate Twilio Conversation Relay websocket messages through full calls.
 * Message shapes follow Twilio docs:
 * https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 */

async function startServer(t) {
  const { server } = createServer({});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return server.address().port;
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
    const messages = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(msg, messages)) {
          waiters[i].resolve(msg);
          waiters.splice(i, 1);
        }
      }
    });
    ws.on('open', () =>
      resolve({
        ws,
        messages,
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        /** Wait until a text token matching `regex` has been spoken. */
        waitForText(regex, timeoutMs = 4000) {
          const spoken = () =>
            messages.filter((m) => m.type === 'text').map((m) => m.token).join(' ');
          if (regex.test(spoken())) return Promise.resolve(spoken());
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`Timed out waiting for ${regex}. Spoken so far: ${spoken()}`)),
              timeoutMs
            );
            waiters.push({
              predicate: () => regex.test(spoken()),
              resolve: () => {
                clearTimeout(timer);
                res(spoken());
              },
            });
          });
        },
        waitForEnd(timeoutMs = 12000) {
          const found = messages.find((m) => m.type === 'end');
          if (found) return Promise.resolve(found);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for end message')), timeoutMs);
            waiters.push({
              predicate: (msg) => msg.type === 'end',
              resolve: (msg) => {
                clearTimeout(timer);
                res(msg);
              },
            });
          });
        },
      })
    );
    ws.on('error', reject);
  });
}

function setup(call) {
  call.send({
    type: 'setup',
    sessionId: 'VX00000000000000000000000000000000',
    accountSid: 'AC00000000000000000000000000000000',
    callSid: 'CA00000000000000000000000000000000',
    from: '+2348000000000',
    to: '+18005550101',
    direction: 'inbound',
    callStatus: 'RINGING',
    customParameters: { app: 'call-before-you-send' },
  });
}

function prompt(call, voicePrompt) {
  call.send({ type: 'prompt', voicePrompt, lang: 'en-US', last: true });
}

test('full scam call over the relay websocket ends with likely-scam verdict', async (t) => {
  const port = await startServer(t);
  const call = await connect(port);
  t.after(() => call.ws.close());
  setup(call);

  prompt(
    call,
    'A man called saying he is from my bank security team. My account will be frozen unless I move my money to a safe account right now and keep it secret.'
  );
  await call.waitForText(/I heard you say/i);
  prompt(call, 'that is all');
  await call.waitForText(/heard your full story/i);

  // Answer follow-ups until the verdict arrives.
  for (let i = 0; i < 8; i += 1) {
    prompt(call, i < 3 ? 'yes' : 'no');
    try {
      await call.waitForText(/very likely a scam/i, 800);
      break;
    } catch (_err) {
      // Not at verdict yet, keep answering.
    }
  }
  const spoken = await call.waitForText(/very likely a scam/i);
  assert.match(spoken, /do not send/i);
  assert.match(spoken, /Pidgin/i);

  prompt(call, 'Pidgin');
  await call.waitForText(/No send that money/i);

  prompt(call, 'goodbye');
  const end = await call.waitForEnd();
  const handoff = JSON.parse(end.handoffData);
  assert.equal(handoff.verdict, 'likely-scam');
  assert.equal(handoff.reason, 'verdict-complete-caller-close');
});

test('full safe call over the relay websocket ends probably fine', async (t) => {
  const port = await startServer(t);
  const call = await connect(port);
  t.after(() => call.ws.close());
  setup(call);

  prompt(
    call,
    'My sister asked me to send her share of our mum birthday gift by normal bank transfer this week. No rush.'
  );
  await call.waitForText(/I heard you say/i);
  prompt(call, 'that is all');
  await call.waitForText(/heard your full story/i);

  // Answer each follow-up in order: channel, urgency, amount, returns,
  // stay-on-phone, verified.
  const answers = [
    'She called me on her usual number',
    'no',
    'about 50 dollars',
    'no',
    'no',
    'yes',
  ];
  for (const answer of answers) {
    prompt(call, answer);
    await new Promise((r) => setTimeout(r, 150));
  }
  const spoken = await call.waitForText(/probably fine/i);
  assert.match(spoken, /cannot guarantee/i);
});

test('interrupt message is handled and the next prompt still drives dialogue', async (t) => {
  const port = await startServer(t);
  const call = await connect(port);
  t.after(() => call.ws.close());
  setup(call);

  prompt(call, 'A stranger on WhatsApp promised guaranteed profit if I send Bitcoin today.');
  await call.waitForText(/I heard you say/i);
  prompt(call, 'that is all');
  await call.waitForText(/heard your full story/i);

  call.send({
    type: 'interrupt',
    utteranceUntilInterrupt: 'Thank you. I am already hearing several',
    durationUntilInterruptMs: 460,
  });
  // Caller now answers the pending question after barging in.
  prompt(call, 'yes');
  // Dialogue must move forward: another question or the verdict.
  const spoken = await call.waitForText(/press 1 for yes|How do they want|how much|Last check|verdict/i);
  assert.ok(spoken.length > 0);
});

test('unclear answer and dtmf digit work over the relay', async (t) => {
  const port = await startServer(t);
  const call = await connect(port);
  t.after(() => call.ws.close());
  setup(call);

  prompt(call, 'um');
  await call.waitForText(/did not catch/i);

  prompt(call, 'My landlord emailed asking for rent by bank transfer, 800 dollars.');
  await call.waitForText(/I heard you say/i);
  prompt(call, 'that is all');
  await call.waitForText(/heard your full story|Are they rushing/i);

  call.send({ type: 'dtmf', digit: '2' });
  // After a keypad no, the agent asks the next thing or repeats guidance.
  await call.waitForText(/promise you profit|stay on the phone|Last check|verdict|key press/i);
});

test('partial-only story is promoted when no final transcript arrives', async (t) => {
  const port = await startServer(t);
  const call = await connect(port);
  t.after(() => call.ws.close());
  setup(call);

  // Live-test failure shape: only partials, never a final prompt.
  call.send({ type: 'prompt', voicePrompt: 'A man called saying he is from my bank', lang: 'en-US', last: false });
  call.send({ type: 'prompt', voicePrompt: 'A man called saying he is from my bank and told me to move money to a safe account urgently', lang: 'en-US', last: false });
  const spoken = await call.waitForText(/I heard you say/i, 6000);
  assert.match(spoken, /safe account/i);

  // Late duplicate final must not be answered a second time.
  const before = call.messages.filter((m) => m.type === 'text').length;
  prompt(call, 'A man called saying he is from my bank and told me to move money to a safe account urgently.');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(call.messages.filter((m) => m.type === 'text').length, before);

  prompt(call, 'that is all');
  await call.waitForText(/heard your full story/i);
});

test('prompt without last flag is treated as final', async (t) => {
  const port = await startServer(t);
  const call = await connect(port);
  t.after(() => call.ws.close());
  setup(call);
  call.send({ type: 'prompt', voicePrompt: 'Someone on WhatsApp promised guaranteed profit if I send Bitcoin today.', lang: 'en-US' });
  await call.waitForText(/I heard you say/i);
});

test('voice webhook returns ConversationRelay TwiML with greeting', async (t) => {
  const port = await startServer(t);
  const res = await fetch(`http://127.0.0.1:${port}/voice`, { method: 'POST', body: '' });
  assert.equal(res.status, 200);
  const xml = await res.text();
  assert.match(xml, /<ConversationRelay/);
  assert.match(xml, /welcomeGreeting="Hello, this is Call Before You Send/);
  assert.match(xml, /dtmfDetection="true"/);
  assert.match(xml, /interruptible="any"/);
  assert.match(xml, /welcomeGreetingInterruptible="any"/);
  assert.match(xml, /speechTimeout="1000"/);
  assert.match(xml, /partialPrompts="true"/);
  assert.ok(!xml.includes('reportInputDuringAgentSpeech'), 'invalid boolean attr removed');
  assert.ok(!xml.includes('interruptSensitivity'), 'unproven attr removed');
  assert.match(xml, /Take your time/);
  // Without an action URL any relay session end drops the call.
  assert.match(xml, /<Connect action="https:\/\/[^"]+\/voice\/after\?attempt=0" method="POST">/);
  assert.ok(!xml.includes('—'), 'TwiML contains an em dash');
});

test('twilio error message recovers out loud and never ends the call', async (t) => {
  const port = await startServer(t);
  const call = await connect(port);
  t.after(() => call.ws.close());
  setup(call);
  prompt(call, 'A stranger on WhatsApp promised guaranteed profit if I send Bitcoin today.');
  await call.waitForText(/I heard you say/i);

  call.send({ type: 'error', description: 'TTS provider failure (simulated)' });
  const spoken = await call.waitForText(/call has not ended/i);
  assert.match(spoken, /brief problem on my side/i);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(call.messages.filter((m) => m.type === 'end').length, 0);

  // Dialogue still works after the error.
  prompt(call, 'that is all');
  await call.waitForText(/heard your full story/i);
  assert.equal(call.messages.filter((m) => m.type === 'end').length, 0);
});

test('voice/after reconnects on failure, hangs up only on explicit end', async (t) => {
  const port = await startServer(t);
  const post = (path, params) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    }).then((r) => r.text());

  // Provider failure: reconnect with a recovery greeting, attempt 1.
  let xml = await post('/voice/after?attempt=0', {
    SessionStatus: 'failed',
    ErrorCode: '64105',
  });
  assert.match(xml, /<ConversationRelay/);
  assert.match(xml, /we got cut off/i);
  assert.match(xml, /attempt=1/);
  assert.doesNotMatch(xml, /<Hangup/);

  // Mid-call failure reported as ended WITH an error code: reconnect.
  xml = await post('/voice/after?attempt=1', {
    SessionStatus: 'ended',
    ErrorCode: '64106',
  });
  assert.match(xml, /<ConversationRelay/);
  assert.match(xml, /attempt=2/);

  // Explicit goodbye: hang up, no reconnect.
  xml = await post('/voice/after?attempt=0', {
    SessionStatus: 'ended',
    HandoffData: JSON.stringify({ reason: 'caller-goodbye' }),
  });
  assert.match(xml, /<Hangup/);
  assert.doesNotMatch(xml, /<ConversationRelay/);

  // Caller already hung up: hang up.
  xml = await post('/voice/after?attempt=0', { SessionStatus: 'completed' });
  assert.match(xml, /<Hangup/);

  // Reconnect cap: a hard failure cannot loop forever.
  xml = await post('/voice/after?attempt=2', {
    SessionStatus: 'failed',
    ErrorCode: '64105',
  });
  assert.match(xml, /<Hangup/);
  assert.doesNotMatch(xml, /<ConversationRelay/);
});
