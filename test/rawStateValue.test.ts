import { expect } from 'chai';
import { asJson, Bytes, RootSupervisor } from '@matter/main';
import {
    BasicInformationClient,
    ColorControlClient,
    GeneralCommissioningClient,
    LevelControlClient,
} from '@matter/main/behaviors';
import { Matter, type Schema } from '@matter/main/model';
import '../src/matter/custom-clusters/register';
import { rawStateToMatterValue, type RawStateConversion } from '../src/matter/rawStateValue';

const AQARA_LIGHTING = 0x115ffc0f;

type Target = { root: RootSupervisor; schema: Schema };

function aqaraLighting(): RootSupervisor {
    const cluster = Matter.clusters(AQARA_LIGHTING);
    if (cluster === undefined) {
        throw new Error('the Aqara lighting cluster is not registered');
    }
    return RootSupervisor.for(cluster);
}

function aqaraAttribute(id: number): Target {
    const schema = Matter.clusters(AQARA_LIGHTING)?.attributes(id);
    if (schema === undefined) {
        throw new Error(`no Aqara lighting attribute ${id}`);
    }
    return { root: aqaraLighting(), schema };
}

function ambientSensingAttribute(id: number): Target {
    const cluster = Matter.clusters(AQARA_AMBIENT_SENSING_CONFIGURATION);
    const schema = cluster?.attributes(id);
    if (cluster === undefined || schema === undefined) {
        throw new Error(`no Aqara ambient sensing configuration attribute ${id}`);
    }
    return { root: RootSupervisor.for(cluster), schema };
}

function aqaraCommand(id: number): Target {
    const schema = Matter.clusters(AQARA_LIGHTING)?.commands(id);
    if (schema === undefined) {
        throw new Error(`no Aqara lighting command ${id}`);
    }
    return { root: aqaraLighting(), schema };
}

function clientAttribute(
    behavior:
        | typeof BasicInformationClient
        | typeof ColorControlClient
        | typeof GeneralCommissioningClient
        | typeof LevelControlClient,
    id: number,
): Target {
    const schema = behavior.schema.attributes(id);
    if (schema === undefined) {
        throw new Error(`no attribute ${id}`);
    }
    return { root: behavior.supervisor, schema };
}

function convert({ root, schema }: Target, value: ioBroker.StateValue): RawStateConversion {
    return rawStateToMatterValue(root, schema, value);
}

function valueOf(conversion: RawStateConversion): unknown {
    if (!conversion.ok) {
        throw new Error(`conversion failed: expected ${conversion.expected}, ${conversion.reason}`);
    }
    return conversion.value;
}

const LED_GRID_ENABLE_MASK = 0x0011; // octstr
const AQARA_AMBIENT_SENSING_CONFIGURATION = 0x115ffc0a;
const ENTRY_EXIT_REGION_BITMASK = 0x0012; // nullable octstr in the ambient sensing configuration
const MUSIC_SYNC_EFFECT = 0x0015; // enum
const MUSIC_SYNC_COLOR_LIST = 0x0017; // list of AqaraCieXyStruct
const INSTALLATION_CONFIGURATION = 0x0019; // struct with nullable fields
const SHORTCUT_EFFECTS = 0x001a; // list of uint8
const LIGHTING_CURVE_POWER = 0x0004; // single
const USER_DEFINED_EFFECTS = 0x0008; // nullable list of structs
const ADD_USER_DEFINED_EFFECT = 0x04;
const UPDATE_USER_DEFINED_EFFECT = 0x06;

