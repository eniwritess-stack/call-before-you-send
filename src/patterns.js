'use strict';

/**
 * Scam pattern library.
 *
 * Each pattern is a red flag a real scam-checker would listen for. Patterns
 * are matched against everything the caller says during the call, so a flag
 * can be raised by the opening story or by a later answer. Weights feed the
 * verdict score in engine.js. Reasons are written to be spoken aloud.
 */

const PATTERNS = [
  // Payment methods scammers love because they are hard to reverse.
  { id: 'gift-cards', weight: 30, category: 'payment',
    regex: /\b(gift\s?cards?|apple cards?|steam cards?|google play cards?|amazon cards?|prepaid cards?|vouchers?)\b/i,
    reason: 'they want payment by gift card, which real companies and banks never ask for' },
  { id: 'crypto-payment', weight: 25, category: 'payment',
    regex: /\b(bitcoin|btc|crypto|usdt|ethereum|wallet address|binance|coinbase wallet)\b/i,
    reason: 'they want payment in crypto, which cannot be reversed once sent' },
  { id: 'wire-zelle', weight: 15, category: 'payment',
    regex: /\b(wire transfer|wire the money|zelle|cash ?app|venmo|western union|moneygram|bank transfer to a (new|different) account)\b/i,
    reason: 'they want a fast, hard to reverse transfer like Zelle, Cash App or a wire' },
  { id: 'cash-mail', weight: 25, category: 'payment',
    regex: /\b(mail(ing)? (the )?cash|send cash|put cash in|envelope of cash|courier (to )?pick ?up)\b/i,
    reason: 'they want cash mailed or picked up, a classic scam payment method' },

  // Pressure tactics.
  { id: 'urgency', weight: 20, category: 'pressure',
    regex: /\b(urgent|urgently|right now|immediately|today only|within (an?|\d+) hours?|before (it is|it's) too late|act fast|hurry|deadline|expires? (today|soon)|as soon as possible|asap)\b/i,
    reason: 'they are rushing you, so you have no time to think or check' },
  { id: 'secrecy', weight: 25, category: 'pressure',
    regex: /\b(don'?t tell|do not tell|keep (it|this) (a )?secret|between (you and me|us)|nobody (else )?(must|should) know|don'?t (call|ask) (the bank|anyone|your family))\b/i,
    reason: 'they told you to keep it secret, which stops anyone from warning you' },
  { id: 'stay-on-phone', weight: 25, category: 'pressure',
    regex: /\b(stay on the (phone|line|call)|don'?t hang up|do not hang up|keep (me|them) on the (phone|line)|while i (wait|stay)|don'?t put (me|them) on hold)\b/i,
    reason: 'they want you to stay on the phone while you pay, so you cannot check with anyone' },
  { id: 'threats', weight: 25, category: 'pressure',
    regex: /\b(arrest|police (will|are)|warrant|lawsuit|sue you|court|jail|deport|account (will be )?(frozen|closed|locked)|legal action)\b/i,
    reason: 'they are threatening you with arrest, court or a frozen account' },

  // Impersonation and contact channel.
  { id: 'impersonation', weight: 20, category: 'identity',
    regex: /\b(says? (he|she|they) (is|are) (from|with)|claims? to be|pretending|posing as|bank (security|fraud) (team|department)|irs|tax (office|authority)|social security|microsoft|apple support|amazon (support|security)|paypal (support|security)|customs|embassy|government (agent|official))\b/i,
    reason: 'someone is claiming to be from a bank, a company or the government' },
  { id: 'unknown-contact', weight: 15, category: 'identity',
    regex: /\b(unknown number|stranger|never met|met (him|her|them) online|online (friend|boyfriend|girlfriend|partner)|dating (app|site)|instagram|facebook|whatsapp|telegram|text message|random (call|text|email)|unsolicited)\b/i,
    reason: 'this started with someone you do not know in real life' },
  { id: 'family-emergency', weight: 20, category: 'identity',
    regex: /\b((grandson|granddaughter|grandchild|son|daughter|brother|sister|mum|mom|dad)[^.]{0,40}(in trouble|in hospital|accident|bailed?|kidnapped?|stranded|lost (his|her|their) phone|new number|emergency)|in trouble|in hospital|had an accident|bail money|kidnapped?|stranded (abroad|overseas)|lost (his|her|their) phone|this is my new number)\b/i,
    reason: 'it is dressed up as a family emergency, which scammers fake with cloned voices' },
  { id: 'romance', weight: 20, category: 'identity',
    regex: /\b(boyfriend|girlfriend|fianc|lover|in love|dating|military (overseas|abroad)|oil rig|widow(er)?)\b/i,
    reason: 'it involves an online romance, a common setup for money requests' },

  // Too good to be true.
  { id: 'guaranteed-returns', weight: 30, category: 'offer',
    regex: /\b(guaranteed (profit|returns?|money)|double your money|triple|risk[- ]free|100% (profit|safe|guaranteed)|investment (opportunity|platform)|trading (platform|expert|mentor)|forex|binary options|profit every (day|week))\b/i,
    reason: 'they promise guaranteed or very fast profits, which no real investment can' },
  { id: 'prize-lottery', weight: 25, category: 'offer',
    regex: /\b(won|winner|prize|lottery|sweepstakes|jackpot|free money|inheritance|unclaimed (funds|money)|beneficiary)\b/i,
    reason: 'there is a prize, lottery or inheritance you never entered for' },
  { id: 'refund-overpay', weight: 25, category: 'offer',
    regex: /\b(refund|overpaid|overpayment|sent you too much|accidentally sent|reimburse|chargeback|return the (extra|difference|money))\b/i,
    reason: 'there is a refund or overpayment story, often used to make you send real money back' },
  { id: 'job-check', weight: 25, category: 'offer',
    regex: /\b(job|hired|employer|recruiter|work from home|mystery shopper|deposit (the|this|a) check|cheque|check (they|he|she) sent|buy (equipment|supplies)|training fee)\b/i,
    reason: 'it is tied to a job or a check they sent, and fake checks bounce after you spend the money' },
  { id: 'fees-to-release', weight: 25, category: 'offer',
    regex: /\b(pay (a|the) (fee|tax|charge)|release fee|processing fee|unlock (the|your)|customs fee|delivery fee|activation fee|verification fee)\b/i,
    reason: 'you must pay a fee first to release money, a prize or a package' },

  // Access requests: the most dangerous asks.
  { id: 'codes-passwords', weight: 35, category: 'access',
    regex: /\b(one[- ]time (code|password)|verification code|otp|security code|pin\b|password|passcode|code (they|he|she) sent|read (me|them) the code)\b/i,
    reason: 'they asked for a code, PIN or password, which no real bank or company will ever do' },
  { id: 'remote-access', weight: 30, category: 'access',
    regex: /\b(anydesk|teamviewer|remote access|screen ?share|install (an?|the) app|download (an?|the) app|log ?in to (my|your) (bank|account) while)\b/i,
    reason: 'they want remote access to your phone or computer, or want you to install an app' },
  { id: 'tech-support', weight: 20, category: 'access',
    regex: /\b(virus|hacked|computer (is|was) (infected|compromised)|tech support|technical support|pop[- ]?up|warning on (my|the) (screen|computer))\b/i,
    reason: 'it started as a tech support or virus warning, a common fake' },
  { id: 'move-money-safe', weight: 30, category: 'access',
    regex: /\b(move (your|the) money|safe account|protect your (money|savings)|new account (they|he|she) (gave|opened)|transfer (it|everything) to (keep|protect))\b/i,
    reason: 'they want you to move your money to a so-called safe account, which banks never ask' },
];

module.exports = { PATTERNS };
