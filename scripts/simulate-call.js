'use strict';

/**
 * Simulate a full call in the terminal, no Twilio account needed.
 * Usage: npm run simulate
 * Type answers as the caller. Type "dtmf:1" for a keypad press,
 * "interrupt" to simulate barging in, "silence" to say nothing.
 */

const readline = require('readline');
const { ScamCheckEngine } = require('../src/engine');

const engine = new ScamCheckEngine();
console.log('AGENT:', engine.greeting());

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'CALLER: ' });
rl.prompt();

rl.on('line', async (line) => {
  const text = line.trim();
  let result;
  if (text.toLowerCase() === 'interrupt') {
    result = engine.handleInterrupt(engine.lastSpoken);
    console.log('(you interrupted the agent; it stopped and is listening)');
  } else if (text.toLowerCase() === 'silence') {
    result = engine.handleSilence();
  } else if (text.toLowerCase().startsWith('dtmf:')) {
    result = await engine.handleDtmf(text.slice(5).trim());
  } else {
    result = await engine.handleText(text);
  }
  for (const reply of result.replies || []) console.log('AGENT:', reply);
  if (result.endCall) {
    console.log(`(call ended. verdict: ${engine.verdict ? engine.verdict.level : 'none'}, score: ${engine.score()})`);
    rl.close();
    return;
  }
  rl.prompt();
});
