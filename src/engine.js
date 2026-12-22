'use strict';

const { PATTERNS } = require('./patterns');

/**
 * Rule-based dialogue engine for Call Before You Send.
 *
 * No LLM key is required. The engine listens to the caller's story, scores
 * scam red flags from patterns.js, asks short follow-up questions one at a
 * time (skipping anything the caller already told us), then gives a plain
 * English verdict with reasons, safe next steps and a Pidgin recap.
 *
 * The engine is transport-agnostic: feed it caller text with handleText(),
 * keypad digits with handleDtmf(), interruptions with handleInterrupt() and
 * silence with handleSilence(). It returns an array of reply strings to be
 * spoken, plus flags (endCall) for the transport layer.
 *
 * An optional LLM adapter (llm-adapter.js) can enrich flag extraction when
 * the operator provides a key, but the rule engine stays authoritative for
 * the verdict so behaviour is testable and predictable on a live call.
 */

// Caller-first greeting: short, then hand the floor to the caller. The
// agent must hear the full complaint before it asks checks or concludes.
const GREETING =
  'Hello, this is Call Before You Send. I am not your bank, and I will never ask for account numbers, passwords or codes. ' +
  'Please tell me what happened, in your own words. Take your time. I am listening, and I will not decide anything until you finish.';

// A verdict is never allowed on the opening story alone. At least this
// many follow-up checks must be asked first, even when the story already
// seems to answer them (they are then asked as confirmations).
const MIN_FOLLOWUPS = 3;

// Key checks used as confirmations when the story already covers the
// ordinary questions, so the minimum above is always reachable.
const CONFIRM_QUESTIONS = [
  {
    id: 'confirm-urgency',
    text: 'Just to confirm from your story: are they rushing you, or telling you to keep this secret? Say yes or no, or press 1 for yes and 2 for no.',
    yesNo: true,
    onYes: ['urgency'],
  },
  {
    id: 'confirm-stayOnPhone',
    text: 'And to confirm: are they pressuring you to stay on the phone with them while you pay? Say yes or no, or press 1 for yes and 2 for no.',
    yesNo: true,
    onYes: ['stay-on-phone'],
  },
  {
    id: 'confirm-verified',
    text: 'Last confirmation. Have you verified this yourself, for example by calling the person or company back on a number you already trust? Say yes or no, or press 1 for yes and 2 for no.',
    yesNo: true,
    onNo: ['unverified'],
  },
];

const QUESTIONS = [
  {
    id: 'who',
    text: 'Who exactly is asking for the money? For example, a family member, your bank, a company, or someone you met online?',
    // Skip if the story already names a requester type.
    known: /\b(my (son|daughter|brother|sister|mum|mom|dad|friend|boyfriend|girlfriend|boss|employer)|bank|irs|police|company|amazon|paypal|microsoft|apple|stranger|online|recruiter|landlord|agent|officer)\b/i,
  },
  {
    id: 'channel',
    text: 'How did they contact you? A phone call, a text, WhatsApp, email, or social media?',
    known: /\b(called|calling|phone call|text(ed)?|sms|whatsapp|telegram|email|instagram|facebook|letter|voicemail)\b/i,
  },
  {
    id: 'urgency',
    text: 'Are they rushing you, or telling you to keep this secret? You can say yes, no, or press 1 for yes and 2 for no.',
    yesNo: true,
    onYes: ['urgency'],
  },
  {
    id: 'payment',
    text: 'How do they want to be paid? For example Zelle, wire transfer, gift cards, crypto, or a normal bank transfer?',
    known: /\b(zelle|wire|gift\s?cards?|bitcoin|crypto|usdt|cash ?app|venmo|bank transfer|western union|moneygram|cash|check|cheque)\b/i,
  },
  {
    id: 'amount',
    text: 'About how much money are they asking for?',
    known: /(\$|£|€|₦|naira|dollars?|pounds?)\s?[\d,]+|[\d,]+\s?(dollars?|naira|pounds?|usd|ngn)/i,
  },
  {
    id: 'returns',
    text: 'Did they promise you profit, a prize, or money back if you pay? Say yes or no, or press 1 for yes and 2 for no.',
    yesNo: true,
    onYes: ['guaranteed-returns'],
  },
  {
    id: 'stayOnPhone',
    text: 'Are they pressuring you to stay on the phone with them while you pay, or not to hang up? Say yes or no, or press 1 for yes and 2 for no.',
    yesNo: true,
    onYes: ['stay-on-phone'],
  },
  {
    id: 'verified',
    text: 'Last check. Have you verified this yourself, for example by calling the person or company back on a number you already trust? Say yes or no, or press 1 for yes and 2 for no.',
    yesNo: true,
    onNo: ['unverified'],
  },
];

