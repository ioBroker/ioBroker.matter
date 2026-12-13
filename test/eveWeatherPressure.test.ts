import { expect } from 'chai';
import {
    AttributeId,
    ClusterId,
    ControllerBehavior,
    EndpointNumber,
    MockStorageService,
    ServerNode,
    StorageService,
    type Environment,
    type SupportedStorageTypes,
} from '@matter/main';
import { TemperatureMeasurement } from '@matter/main/clusters';
import { FabricAuthority } from '@matter/main/protocol';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import ioBrokerDeviceFabric from '../src/matter/to-iobroker/ioBrokerFactory';
import type { GenericDeviceToIoBroker } from '../src/matter/to-iobroker/GenericDeviceToIoBroker';

/**
 * Eve Weather reports the air pressure only in the Eve vendor cluster on its temperature endpoint. The peer is
 * restored from storage, so no commissioning and no network is needed.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

/** The Eve cluster on the temperature endpoint: absent, or listing the pressure attribute with or without a stored value */
type EveCluster = 'none' | { storedPressure: number | undefined };

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const TEMPERATURE_SENSOR_DEVICE_TYPE = 0x0302;
const EVE_CLUSTER = 0x130afc01;
const EVE_PRESSURE_ATTRIBUTE = 0x130a0014;
const BASE_ID = 'controller.node.weather';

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

function seedWeather(store: Store, fabricIndex: number, eveCluster: EveCluster): void {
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
        '1': 'Eve Systems',
        '2': 4874,
        '3': 'Eve Weather',
        '4': 87,
        '5': '',
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 4, 5, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 2,
        __version__: 2,
    };
    const serverList = eveCluster !== 'none' ? [29, 3, TemperatureMeasurement.Cluster.id, EVE_CLUSTER] : [29, 3, 1026];
    store['nodes.peer1.endpoints.1.29'] = descriptor(TEMPERATURE_SENSOR_DEVICE_TYPE, serverList, []);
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
    store[`nodes.peer1.endpoints.1.${TemperatureMeasurement.Cluster.id}`] = {
        '0': 2050,
        '1': -4000,
        '2': 8500,
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 4,
        __version__: 4,
    };
    if (eveCluster !== 'none') {
        store[`nodes.peer1.endpoints.1.${EVE_CLUSTER}`] = {
            ...(eveCluster.storedPressure === undefined
                ? {}
                : { [EVE_PRESSURE_ATTRIBUTE.toString()]: eveCluster.storedPressure }),
            '65528': [],
            '65529': [],
            '65531': [EVE_PRESSURE_ATTRIBUTE, 65528, 65529, 65531, 65532, 65533],
            '65532': 0,
            '65533': 1,
            __version__: 5,
        };
    }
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

async function withWeather(
    eveCluster: EveCluster,
    action: (device: GenericDeviceToIoBroker, adapter: MockControllerAdapter) => Promise<void>,
): Promise<void> {
    const environment = await createMatterTestEnvironment('eve-weather-pressure');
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
    seedWeather(storage.store(NAMESPACE).data, fabricIndex, eveCluster);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    let device: GenericDeviceToIoBroker | undefined;
    try {
        const [peer] = [...controller.peers];
        const endpoint = peer.endpoints.for(1);
        await adapter.extendObjectAsync(BASE_ID, { type: 'device', common: { name: 'weather' }, native: {} });
        device = await ioBrokerDeviceFabric(
            peer,
            endpoint,
            peer,
            adapter as unknown as ioBroker.Adapter,
            BASE_ID,
            'controller.node.info.connection',
            'weather',
        );
        await action(device, adapter);
    } finally {
        await device?.destroy();
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

const reportPressure = (device: GenericDeviceToIoBroker, value: number): Promise<void> =>
    device.handleChangedAttribute({
        endpointId: EndpointNumber(1),
        clusterId: ClusterId(EVE_CLUSTER),
        attributeId: AttributeId(EVE_PRESSURE_ATTRIBUTE),
        attributeName: 'pressure',
        value,
    });

describe('TemperatureSensorToIoBroker (controller: Eve Weather air pressure)', () => {
    it('creates PRESSURE in hPa and takes reports of the Eve vendor attribute', async () => {
        await withWeather({ storedPressure: 1013.5 }, async (device, adapter) => {
            expect(device.constructor.name).to.equal('TemperatureSensorToIoBroker');
            const object = adapter.objects.get(`${BASE_ID}.PRESSURE`);
            expect(object?.common).to.include({ type: 'number', role: 'value.pressure', unit: 'hPa' });
            expect(adapter.valueOf(BASE_ID, 'ACTUAL')).to.equal(20.5);
            expect(adapter.valueOf(BASE_ID, 'PRESSURE')).to.equal(1013.5);

            await reportPressure(device, 998.7);
            expect(adapter.states.get(`${BASE_ID}.PRESSURE`)).to.include({ val: 998.7, ack: true });
        });
    }).timeout(20000);

    it('creates no PRESSURE for a temperature sensor without the Eve vendor cluster', async () => {
        await withWeather('none', async (device, adapter) => {
            expect(device.constructor.name).to.equal('TemperatureSensorToIoBroker');
            expect(adapter.objects.has(`${BASE_ID}.PRESSURE`)).to.equal(false);
            expect(adapter.valueOf(BASE_ID, 'ACTUAL')).to.equal(20.5);
        });
    }).timeout(20000);

    it('creates PRESSURE when the attribute is listed but no value is stored yet', async () => {
        await withWeather({ storedPressure: undefined }, async (device, adapter) => {
            expect(adapter.objects.has(`${BASE_ID}.PRESSURE`)).to.equal(true);

            await reportPressure(device, 1001.2);
            expect(adapter.states.get(`${BASE_ID}.PRESSURE`)).to.include({ val: 1001.2, ack: true });
        });
    }).timeout(20000);
});
