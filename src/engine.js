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

const GREETING =
  'Hello, this is Call Before You Send. I am not your bank, and I will never ask for account numbers, passwords or codes. ' +
  'Tell me, in your own words: who is asking you for money, and what did they ask you to do?';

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
const STOP_ASK = /\b(stop|end (the )?call|hang up|goodbye|bye|that'?s all|no thanks)\b/i;
const ALREADY_SENT = /\b(already (sent|paid|transferred|gave)|i (sent|paid) (it|them|the money)|money (has|is) (gone|sent))\b/i;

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
    this.stage = 'story'; // story -> questions -> verdict -> done
    this.transcript = [];
    this.flags = new Map(); // id -> flag
    this.answers = {};
    this.questionIndex = -1;
    this.currentQuestion = null;
    this.reprompts = 0;
    this.silences = 0;
    this.lastSpoken = '';
    this.interrupted = false;
    this.alreadySent = false;
    this.verdict = null;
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
      this.reprompts = 0;
      return q;
    }
    this.currentQuestion = null;
    return null;
  }

  /** Main entry: caller said something (final transcript). */
  async handleText(rawText) {
    const text = String(rawText || '').trim();
    this.silences = 0;

    if (!text || UNCLEAR.test(text)) return this.handleUnclear();

    if (STOP_ASK.test(text) && this.stage !== 'story') {
      this.stage = 'done';
      return this.reply(
        'Okay, I will end here. Remember: if anyone rushes you to send money, stop and verify first. Stay safe. Goodbye.',
        { endCall: true }
      );
    }

    if (REPEAT_ASK.test(text) && this.lastSpoken) {
      return this.reply('Of course. ' + this.lastSpoken);
    }

    if (PIDGIN_ASK.test(text) && this.stage === 'done' && this.verdict) {
      return this.reply(this.pidginRecap());
    }

    this.transcript.push(text);
    this.scan(text);
    await this.maybeLlmEnrich(text);

    if (this.stage === 'story') {
      this.stage = 'questions';
      const ack = this.acknowledge();
      const q = this.nextQuestion();
      if (!q) return this.giveVerdict(ack);
      return this.reply(ack + ' ' + q.text);
    }

    if (this.stage === 'questions' && this.currentQuestion) {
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
      return this.reply(
        'If you want, say "Pidgin" and I will recap in Pidgin. Or say "repeat" to hear the verdict again. Otherwise, stay safe, and goodbye.',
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
    return this.reply(
      'I got that key press. ' +
        (this.currentQuestion
          ? 'For this question: ' + this.currentQuestion.text
          : 'Please tell me who is asking you for money, and what they asked you to do.')
    );
  }

  /**
   * Caller talked over the agent. Twilio has already stopped playback.
   * We do not advance the dialogue; the caller's next prompt is treated as
   * their answer. We only note what was cut off so "repeat" stays honest.
   */
  handleInterrupt(utteranceUntilInterrupt) {
    this.interrupted = true;
    if (utteranceUntilInterrupt) {
      this.lastSpoken = String(utteranceUntilInterrupt);
    }
    return { replies: [], endCall: false, interrupted: true };
  }

  /** No speech detected for a while. Reprompt twice, then close politely. */
  handleSilence() {
    this.silences += 1;
    if (this.silences >= 3) {
      this.stage = 'done';
      return this.reply(
        'I have not heard anything, so I will end the call here. If someone is pressuring you to send money, stop, hang up, and call your bank on the number on your card. Goodbye.',
        { endCall: true }
      );
    }
    if (this.stage === 'story') {
      return this.reply(
        'Take your time. In your own words: who is asking you for money, and what did they ask you to do?'
      );
    }
    if (this.currentQuestion) {
      return this.reply('Still with me? ' + this.currentQuestion.text);
    }
    return this.reply('Still with me? Say "repeat" to hear that again, or "Pidgin" for a Pidgin recap.');
  }

  handleUnclear() {
    this.reprompts += 1;
    if (this.reprompts >= 3) {
      // Do not trap the caller in a loop. Move on with what we have.
      if (this.stage === 'story') {
        this.stage = 'questions';
        const q = this.nextQuestion();
        if (q) return this.reply('No problem, let me ask it differently. ' + q.text);
        return this.giveVerdict();
      }
      if (this.stage === 'questions') {
        const next = this.nextQuestion();
        if (next) return this.reply('No problem, let us move on. ' + next.text);
        return this.giveVerdict();
      }
    }
    if (this.stage === 'story') {
      return this.reply(
        'Sorry, I did not catch that. Who is asking you for money, and what did they ask you to do? For example: "My bank called and told me to move money to a safe account."'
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

  acknowledge() {
    if (this.alreadySent) {
      return 'Thank you for telling me. If money has already gone, act fast after this call: call your bank on the number on your card and ask about a recall or freeze.';
    }
    if (this.flags.size >= 3) {
      return 'Thank you. I am already hearing several warning signs, so please do not send anything yet. A few quick checks.';
    }
    if (this.flags.size >= 1) {
      return 'Thank you. I heard at least one warning sign already, so please do not send anything yet. A few quick checks.';
    }
    return 'Thank you. Let me ask a few quick checks before you send anything.';
  }

  verdictLevel() {
    const score = this.score();
    if (score >= 50) return 'likely-scam';
    if (score >= 25) return 'high-risk';
    return 'probably-fine';
  }

  giveVerdict(prefix) {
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
    parts.push('Say "Pidgin" for a short Pidgin recap, press 0 for the same, or say "repeat" to hear this again.');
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
    return { replies: [text], endCall: Boolean(opts.endCall) };
  }
}

module.exports = { ScamCheckEngine, GREETING, QUESTIONS, parseYesNo };
