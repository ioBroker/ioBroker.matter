import { expect } from 'chai';
import {
    ControllerBehavior,
    MockStorageService,
    NodeId,
    ServerNode,
    StorageService,
    type ClientNode,
    type Environment,
    type SupportedStorageTypes,
} from '@matter/main';
import { FabricAuthority } from '@matter/main/protocol';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import type { MatterAdapter } from '../src/main';
import { GeneralMatterNode } from '../src/matter/GeneralMatterNode';
import { ExtendedColorLightToIoBroker } from '../src/matter/to-iobroker/ExtendedColorLightToIoBroker';
import { OnOffLightToIoBroker } from '../src/matter/to-iobroker/OnOffLightToIoBroker';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';

/**
 * A device whose endpoint 1 declares a device type but lacks clusters that type requires, restored from storage so
 * no network is needed.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const PEER_NODE_ID = 15398113178295236884n;
const ROOT_NODE = 0x0016;

function descriptor(
    deviceTypes: number[],
    serverList: number[],
    partsList: number[],
): Record<string, SupportedStorageTypes> {
    return {
        '0': deviceTypes.map(deviceType => ({ deviceType, revision: 1 })),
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

const onOff: Record<string, SupportedStorageTypes> = {
    '0': true,
    '65528': [],
    '65529': [0, 1, 2],
    '65531': [0, 65528, 65529, 65531, 65532, 65533],
    '65532': { lighting: true, deadFrontBehavior: false, offOnly: false },
    '65533': 6,
    __version__: 3,
};

const levelControl: Record<string, SupportedStorageTypes> = {
    '0': 128,
    '2': 1,
    '3': 254,
    '15': {},
    '17': null,
    '65528': [],
    '65529': [0, 1, 2, 3, 4, 5, 6, 7],
    '65531': [0, 2, 3, 15, 17, 65528, 65529, 65531, 65532, 65533],
    '65532': { onOff: true, lighting: true, frequency: false },
    '65533': 6,
    __version__: 4,
};

const colorControl: Record<string, SupportedStorageTypes> = {
    '8': 2,
    '15': {},
    '16385': 2,
    '16394': { hueSaturation: false, enhancedHue: false, colorLoop: false, xy: false, colorTemperature: true },
    '7': 250,
    '16395': 153,
    '16396': 500,
    '65528': [],
    '65529': [10, 71, 75, 76],
    '65531': [7, 8, 15, 16385, 16394, 16395, 16396, 65528, 65529, 65531, 65532, 65533],
    '65532': { hueSaturation: false, enhancedHue: false, colorLoop: false, xy: false, colorTemperature: true },
    '65533': 7,
    __version__: 5,
};

function seedDevice(
    store: Store,
    fabricIndex: number,
    deviceTypes: number[],
    clusters: Record<number, Record<string, SupportedStorageTypes>>,
): void {
    const endpoint = (number: number): string => `nodes.peer1.endpoints.${number}`;
    store[`${endpoint(0)}.commissioning`] = {
        peerAddress: { fabricIndex, nodeId: PEER_NODE_ID },
        addresses: [{ ip: '127.0.0.1', port: 5540, type: 'udp' }],
        fabricIndexOnPeer: 1,
        deviceIdentifier: 'AAAAAAAAAAAAAAAA-BBBBBBBBBBBBBBBB._matter._tcp.local',
        discoveredAt: 1767704480040,
        ttl: 120000,
    };
    store[`${endpoint(0)}.29`] = descriptor([ROOT_NODE], [29, 40], [1]);
    store[`${endpoint(0)}.40`] = {
        '0': 17,
        '1': 'Test Vendor',
        '2': 4442,
        '3': 'Smart Light',
        '4': 67,
        '5': '',
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 4, 5, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 2,
        __version__: 2,
    };
    const ids = Object.keys(clusters).map(Number);
    store[`${endpoint(1)}.29`] = descriptor(deviceTypes, [29, ...ids], []);
    for (const id of ids) {
        store[`${endpoint(1)}.${id}`] = clusters[id];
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

/** Restores the device from storage and passes its controller-side peer to `action`. */
async function withRestoredDevice<T>(
    deviceTypes: number[],
    clusters: Record<number, Record<string, SupportedStorageTypes>>,
    action: (peer: ClientNode, adapter: MockControllerAdapter) => Promise<T>,
): Promise<T> {
    const environment = await createMatterTestEnvironment('missing-clusters');
    const storage = environment.get(StorageService);
    if (!(storage instanceof MockStorageService)) {
        throw new Error('the test environment must keep its storage in memory');
    }
    let fabricIndex: number;
    const firstBoot = await createControllerNode(environment);
    try {
        const fabricAuthority = await firstBoot.env.load(FabricAuthority);
        fabricIndex = (await fabricAuthority.defaultFabric({ adminFabricLabel: FABRIC_LABEL })).fabricIndex;
    } finally {
        await firstBoot.close();
    }
    seedDevice(storage.store(NAMESPACE).data, fabricIndex, deviceTypes, clusters);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    try {
        const [peer]: ClientNode[] = [...controller.peers];
        return await action(peer, adapter);
    } finally {
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

/** Builds the ioBroker objects of the restored device and returns the mapping class of endpoint 1. */
async function mappingOf(
    deviceType: number,
    clusters: Record<number, Record<string, SupportedStorageTypes>>,
): Promise<string | undefined> {
    return (await mapEndpoint(deviceType, clusters)).mapping;
}

/** Like {@link mappingOf}, and also returns the ids of the ioBroker objects the adapter created and its info logs. */
async function mapEndpoint(
    deviceType: number,
    clusters: Record<number, Record<string, SupportedStorageTypes>>,
): Promise<{ mapping: string | undefined; objectIds: string[]; infos: string[] }> {
    return withRestoredDevice([deviceType], clusters, async (peer, adapter) => {
        const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
        try {
            await node.applyConfiguration(
                {
                    nodeId: NodeId(PEER_NODE_ID),
                    exposeMatterApplicationClusterData: false,
                    exposeMatterSystemClusterData: false,
                },
                true,
            );
            return {
                mapping: node.devices.get(1)?.constructor.name,
                objectIds: [...adapter.objects.keys()],
                infos: adapter.infos,
            };
        } finally {
            await node.destroy();
        }
    });
}

const ON_OFF_LIGHT = 0x0100;
const DIMMABLE_LIGHT = 0x0101;
const COLOR_TEMPERATURE_LIGHT = 0x010c;
const EXTENDED_COLOR_LIGHT = 0x010d;
const DIMMABLE_PLUG_IN_UNIT = 0x010b;
const BRIDGED_NODE = 0x0013;

const bridgedBasicInformation: Record<string, SupportedStorageTypes> = {
    '5': 'Lamp',
    '17': true,
    '18': 'unique-lamp',
    '65528': [],
    '65529': [],
    '65531': [5, 17, 18, 65528, 65529, 65531, 65532, 65533],
    '65532': {},
    '65533': 4,
    __version__: 2,
};

describe('controller: a device that lacks a cluster its device type requires', function () {
    this.timeout(30_000);

    it('maps a colour light without ColorControl by the clusters it has', async () => {
        expect(await mappingOf(EXTENDED_COLOR_LIGHT, { 6: onOff, 8: levelControl })).to.equal('DimmableToIoBroker');
        expect(await mappingOf(COLOR_TEMPERATURE_LIGHT, { 6: onOff })).to.equal('OnOffLightToIoBroker');
    });

    it('maps a dimmable light or plug without LevelControl as an on/off one', async () => {
        expect(await mappingOf(DIMMABLE_LIGHT, { 6: onOff })).to.equal('OnOffLightToIoBroker');
        expect(await mappingOf(DIMMABLE_PLUG_IN_UNIT, { 6: onOff })).to.equal('OnOffPlugInUnitToIoBroker');
    });

    it('keeps the full mapping for a device that has the clusters', async () => {
        expect(await mappingOf(COLOR_TEMPERATURE_LIGHT, { 6: onOff, 8: levelControl, 768: colorControl })).to.equal(
            'ExtendedColorLightToIoBroker',
        );
        expect(await mappingOf(ON_OFF_LIGHT, { 6: onOff })).to.equal('OnOffLightToIoBroker');

        const { infos } = await mapEndpoint(COLOR_TEMPERATURE_LIGHT, { 6: onOff, 8: levelControl, 768: colorControl });
        expect(infos.some(message => message.includes('lacks a cluster it requires'))).to.equal(false);
    });

    it('maps a colour light without LevelControl as a colour light without a dimmer state', async () => {
        const { mapping, objectIds, infos } = await mapEndpoint(COLOR_TEMPERATURE_LIGHT, {
            6: onOff,
            768: colorControl,
        });
        expect(mapping).to.equal('ExtendedColorLightToIoBroker');
        const lightStates = objectIds
            .filter(id => id.includes('.ColorTemperatureLight-1.'))
            .map(id => id.slice(id.lastIndexOf('.') + 1));
        expect(lightStates).to.include.members(['ON', 'TEMPERATURE']);
        expect(lightStates).to.not.include('DIMMER');
        expect(infos.some(message => message.includes('lacks a cluster it requires'))).to.equal(true);
    });

    it('exposes the clusters unmapped when the mapping still cannot be set up, instead of failing the node', async () => {
        const init = ExtendedColorLightToIoBroker.prototype.init;
        ExtendedColorLightToIoBroker.prototype.init = async () => {
            throw new Error('mapping cannot be set up');
        };
        try {
            expect(await mappingOf(COLOR_TEMPERATURE_LIGHT, { 6: onOff, 8: levelControl, 768: colorControl })).to.equal(
                'UtilityOnlyToIoBroker',
            );
        } finally {
            ExtendedColorLightToIoBroker.prototype.init = init;
        }
    });

    it('does not mark the node offline when a bridged device mapping is destroyed before its init completed', async () => {
        const nodeConnection = 'controller.node.info.connection';
        await withRestoredDevice(
            [ON_OFF_LIGHT, BRIDGED_NODE],
            { 6: onOff, 57: bridgedBasicInformation },
            async (peer, adapter) => {
                const endpoint = peer.endpoints.for(1);
                const mapping = new OnOffLightToIoBroker(
                    peer,
                    endpoint,
                    peer,
                    adapter as unknown as MatterAdapter,
                    'matter.0.controller.node.OnOffLight-1',
                    'OnOffLight',
                    `matter.0.${nodeConnection}`,
                    'Lamp',
                );
                await mapping.destroy();
                expect(adapter.states.get(nodeConnection)).to.equal(undefined);
            },
        );
    });
});