const EXTRA_FLAGS = {
  unverified: {
    id: 'unverified', weight: 10,
    reason: 'you have not yet checked this through a number or channel you already trust',
  },
};

const YES = /\b(yes|yeah|yep|yup|correct|true|they (are|did|do)|he (is|did)|she (is|did)|uh[- ]?huh|affirmative)\b/i;
const NO = /\b(no|nope|nah|not really|never|they (are not|did not|didn'?t|don'?t)|he (is not|didn'?t)|she (is not|didn'?t)|negative)\b/i;
const UNCLEAR = /^(\s|um+|uh+|erm+|hmm+|i don'?t know|not sure|maybe|what|huh|sorry|pardon|repeat)[\s.?!]*$/i;
const PIDGIN_ASK = /\b(pidgin|naija|broken english)\b/i;
const REPEAT_ASK = /\b(repeat|say (that|it) again|come again|didn'?t (hear|catch)|what did you say)\b/i;
// The call may ONLY end when the caller explicitly says goodbye / asks
// to end, or after a complete verdict when the caller explicitly closes.
// A broad pattern here was a live bug: ordinary answers containing
// "stop", "hang up", "bye" or "that's all" (for example "they told me
// not to hang up") ended the call mid-conversation. So an explicit
// goodbye must be a short utterance that is itself the goodbye, never
// a word buried in a story or an answer.
const GOODBYE_PHRASE =
  /^(please )?(goodbye|bye|bye bye|end (the )?call|hang up|i (want|need|have) to (go|hang up|end( the call)?)|i'?m (going|done),? (thanks|thank you|goodbye)|(that'?s|that is) all,? (thanks|thank you|goodbye)|thank(s| you),? goodbye|no thanks,? goodbye|okay,? goodbye|ok,? goodbye)[.! ]*$/i;
// After a verdict, these short closings also count as the caller
// explicitly closing the conversation.
const POST_VERDICT_CLOSE =
  /^(that'?s (all|it|everything)|that is (all|it|everything)|no thanks|no thank you|thank(s| you)( very much)?|i'?m done|done|finished|nothing (else|more)|no more)[.! ]*$/i;

function isExplicitGoodbye(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (GOODBYE_PHRASE.test(t)) return true;
  // "Okay thank you, goodbye" style: the word goodbye in a short
  // utterance is a goodbye. In a long story it is just a word.
  const words = t.split(/\s+/).filter(Boolean).length;
  return words <= 8 && /\bgoodbye\b/i.test(t);
}
const ALREADY_SENT = /\b(already (sent|paid|transferred|gave)|i (sent|paid) (it|them|the money)|money (has|is) (gone|sent))\b/i;
// Caller signals they have finished telling their story.
const STORY_DONE = /^(that'?s (all|it|everything)|that is (all|it|everything)|i'?m done|i am done|done|finished|nothing (else|more)|no more|no,? that'?s (all|it)|correct|that'?s right|yes,? that'?s (all|right|correct)|go ahead|continue|ask (me|your questions)|you can ask)\b/i;

function parseYesNo(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const yes = YES.test(t);
  const no = NO.test(t);
  if (yes && !no) return true;
  if (no && !yes) return false;
  return null;
}

class ScamCheckEngine {
  constructor(options = {}) {
    this.llm = options.llm || null; // optional adapter, see llm-adapter.js
    this.reset();
  }

  reset() {
    // story -> story-more (caller adds / confirms finished) -> questions
    // -> verdict -> done. The caller always speaks first, in full.
    this.stage = 'story';
    this.transcript = [];
    this.storyParts = []; // caller's own story turns, before any checks
    this.storyAdditions = 0;
    this.flags = new Map(); // id -> flag
    this.answers = {};
    this.questionIndex = -1;
    this.confirmIndex = -1;
    this.questionsAsked = 0;
    this.currentQuestion = null;
    this.reprompts = 0;
    this.silences = 0;
    this.lastSpoken = '';
    this.interrupted = false;
    this.awaitingCallerAfterInterrupt = false;
    this.alreadySent = false;
    this.verdict = null;
    // Set only on the two allowed endings: 'caller-goodbye' or
    // 'verdict-complete-caller-close'. The relay refuses to send the
    // Twilio end message without one of these.
    this.endReason = null;
  }

  greeting() {
    this.lastSpoken = GREETING;
    return GREETING;
  }

  score() {
    let total = 0;
    for (const flag of this.flags.values()) total += flag.weight;
    return total;
  }

  addFlag(flag) {
    if (flag && !this.flags.has(flag.id)) this.flags.set(flag.id, flag);
  }

  /** Scan any caller text for red-flag patterns. Returns newly found flags. */
  scan(text) {
    const found = [];
    for (const pattern of PATTERNS) {
      if (pattern.regex.test(text) && !this.flags.has(pattern.id)) {
        this.addFlag(pattern);
        found.push(pattern);
      }
    }
    if (ALREADY_SENT.test(text)) this.alreadySent = true;
    return found;
  }

  async maybeLlmEnrich(text) {
    if (!this.llm || !this.llm.enabled) return;
    try {
      const extra = await this.llm.extractFlags(text, [...this.flags.keys()]);
      for (const flag of extra || []) {
        // Only accept flags that map to known pattern ids, so an LLM can
        // never invent a reason or change the scoring rules.
        const known = PATTERNS.find((p) => p.id === flag.id) || EXTRA_FLAGS[flag.id];
        if (known) this.addFlag(known);
      }
    } catch (_err) {
      // Rule engine continues without the LLM. Never fail a live call.
    }
  }

  nextQuestion() {
    const story = this.transcript.join(' ');
    while (this.questionIndex + 1 < QUESTIONS.length) {
      this.questionIndex += 1;
      const q = QUESTIONS[this.questionIndex];
      if (q.known && q.known.test(story)) continue;
      // Skip a yes/no question if its flag is already raised by the story.
      if (q.onYes && q.onYes.some((id) => this.flags.has(id))) continue;
      this.currentQuestion = q;
      this.questionsAsked += 1;
      this.reprompts = 0;
      return q;
    }
    // Ordinary questions exhausted. If fewer than MIN_FOLLOWUPS checks
    // have been asked, the story alone must not produce a verdict, so
    // ask the key checks as confirmations of what the caller said.
    while (
      this.questionsAsked < MIN_FOLLOWUPS &&
      this.confirmIndex + 1 < CONFIRM_QUESTIONS.length
    ) {
      this.confirmIndex += 1;
      const q = CONFIRM_QUESTIONS[this.confirmIndex];
      if (this.answers[q.id] !== undefined) continue;
      this.currentQuestion = q;
      this.questionsAsked += 1;
      this.reprompts = 0;
      return q;
    }
    this.currentQuestion = null;
    return null;
  }

  /** True only when a verdict is allowed: story heard + key checks asked. */
  readyForVerdict() {
    return this.storyParts.length > 0 && this.questionsAsked >= MIN_FOLLOWUPS;
  }

  /** Main entry: caller said something (final transcript). */
  async handleText(rawText) {
    const text = String(rawText || '').trim();
    this.silences = 0;

    if (!text || UNCLEAR.test(text)) return this.handleUnclear();

    // Allowed ending 1: the caller explicitly says goodbye, at any
    // stage. Nothing else in this engine may end the call.
    if (isExplicitGoodbye(text)) {
      this.endReason =
        this.stage === 'done' && this.verdict
          ? 'verdict-complete-caller-close'
          : 'caller-goodbye';
      this.stage = 'done';
      return this.reply(
        this.verdict
          ? 'Thank you for calling. Stay safe. Goodbye.'
          : 'Okay. Remember: if anyone rushes you to send money, stop and verify first. Stay safe. Goodbye.',
        { endCall: true, endReason: this.endReason }
      );
    }

    // Allowed ending 2: verdict already given in full, and the caller
    // explicitly closes ("that is all", "no thanks", "thank you").
    if (this.stage === 'done' && this.verdict && POST_VERDICT_CLOSE.test(text)) {
      this.endReason = 'verdict-complete-caller-close';
      return this.reply('Thank you for calling. Stay safe. Goodbye.', {
        endCall: true,
        endReason: this.endReason,
      });
    }

    // A bare "stop" is not a goodbye. It usually means stop talking,
    // so check what they want instead of hanging up on them.
    if (/^(please )?stop[.! ]*$/i.test(text)) {
      return this.reply(
        'Okay, I will pause. I am still here whenever you are ready. ' +
          this.stagePrompt()
      );
    }

    if (REPEAT_ASK.test(text) && this.lastSpoken && this.stage !== 'story') {
      return this.reply('Of course. ' + this.lastSpoken);
    }

    if (PIDGIN_ASK.test(text) && this.stage === 'done' && this.verdict) {
      return this.reply(this.pidginRecap());
    }

    const interruptedTurn = this.awaitingCallerAfterInterrupt;
    this.awaitingCallerAfterInterrupt = false;

    this.transcript.push(text);
    this.scan(text);
    await this.maybeLlmEnrich(text);

    if (this.stage === 'story') {
      // Caller speaks first, in full. Reflect what they said and invite
      // anything else before any check question or conclusion.
      this.storyParts.push(text);
      this.stage = 'story-more';
      this.reprompts = 0;
      return this.reply(
        this.reflectStory(text) +
          ' Before I ask anything, is there more you want to tell me? ' +
          'Please add anything else, or say "that is all" when you have finished.'
      );
    }

    if (this.stage === 'story-more') {
      if (STORY_DONE.test(text)) {
        return this.startQuestions(
          'Thank you, I have heard your full story. Now I will ask a few short checks, one at a time, before I give you any advice.'
        );
      }
      if (/^(yes|yeah|yep)$/i.test(text)) {
        return this.reply(
          'Please go ahead, I am listening. Tell me the rest, or say "that is all" when you have finished.'
        );
      }
      // Anything else is the caller adding to their complaint. Hear it,
      // reflect it, and only move on after a couple of additions so the
      // call cannot loop forever.
      this.storyParts.push(text);
      this.storyAdditions += 1;
      if (this.storyAdditions >= 2) {
        return this.startQuestions(
          this.reflectStory(text) +
            ' Thank you, I have added that to your story. Now a few short checks, one at a time, before I give you any advice.'
        );
      }
      return this.reply(
        this.reflectStory(text) +
          ' Is there anything else you want to add? Please tell me more, or say "that is all" when you have finished.'
      );
    }

    if (this.stage === 'questions' && this.currentQuestion) {
      // Caller barged in to add to their complaint rather than answer.
      // A longer statement that is not a yes/no is heard as more story,
      // then the pending check is asked again. Never force it into an
      // answer it is not.
      const wordCount = text.split(/\s+/).filter(Boolean).length;
      if (
        interruptedTurn &&
        wordCount >= 6 &&
        parseYesNo(text) === null &&
        !STORY_DONE.test(text)
      ) {
        this.storyParts.push(text);
        return this.reply(
          this.reflectStory(text) +
            ' Thank you for adding that. Back to my check: ' +
            this.currentQuestion.text
        );
      }
      const q = this.currentQuestion;
      if (q.yesNo) {
        const answer = parseYesNo(text);
        if (answer === null) return this.handleUnclear();
        this.answers[q.id] = answer;
        if (answer && q.onYes) {
          for (const id of q.onYes) {
            this.addFlag(PATTERNS.find((p) => p.id === id) || EXTRA_FLAGS[id]);
          }
        }
        if (!answer && q.onNo) {
          for (const id of q.onNo) this.addFlag(EXTRA_FLAGS[id]);
        }
      } else {
        this.answers[q.id] = text;
      }
      const next = this.nextQuestion();
      if (!next) return this.giveVerdict();
      return this.reply(next.text);
    }

    if (this.stage === 'done') {
      if (PIDGIN_ASK.test(text)) return this.reply(this.pidginRecap());
      // The verdict alone never ends the call. Stay on the line until
      // the caller explicitly closes.
      return this.reply(
        'I am still here. Say "Pidgin" for a Pidgin recap, "repeat" to hear the verdict again, or "goodbye" when you are ready to end.',
        { endCall: false }
      );
    }

    return this.handleUnclear();
  }

  /** Keypad digit. 1 = yes, 2 = no, 9 = repeat, 0 = Pidgin recap after verdict. */
  async handleDtmf(digit) {
    this.silences = 0;
    if (digit === '9' && this.lastSpoken) {
      return this.reply('Of course. ' + this.lastSpoken);
    }
    if (digit === '0' && this.stage === 'done' && this.verdict) {
      return this.reply(this.pidginRecap());
    }
    if (this.stage === 'questions' && this.currentQuestion && this.currentQuestion.yesNo) {
      if (digit === '1') return this.handleText('yes');
      if (digit === '2') return this.handleText('no');
    }
    if (this.stage === 'story' || this.stage === 'story-more') {
      return this.reply(
        'I am listening. Please tell me what happened in your own words, and say "that is all" when you have finished.'
      );
    }
    return this.reply(
      'I got that key press. ' +
        (this.currentQuestion
          ? 'For this question: ' + this.currentQuestion.text
          : 'Please tell me what happened, in your own words.')
    );
  }

  /**
   * Caller talked over the agent. Twilio has already stopped playback.
   * The caller has the floor: do not advance, do not answer over them,
   * and treat their next prompt as them speaking first (see handleText).
   * We only note what was cut off so "repeat" stays honest.
   */
  handleInterrupt(utteranceUntilInterrupt) {
    this.interrupted = true;
    this.awaitingCallerAfterInterrupt = true;
    this.silences = 0;
    if (utteranceUntilInterrupt) {
      this.lastSpoken = String(utteranceUntilInterrupt);
    }
    return { replies: [], endCall: false, interrupted: true };
  }

  /**
   * Patient silence handling. The relay waits a long time before calling
   * this (see relay.js), and story stages get an extra chance, because
   * a caller gathering their thoughts is not a caller who has finished.
   */
  handleSilence() {
    this.silences += 1;
    // Silence NEVER ends the call. Live test 22 Dec 2026: the old
    // three-silence limit hung up on a caller whose speech was not
    // registering, which felt like the call "kept ending". Reprompt
    // gently, vary the wording, and stay on the line. The relay
    // backs off the interval between reprompts.
    if (this.stage === 'story-more' && this.silences >= 2) {
      // Story already heard, so moving to checks is safe. This is
      // progress, not an ending.
      return this.startQuestions(
        'Thank you, I have heard your story. Now a few short checks, one at a time, before I give you any advice.'
      );
    }
    if (this.stage === 'story') {
      if (this.silences % 2 === 0) {
        return this.reply(
          'Please tell me in one or two sentences. For example: "My bank called and told me to move money to a safe account." What happened to you?'
        );
      }
      return this.reply(
        'I am still here, and I am listening. Take your time, then tell me what happened, in your own words.'
      );
    }
    if (this.stage === 'story-more') {
      return this.reply(
        'Take your time. Please add anything else about what happened, or say "that is all" when you have finished, and then I will ask a few short checks.'
      );
    }
    if (this.stage === 'done') {
      return this.reply(
        'I am still here. Say "Pidgin" for a Pidgin recap, "repeat" to hear the verdict again, or "goodbye" when you are ready to end.'
      );
    }
    if (this.currentQuestion) {
      return this.reply('Still with me? Take your time. ' + this.currentQuestion.text);
    }
    return this.reply('Still with me? ' + this.stagePrompt());
  }

  /** Where the conversation is, as a prompt the caller can answer. */
  stagePrompt() {
    if (this.stage === 'story') {
      return 'Please tell me what happened, in your own words. Take your time.';
    }
    if (this.stage === 'story-more') {
      return 'Please add anything else about what happened, or say "that is all" when you have finished.';
    }
    if (this.stage === 'questions' && this.currentQuestion) {
      return this.currentQuestion.text;
    }
    if (this.stage === 'done') {
      return 'Say "Pidgin" for a Pidgin recap, "repeat" to hear the verdict again, or "goodbye" when you are ready to end.';
    }
    return 'Please tell me what happened, in your own words.';
  }

  /** Spoken after a transport or provider error. Never an ending. */
  recoveryPrompt() {
    return (
      'Sorry, I had a brief problem on my side. I am still here, and the call has not ended. ' +
      this.stagePrompt()
    );
  }

  handleUnclear() {
    this.reprompts += 1;
    if (this.reprompts >= 3) {
      // Do not trap the caller in a loop, but never conclude without
      // hearing their story. In story stage, keep the floor open.
      if (this.stage === 'story') {
        this.reprompts = 0;
        return this.reply(
          'No problem, take your time. I am listening. When you are ready, tell me what happened, in your own words. For example, who contacted you, and what are they asking you to do?'
        );
      }
      if (this.stage === 'story-more') {
        return this.startQuestions(
          'Thank you, I have heard your story. Now a few short checks, one at a time, before I give you any advice.'
        );
      }
      if (this.stage === 'questions') {
        const next = this.nextQuestion();
        if (next) return this.reply('No problem, let us move on. ' + next.text);
        return this.giveVerdict();
      }
    }
    if (this.stage === 'story') {
      return this.reply(
        'Sorry, I did not catch that. Please tell me what happened, in your own words. Take your time. For example: "My bank called and told me to move money to a safe account."'
      );
    }
    if (this.stage === 'story-more') {
      return this.reply(
        'Sorry, I did not catch that. Please add anything else about what happened, or say "that is all" when you have finished.'
      );
    }
    if (this.currentQuestion) {
      const hint = this.currentQuestion.yesNo
        ? ' A simple yes or no is fine, or press 1 for yes and 2 for no.'
        : '';
      return this.reply('Sorry, I did not catch that.' + hint + ' ' + this.currentQuestion.text);
    }
    return this.reply('Sorry, I did not catch that. Say "repeat" to hear the verdict again.');
  }

  /**
   * Reflect the caller's own words back, without concluding anything.
   * Hearing their complaint played back is how the caller knows they
   * were actually heard before any check or advice.
   */
  reflectStory(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').replace(/"/g, '').trim();
    const heard = clean.length > 220 ? clean.slice(0, 217).trimEnd() + '...' : clean;
    let ack = 'Thank you for explaining. I heard you say: "' + heard + '"';
    if (!/[.!?]$/.test(heard)) ack += '.';
    if (this.alreadySent) {
      ack +=
        ' If money has already gone, please act fast after this call: call your bank on the number on your card and ask about a recall or freeze.';
    }
    return ack;
  }

  /** Story is finished. Only now may check questions begin. */
  startQuestions(prefix) {
    this.stage = 'questions';
    this.reprompts = 0;
    const q = this.nextQuestion();
    if (!q) return this.giveVerdict(prefix);
    return this.reply((prefix ? prefix + ' ' : '') + q.text);
  }

  verdictLevel() {
    const score = this.score();
    if (score >= 50) return 'likely-scam';
    if (score >= 25) return 'high-risk';
    return 'probably-fine';
  }

  giveVerdict(prefix) {
    // Hard gate: never conclude before the caller has told their story
    // and at least MIN_FOLLOWUPS key checks have been asked.
    if (!this.readyForVerdict()) {
      if (this.storyParts.length === 0) {
        this.stage = 'story';
        return this.reply(
          'Before I can advise you, please tell me what happened, in your own words. Take your time. I am listening.'
        );
      }
      return this.startQuestions(
        prefix ||
          'Thank you, I have heard your story. A few short checks first, before I give you any advice.'
      );
    }
    this.stage = 'done';
    const level = this.verdictLevel();
    const reasons = [...this.flags.values()]
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 4)
      .map((f) => f.reason);
    this.verdict = { level, score: this.score(), reasons };

    const parts = [];
    if (prefix) parts.push(prefix);

    if (level === 'likely-scam') {
      parts.push('My verdict: this is very likely a scam. Please do not send the money.');
    } else if (level === 'high-risk') {
      parts.push('My verdict: this is high risk. Do not send anything until you have verified it yourself.');
    } else {
      parts.push(
        'My verdict: this sounds probably fine, but I cannot guarantee it. Still verify before you send, especially for large amounts.'
      );
    }

    if (reasons.length) {
      parts.push('Here is why: ' + reasons.join('; ') + '.');
    } else {
      parts.push('I did not hear the usual scam warning signs in what you told me.');
    }

    parts.push(this.nextSteps(level));
    parts.push('Say "Pidgin" for a short Pidgin recap, press 0 for the same, "repeat" to hear this again, or "goodbye" when you are ready to end. I will stay on the line until you do.');
    return this.reply(parts.join(' '));
  }

  nextSteps(level) {
    if (this.alreadySent) {
      return (
        'Safe next steps: call your bank now on the number on your card, tell them it may be fraud, and ask about a recall, freeze or dispute. ' +
        'Keep every message and receipt, change passwords they may have seen, and report it to your local police or fraud reporting line.'
      );
    }
    if (level === 'probably-fine') {
      return (
        'Safe next steps: confirm the details through a channel you already trust, double-check the account name and number character by character, ' +
        'and never share codes or passwords with anyone.'
      );
    }
    return (
      'Safe next steps: stop, do not pay, and hang up on them. Call the person or company back on a number you already trust, like the number on your bank card or their official website. ' +
      'Never share one-time codes, PINs or passwords. If you are worried about your account, call your bank directly and ask them to check it.'
    );
  }

  pidginRecap() {
    const level = this.verdict ? this.verdict.level : this.verdictLevel();
    if (level === 'likely-scam') {
      return 'Pidgin recap: No send that money o. This thing be like scam well well. Hang up, then call your bank or the person for number wey you already trust. No give anybody code or password.';
    }
    if (level === 'high-risk') {
      return 'Pidgin recap: Abeg, hold on first. This matter get as e be. No send money until you don confirm am yourself for number wey you trust. No give anybody code or password.';
    }
    return 'Pidgin recap: E be like say this one fit dey okay, but still confirm well well before you send. Check the account name and number, and no give anybody code or password.';
  }

  reply(text, opts = {}) {
    this.lastSpoken = text;
    return {
      replies: [text],
      endCall: Boolean(opts.endCall),
      endReason: opts.endCall ? opts.endReason || this.endReason : null,
    };
  }
}

module.exports = {
  ScamCheckEngine, GREETING, QUESTIONS, CONFIRM_QUESTIONS, MIN_FOLLOWUPS,
  parseYesNo, isExplicitGoodbye,
};
