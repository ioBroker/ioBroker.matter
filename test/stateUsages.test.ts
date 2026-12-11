import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StateType, Types } from '@iobroker/type-detector';
import type { BridgeDescription, BridgeDeviceDescription, DeviceDescription } from '../src/ioBrokerTypes';
import DeviceFactory from '../src/lib/DeviceFactory';
import type { DetectedDevice, DeviceStateIds } from '../src/lib/devices/GenericDevice';
import { LANGUAGES } from '../src/lib/i18nUtils';
import { type CollectOptions, collectStateUsages, readStateUsagesRequest } from '../src/lib/stateUsages';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import { MockObjectAdapter, type ObjectMap } from './helpers/mockObjectAdapter';

const WORDS = Object.fromEntries(
    LANGUAGES.map(language => [
        language,
        JSON.parse(readFileSync(join(__dirname, '../src/lib/i18n', `${language}.json`), 'utf8')) as Record<
            string,
            string
        >,
    ]),
);

/** `getText` of the adapter (`I18n.getTranslatedObject`), with the backend texts */
function getText(key: string, ...args: string[]): ioBroker.Translated {
    const result: ioBroker.Translated = { en: key };
    for (const language of LANGUAGES) {
        const text = WORDS[language][key];
        if (text !== undefined) {
            result[language] = args.reduce((filled, arg) => filled.replace('%s', arg), text);
        }
    }
    return result;
}

function entry(uuid: string, oid: string, more: Partial<BridgeDeviceDescription> = {}): BridgeDeviceDescription {
    return { uuid, enabled: true, name: `Name of ${uuid}`, oid, type: 'light', auto: true, noComposed: false, ...more };
}

function bridge(
    uuid: string,
    list: BridgeDeviceDescription[],
    more: Partial<BridgeDescription> = {},
    name: ioBroker.StringOrTranslated = 'Living room',
): ioBroker.ChannelObject {
    const native: BridgeDescription = {
        uuid,
        enabled: true,
        productID: '0x8000',
        vendorID: '0xFFF1',
        passcode: '20202021',
        name: 'Living room',
        list,
        ...more,
    };
    return { _id: `matter.0.bridges.${uuid}`, type: 'channel', common: { name }, native };
}

function device(
    uuid: string,
    oid: string,
    more: Partial<DeviceDescription> = {},
    name: ioBroker.StringOrTranslated = 'Kitchen light',
): ioBroker.ChannelObject {
    const native: DeviceDescription = {
        ...entry(uuid, oid),
        productID: '0x8000',
        vendorID: '0xFFF1',
        passcode: '20202021',
        ...more,
    };
    return { _id: `matter.0.devices.${uuid}`, type: 'channel', common: { name }, native };
}

/** The states of the running devices, by `<object ID>/<entry uuid>` for bridges and by object ID for devices */
function collect(
    objects: ioBroker.ChannelObject[],
    running: Record<string, DeviceStateIds> = {},
    options: Partial<CollectOptions> = {},
): ReturnType<typeof collectStateUsages> {
    return collectStateUsages({
        objects,
        stateIdsOf: (objectId, uuid) => running[uuid === undefined ? objectId : `${objectId}/${uuid}`],
        lang: 'en',
        getText,
        tab: 'tab-matter-0',
        ...options,
    });
}

/** The states the type detection gives a dimmer channel */
const DIMMER: DeviceStateIds = {
    read: ['hm-rpc.0.ABC.1.ACTUAL', 'hm-rpc.0.ABC.1.SET', 'hm-rpc.0.ABC.0.UNREACH'],
    write: ['hm-rpc.0.ABC.1.SET'],
    subscribed: ['hm-rpc.0.ABC.1.ACTUAL', 'hm-rpc.0.ABC.1.SET', 'hm-rpc.0.ABC.0.UNREACH'],
};

