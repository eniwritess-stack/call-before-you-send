'use strict';

/**
 * Optional LLM adapter.
 *
 * The agent works fully without any LLM key: the rule engine in engine.js
 * does the dialogue and the verdict. If the operator later gets an API key
 * for an OpenAI-compatible endpoint, set LLM_API_KEY (and optionally
 * LLM_API_URL / LLM_MODEL) and this adapter will ask the model to spot
 * red-flag ids the regexes may have missed in the caller's wording.
 *
 * Safety rails:
 * - The model may only return flag ids from the known pattern library.
 *   engine.js discards anything else, so the model cannot invent reasons,
 *   change weights, or override the verdict.
 * - Any error, timeout or malformed response is swallowed and the rule
 *   engine continues. A live call must never fail because of an LLM.
 * - Caller text is sent to the configured endpoint only when enabled.
 *   Do not enable this unless you are comfortable with that data flow.
 */

const { PATTERNS } = require('./patterns');

function createLlmAdapter(env = process.env) {
  const apiKey = env.LLM_API_KEY || '';
  const apiUrl = env.LLM_API_URL || 'https://api.openai.com/v1/chat/completions';
  const model = env.LLM_MODEL || 'gpt-4o-mini';
  const timeoutMs = Number(env.LLM_TIMEOUT_MS || 2500);

  return {
    enabled: Boolean(apiKey),

    async extractFlags(text, alreadyFoundIds = []) {
      if (!apiKey || !text) return [];
      const knownIds = PATTERNS.map((p) => p.id).filter((id) => !alreadyFoundIds.includes(id));
      if (!knownIds.length) return [];

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(apiUrl, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            max_tokens: 120,
            messages: [
              {
                role: 'system',
                content:
                  'You classify scam red flags in a caller transcript. Reply with ONLY a JSON array of flag ids from this list that clearly apply: ' +
                  knownIds.join(', ') +
                  '. If none apply, reply [].',
              },
              { role: 'user', content: String(text).slice(0, 1000) },
            ],
          }),
        });
        if (!res.ok) return [];
        const data = await res.json();
        const content = data && data.choices && data.choices[0] && data.choices[0].message
          ? data.choices[0].message.content
          : '[]';
        const parsed = JSON.parse(String(content).replace(/```json|```/g, '').trim());
        if (!Array.isArray(parsed)) return [];
        return parsed
          .filter((id) => knownIds.includes(id))
          .map((id) => ({ id }));
      } catch (_err) {
        return [];
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

module.exports = { createLlmAdapter };
