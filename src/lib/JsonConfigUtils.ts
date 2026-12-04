import type { ConfigItemAny, ConfigItemPanel, JsonFormSchema } from '@iobroker/dm-utils';
import { fillPerLanguage } from './i18nUtils';
import { decamelize } from './utils';

export type StructuredJsonFormData = Record<string, Record<string, unknown>>;

/**
 * Looks up `text` in the adapter's i18n table and fills its first `%s`, like `MatterAdapter.getText`. Partial
 * because `getText` returns an empty object for a key with `%s` when no argument is given.
 */
export type TextTranslator = (text: string, ...args: (string | number)[]) => Partial<ioBroker.Translated>;

/**
 * An i18n key whose `%s` is filled with `arg` when the form is converted. Lets code without adapter access
 * produce translated texts. One argument only: `getText` replaces the first `%s` of the original text once per
 * argument, so a second `%s` is never filled and the last argument wins.
 */
export class TranslatableText {
    constructor(
        readonly key: string,
        readonly arg?: string | number,
    ) {}
}

function translateText(value: unknown, translate: TextTranslator): ioBroker.Translated {
    const text = value instanceof TranslatableText ? value.key : String(value);
    if (value instanceof TranslatableText && value.arg !== undefined) {
        // The translator fills %s with String.replace, which would expand `$&` in a runtime value such as a fabric label
        const arg = String(value.arg);
        return fillPerLanguage(translate(text, '%s'), text, () => arg);
    }
    const translated = translate(text);
    const en = translated.en;
    return en === undefined ? { en: text } : { ...translated, en };
}

function fieldData(value: unknown, translate: TextTranslator): ioBroker.StringOrTranslated | number | boolean {
    if (value instanceof TranslatableText) {
        return translateText(value, translate);
    }
    // BigInt (e.g. Thread PAN id) is not JSON-serializable on the way to the GUI
    if (typeof value === 'bigint') {
        return value.toString();
    }
    return value as number | string | boolean;
}

/**
 * Convert a generic object data model into JSON Config data forms
 * Keys are expected to be camel-case strings and will be used as field name too  in de-camel-cased form
 * If needed for uniqueness "__" can be used as splitter and anything after this is used as field name
 * "__header__*" entries are converted into a headline with the value as text
 * "__divider__*" entries are converted into a divider
 * "__text__*" entries are converted into a static text field
 * "__smalltext__*" entries are converted into a small italic static text field
 * "__iobstate__*" entries are converted into a state field with the value as label
 * The logic expects a two level object structure. By default, it returns a tabs structure. If only one key is used on
 * first level only one panel is returned.
 *
 * Tab labels, field labels and header/text values are looked up with `translate`; text without an i18n entry is
 * shown as it is. Field values are shown as they are, except `TranslatableText` values.
 */
export function convertDataToJsonConfig(data: StructuredJsonFormData, translate: TextTranslator): JsonFormSchema {
    const items: Record<string, ConfigItemPanel> = {};

    let panelCount = 0;
    for (const tab in data) {
        panelCount++;
        const tabItems: Record<string, ConfigItemAny> = {};

        for (const tabItem in data[tab]) {
            const flatKey = `${tab}_${tabItem}`;
            if (tabItem.startsWith('__header__')) {
                tabItems[flatKey] = {
                    type: 'header',
                    text: translateText(data[tab][tabItem], translate),
                };
                continue;
            }
            if (tabItem.startsWith('__text__')) {
                tabItems[flatKey] = {
                    type: 'staticText',
                    text: translateText(data[tab][tabItem], translate),
                };
                continue;
            }
            if (tabItem.startsWith('__smalltext__')) {
                tabItems[flatKey] = {
                    type: 'staticText',
                    text: translateText(data[tab][tabItem], translate),
                    style: { fontSize: 10, fontStyle: 'italic', marginTop: -8 },
                };
                continue;
            }
            if (tabItem.startsWith('__divider__')) {
                tabItems[flatKey] = {
                    type: 'divider',
                };
                continue;
            }
            if (tabItem.startsWith('__iobstate__')) {
                if (data[tab][tabItem] && typeof data[tab][tabItem] === 'object') {
                    tabItems[flatKey] = {
                        type: 'state',
                        foreign: true,
                        label: tabItem.substring(12),
                        addColon: true,
                        controlDelay: 1000,
                        oid: '', // oid will be overwritten by data[key][subKey]
                        ...data[tab][tabItem],
                    };
                }
                continue;
            }

            if (data[tab][tabItem] === undefined) {
                continue;
            }

            const subKeyShortenerIndex = tabItem.indexOf('__');
            const subKeyLabel = decamelize(
                subKeyShortenerIndex !== -1 ? tabItem.substring(subKeyShortenerIndex + 2) : tabItem,
            );
            const value = data[tab][tabItem];
            tabItems[flatKey] = {
                type: 'staticInfo',
                label: translateText(subKeyLabel, translate),
                newLine: true,
                data: fieldData(value, translate),
            };
        }

        items[`_tab_${tab}`] = {
            type: 'panel',
            label: translateText(decamelize(tab), translate),
            items: tabItems,
            style: {
                minWidth: 200,
            },
        };
    }

    if (panelCount === 1) {
        return Object.values(items)[0];
    }

    return {
        type: 'tabs',
        items,
    };
}
