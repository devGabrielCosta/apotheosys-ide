'use strict';

// Deliberately narrower than the model router: "fast" also includes repository
// questions, which still need instructions, tools, memory and conversation.
function standaloneAnswer(text) {
  const s = String(text || '').trim().replace(/^@(gpt|codex)\s+/i, '');
  if (s.length > 200) return false;
  return /^(?:(?:quanto (?:é|e)|what is|calcule)\s+)?-?\d+(?:[.,]\d+)?\s*[+*/×÷-]\s*-?\d+(?:[.,]\d+)?\s*[?=.]?(?:\s*(?:responda|answer)\s+(?:somente|só|only)\s+-?\d+(?:[.,]\d+)?[,.]?)?(?:\s*(?:sem ferramentas|without tools)[.]?)?$/i.test(s);
}

function answerContextArgs() {
  // Per process only. Coding sessions retain the user's normal configuration.
  return ['memories.use_memories=false', 'memories.generate_memories=false',
    'features.plugins=false', 'features.apps=false', 'features.multi_agent=false']
    .flatMap((value) => ['-c', value]);
}

module.exports = { standaloneAnswer, answerContextArgs };
