import { expect } from 'chai';
import {
    AttributeId,
    ClusterId,
    ControllerBehavior,
    EndpointNumber,
    MockStorageService,
    ServerNode,
    StorageService,
    type ClientNode,
    type Endpoint,
    type Environment,
    type SupportedStorageTypes,
} from '@matter/main';
import { ColorControl, LevelControl, OnOff } from '@matter/main/clusters';
import { FabricAuthority } from '@matter/main/protocol';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';
import { FakeOnOffLevelDevice } from './helpers/fakeOnOffLevelDevice';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import { DimmableToIoBroker } from '../src/matter/to-iobroker/DimmableToIoBroker';
import { ExtendedColorLightToIoBroker } from '../src/matter/to-iobroker/ExtendedColorLightToIoBroker';
import type { GenericDeviceToIoBroker } from '../src/matter/to-iobroker/GenericDeviceToIoBroker';
import type { OnOffLevelTarget } from '../src/matter/to-iobroker/OnOffLevelCommands';
import type { MatterAdapter } from '../src/main';

/**
 * The wiring of a level 0 write in the light converters: the level state stays 0 while the light is off. The peer is
 * restored from storage and its commands go to a fake device, so no commissioning and no network is needed.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const DIMMABLE_LIGHT_DEVICE_TYPE = 0x0101;
const COLOR_TEMPERATURE_LIGHT_DEVICE_TYPE = 0x010c;
const BASE_ID = 'controller.node.light';

/** The device the light under test sends its commands to; set before each light is created. */
let commandTarget: FakeOnOffLevelDevice;

class DimmableWithFakeCommands extends DimmableToIoBroker {
    protected override get onOffLevelTarget(): OnOffLevelTarget {
        return commandTarget;
    }
}

class ColorLightWithFakeCommands extends ExtendedColorLightToIoBroker {
    protected override get onOffLevelTarget(): OnOffLevelTarget {
        return commandTarget;
    }
}

/** A light converter and the names of its ioBroker level and power states. */
interface LightKind {
    name: string;
    deviceType: number;
    Converter: typeof DimmableWithFakeCommands | typeof ColorLightWithFakeCommands;
    level: string;
    levelActual?: string;
    power: string;
}

const LIGHTS: LightKind[] = [
    {
        name: 'dimmable light',
        deviceType: DIMMABLE_LIGHT_DEVICE_TYPE,
        Converter: DimmableWithFakeCommands,
        level: 'SET',
        levelActual: 'ACTUAL',
        power: 'ON_SET',
    },
    {
        name: 'colour temperature light',
        deviceType: COLOR_TEMPERATURE_LIGHT_DEVICE_TYPE,
        Converter: ColorLightWithFakeCommands,
        level: 'DIMMER',
        power: 'ON',
    },
];

function descriptor(
    deviceType: number,
    serverList: number[],
    partsList: number[],
): Record<string, SupportedStorageTypes> {
    return {
        '0': [{ deviceType, revision: 1 }],
        '1': serverList,
        '2': [],
        '3': partsList,
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 65528, 65529, 65531, 65532, 65533],
        '65532': { tagList: false },
        '65533': 2,
        __version__: 1,
    };
}

