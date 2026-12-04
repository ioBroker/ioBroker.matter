/** The languages of the i18n files in `src/lib/i18n` and `src-admin/src/i18n`. */
export const LANGUAGES: ioBroker.Languages[] = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];

/**
 * Fills the first `%s` of each language in `template` with `valueFor(language)`, so the value can differ per
 * language. A language missing from `template` stays missing; a missing `en` falls back to `key`. The value is
 * inserted literally, also when it contains `$&` or `$'`.
 */
export function fillPerLanguage(
    template: Partial<ioBroker.Translated>,
    key: string,
    valueFor: (language: ioBroker.Languages) => string,
): ioBroker.Translated {
    const fill = (text: string, language: ioBroker.Languages): string => text.replace('%s', () => valueFor(language));
    const result: ioBroker.Translated = { en: fill(template.en ?? key, 'en') };
    for (const language of LANGUAGES) {
        const text = template[language];
        if (language !== 'en' && text !== undefined) {
            result[language] = fill(text, language);
        }
    }
    return result;
}
