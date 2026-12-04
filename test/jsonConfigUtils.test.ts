import { deepStrictEqual } from 'node:assert';
import type { ConfigItemPanel } from '@iobroker/dm-utils';
import { convertDataToJsonConfig, type TextTranslator, TranslatableText } from '../src/lib/JsonConfigUtils';

const WORDS: Record<string, ioBroker.Translated> = {
    Overview: { en: 'Overview', de: 'Übersicht' },
    'Device Name': { en: 'Device Name', de: 'Gerätename' },
    'Error information': { en: 'Error information', de: 'Fehlerinformationen' },
    'Endpoint %s': { en: 'Endpoint %s', de: 'Endpunkt %s' },
    Connected: { en: 'Connected', de: 'Verbunden' },
};

/** Behaves like adapter-core's `getTranslatedObject`, including its empty result for a `%s` key without argument. */
const translate: TextTranslator = (text, ...args) => {
    const word = WORDS[text];
    if (word === undefined) {
        return { en: text };
    }
    if (!word.en.includes('%s')) {
        return word;
    }
    const result: ioBroker.Translated = { en: '' };
    for (const arg of args) {
        result.en = word.en.replace('%s', String(arg));
        if (word.de !== undefined) {
            result.de = word.de.replace('%s', String(arg));
        }
    }
    return args.length ? result : {};
};

function convertPanel(data: Record<string, unknown>): ConfigItemPanel {
    const schema = convertDataToJsonConfig({ overview: data }, translate);
    if (schema.type !== 'panel') {
        throw new Error(`Expected a panel, got ${schema.type}`);
    }
    return schema;
}

describe('convertDataToJsonConfig', () => {
    it('translates the tab label, field labels and header texts', () => {
        const panel = convertPanel({ __header__info: 'Error information', deviceName: 'Lamp' });
        deepStrictEqual(panel.label, { en: 'Overview', de: 'Übersicht' });
        deepStrictEqual(panel.items.overview___header__info, {
            type: 'header',
            text: { en: 'Error information', de: 'Fehlerinformationen' },
        });
        deepStrictEqual(panel.items.overview_deviceName, {
            type: 'staticInfo',
            label: { en: 'Device Name', de: 'Gerätename' },
            newLine: true,
            data: 'Lamp',
        });
    });

    it('shows text without an i18n entry as it is', () => {
        const panel = convertPanel({ __text__error: 'Socket closed', someValue: 5 });
        deepStrictEqual(panel.items.overview___text__error, { type: 'staticText', text: { en: 'Socket closed' } });
        deepStrictEqual(panel.items.overview_someValue, {
            type: 'staticInfo',
            label: { en: 'Some Value' },
            newLine: true,
            data: 5,
        });
    });

    it('fills the argument of a TranslatableText in each language', () => {
        const panel = convertPanel({ __header__endpoint1: new TranslatableText('Endpoint %s', 1) });
        deepStrictEqual(panel.items.overview___header__endpoint1, {
            type: 'header',
            text: { en: 'Endpoint 1', de: 'Endpunkt 1' },
        });
    });

    it('translates a TranslatableText field value but leaves plain values untranslated', () => {
        const panel = convertPanel({
            status: new TranslatableText('Connected'),
            plain: 'Connected',
            big: 0x1234n,
        });
        deepStrictEqual(panel.items.overview_status.type === 'staticInfo' && panel.items.overview_status.data, {
            en: 'Connected',
            de: 'Verbunden',
        });
        deepStrictEqual(
            panel.items.overview_plain.type === 'staticInfo' && panel.items.overview_plain.data,
            'Connected',
        );
        deepStrictEqual(panel.items.overview_big.type === 'staticInfo' && panel.items.overview_big.data, '4660');
    });

    it('translates a smalltext entry and keeps its style', () => {
        const panel = convertPanel({ __smalltext__info: new TranslatableText('Endpoint %s', 2) });
        deepStrictEqual(panel.items.overview___smalltext__info, {
            type: 'staticText',
            text: { en: 'Endpoint 2', de: 'Endpunkt 2' },
            style: { fontSize: 10, fontStyle: 'italic', marginTop: -8 },
        });
    });

    it('keeps an argument of 0', () => {
        const panel = convertPanel({ __header__endpoint0: new TranslatableText('Endpoint %s', 0) });
        deepStrictEqual(panel.items.overview___header__endpoint0, {
            type: 'header',
            text: { en: 'Endpoint 0', de: 'Endpunkt 0' },
        });
    });

    it('inserts an argument literally, also when it contains replacement patterns', () => {
        const panel = convertPanel({ __header__fabric: new TranslatableText('Endpoint %s', "$& $' $$") });
        deepStrictEqual(panel.items.overview___header__fabric, {
            type: 'header',
            text: { en: "Endpoint $& $' $$", de: "Endpunkt $& $' $$" },
        });
    });

    it('falls back to the key when a key with %s gets no argument', () => {
        const panel = convertPanel({ __text__info: new TranslatableText('Endpoint %s') });
        deepStrictEqual(panel.items.overview___text__info, { type: 'staticText', text: { en: 'Endpoint %s' } });
    });
});