describe('stateUsages', () => {
    describe('collectStateUsages', () => {
        it('reports the configured object of each entry of a bridge as read and written', () => {
            const usages = collect([
                bridge('b1', [entry('e1', 'hm-rpc.0.ABC.1'), entry('e2', 'alias.0.light', { name: '' })]),
            ]);
            expect(usages).to.deep.equal([
                {
                    id: 'hm-rpc.0.ABC.1',
                    access: ['read', 'write'],
                    where: ['Bridge "Living room"', 'Name of e1'],
                    objectId: 'matter.0.bridges.b1',
                    link: '#tab-matter-0',
                },
                {
                    id: 'alias.0.light',
                    access: ['read', 'write'],
                    where: ['Bridge "Living room"', 'alias.0.light'],
                    objectId: 'matter.0.bridges.b1',
                    link: '#tab-matter-0',
                },
            ]);
        });

        it('reports the configured object of a device', () => {
            expect(collect([device('d1', '0_userdata.0.lamp')])).to.deep.equal([
                {
                    id: '0_userdata.0.lamp',
                    access: ['read', 'write'],
                    where: ['Device "Kitchen light"'],
                    objectId: 'matter.0.devices.d1',
                    link: '#tab-matter-0',
                },
            ]);
        });

        it('adds the states the running device took from the object, the subscribed ones as triggers', () => {
            const usages = collect([bridge('b1', [entry('e1', 'hm-rpc.0.ABC.1')])], {
                'matter.0.bridges.b1/e1': DIMMER,
            });
            expect(usages.map(({ id, access, runtime }) => ({ id, access, runtime }))).to.deep.equal([
                { id: 'hm-rpc.0.ABC.1', access: ['read', 'write'], runtime: undefined },
                { id: 'hm-rpc.0.ABC.1.ACTUAL', access: ['read', 'trigger'], runtime: true },
                { id: 'hm-rpc.0.ABC.1.SET', access: ['read', 'write', 'trigger'], runtime: true },
                { id: 'hm-rpc.0.ABC.0.UNREACH', access: ['read', 'trigger'], runtime: true },
            ]);
            expect(usages.every(usage => usage.where[1] === 'Name of e1')).to.equal(true);
        });

        it('reports a write-only state of the mapping as written only', () => {
            const usages = collect([device('d1', 'zigbee.0.button')], {
                'matter.0.devices.d1': { read: [], write: ['zigbee.0.button.PRESS'], subscribed: [] },
            });
            expect(usages[1]).to.include({ id: 'zigbee.0.button.PRESS', runtime: true });
            expect(usages[1].access).to.deep.equal(['write']);
        });

        it('merges a mapped state into the configured one, which is no runtime usage then', () => {
            const usages = collect([device('d1', '0_userdata.0.socket')], {
                'matter.0.devices.d1': {
                    read: ['0_userdata.0.socket'],
                    write: ['0_userdata.0.socket'],
                    subscribed: ['0_userdata.0.socket'],
                },
            });
            expect(usages).to.have.length(1);
            expect(usages[0].access).to.deep.equal(['read', 'write', 'trigger']);
            expect(usages[0]).not.to.have.property('runtime');
        });

        it('keeps one usage per entry, also when two entries use the same object', () => {
            const usages = collect([bridge('b1', [entry('e1', 'hm-rpc.0.ABC.1'), entry('e2', 'hm-rpc.0.ABC.1')])]);
            expect(usages.map(usage => usage.where[1])).to.deep.equal(['Name of e1', 'Name of e2']);
        });

        it('marks the usages of a disabled bridge, entry or device as inactive', () => {
            const usages = collect([
                bridge('b1', [entry('e1', 'a.0.on'), entry('e2', 'a.0.off', { enabled: false })]),
                bridge('b2', [entry('e3', 'b.0.on')], { enabled: false }),
                device('d1', 'c.0.on'),
                device('d2', 'c.0.off', { enabled: false }),
            ]);
            expect(Object.fromEntries(usages.map(usage => [usage.id, usage.active]))).to.deep.equal({
                'a.0.on': undefined,
                'a.0.off': false,
                'b.0.on': false,
                'c.0.on': undefined,
                'c.0.off': false,
            });
        });

        it('skips deleted objects, entries without an object and objects of other kinds', () => {
            const deleted = bridge('b1', [entry('e1', 'a.0.on')]);
            deleted.native.deleted = true;
            const usages = collect([
                deleted,
                bridge('b2', [entry('e2', ''), null as unknown as BridgeDeviceDescription, entry('e3', 'b.0.on')]),
                device('d1', ''),
                { ...device('d2', 'c.0.on'), _id: 'matter.0.controller.d2' },
            ]);
            expect(usages.map(usage => usage.id)).to.deep.equal(['b.0.on']);
        });

        it('names the bridge and the device in the requested language, English if there is none', () => {
            const usages = collect(
                [
                    bridge('b1', [entry('e1', 'a.0.on')], {}, { en: 'Living room', de: 'Wohnzimmer' }),
                    device('d1', 'b.0.on', {}, { en: 'Kitchen $& light' }),
                ],
                {},
                { lang: 'de' },
            );
            expect(usages.map(usage => usage.where)).to.deep.equal([
                ['Bridge "Wohnzimmer"', 'Name of e1'],
                ['Gerät "Kitchen $& light"'],
            ]);
        });

        it('takes the name of the configuration if the object has none', () => {
            const usages = collect([bridge('b1', [entry('e1', 'a.0.on')], { name: 'Hall' }, '')]);
            expect(usages[0].where[0]).to.equal('Bridge "Hall"');
        });

        it('returns only the usages of the requested IDs, exactly', () => {
            const objects = [bridge('b1', [entry('e1', 'hm-rpc.0.ABC.1')]), device('d1', 'hm-rpc.0.ABC.1.SET')];
            const running = { 'matter.0.bridges.b1/e1': DIMMER };
            const usages = collect(objects, running, { ids: ['hm-rpc.0.ABC.1.SET', 'hm-rpc.0.ABC'] });
            expect(usages.map(({ id, objectId, runtime }) => ({ id, objectId, runtime }))).to.deep.equal([
                { id: 'hm-rpc.0.ABC.1.SET', objectId: 'matter.0.bridges.b1', runtime: true },
                { id: 'hm-rpc.0.ABC.1.SET', objectId: 'matter.0.devices.d1', runtime: undefined },
            ]);
            expect(collect(objects, running, { ids: [] })).to.have.length(5);
        });
    });

    describe('GenericDevice.stateIds', () => {
        afterEach(() => {
            SubscribeManager.subscribes.clear();
        });

        it('tells the states a dimmer reads, writes and follows', async () => {
            const states: Record<string, Partial<ioBroker.StateCommon>> = {
                ACTUAL: { type: 'number', role: 'value.dimmer', write: false, min: 0, max: 100, unit: '%' },
                SET: { type: 'number', role: 'level.dimmer', min: 0, max: 100, unit: '%' },
                ON_SET: { type: 'boolean', role: 'switch.light' },
            };
            const objects: ObjectMap = {};
            for (const [name, common] of Object.entries(states)) {
                const id = `hm-rpc.0.ABC.1.${name}`;
                objects[id] = {
                    _id: id,
                    type: 'state',
                    common: { name, read: true, write: true, ...common },
                    native: {},
                } as ioBroker.Object;
            }
            const adapter = new MockObjectAdapter(objects) as unknown as ioBroker.Adapter;
            SubscribeManager.setAdapter(adapter);
            const detected: DetectedDevice = {
                type: Types.dimmer,
                isIoBrokerDevice: true,
                states: Object.entries(states).map(([name, common]) => ({
                    name,
                    id: `hm-rpc.0.ABC.1.${name}`,
                    type: common.type === 'boolean' ? StateType.Boolean : StateType.Number,
                    read: true,
                    write: common.write !== false,
                })),
            };
            const device = await DeviceFactory(detected, adapter, entry('e1', 'hm-rpc.0.ABC.1'), false);
            await device.init();

            const { read, write, subscribed } = device.stateIds;
            expect(read).to.have.members(['hm-rpc.0.ABC.1.ACTUAL', 'hm-rpc.0.ABC.1.SET', 'hm-rpc.0.ABC.1.ON_SET']);
            expect(write).to.have.members(['hm-rpc.0.ABC.1.SET', 'hm-rpc.0.ABC.1.ON_SET']);
            expect(subscribed).to.have.members([
                'hm-rpc.0.ABC.1.ACTUAL',
                'hm-rpc.0.ABC.1.SET',
                'hm-rpc.0.ABC.1.ON_SET',
            ]);
            await device.destroy();
        });
    });

    describe('readStateUsagesRequest', () => {
        it('takes the IDs and the language of the message', () => {
            expect(readStateUsagesRequest({ ids: ['a.0.b', '', 5, null], lang: 'de', other: true })).to.deep.equal({
                ids: ['a.0.b'],
                lang: 'de',
            });
        });

        it('asks for all usages in the default language without a valid message', () => {
            expect(readStateUsagesRequest(undefined)).to.deep.equal({});
            expect(readStateUsagesRequest('ids')).to.deep.equal({});
            expect(readStateUsagesRequest({ ids: 'a.0.b', lang: '' })).to.deep.equal({});
            expect(readStateUsagesRequest({ lang: 'xx' })).to.deep.equal({});
        });
    });
});
