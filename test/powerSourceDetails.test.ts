import { expect } from 'chai';
import {
    ControllerBehavior,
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
import ioBrokerDeviceFabric from '../src/matter/to-iobroker/ioBrokerFactory';
import type { GenericDeviceToIoBroker } from '../src/matter/to-iobroker/GenericDeviceToIoBroker';

/**
 * Reads the power source details of a controller device. The peer is restored from storage, so no commissioning and
 * no network is needed.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const SPEAKER_DEVICE_TYPE = 0x0022;
const BASE_ID = 'controller.node.speaker';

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

function seedSpeaker(store: Store, fabricIndex: number, battery: Record<string, SupportedStorageTypes>): void {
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
    store['nodes.peer1.endpoints.1.29'] = descriptor(SPEAKER_DEVICE_TYPE, [29, 6, 8, 47], []);
    store['nodes.peer1.endpoints.1.6'] = {
        '0': true,
        '65528': [],
        '65529': [0, 1, 2],
        '65531': [0, 65528, 65529, 65531, 65532, 65533],
        '65532': { lighting: false, deadFrontBehavior: false, offOnly: false },
        '65533': 6,
        __version__: 3,
    };
    store['nodes.peer1.endpoints.1.8'] = {
        '0': 100,
        '15': {},
        '17': null,
        '65528': [],
        '65529': [0, 1, 2, 3, 4, 5, 6, 7],
        '65531': [0, 15, 17, 65528, 65529, 65531, 65532, 65533],
        '65532': { onOff: true, lighting: false, frequency: false },
        '65533': 6,
        __version__: 4,
    };
    store['nodes.peer1.endpoints.1.47'] = {
        '0': 1,
        '1': 0,
        '2': 'Battery',
        '14': 0,
        '15': false,
        '16': 0,
        '31': [],
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 14, 15, 16, 31, 65528, 65529, 65531, 65532, 65533, ...Object.keys(battery).map(Number)],
        '65532': { wired: false, battery: true, rechargeable: false, replaceable: false },
        '65533': 3,
        ...battery,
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

async function withSpeaker(
    battery: Record<string, SupportedStorageTypes>,
    action: (device: GenericDeviceToIoBroker, adapter: MockControllerAdapter) => Promise<void>,
): Promise<void> {
    const environment = await createMatterTestEnvironment('power-source-details');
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
    seedSpeaker(storage.store(NAMESPACE).data, fabricIndex, battery);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    let device: GenericDeviceToIoBroker | undefined;
    try {
        const [peer] = [...controller.peers];
        const endpoint = peer.endpoints.for(1);
        await adapter.extendObjectAsync(BASE_ID, { type: 'device', common: { name: 'speaker' }, native: {} });
        device = await ioBrokerDeviceFabric(
            peer,
            endpoint,
            peer,
            adapter as unknown as ioBroker.Adapter,
            BASE_ID,
            'controller.node.info.connection',
            'speaker',
        );
        await action(device, adapter);
    } finally {
        await device?.destroy();
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

describe('power source details of a controller device', () => {
    it('shows the battery voltage and the battery level as separate entries', async () => {
        await withSpeaker({ '11': 2950, '12': 160 }, async device => {
            expect(device.getMatterStates()).to.include({ batteryVoltage: '2.95 V', batteryLevel: '80%' });
        });
    });

    it('shows only the battery level for a device that reports no voltage', async () => {
        await withSpeaker({ '12': 160 }, async device => {
            const states = device.getMatterStates();
            expect(states).to.include({
                __header__powersourcedetails: 'Power Source Details',
                batteryLevel: '80%',
            });
            expect(states).to.not.have.property('batteryVoltage');
        });
    });

    it('shows only the battery voltage for a device that reports no level', async () => {
        await withSpeaker({ '11': 2950 }, async device => {
            const states = device.getMatterStates();
            expect(states).to.include({ batteryVoltage: '2.95 V' });
            expect(states).to.not.have.property('batteryLevel');
        });
    });
});
