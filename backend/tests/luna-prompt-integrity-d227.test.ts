import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { responseLanguageDirective } from '../src/ai/app-language.js';
import { depthLine } from '../src/ai/chat-depth.js';
import { chatSystem, oracleReadingGrounding } from '../src/ai/chat-style.js';
import { chatMessages, oracleMessages } from '../src/ai/prompts.js';

// Independently recorded from the ordered, decoded source literals before the repair.
const cores = {
  tr: 'b620864ef20d024d83bec0a0e8a2ed3bc1233acf151919c1eba7a28841b0647b',
  en: '65d3503588f523d4230ba1fd105aaa0beef217f3690b090d0d779bd39a1fb11c',
  ru: 'e3db5c6741eaa80709a94ec619b08e87c86e344f35ced917d9f09706433e56ee',
};

for (const language of ['tr', 'en', 'ru'] as const) {
  describe(language, () => {
    it('preserves every CORE instruction and its spacing', () => {
      expect(createHash('sha256').update(chatSystem(language), 'utf8').digest('hex')).toBe(cores[language]);
    });

    for (const builder of ['chat', 'oracle'] as const) {
      it(`puts the complete CORE first in the real ${builder} system message`, () => {
        const messages = builder === 'chat'
          ? chatMessages('test', [], undefined, [], undefined, language)
          : oracleMessages('tarot', {}, 'test', [], language);
        const system = messages[0];
        expect(system.role).toBe('system');
        if (typeof system.content !== 'string') throw new Error('Expected a text system message');
        const suffix = ' ' + [
          ...(builder === 'oracle' ? [oracleReadingGrounding(language)] : []),
          responseLanguageDirective(language), depthLine('balanced', false, language),
        ].join(' ');
        expect(system.content.endsWith(suffix)).toBe(true);
        const core = system.content.slice(0, -suffix.length);
        expect(createHash('sha256').update(core, 'utf8').digest('hex')).toBe(cores[language]);
      });
    }
  });
}
