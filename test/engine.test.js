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
    'that is all',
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
  await engine.handleText('that is all');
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
  await engine.handleText('that is all');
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
  // Even after repeated unclear answers, no story means no questions and
  // no verdict. The floor stays open for the caller to explain.
  assert.equal(engine.stage, 'story');
  assert.equal(engine.verdict, null);
  assert.ok(r.replies.join(' ').length > 0);
});

test('silence never ends the call, however long it lasts', async () => {
  const engine = new ScamCheckEngine();
  engine.greeting();
  let r = engine.handleSilence();
  assert.equal(r.endCall, false);
  assert.match(r.replies.join(' '), /listening/i);
  r = engine.handleSilence();
  assert.equal(r.endCall, false);
  assert.match(r.replies.join(' '), /For example/i);
  // Live bug: the third silence used to hang up. It must not, ever.
  for (let i = 0; i < 6; i += 1) {
    r = engine.handleSilence();
    assert.equal(r.endCall, false, `silence ${i + 3} ended the call`);
    assert.equal(engine.stage, 'story');
    assert.ok(r.replies.join(' ').length > 0);
  }
});

test('only an explicit goodbye ends the call, at any stage', async () => {
  const early = new ScamCheckEngine();
  early.greeting();
  const r = await early.handleText('goodbye');
  assert.equal(r.endCall, true);
  assert.equal(r.endReason, 'caller-goodbye');

  // Words like stop, hang up, bye and that is all inside a story or
  // an answer are content, not a goodbye, and must not end the call.
  const engine = new ScamCheckEngine();
  let reply = await engine.handleText(
    'A man from my bank told me to stop asking questions, not to hang up, and to move money to a safe account. He said that is all I need to do, bye for now he said.'
  );
  assert.equal(reply.endCall, false);
  assert.equal(engine.stage, 'story-more');
  reply = await engine.handleText('that is all');
  assert.equal(reply.endCall, false);
  assert.equal(engine.stage, 'questions');
  reply = await engine.handleText('stop');
  assert.equal(reply.endCall, false);
  assert.match(reply.replies.join(' '), /still here/i);
  reply = await engine.handleText('they told me not to hang up and to keep it secret, yes');
  assert.equal(reply.endCall, false);
});

test('verdict and post-verdict silence never end; explicit close does', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText(
    'A man claiming to be my bank called, told me to move money to a safe account by wire transfer right now, keep it secret, and stay on the phone.'
  );
  await engine.handleText('that is all');
  let guard = 0;
  let current;
  while (engine.stage !== 'done' && guard < 12) {
    current = await engine.handleText('yes');
    guard += 1;
  }
  assert.equal(engine.stage, 'done');
  assert.ok(engine.verdict);
  // The verdict itself must not end the call.
  assert.equal(current.endCall, false);
  assert.match(current.replies.join(' '), /stay on the line/i);
  for (let i = 0; i < 4; i += 1) {
    const r = engine.handleSilence();
    assert.equal(r.endCall, false, 'post-verdict silence ended the call');
  }
  const pidgin = await engine.handleText('Pidgin');
  assert.equal(pidgin.endCall, false);
  const close = await engine.handleText('that is all, thank you');
  assert.equal(close.endCall, true);
  assert.equal(close.endReason, 'verdict-complete-caller-close');
});

test('interrupt does not advance the dialogue', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText('A stranger on WhatsApp wants me to invest in crypto with guaranteed profit.');
  await engine.handleText('that is all');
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
  await engine.handleText('that is all');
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
  await engine.handleText('that is all');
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
  await engine.handleText('that is all');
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
  await engine.handleText('that is all');
  let guard = 0;
  while (engine.stage !== 'done' && guard < 12) {
    const r = await engine.handleText('yes');
    spoken.push(...r.replies);
    guard += 1;
  }
  spoken.push(engine.pidginRecap());
  assert.ok(!spoken.join(' ').includes('—'), 'spoken copy contains an em dash');
});

test('caller-first: greeting invites the full story and promises no early decision', async () => {
  const engine = new ScamCheckEngine();
  const greeting = engine.greeting();
  assert.match(greeting, /tell me what happened, in your own words/i);
  assert.match(greeting, /take your time/i);
  assert.match(greeting, /will not decide anything until you finish/i);
  assert.equal(engine.stage, 'story');
});

test('caller-first: complete scam story alone gets reflection, not a verdict', async () => {
  const engine = new ScamCheckEngine();
  engine.greeting();
  // Story that answers nearly every ordinary question at once. The old
  // flow could jump straight to a verdict here.
  const r = await engine.handleText(
    'A man claiming to be my bank called me on WhatsApp, told me to move 5000 dollars to a safe account by wire transfer right now, keep it secret, stay on the phone, and promised my money back with profit.'
  );
  const spoken = r.replies.join(' ');
  assert.equal(engine.stage, 'story-more');
  assert.equal(engine.verdict, null);
  assert.doesNotMatch(spoken, /my verdict|very likely a scam|warning signs/i);
  assert.match(spoken, /I heard you say/i);
  assert.match(spoken, /safe account/i);
  assert.match(spoken, /is there more you want to tell me/i);
  assert.match(spoken, /that is all/i);
});

test('caller-first: caller can add to the complaint before checks begin', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText('Someone is asking me for money and I am worried.');
  let r = await engine.handleText('He said he is from my bank and my account will be frozen today.');
  assert.equal(engine.stage, 'story-more');
  assert.match(r.replies.join(' '), /I heard you say/i);
  assert.match(r.replies.join(' '), /anything else/i);
  r = await engine.handleText('that is all');
  assert.equal(engine.stage, 'questions');
  assert.match(r.replies.join(' '), /heard your full story/i);
  assert.equal(engine.verdict, null);
});

test('caller-first: at least three follow-up checks before any verdict', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText(
    'A man claiming to be my bank called me, told me to move 5000 dollars to a safe account by wire transfer right now, keep it secret, stay on the phone, and promised profit.'
  );
  await engine.handleText('that is all');
  assert.ok(engine.questionsAsked >= 1);
  let guard = 0;
  while (engine.stage !== 'done' && guard < 12) {
    assert.equal(engine.verdict, null, 'verdict before checks finished');
    await engine.handleText('no');
    guard += 1;
  }
  assert.equal(engine.stage, 'done');
  assert.ok(engine.questionsAsked >= 3, `only ${engine.questionsAsked} checks asked`);
  assert.ok(engine.verdict);
});

test('caller-first: interrupting to add story is heard, not forced into yes/no', async () => {
  const engine = new ScamCheckEngine();
  await engine.handleText('A stranger wants me to send money.');
  await engine.handleText('that is all');
  const pending = engine.currentQuestion && engine.currentQuestion.id;
  engine.handleInterrupt('Who exactly is asking');
  const r = await engine.handleText(
    'Wait, he also told me not to tell my family and to buy gift cards today.'
  );
  assert.match(r.replies.join(' '), /thank you for adding that/i);
  assert.equal(engine.stage, 'questions');
  assert.equal(engine.currentQuestion && engine.currentQuestion.id, pending);
  assert.ok(engine.flags.has('gift-cards'));
});
