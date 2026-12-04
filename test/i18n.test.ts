import { deepStrictEqual } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NodeConnectionState } from '@matter/main';
import { Types } from '@iobroker/type-detector';
import { LANGUAGES } from '../src/lib/i18nUtils';
import { decamelize } from '../src/lib/utils';

const ROOT = join(__dirname, '..');
const I18N_DIRS = ['src/lib/i18n', 'src-admin/src/i18n'];

function readWords(dir: string, language: string): Record<string, string> {
    return JSON.parse(readFileSync(join(ROOT, dir, `${language}.json`), 'utf8'));
}

function placeholderCount(text: string): number {
    return text.split('%s').length - 1;
}

function sourceFiles(dir: string, extensions: string[]): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            return sourceFiles(path, extensions);
        }
        return extensions.some(extension => entry.name.endsWith(extension)) ? [path] : [];
    });
}

const QUOTES = new Set(["'", '"', '`']);
const OPENING = new Set(['(', '[', '{']);
const CLOSING = new Set([')', ']', '}']);

/**
 * Reads the string or template literal whose quote is at `start`. `text` is undefined for a template with a
 * `${...}` part, because its value is only known at runtime.
 */
function readLiteral(source: string, start: number): { text: string | undefined; end: number } {
    const quote = source[start];
    let text = '';
    let dynamic = false;
    let i = start + 1;
    while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
            text += source[i + 1];
            i += 2;
        } else if (quote === '`' && source.startsWith('${', i)) {
            dynamic = true;
            i = readExpression(source, i + 2).end + 1;
        } else {
            text += source[i];
            i++;
        }
    }
    return { text: dynamic ? undefined : text, end: i + 1 };
}

/** Literals compared with `===`/`!==` or tested with `in` are conditions, not texts. */
function isCondition(source: string, start: number, end: number): boolean {
    return (
        /[=!]=\s*$/.test(source.slice(Math.max(0, start - 5), start)) || /^\s*(?:[=!]==?|in\b)/.test(source.slice(end))
    );
}

/**
 * Collects the top-level string literals of the expression at `start`, up to the next `,` or `;` or closing
 * bracket at the top level, so both branches of a `cond ? 'a' : 'b'` are found. Literals inside nested calls are
 * arguments of those calls, not texts.
 */
function readExpression(source: string, start: number): { literals: string[]; end: number } {
    const literals = new Array<string>();
    let depth = 0;
    let i = start;
    while (i < source.length) {
        const char = source[i];
        if (QUOTES.has(char)) {
            const literal = readLiteral(source, i);
            if (depth === 0 && literal.text !== undefined && !isCondition(source, i, literal.end)) {
                literals.push(literal.text);
            }
            i = literal.end;
            continue;
        }
        if (source.startsWith('//', i) || source.startsWith('/*', i)) {
            const commentEnd = source.startsWith('//', i) ? source.indexOf('\n', i) : source.indexOf('*/', i) + 1;
            if (commentEnd <= i) {
                break;
            }
            i = commentEnd + 1;
            continue;
        }
        if (OPENING.has(char)) {
            depth++;
        } else if (CLOSING.has(char)) {
            if (depth === 0) {
                break;
            }
            depth--;
        } else if (depth === 0 && (char === ',' || char === ';')) {
            break;
        }
        i++;
    }
    return { literals, end: i };
}

/**
 * Literal keys in the first argument of every call matched by `callPattern`, and in the values that `valuePattern`
 * matches the start of. Keys built from variables or `${...}` templates are not checked.
 */
function literalKeys(files: string[], callPattern: RegExp, valuePattern?: RegExp): Map<string, string> {
    const keys = new Map<string, string>();
    for (const file of files) {
        const source = readFileSync(file, 'utf8');
        for (const pattern of valuePattern ? [callPattern, valuePattern] : [callPattern]) {
            for (const match of source.matchAll(pattern)) {
                for (const key of readExpression(source, match.index + match[0].length).literals) {
                    keys.set(key, file);
                }
            }
        }
    }
    return keys;
}

function missingKeys(keys: Map<string, string>, en: Record<string, string>): string[] {
    return [...keys].filter(([key]) => !(key in en)).map(([key, file]) => `${key} (${file})`);
}

describe('i18n', () => {
    for (const dir of I18N_DIRS) {
        describe(dir, () => {
            const en = readWords(dir, 'en');

            it('has the language files for all supported languages', () => {
                const files = readdirSync(join(ROOT, dir))
                    .filter(file => file.endsWith('.json'))
                    .map(file => file.slice(0, -'.json'.length))
                    .sort();
                deepStrictEqual(files, [...LANGUAGES].sort());
            });

            for (const language of LANGUAGES.filter(language => language !== 'en')) {
                it(`${language} has the same keys as en`, () => {
                    const words = readWords(dir, language);
                    deepStrictEqual(
                        {
                            missing: Object.keys(en).filter(key => !(key in words)),
                            extra: Object.keys(words).filter(key => !(key in en)),
                        },
                        { missing: [], extra: [] },
                    );
                });

                it(`${language} keeps the %s placeholders of en`, () => {
                    const words = readWords(dir, language);
                    const mismatched = Object.keys(en).filter(
                        key => key in words && placeholderCount(words[key]) !== placeholderCount(en[key]),
                    );
                    deepStrictEqual(mismatched, []);
                });
            }
        });
    }

    it('has an en entry for every node connection state shown in the connection status', () => {
        const en = readWords('src/lib/i18n', 'en');
        const missing = Object.values(NodeConnectionState)
            .filter(state => typeof state === 'string')
            .map(state => decamelize(state))
            .filter(label => !(label in en));
        deepStrictEqual(missing, []);
    });

    it('has an admin entry for every detectable device type', () => {
        const en = readWords('src-admin/src/i18n', 'en');
        deepStrictEqual(
            Object.values(Types).filter(type => !(`type-${type}` in en)),
            [],
        );
    });

    it('has an en entry for every literal key the admin UI translates', () => {
        const keys = literalKeys(sourceFiles(join(ROOT, 'src-admin/src'), ['.ts', '.tsx']), /\bI18n\.t\(/g);
        deepStrictEqual(missingKeys(keys, readWords('src-admin/src/i18n', 'en')), []);
    });

    it('has an en entry for every literal key the backend translates', () => {
        const keys = literalKeys(
            sourceFiles(join(ROOT, 'src'), ['.ts']),
            /(?:\bt|\bgetText|\bgetTextWithDuration|\bnew TranslatableText)\(/g,
            /__(?:header|text|smalltext)__\w*['"]?\s*(?::|=(?!=))/g,
        );
        deepStrictEqual(missingKeys(keys, readWords('src/lib/i18n', 'en')), []);
    });
});
