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
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';

/**
 * A bridge whose endpoint 2 is a bridged device that aggregates further bridged devices (an aggregator below the
 * aggregator, e.g. a DALI gateway behind a Zigbee bridge), restored from storage so no network is needed.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const PEER_NODE_ID = 15398113178295236884n;
const ROOT_NODE = 0x0016;
const AGGREGATOR = 0x000e;
const BRIDGED_NODE = 0x0013;
const ON_OFF_LIGHT = 0x0100;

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

function bridgedBasicInformation(nodeLabel: string): Record<string, SupportedStorageTypes> {
    return {
        '5': nodeLabel,
        '17': true,
        '18': `unique-${nodeLabel}`,
        '65528': [],
        '65529': [],
        '65531': [5, 17, 18, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 4,
        __version__: 2,
    };
}

function seedBridge(store: Store, fabricIndex: number): void {
    const endpoint = (number: number): string => `nodes.peer1.endpoints.${number}`;
    store[`${endpoint(0)}.commissioning`] = {
        peerAddress: { fabricIndex, nodeId: PEER_NODE_ID },
        addresses: [{ ip: '127.0.0.1', port: 5540, type: 'udp' }],
        fabricIndexOnPeer: 1,
        deviceIdentifier: 'AAAAAAAAAAAAAAAA-BBBBBBBBBBBBBBBB._matter._tcp.local',
        discoveredAt: 1767704480040,
        ttl: 120000,
    };
    store[`${endpoint(0)}.29`] = descriptor([ROOT_NODE], [29, 40], [1, 2, 3]);
    store[`${endpoint(0)}.40`] = {
        '0': 17,
        '1': 'Test Vendor',
        '2': 4442,
        '3': 'Test Bridge',
        '4': 67,
        '5': 'Zigbee Bridge',
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 4, 5, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 2,
        __version__: 2,
    };
    store[`${endpoint(1)}.29`] = descriptor([AGGREGATOR], [29], [2, 3]);
    store[`${endpoint(2)}.29`] = descriptor([AGGREGATOR, BRIDGED_NODE], [29, 57], [3]);
    store[`${endpoint(2)}.57`] = bridgedBasicInformation('DALI');
    store[`${endpoint(3)}.29`] = descriptor([ON_OFF_LIGHT, BRIDGED_NODE], [29, 6, 57], []);
    store[`${endpoint(3)}.6`] = {
        '0': true,
        '65528': [],
        '65529': [0, 1, 2],
        '65531': [0, 65528, 65529, 65531, 65532, 65533],
        '65532': { lighting: false, deadFrontBehavior: false, offOnly: false },
        '65533': 6,
        __version__: 3,
    };
    store[`${endpoint(3)}.57`] = bridgedBasicInformation('Lamp');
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

async function withBridge(
    action: (adapter: MockControllerAdapter, node: GeneralMatterNode) => Promise<void>,
): Promise<void> {
    const environment = await createMatterTestEnvironment('nested-aggregator');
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
    seedBridge(storage.store(NAMESPACE).data, fabricIndex);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    let node: GeneralMatterNode | undefined;
    try {
        const [peer]: ClientNode[] = [...controller.peers];
        node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
        await node.applyConfiguration(
            {
                nodeId: NodeId(PEER_NODE_ID),
                exposeMatterApplicationClusterData: false,
                exposeMatterSystemClusterData: false,
            },
            true,
        );
        await action(adapter, node);
    } finally {
        await node?.destroy();
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

describe('controller: a bridged device that aggregates further bridged devices', function () {
    this.timeout(20_000);

    it('gets its own device with a connection state, and passes its name and connection state to its devices', async () => {
        await withBridge(async adapter => {
            const base = `controller.${PEER_NODE_ID}.Aggregator-1.BridgedNode-2`;
            const gateway = adapter.objects.get(base);
            expect(gateway?.common.name, 'gateway folder name').to.equal('DALI');

            const gatewayConnection = adapter.objectsBelow(base).find(id => id.endsWith('.info.connection'));
            expect(gatewayConnection, 'connection state of the gateway').to.not.equal(undefined);
            expect(adapter.objects.get(`${base}.UNREACH`), 'reachable state of the gateway').to.not.equal(undefined);

            const lamp = adapter.objects.get(`${base}.OnOffLight-3`);
            expect(lamp?.common.name, 'lamp device name').to.equal('DALI - Lamp');
        });
    });
});