function seedLight(store: Store, fabricIndex: number, kind: LightKind, onOff: boolean, currentLevel: number): void {
    const root = 'nodes.peer1.endpoints.0';
    store[`${root}.commissioning`] = {
        peerAddress: { fabricIndex, nodeId: 15398113178295236885n },
        addresses: [{ ip: '127.0.0.1', port: 5540, type: 'udp' }],
        fabricIndexOnPeer: 1,
        deviceIdentifier: 'AAAAAAAAAAAAAAAA-CCCCCCCCCCCCCCCC._matter._tcp.local',
        discoveredAt: 1767704480040,
        ttl: 120000,
    };
    store[`${root}.29`] = descriptor(22, [29, 40], [1]);
    store[`${root}.40`] = {
        '0': 17,
        '1': 'Test',
        '2': 0xfff1,
        '3': 'Dimmer',
        '4': 0x8000,
        '5': '',
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 4, 5, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 2,
        __version__: 2,
    };
    const isColorLight = kind.deviceType === COLOR_TEMPERATURE_LIGHT_DEVICE_TYPE;
    store['nodes.peer1.endpoints.1.29'] = descriptor(
        kind.deviceType,
        [29, 3, OnOff.id, LevelControl.id, ...(isColorLight ? [ColorControl.id] : [])],
        [],
    );
    if (isColorLight) {
        store[`nodes.peer1.endpoints.1.${ColorControl.id}`] = {
            '7': 250, // colorTemperatureMireds
            '8': 2, // colorMode: colour temperature
            '15': {}, // options
            '16': 0, // numberOfPrimaries
            '16385': 2, // enhancedColorMode
            '16394': { colorTemperature: true }, // colorCapabilities
            '16395': 153, // colorTempPhysicalMinMireds
            '16396': 500, // colorTempPhysicalMaxMireds
            '65528': [],
            '65529': [10, 75, 76, 71],
            '65531': [7, 8, 15, 16, 16385, 16394, 16395, 16396, 65528, 65529, 65531, 65532, 65533],
            '65532': { colorTemperature: true },
            '65533': 7,
            __version__: 6,
        };
    }
    store['nodes.peer1.endpoints.1.3'] = {
        '0': 0,
        '1': 2,
        '65528': [],
        '65529': [0],
        '65531': [0, 1, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 4,
        __version__: 3,
    };
    store[`nodes.peer1.endpoints.1.${OnOff.id}`] = {
        '0': onOff,
        '65528': [],
        '65529': [0, 1, 2],
        '65531': [0, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 6,
        __version__: 4,
    };
    store[`nodes.peer1.endpoints.1.${LevelControl.id}`] = {
        '0': currentLevel,
        '2': 1, // minLevel
        '3': 254, // maxLevel
        '15': {}, // options
        '17': null, // onLevel
        '65528': [],
        '65529': [0, 1, 2, 3, 4, 5, 6, 7],
        '65531': [0, 2, 3, 15, 17, 65528, 65529, 65531, 65532, 65533],
        '65532': { onOff: true },
        '65533': 6,
        __version__: 5,
    };
}

async function createControllerNode(environment: Environment): Promise<ServerNode> {
    return ServerNode.create(ServerNode.RootEndpoint.with(ControllerBehavior), {
        environment,
        id: NAMESPACE,
        commissioning: { enabled: false },
        subscriptions: { persistenceEnabled: false },
        controller: { adminFabricLabel: FABRIC_LABEL },
    });
}

async function withLight(
    kind: LightKind,
    device: FakeOnOffLevelDevice,
    action: (light: GenericDeviceToIoBroker<any>, adapter: MockControllerAdapter) => Promise<void>,
    storedLevel?: number,
): Promise<void> {
    const environment = await createMatterTestEnvironment('dimmer-level-zero');
    const storage = environment.get(StorageService);
    if (!(storage instanceof MockStorageService)) {
        throw new Error('the test environment must keep its storage in memory');
    }

    const firstBoot = await createControllerNode(environment);
    let fabricIndex: number;
    try {
        const fabricAuthority = await firstBoot.env.load(FabricAuthority);
        fabricIndex = (await fabricAuthority.defaultFabric({ adminFabricLabel: FABRIC_LABEL })).fabricIndex;
    } finally {
        await firstBoot.close();
    }
    seedLight(storage.store(NAMESPACE).data, fabricIndex, kind, device.onOff, device.level ?? 0);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    commandTarget = device;
    if (storedLevel !== undefined) {
        const now = Date.now();
        adapter.states.set(`${BASE_ID}.${kind.level}`, { val: storedLevel, ack: true, ts: now, lc: now, from: 'test' });
    }
    let light: GenericDeviceToIoBroker<any> | undefined;
    try {
        const [peer]: ClientNode[] = [...controller.peers];
        const endpoint: Endpoint = peer.endpoints.for(1);
        await adapter.extendObjectAsync(BASE_ID, { type: 'device', common: { name: 'light' }, native: {} });
        light = new kind.Converter(
            peer,
            endpoint,
            peer,
            adapter as unknown as MatterAdapter,
            BASE_ID,
            kind.name,
            'controller.node.info.connection',
            'light',
        );
        await light.init();
        await action(light, adapter);
    } finally {
        await light?.destroy();
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

async function writeByUser(name: string, val: ioBroker.StateValue): Promise<void> {
    const now = Date.now();
    await SubscribeManager.observer(`${BASE_ID}.${name}`, {
        val,
        ack: false,
        ts: now,
        lc: now,
        from: 'test',
    });
}

/** Both attributes the tests report, OnOff.onOff and LevelControl.currentLevel, have the id 0. */
async function report(
    light: GenericDeviceToIoBroker<any>,
    clusterId: number,
    attributeName: 'onOff' | 'currentLevel',
    value: unknown,
): Promise<void> {
    await light.handleChangedAttribute({
        endpointId: EndpointNumber(1),
        clusterId: ClusterId(clusterId),
        attributeId: AttributeId(0),
        attributeName,
        value,
    });
}

for (const kind of LIGHTS) {
    describe(`${kind.Converter.name} (controller ${kind.name}: level 0 turns the light off and the level stays 0)`, () => {
        it('keeps the level states at 0 after level 0, also for level reports while the light is off', async () => {
            const device = new FakeOnOffLevelDevice(true, 127);
            await withLight(kind, device, async (light, adapter) => {
                expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(50);

                await writeByUser(kind.level, 0);
                expect(device.commands).to.deep.equal(['off']);
                expect(adapter.states.get(`${BASE_ID}.${kind.level}`)).to.include({ val: 0, ack: true });
                if (kind.levelActual) {
                    expect(adapter.valueOf(BASE_ID, kind.levelActual)).to.equal(0);
                }

                await report(light, LevelControl.id, 'currentLevel', 127);
                expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(0);
                if (kind.levelActual) {
                    expect(adapter.valueOf(BASE_ID, kind.levelActual)).to.equal(0);
                }

                await writeByUser(kind.power, true);
                expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 254 null']);
                await report(light, LevelControl.id, 'currentLevel', 254);
                expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(100);
            });
        }).timeout(20000);

        it('keeps the level states at 0 for power false and level reports while the Off fades', async () => {
            const device = new FakeOnOffLevelDevice(true, 127);
            device.offFades = true;
            await withLight(kind, device, async (light, adapter) => {
                await writeByUser(kind.level, 0);
                await writeByUser(kind.power, false);
                await report(light, LevelControl.id, 'currentLevel', 20);
                expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(0);

                device.onOff = false;
                await report(light, OnOff.id, 'onOff', false);
                await report(light, LevelControl.id, 'currentLevel', 127);
                expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(0);
                if (kind.levelActual) {
                    expect(adapter.valueOf(BASE_ID, kind.levelActual)).to.equal(0);
                }
            });
        }).timeout(20000);

        it('writes the device level when the light is turned on by something else after level 0', async () => {
            const device = new FakeOnOffLevelDevice(true, 127);
            await withLight(kind, device, async (light, adapter) => {
                await writeByUser(kind.level, 0);
                expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(0);

                device.onOff = true;
                await report(light, OnOff.id, 'onOff', true);
                expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(50);
                if (kind.levelActual) {
                    expect(adapter.valueOf(BASE_ID, kind.levelActual)).to.equal(50);
                }
            });
        }).timeout(20000);

        it('keeps a stored level of 0 at start and for level reports while the light is off', async () => {
            const device = new FakeOnOffLevelDevice(false, 127);
            await withLight(
                kind,
                device,
                async (light, adapter) => {
                    expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(0);
                    await report(light, LevelControl.id, 'currentLevel', 100);
                    expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(0);

                    await writeByUser(kind.power, true);
                    expect(device.commands).to.deep.equal(['moveToLevelWithOnOff 254 null']);
                },
                0,
            );
        }).timeout(20000);

        it('writes the device level at start for a stored level of 0 when the light is on', async () => {
            const device = new FakeOnOffLevelDevice(true, 127);
            await withLight(
                kind,
                device,
                async (_light, adapter) => {
                    expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(50);
                },
                0,
            );
        }).timeout(20000);

        it('keeps the level for power false and sends only On for power true', async () => {
            const device = new FakeOnOffLevelDevice(true, 127);
            await withLight(kind, device, async (_light, adapter) => {
                await writeByUser(kind.power, false);
                await writeByUser(kind.power, true);
                expect(device.commands).to.deep.equal(['off', 'on']);
                expect(adapter.valueOf(BASE_ID, kind.level)).to.equal(50);
            });
        }).timeout(20000);
    });
}
