'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ScamCheckEngine } = require('../src/engine');

async function drive(engine, lines) {
  const replies = [];
  for (const line of lines) {
    const result = await engine.handleText(line);
    replies.push(...result.replies);
  }
  return { replies };
}

test('scam story reaches a likely-scam verdict with reasons and next steps', async () => {
  const engine = new ScamCheckEngine();
  engine.greeting();
  const result = await drive(engine, [
    'A man called me saying he is from my bank security team. He said my account will be frozen and I must move my money to a safe account right now, and not tell anyone.',
    'yes', // urgency/secrecy follow-up if asked, otherwise next yes/no
    'yes',
    'yes',
    'no',
    'no',
    'no',
  ]);
  // Keep answering no until the verdict, in case question count varies.
  let guard = 0;
  const allReplies = [...result.replies];
  while (engine.stage !== 'done' && guard < 10) {
    const current = await engine.handleText('no');
    allReplies.push(...current.replies);
    guard += 1;
  }
  const spoken = allReplies.join(' ');
  assert.equal(engine.verdict.level, 'likely-scam');
  assert.match(spoken, /very likely a scam/i);
  assert.match(spoken, /do not send/i);
  assert.match(spoken, /number on your (bank )?card/i);
  assert.ok(engine.score() >= 50, `score ${engine.score()}`);
});

test('gift card plus secrecy plus stay-on-phone is a scam even with short answers', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText(
    'Someone from Amazon support texted me and told me to buy gift cards and stay on the phone while I read the numbers, and keep it secret.'
  );
  let guard = 0;
  while (engine.stage !== 'done' && guard < 12) {
    await engine.handleText(guard % 2 ? 'no' : 'yes');
    guard += 1;
  }
  assert.equal(engine.stage, 'done');
  assert.equal(engine.verdict.level, 'likely-scam');
  assert.ok(engine.flags.has('gift-cards'));
  assert.ok(engine.flags.has('secrecy'));
});

test('ordinary family request with verification is probably fine', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText(
    'My sister asked me to send her share of our mum birthday gift by normal bank transfer this week. No rush at all.'
  );
  let guard = 0;
  let current;
  while (engine.stage !== 'done' && guard < 12) {
    // Answer no to pressure/profit questions, yes to verified.
    const q = engine.currentQuestion;
    const answer = q && q.id === 'verified' ? 'yes' : q && q.yesNo ? 'no' : 'my sister, by bank transfer, about 50 dollars';
    current = await engine.handleText(answer);
    guard += 1;
  }
  assert.equal(engine.verdict.level, 'probably-fine');
  assert.match(current.replies.join(' '), /probably fine/i);
  assert.match(current.replies.join(' '), /cannot guarantee/i);
});

test('unclear answers reprompt, then move on instead of looping forever', async () => {
  const engine = new ScamCheckEngine();
  let r = await engine.handleText('um');
  assert.match(r.replies.join(' '), /did not catch/i);
  r = await engine.handleText('huh');
  assert.match(r.replies.join(' '), /did not catch/i);
  r = await engine.handleText('what');
  // Third unclear answer moves to questions instead of trapping the caller.
  assert.equal(engine.stage, 'questions');
  assert.ok(r.replies.join(' ').length > 0);
});

test('silence reprompts twice then ends politely', async () => {
  const engine = new ScamCheckEngine();
  engine.greeting();
  let r = engine.handleSilence();
  assert.equal(r.endCall, false);
  r = engine.handleSilence();
  assert.equal(r.endCall, false);
  r = engine.handleSilence();
  assert.equal(r.endCall, true);
  assert.match(r.replies.join(' '), /goodbye/i);
});

test('interrupt does not advance the dialogue', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText('A stranger on WhatsApp wants me to invest in crypto with guaranteed profit.');
  const stageBefore = engine.stage;
  const questionBefore = engine.currentQuestion && engine.currentQuestion.id;
  const r = engine.handleInterrupt('Thank you. I am already hearing several');
  assert.deepEqual(r.replies, []);
  assert.equal(engine.stage, stageBefore);
  assert.equal(engine.currentQuestion && engine.currentQuestion.id, questionBefore);
});

test('dtmf 1 and 2 answer yes/no questions, 9 repeats, 0 gives Pidgin after verdict', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText('My landlord emailed asking for rent by bank transfer.');
  // Walk to a yes/no question.
  let guard = 0;
  while (!(engine.currentQuestion && engine.currentQuestion.yesNo) && guard < 10) {
    await engine.handleText('my landlord, by email, bank transfer, 800 dollars');
    guard += 1;
  }
  assert.ok(engine.currentQuestion && engine.currentQuestion.yesNo);
  const before = engine.currentQuestion.id;
  await engine.handleDtmf('2');
  assert.notEqual(engine.currentQuestion && engine.currentQuestion.id, before);

  const repeat = await engine.handleDtmf('9');
  assert.match(repeat.replies.join(' '), /of course/i);

  guard = 0;
  while (engine.stage !== 'done' && guard < 12) {
    await engine.handleDtmf('2');
    guard += 1;
  }
  assert.equal(engine.stage, 'done');
  const pidgin = await engine.handleDtmf('0');
  assert.match(pidgin.replies.join(' '), /Pidgin recap/i);
});

test('already-sent caller gets bank recall advice', async () => {
  const engine = new ScamCheckEngine();
  const r = await engine.handleText(
    'A man claiming to be from the IRS threatened me with arrest and I already sent the money by wire transfer.'
  );
  assert.match(r.replies.join(' '), /already gone|recall|freeze/i);
  let guard = 0;
  let current = r;
  while (engine.stage !== 'done' && guard < 12) {
    current = await engine.handleText('yes');
    guard += 1;
  }
  assert.match(current.replies.join(' '), /call your bank now/i);
});

test('engine never asks for account numbers, passwords or codes', async () => {
  const engine = new ScamCheckEngine();
  const spoken = [engine.greeting()];
  await engine.handleText('Someone wants me to pay a fee to release my lottery prize.');
  let guard = 0;
  while (engine.stage !== 'done' && guard < 12) {
    const r = await engine.handleText('yes');
    spoken.push(...r.replies);
    guard += 1;
  }
  const all = spoken.join(' ');
  // The disclaimer and safety advice mention these words only to say never
  // share them. There must be no request to provide them.
  assert.doesNotMatch(all, /(tell|give|share|read) me your (account|password|pin|code)/i);
  assert.doesNotMatch(all, /what is your (account|password|pin)/i);
  assert.match(all, /never ask for account numbers, passwords or codes/i);
});

test('no em dashes in spoken copy', async () => {
  const engine = new ScamCheckEngine();
  const spoken = [engine.greeting()];
  await engine.handleText('A stranger promised guaranteed profit if I send Bitcoin today.');
  let guard = 0;
  while (engine.stage !== 'done' && guard < 12) {
    const r = await engine.handleText('yes');
    spoken.push(...r.replies);
    guard += 1;
  }
  spoken.push(engine.pidginRecap());
  assert.ok(!spoken.join(' ').includes('—'), 'spoken copy contains an em dash');
});