describe('rawStateToMatterValue', () => {
    it('reads a struct from JSON text, including null fields', () => {
        expect(
            valueOf(
                convert(
                    aqaraAttribute(INSTALLATION_CONFIGURATION),
                    '{"eavesWhiteLightCount":3,"eavesBlueLightCount":null}',
                ),
            ),
        ).to.deep.equal({ eavesWhiteLightCount: 3, eavesBlueLightCount: null });
    });

    it('reads a list of numbers and a list of structs from JSON text', () => {
        expect(valueOf(convert(aqaraAttribute(SHORTCUT_EFFECTS), '[1,2,128]'))).to.deep.equal([1, 2, 128]);
        expect(
            valueOf(convert(aqaraAttribute(MUSIC_SYNC_COLOR_LIST), '[{"x":100,"y":200},{"x":1,"y":2}]')),
        ).to.deep.equal([
            { x: 100, y: 200 },
            { x: 1, y: 2 },
        ]);
    });

    it('reads an octet string from the hex text the state shows, with or without JSON quotes', () => {
        const mask = aqaraAttribute(LED_GRID_ENABLE_MASK);
        const shown = asJson(Bytes.fromHex('0a1bff'));
        expect(shown, 'what the read side writes').to.equal('"0a1bff"');

        for (const text of [shown, '0a1bff', '0A1BFF']) {
            const value = valueOf(convert(mask, text));
            expect(Bytes.isBytes(value), text).to.equal(true);
            if (Bytes.isBytes(value)) {
                expect(Bytes.toHex(value), text).to.equal('0a1bff');
            }
        }
    });

    it('reads an empty octet string', () => {
        for (const text of ['', '""']) {
            const value = valueOf(convert(aqaraAttribute(LED_GRID_ENABLE_MASK), text));
            expect(Bytes.isBytes(value) && value.byteLength === 0, text).to.equal(true);
        }
    });

    it('reads the octet string field of command arguments from a hex string', () => {
        const value = valueOf(
            convert(aqaraCommand(ADD_USER_DEFINED_EFFECT), '{"effectName":"wave","effectData":"4101ff"}'),
        );
        if (typeof value !== 'object' || value === null || !('effectData' in value)) {
            throw new Error('no effectData');
        }
        expect(value).to.have.property('effectName', 'wave');
        const { effectData } = value;
        expect(Bytes.isBytes(effectData)).to.equal(true);
        if (Bytes.isBytes(effectData)) {
            expect(Bytes.toHex(effectData)).to.equal('4101ff');
        }
    });

    it('reads an enum, a float and a 64-bit integer', () => {
        expect(valueOf(convert(aqaraAttribute(MUSIC_SYNC_EFFECT), 2))).to.equal(2);
        expect(valueOf(convert(aqaraAttribute(LIGHTING_CURVE_POWER), 1.5))).to.equal(1.5);

        const breadcrumb = clientAttribute(GeneralCommissioningClient, 0x0000);
        // Inside JSON the read side shows a 64-bit integer as a decimal string
        expect(valueOf(convert(breadcrumb, '18446744073709551615'))).to.equal(18446744073709551615n);
        expect(valueOf(convert(breadcrumb, '42'))).to.equal(42);
    });

    it('reads a bitmap from the JSON object the state shows', () => {
        expect(valueOf(convert(clientAttribute(ColorControlClient, 0x000f), '{"executeIfOff":true}'))).to.deep.equal({
            executeIfOff: 1,
        });
    });

    it('takes null for a nullable attribute only', () => {
        expect(valueOf(convert(clientAttribute(LevelControlClient, 0x0011), null))).to.equal(null);
        expect(valueOf(convert(aqaraAttribute(USER_DEFINED_EFFECTS), 'null')), 'JSON null of a nullable list').to.equal(
            null,
        );

        // The matter.js casts of a float and of a list pass null through
        for (const id of [LIGHTING_CURVE_POWER, SHORTCUT_EFFECTS]) {
            expect(convert(aqaraAttribute(id), null).ok, `attribute ${id}`).to.equal(false);
        }
        // and turn JSON null into an empty struct or an absent list
        for (const id of [INSTALLATION_CONFIGURATION, SHORTCUT_EFFECTS]) {
            expect(convert(aqaraAttribute(id), 'null').ok, `attribute ${id} from JSON null`).to.equal(false);
        }
    });

    it('takes JSON null for a nullable octet string and number, and keeps "null" as the text of a string', () => {
        expect(valueOf(convert(ambientSensingAttribute(ENTRY_EXIT_REGION_BITMASK), 'null'))).to.equal(null);
        expect(valueOf(convert(clientAttribute(LevelControlClient, 0x0011), 'null'))).to.equal(null);
        expect(convert(aqaraAttribute(LIGHTING_CURVE_POWER), 'null').ok, 'non-nullable float').to.equal(false);
        expect(valueOf(convert(clientAttribute(BasicInformationClient, 0x0005), 'null'))).to.equal('null');
    });

    it('refuses a struct or list given as JSON text inside JSON, as the octet strings in it would go unchecked', () => {
        const nested = JSON.stringify({ effectName: 'w', effectData: 'zz11' });
        const commandWithStringArgs = convert(aqaraCommand(ADD_USER_DEFINED_EFFECT), JSON.stringify(nested));
        expect(commandWithStringArgs.ok, 'double-encoded command arguments').to.equal(false);

        const listAsText = convert(aqaraAttribute(MUSIC_SYNC_COLOR_LIST), JSON.stringify('[{"x":1,"y":2}]'));
        expect(listAsText.ok, 'list given as a JSON string').to.equal(false);
        expect(
            convert(aqaraAttribute(SHORTCUT_EFFECTS), JSON.stringify('[1,2]')).ok,
            'list of numbers as text',
        ).to.equal(false);
    });

    it('reports invalid input with what the model expected', () => {
        const cases: [Target, ioBroker.StateValue, string][] = [
            [aqaraAttribute(INSTALLATION_CONFIGURATION), '{eavesWhiteLightCount:3', 'a JSON object'],
            [aqaraAttribute(INSTALLATION_CONFIGURATION), '{"noSuchField":3}', 'a JSON object'],
            [aqaraAttribute(MUSIC_SYNC_COLOR_LIST), '{"x":1}', 'a JSON array'],
            [aqaraAttribute(LED_GRID_ENABLE_MASK), 'zz', 'a hex byte string'],
            [aqaraAttribute(LED_GRID_ENABLE_MASK), 'abc', 'a hex byte string'],
            [aqaraAttribute(LED_GRID_ENABLE_MASK), '1234567', 'a hex byte string'],
            [aqaraAttribute(LED_GRID_ENABLE_MASK), '"1g"', 'a hex byte string'],
            [aqaraAttribute(LED_GRID_ENABLE_MASK), 1234, 'a hex byte string'],
            [aqaraAttribute(LIGHTING_CURVE_POWER), 'steep', 'a number'],
            [aqaraCommand(UPDATE_USER_DEFINED_EFFECT), 'not json', 'a JSON object'],
            [aqaraCommand(ADD_USER_DEFINED_EFFECT), '{"effectName":"w","effectData":"zz11"}', 'a JSON object'],
            [aqaraCommand(ADD_USER_DEFINED_EFFECT), '{"effectName":"w","EFFECTDATA":"zz11"}', 'a JSON object'],
            [aqaraCommand(ADD_USER_DEFINED_EFFECT), '{"effectName":"w","effectData":4101}', 'a JSON object'],
        ];
        for (const [target, input, expected] of cases) {
            const conversion = convert(target, input);
            expect(conversion.ok, String(input)).to.equal(false);
            if (!conversion.ok) {
                expect(conversion.expected, String(input)).to.contain(expected);
                expect(conversion.reason, String(input)).to.not.equal('');
            }
        }
    });
});
