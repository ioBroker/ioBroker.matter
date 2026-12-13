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
import { Thermostat } from '@matter/main/clusters';
import { FabricAuthority } from '@matter/main/protocol';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import ioBrokerDeviceFabric from '../src/matter/to-iobroker/ioBrokerFactory';
import type { GenericDeviceToIoBroker } from '../src/matter/to-iobroker/GenericDeviceToIoBroker';

/**
 * Eve Thermo reports the valve position only in the Eve vendor cluster on its thermostat endpoint. The peer is
 * restored from storage, so no commissioning and no network is needed.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

/** The Eve cluster on the thermostat endpoint: absent, or with the valve attribute stored and/or listed (default) */
type EveCluster = 'none' | { storedValve: number | undefined; listed?: boolean };

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const THERMOSTAT_DEVICE_TYPE = 0x0301;
const EVE_CLUSTER = 0x130afc01;
const EVE_VALVE_POSITION_ATTRIBUTE = 0x130a0018;
const EVE_VENDOR_ID = 0x130a;
const BASE_ID = 'controller.node.thermo';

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

function seedThermo(store: Store, fabricIndex: number, eveCluster: EveCluster, vendorId: number): void {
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
        '1': 'Eve Systems',
        '2': vendorId,
        '3': 'Eve Thermo',
        '4': 79,
        '5': '',
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 4, 5, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 2,
        __version__: 2,
    };
    const serverList = [29, 3, Thermostat.id, ...(eveCluster === 'none' ? [] : [EVE_CLUSTER])];
    store['nodes.peer1.endpoints.1.29'] = descriptor(THERMOSTAT_DEVICE_TYPE, serverList, []);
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
    store[`nodes.peer1.endpoints.1.${Thermostat.id}`] = {
        '0': 2050, // localTemperature
        '3': 700, // absMinHeatSetpointLimit
        '4': 3000, // absMaxHeatSetpointLimit
        '18': 2100, // occupiedHeatingSetpoint
        '27': 2, // controlSequenceOfOperation: heating only
        '28': 4, // systemMode: heat
        '65528': [],
        '65529': [0],
        '65531': [0, 3, 4, 18, 27, 28, 65528, 65529, 65531, 65532, 65533],
        '65532': { heating: true },
        '65533': 7,
        __version__: 4,
    };
    if (eveCluster !== 'none') {
        store[`nodes.peer1.endpoints.1.${EVE_CLUSTER}`] = {
            ...(eveCluster.storedValve === undefined
                ? {}
                : { [EVE_VALVE_POSITION_ATTRIBUTE.toString()]: eveCluster.storedValve }),
            '65528': [],
            '65529': [],
            '65531': [
                ...(eveCluster.listed === false ? [] : [EVE_VALVE_POSITION_ATTRIBUTE]),
                65528,
                65529,
                65531,
                65532,
                65533,
            ],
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

async function withThermo(
    eveCluster: EveCluster,
    vendorId: number,
    action: (device: GenericDeviceToIoBroker, adapter: MockControllerAdapter) => Promise<void>,
): Promise<void> {
    const environment = await createMatterTestEnvironment('eve-thermo-valve');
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
    seedThermo(storage.store(NAMESPACE).data, fabricIndex, eveCluster, vendorId);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    let device: GenericDeviceToIoBroker | undefined;
    try {
        const [peer] = [...controller.peers];
        await adapter.extendObjectAsync(BASE_ID, { type: 'device', common: { name: 'thermo' }, native: {} });
        device = await ioBrokerDeviceFabric(
            peer,
            peer.endpoints.for(1),
            peer,
            adapter as unknown as ioBroker.Adapter,
            BASE_ID,
            'controller.node.info.connection',
            'thermo',
        );
        await action(device, adapter);
    } finally {
        await device?.destroy();
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

describe('ThermostatToIoBroker (controller: Eve Thermo valve position)', () => {
    it('creates VALVE in % and takes reports of the Eve vendor attribute', async () => {
        await withThermo({ storedValve: 35 }, EVE_VENDOR_ID, async (device, adapter) => {
            expect(device.constructor.name).to.equal('ThermostatToIoBroker');
            expect(device.deviceConfiguration.pollInterval, 'Eve device polls the valve').to.not.equal(undefined);
            expect(adapter.objects.get(`${BASE_ID}.VALVE`)?.common).to.include({
                type: 'number',
                role: 'value.valve',
                unit: '%',
            });
            expect(adapter.valueOf(BASE_ID, 'VALVE')).to.equal(35);

            await device.handleChangedAttribute({
                endpointId: EndpointNumber(1),
                clusterId: ClusterId(EVE_CLUSTER),
                attributeId: AttributeId(EVE_VALVE_POSITION_ATTRIBUTE),
                attributeName: 'valvePosition',
                value: 80,
            });
            expect(adapter.states.get(`${BASE_ID}.VALVE`)).to.include({ val: 80, ack: true });
        });
    }).timeout(20000);

    it('creates no VALVE for a thermostat without the Eve vendor cluster', async () => {
        await withThermo('none', EVE_VENDOR_ID, async (device, adapter) => {
            expect(device.constructor.name).to.equal('ThermostatToIoBroker');
            expect(adapter.objects.has(`${BASE_ID}.VALVE`)).to.equal(false);
            expect(adapter.valueOf(BASE_ID, 'ACTUAL')).to.equal(20.5);
        });
    }).timeout(20000);

    it('does not poll the valve of a thermostat from another vendor with the Eve cluster', async () => {
        await withThermo({ storedValve: 35 }, 0xfff1, async (device, adapter) => {
            expect(adapter.valueOf(BASE_ID, 'VALVE')).to.equal(35);
            expect(device.deviceConfiguration.pollInterval).to.equal(undefined);
        });
    }).timeout(20000);

    it('creates and polls VALVE when the attribute is listed but no value is stored yet', async () => {
        await withThermo({ storedValve: undefined }, EVE_VENDOR_ID, async (device, adapter) => {
            expect(adapter.objects.has(`${BASE_ID}.VALVE`)).to.equal(true);
            expect(device.deviceConfiguration.pollInterval).to.not.equal(undefined);

            await device.handleChangedAttribute({
                endpointId: EndpointNumber(1),
                clusterId: ClusterId(EVE_CLUSTER),
                attributeId: AttributeId(EVE_VALVE_POSITION_ATTRIBUTE),
                attributeName: 'valvePosition',
                value: 42,
            });
            expect(adapter.states.get(`${BASE_ID}.VALVE`)).to.include({ val: 42, ack: true });
        });
    }).timeout(20000);

    it('creates no VALVE when the Eve cluster neither lists nor stores the attribute', async () => {
        await withThermo({ storedValve: undefined, listed: false }, EVE_VENDOR_ID, async (_device, adapter) => {
            expect(adapter.objects.has(`${BASE_ID}.VALVE`)).to.equal(false);
        });
    }).timeout(20000);
});
