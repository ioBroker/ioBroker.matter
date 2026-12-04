import { deepStrictEqual } from 'node:assert';
import { fillPerLanguage } from '../src/lib/i18nUtils';

describe('fillPerLanguage', () => {
    it('fills each language with its own value', () => {
        deepStrictEqual(
            fillPerLanguage({ en: 'Value %s', de: 'Wert %s' }, 'Value %s', language => `<${language}>`),
            { en: 'Value <en>', de: 'Wert <de>' },
        );
    });

    it('inserts a value containing $ replacement patterns literally', () => {
        deepStrictEqual(
            fillPerLanguage({ en: 'Label %s' }, 'Label %s', () => "$& $' $`"),
            { en: "Label $& $' $`" },
        );
    });

    it('leaves out a language the template does not have', () => {
        deepStrictEqual(
            fillPerLanguage({ en: '%s', ru: '%s!' }, '%s', () => 'x'),
            { en: 'x', ru: 'x!' },
        );
    });

    it('falls back to the key when the template has no en text', () => {
        deepStrictEqual(
            fillPerLanguage({}, 'Key %s', () => 'x'),
            { en: 'Key x' },
        );
    });
});
