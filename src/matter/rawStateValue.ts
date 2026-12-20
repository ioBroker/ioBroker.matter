import type { RootSupervisor } from '@matter/main';
import { Metatype, ValueModel, type Schema } from '@matter/main/model';

export type RawStateConversion = { ok: true; value: unknown } | { ok: false; expected: string; reason: string };

const HEX_BYTES = /^(?:[0-9a-fA-F]{2})*$/;

/**
 * Converts the value of a raw cluster attribute state or the arguments of a raw command state into the value matter.js
 * expects for `schema`, a model of the cluster `root` supervises. It accepts what the raw states show for that model, so
 * a value read from a state can be written back unchanged:
 *
 * - struct, list and bitmap: JSON text
 * - octet string: hex text, with or without the JSON quotes; inside JSON, a hex string
 * - 64-bit integer: a number, or decimal text (inside JSON, the read side shows it as a decimal string)
 * - nullable: `null`, or JSON `null`
 *
 * The cast itself is the one matter.js applies to JSON input of its own API. Never throws; a value the model cannot
 * take is reported with what the model expected.
 */
export function rawStateToMatterValue(
    root: RootSupervisor,
    schema: Schema,
    value: ioBroker.StateValue,
): RawStateConversion {
    const metatype = schema.effectiveMetatype;
    const nullable = schema.effectiveQuality.nullable === true;
    const expected = describeExpected(metatype, nullable);
    try {
        const input = typeof value === 'string' ? preparseText(metatype, value) : value;
        if (input === null && !nullable) {
            return { ok: false, expected, reason: 'the value is null' };
        }
        const invalid = findInvalid(root, schema, input);
        if (invalid !== undefined) {
            return { ok: false, expected, reason: invalid };
        }
        return { ok: true, value: root.get(schema).cast(input) };
    } catch (error) {
        return { ok: false, expected, reason: error instanceof Error ? error.message : String(error) };
    }
}

/**
 * Says which values {@link rawStateToMatterValue} accepts for `schema`, for the `common.desc` of the state. Undefined
 * for a model whose state type already says it.
 */
export function describeRawStateInput(schema: Schema): string | undefined {
    const metatype = schema.effectiveMetatype;
    const nullable = schema.effectiveQuality.nullable === true;
    switch (metatype) {
        case Metatype.object:
        case Metatype.array:
        case Metatype.bitmap:
            return `Accepts ${describeExpected(metatype, nullable)}. Octet strings inside are hex strings like "0a1b", 64-bit integers may be decimal strings.`;
        case Metatype.bytes:
            return `Accepts ${describeExpected(metatype, nullable)}.`;
        case Metatype.integer:
            return schema instanceof ValueModel && is64BitInteger(schema)
                ? `Shows a number, or decimal text for a value beyond ±(2^53 - 1). Accepts both${nullable ? ', or null' : ''}.`
                : undefined;
        default:
            return undefined;
    }
}

/**
 * Whether `model` is a 64-bit integer, whose values a JavaScript number cannot always hold exactly; matter.js may give
 * such a value as a bigint. Also true for the types derived from the 64-bit base types, like `epoch-us`, `node-id` or
 * `power-mW`.
 */
export function is64BitInteger(model: ValueModel): boolean {
    return model.effectiveMetatype === Metatype.integer && model.primitiveBase?.byteSize === 8;
}

/** Whether a JavaScript number holds `value` exactly. */
export function isSafeInteger(value: bigint): boolean {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER);
}

/**
 * Turns the text of a state into the value the cast takes. The struct and list casts of matter.js parse JSON text
 * themselves, but take `null` text for an empty struct or an absent list, and the bitmap cast does not parse JSON.
 * JSON `null` is null for every model but a character string, whose text it may be.
 */
function preparseText(metatype: Metatype | undefined, text: string): unknown {
    if (text === 'null' && metatype !== Metatype.string) {
        return null;
    }
    switch (metatype) {
        case Metatype.object:
        case Metatype.array:
        case Metatype.bitmap:
            return JSON.parse(text);

        case Metatype.bytes:
            return text.startsWith('"') ? JSON.parse(text) : text;

        default:
            return text;
    }
}

/**
 * Says why `value` is refused, if it is: an octet string that is no hex text, or a struct or list that is no JSON
 * object or array. The matter.js cast reads a pair that is not hex as a 0 byte and a number as its hex digits, and
 * parses a struct or list given as text itself, which would skip this check for the octet strings inside.
 */
function findInvalid(root: RootSupervisor, schema: Schema, value: unknown): string | undefined {
    if (value === null || value === undefined) {
        return undefined;
    }
    switch (schema.effectiveMetatype) {
        case Metatype.bytes:
            return typeof value === 'string' && HEX_BYTES.test(value)
                ? undefined
                : `${JSON.stringify(value)} is no hex byte string`;

        case Metatype.array: {
            if (!Array.isArray(value)) {
                return `${JSON.stringify(value)} is no JSON array`;
            }
            const entry = schema instanceof ValueModel ? schema.listEntry : undefined;
            if (entry === undefined) {
                return undefined;
            }
            for (const item of value) {
                const invalid = findInvalid(root, entry, item);
                if (invalid !== undefined) {
                    return invalid;
                }
            }
            return undefined;
        }

        case Metatype.object: {
            if (typeof value !== 'object' || Array.isArray(value)) {
                return `${JSON.stringify(value)} is no JSON object`;
            }
            // The struct cast also takes member names in any case
            const members = new Map(root.membersOf(schema).map(member => [member.name.toLowerCase(), member]));
            for (const [key, field] of Object.entries(value)) {
                const member = members.get(key.toLowerCase());
                const invalid = member && findInvalid(root, member, field);
                if (invalid !== undefined) {
                    return invalid;
                }
            }
            return undefined;
        }

        default:
            return undefined;
    }
}

function describeExpected(metatype: Metatype | undefined, nullable: boolean): string {
    let description: string;
    switch (metatype) {
        case Metatype.object:
            description = 'a JSON object';
            break;
        case Metatype.array:
            description = 'a JSON array';
            break;
        case Metatype.bitmap:
            description = 'a JSON object of bitmap fields or a number';
            break;
        case Metatype.bytes:
            description = 'a hex byte string like "0a1b"';
            break;
        case Metatype.integer:
            description = 'an integer';
            break;
        case Metatype.float:
            description = 'a number';
            break;
        case Metatype.enum:
            description = 'an enum number';
            break;
        case Metatype.boolean:
            description = 'a boolean';
            break;
        default:
            description = `a ${metatype ?? 'value'}`;
    }
    return nullable ? `${description} or null` : description;
}
