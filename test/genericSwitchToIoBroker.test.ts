import { expect } from 'chai';
import {
    ClusterId,
    type ClientNode,
    ControllerBehavior,
    EndpointNumber,
    EventId,
    EventNumber,
    MockStorageService,
    ServerNode,
    StorageService,
    type Environment,
    type SupportedStorageTypes,
} from '@matter/main';
import { FabricAuthority } from '@matter/main/protocol';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import type { MatterAdapter } from '../src/main';
import { PropertyType } from '../src/lib/devices/DeviceStateObject';
import type { DeviceOptions } from '../src/lib/devices/GenericDevice';
import ioBrokerDeviceFabric from '../src/matter/to-iobroker/ioBrokerFactory';
import type { GenericDeviceToIoBroker } from '../src/matter/to-iobroker/GenericDeviceToIoBroker';
import { GenericSwitchToIoBroker } from '../src/matter/to-iobroker/GenericSwitchToIoBroker';

/**
 * Drives Switch events of a momentary Generic Switch through `GenericDeviceToIoBroker.handleTriggeredEvent`. The peer
 * is restored from storage, so no commissioning and no network is needed.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

interface SwitchFeatures {
    momentarySwitchRelease?: boolean;
    momentarySwitchLongPress?: boolean;
    momentarySwitchMultiPress?: boolean;
    actionSwitch?: boolean;
}

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const GENERIC_SWITCH_DEVICE_TYPE = 0x000f;
const SWITCH = 0x3b;
const BASE_ID = 'controller.node.switch';

const EVENT_IDS = {
    initialPress: 1,
    longPress: 2,
    shortRelease: 3,
    longRelease: 4,
    multiPressComplete: 6,
};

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

function seedSwitch(store: Store, fabricIndex: number, features: SwitchFeatures): void {
    const root = 'nodes.peer1.endpoints.0';
    store[`${root}.commissioning`] = {
        peerAddress: { fabricIndex, nodeId: 15398113178295236884n },
        addresses: [{ ip: '127.0.0.1', port: 5540, type: 'udp' }],
        fabricIndexOnPeer: 1,
        deviceIdentifier: 'AAAAAAAAAAAAAAAA-BBBBBBBBBBBBBBBB._matter._tcp.local',
        discoveredAt: 1767704480040,
        ttl: 120000,
    };
    store[`${root}.29`] = descriptor(22, [29, 40], [1]);
    store[`${root}.40`] = {
        '0': 17,
        '1': 'Test Vendor',
        '2': 4442,
        '3': 'Test Product',
        '4': 67,
        '5': '',
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 4, 5, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 2,
        __version__: 2,
    };
    store['nodes.peer1.endpoints.1.29'] = descriptor(GENERIC_SWITCH_DEVICE_TYPE, [29, SWITCH], []);
    const multiPress = features.momentarySwitchMultiPress ?? false;
    store[`nodes.peer1.endpoints.1.${SWITCH}`] = {
        '0': 2, // NumberOfPositions
        '1': 0, // CurrentPosition
        ...(multiPress ? { '2': 2 } : {}), // MultiPressMax
        '65528': [],
        '65529': [],
        '65531': [0, 1, ...(multiPress ? [2] : []), 65528, 65529, 65531, 65532, 65533],
        '65532': {
            latchingSwitch: false,
            momentarySwitch: true,
            momentarySwitchRelease: features.momentarySwitchRelease ?? false,
            momentarySwitchLongPress: features.momentarySwitchLongPress ?? false,
            momentarySwitchMultiPress: multiPress,
            actionSwitch: features.actionSwitch ?? false,
        },
        '65533': 2,
        __version__: 3,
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

/** A switch whose PRESS_LONG has a second event source, LongRelease. */
class TwoSourceSwitchToIoBroker extends GenericSwitchToIoBroker {
    protected override enableMomentarySwitchDeviceTypeStates(): DeviceOptions {
        this.enableDeviceTypeStateForEvent(PropertyType.PressLong, {
            endpointId: EndpointNumber(1),
            clusterId: ClusterId(SWITCH),
            eventName: 'longRelease',
            convertValue: () => true,
        });
        return super.enableMomentarySwitchDeviceTypeStates();
    }
}

type MapSwitch = (peer: ClientNode, adapter: MockControllerAdapter) => Promise<GenericDeviceToIoBroker>;

const mapByFactory: MapSwitch = (peer, adapter) =>
    ioBrokerDeviceFabric(
        peer,
        peer.endpoints.for(1),
        peer,
        adapter as unknown as ioBroker.Adapter,
        BASE_ID,
        'controller.node.info.connection',
        'switch',
    );

const mapWithTwoSources: MapSwitch = async (peer, adapter) => {
    const device = new TwoSourceSwitchToIoBroker(
        peer,
        peer.endpoints.for(1),
        peer,
        adapter as unknown as MatterAdapter,
        BASE_ID,
        'GenericSwitch',
        'controller.node.info.connection',
        'switch',
    );
    await device.init();
    return device;
};

async function withSwitch(
    features: SwitchFeatures,
    action: (device: GenericDeviceToIoBroker, adapter: MockControllerAdapter) => Promise<void>,
    mapSwitch: MapSwitch = mapByFactory,
): Promise<void> {
    const environment = await createMatterTestEnvironment('generic-switch');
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
    seedSwitch(storage.store(NAMESPACE).data, fabricIndex, features);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    let device: GenericDeviceToIoBroker | undefined;
    try {
        const [peer] = [...controller.peers];
        await adapter.extendObjectAsync(BASE_ID, { type: 'device', common: { name: 'switch' }, native: {} });
        device = await mapSwitch(peer, adapter);
        await action(device, adapter);
    } finally {
        await device?.destroy();
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

let eventNumber = 1n;
const trigger = (device: GenericDeviceToIoBroker, eventName: keyof typeof EVENT_IDS, data: unknown): Promise<void> =>
    device.handleTriggeredEvent({
        endpointId: EndpointNumber(1),
        clusterId: ClusterId(SWITCH),
        eventId: EventId(EVENT_IDS[eventName]),
        eventName,
        events: [{ eventNumber: EventNumber(eventNumber++), priority: 1, epochTimestamp: Date.now(), data }],
    });

const press = (adapter: MockControllerAdapter): ioBroker.StateValue | undefined =>
    adapter.states.get(`${BASE_ID}.PRESS`)?.val;

/** Counts the writes of one state from now on. */
function countWrites(adapter: MockControllerAdapter, name: string): { count: number } {
    const counter = { count: 0 };
    const write = adapter.setForeignStateAsync.bind(adapter);
    adapter.setForeignStateAsync = (id, value, ack) => {
        if (id.endsWith(`${BASE_ID}.${name}`)) {
            counter.count++;
        }
        return write(id, value, ack);
    };
    return counter;
}

describe('GenericSwitchToIoBroker (controller: Switch events to PRESS and PRESS_LONG)', () => {
    it('reports PRESS at InitialPress for a switch without long-press detection', async () => {
        await withSwitch({}, async (device, adapter) => {
            expect(device.constructor.name).to.equal('GenericSwitchToIoBroker');
            await trigger(device, 'initialPress', { newPosition: 1 });
            expect(press(adapter)).to.equal(true);
        });
    }).timeout(20000);

    it('reports PRESS at InitialPress for a switch with release events but without long-press detection', async () => {
        await withSwitch({ momentarySwitchRelease: true }, async (device, adapter) => {
            await trigger(device, 'initialPress', { newPosition: 1 });
            expect(press(adapter)).to.equal(true);
        });
    }).timeout(20000);

    it('reports a long press only as PRESS_LONG and a short press as PRESS at ShortRelease', async () => {
        await withSwitch({ momentarySwitchRelease: true, momentarySwitchLongPress: true }, async (device, adapter) => {
            const pressLongWrites = countWrites(adapter, 'PRESS_LONG');
            await trigger(device, 'initialPress', { newPosition: 1 });
            await trigger(device, 'longPress', { newPosition: 1 });
            expect(adapter.states.get(`${BASE_ID}.PRESS_LONG`)?.val).to.equal(true);
            await trigger(device, 'longRelease', { previousPosition: 1 });
            expect(press(adapter)).to.not.equal(true);
            expect(pressLongWrites.count, 'PRESS_LONG writes per long press').to.equal(1);

            await trigger(device, 'initialPress', { newPosition: 1 });
            expect(press(adapter)).to.not.equal(true);
            await trigger(device, 'shortRelease', { previousPosition: 1 });
            expect(press(adapter)).to.equal(true);
        });
    }).timeout(20000);

    it('runs only the converters of the event that arrived when a state has several event sources', async () => {
        await withSwitch(
            { momentarySwitchRelease: true, momentarySwitchLongPress: true },
            async (device, adapter) => {
                const pressLongWrites = countWrites(adapter, 'PRESS_LONG');
                await trigger(device, 'longPress', { newPosition: 1 });
                expect(pressLongWrites.count).to.equal(1);
                await trigger(device, 'longRelease', { previousPosition: 1 });
                expect(pressLongWrites.count).to.equal(2);
            },
            mapWithTwoSources,
        );
    }).timeout(20000);

    it('reports PRESS of a multi-press switch once per completed action, not at its releases', async () => {
        await withSwitch(
            { momentarySwitchRelease: true, momentarySwitchLongPress: true, momentarySwitchMultiPress: true },
            async (device, adapter) => {
                const pressWrites = countWrites(adapter, 'PRESS');
                for (let pressNumber = 0; pressNumber < 2; pressNumber++) {
                    await trigger(device, 'initialPress', { newPosition: 1 });
                    await trigger(device, 'shortRelease', { previousPosition: 1 });
                }
                expect(pressWrites.count).to.equal(0);
                await trigger(device, 'multiPressComplete', { previousPosition: 1, totalNumberOfPressesCounted: 2 });
                expect(press(adapter)).to.equal(true);
                expect(pressWrites.count).to.equal(1);
            },
        );
    }).timeout(20000);

    it('reports PRESS at InitialPress for an action switch without long-press detection (characterization)', async () => {
        await withSwitch({ momentarySwitchMultiPress: true, actionSwitch: true }, async (device, adapter) => {
            await trigger(device, 'initialPress', { newPosition: 1 });
            expect(press(adapter)).to.equal(true);
        });
    }).timeout(20000);

    it('reports PRESS of an action switch at a completed multi-press, not at an aborted one', async () => {
        await withSwitch(
            { momentarySwitchLongPress: true, momentarySwitchMultiPress: true, actionSwitch: true },
            async (device, adapter) => {
                await trigger(device, 'initialPress', { newPosition: 1 });
                expect(press(adapter)).to.not.equal(true);
                await trigger(device, 'multiPressComplete', { previousPosition: 1, totalNumberOfPressesCounted: 0 });
                expect(press(adapter)).to.not.equal(true);

                await trigger(device, 'initialPress', { newPosition: 1 });
                await trigger(device, 'multiPressComplete', { previousPosition: 1, totalNumberOfPressesCounted: 1 });
                expect(press(adapter)).to.equal(true);
            },
        );
    }).timeout(20000);
});
