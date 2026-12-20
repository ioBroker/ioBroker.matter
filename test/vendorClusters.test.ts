import { expect } from 'chai';
import {
    AttributeId,
    ClusterBehavior,
    type ClientNode,
    ClusterId,
    ControllerBehavior,
    EndpointInitializer,
    ClientEndpointInitializer,
    EndpointNumber,
    MockStorageService,
    NodeId,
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
import { keepsHexAttributeStateId } from '../src/matter/customClusterIds';
import { GeneralMatterNode } from '../src/matter/GeneralMatterNode';
import { RawClusterStates } from '../src/matter/RawClusterStates';
import ioBrokerDeviceFabric from '../src/matter/to-iobroker/ioBrokerFactory';
import type { GenericDeviceToIoBroker } from '../src/matter/to-iobroker/GenericDeviceToIoBroker';

/**
 * Maps a plug that reports its power in the Eve vendor cluster, which the custom cluster definitions name. The peer is
 * restored from storage, so no commissioning and no network is needed.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const PLUG_DEVICE_TYPE = 0x010a;
const EVE_CLUSTER = 0x130afc01;
const AQARA_LIGHTING_CLUSTER = 0x115ffc0f;
const ELECTRICAL_POWER_CLUSTER = 0x0090;
const BASE_ID = 'controller.node.plug';
const PEER_NODE_ID = 15398113178295236884n;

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

/** Optional 64-bit attributes for the peer: the root endpoint gets GeneralCommissioning and the plug ElectricalPowerMeasurement */
interface Int64Attributes {
    breadcrumb: number | bigint;
    activePower: number | bigint | null;
    /** The AttributeList of GeneralCommissioning, if not the one the cluster has */
    commissioningAttributeList?: number[];
}

function seedEvePlug(store: Store, fabricIndex: number, int64?: Int64Attributes): void {
    const root = 'nodes.peer1.endpoints.0';
    store[`${root}.commissioning`] = {
        peerAddress: { fabricIndex, nodeId: PEER_NODE_ID },
        addresses: [{ ip: '127.0.0.1', port: 5540, type: 'udp' }],
        fabricIndexOnPeer: 1,
        deviceIdentifier: 'AAAAAAAAAAAAAAAA-BBBBBBBBBBBBBBBB._matter._tcp.local',
        discoveredAt: 1767704480040,
        ttl: 120000,
    };
    store[`${root}.29`] = descriptor(22, int64 ? [29, 40, 48] : [29, 40], [1]);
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
    store['nodes.peer1.endpoints.1.29'] = descriptor(
        PLUG_DEVICE_TYPE,
        int64
            ? [29, 6, EVE_CLUSTER, AQARA_LIGHTING_CLUSTER, ELECTRICAL_POWER_CLUSTER]
            : [29, 6, EVE_CLUSTER, AQARA_LIGHTING_CLUSTER],
        [],
    );
    store['nodes.peer1.endpoints.1.6'] = {
        '0': true,
        '65528': [],
        '65529': [0, 1, 2],
        '65531': [0, 65528, 65529, 65531, 65532, 65533],
        '65532': { lighting: false, deadFrontBehavior: false, offOnly: false },
        '65533': 6,
        __version__: 3,
    };
    store[`nodes.peer1.endpoints.1.${EVE_CLUSTER}`] = {
        [0x130a0008]: 230.5, // Voltage
        [0x130a0009]: 0.25, // Current
        [0x130a000a]: 57.5, // Watt
        [0x130a000b]: 3.75, // WattAccumulated
        '65528': [],
        '65529': [],
        '65531': [0x130a0008, 0x130a0009, 0x130a000a, 0x130a000b, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 1,
        __version__: 4,
    };
    if (int64) {
        store[`${root}.48`] = {
            '0': int64.breadcrumb,
            '65528': [],
            '65529': [],
            '65531': int64.commissioningAttributeList ?? [0, 65528, 65529, 65531, 65532, 65533],
            '65532': {},
            '65533': 2,
            __version__: 6,
        };
        store[`nodes.peer1.endpoints.1.${ELECTRICAL_POWER_CLUSTER}`] = {
            '0': 2, // PowerMode: Ac
            '8': int64.activePower,
            '65528': [],
            '65529': [],
            '65531': [0, 8, 65528, 65529, 65531, 65532, 65533],
            '65532': { alternatingCurrent: true },
            '65533': 1,
            __version__: 7,
        };
    }
    store[`nodes.peer1.endpoints.1.${AQARA_LIGHTING_CLUSTER}`] = {
        [0x0011]: new Uint8Array([0x0f, 0x00]), // LedGridEnableMask, octstr
        [0x0019]: { eavesWhiteLightCount: 2, eavesBlueLightCount: null }, // InstallationConfiguration, struct
        '65528': [0x0b],
        '65529': [0x0a, 0x0a], // PreviewEffect, listed twice as a peer may do
        '65531': [0x0011, 0x0019, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 1,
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

async function withEvePeer(
    action: (peer: ClientNode, adapter: MockControllerAdapter) => Promise<void>,
    int64?: Int64Attributes,
): Promise<void> {
    const environment = await createMatterTestEnvironment('eve-plug');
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
    seedEvePlug(storage.store(NAMESPACE).data, fabricIndex, int64);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    try {
        const [peer] = [...controller.peers];
        await action(peer, adapter);
    } finally {
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

async function withEvePlug(
    action: (device: GenericDeviceToIoBroker, adapter: MockControllerAdapter) => Promise<void>,
): Promise<void> {
    await withEvePeer(async (peer, adapter) => {
        await adapter.extendObjectAsync(BASE_ID, { type: 'device', common: { name: 'plug' }, native: {} });
        const device = await ioBrokerDeviceFabric(
            peer,
            peer.endpoints.for(1),
            peer,
            adapter as unknown as ioBroker.Adapter,
            BASE_ID,
            'controller.node.info.connection',
            'plug',
        );
        try {
            await action(device, adapter);
        } finally {
            await device.destroy();
        }
    });
}

describe('Custom cluster definitions (controller: vendor clusters to ioBroker states)', () => {
    it('maps the power of an Eve plug, whose cluster the definitions name', async () => {
        await withEvePlug(async (device, adapter) => {
            expect(adapter.valueOf(BASE_ID, 'ELECTRIC_POWER')).to.equal(57.5);
            expect(adapter.valueOf(BASE_ID, 'CONSUMPTION')).to.equal(3.75);

            await device.handleChangedAttribute({
                endpointId: EndpointNumber(1),
                clusterId: ClusterId(EVE_CLUSTER),
                attributeId: AttributeId(0x130a000a),
                attributeName: 'watt',
                value: 60,
            });
            expect(adapter.valueOf(BASE_ID, 'ELECTRIC_POWER')).to.equal(60);
        });
    }).timeout(20000);

    it('keeps the hex id for vendor attributes of standard clusters and for custom clusters in the standard range', () => {
        expect(keepsHexAttributeStateId(0x0102, 0x15340001), 'WAGO attribute of WindowCovering').to.equal(true);
        expect(keepsHexAttributeStateId(0x0b04, 0x0505), 'draft ElectricalMeasurement').to.equal(true);
        expect(keepsHexAttributeStateId(0x0102, 0x0000), 'standard attribute').to.equal(false);
    });

    it('keeps the hex id in the object id of a vendor attribute and shows the attribute and cluster names', async () => {
        await withEvePeer(async (peer, adapter) => {
            const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
            const data = `controller.${PEER_NODE_ID}.OnOffPlugInUnit-1.data.1`;
            await adapter.setObjectNotExists(`${data}.0x130afc01`, {
                type: 'folder',
                common: { name: 'Cluster_0x130afc01' },
                native: {},
            });
            try {
                await node.applyConfiguration(
                    {
                        nodeId: NodeId(PEER_NODE_ID),
                        exposeMatterApplicationClusterData: true,
                        exposeMatterSystemClusterData: false,
                    },
                    true,
                );
                expect(adapter.objects.get(`${data}.0x130afc01`)?.common.name, 'folder of an older version').to.equal(
                    'EveCluster',
                );
                const watt = adapter.objects.get(`${data}.0x130afc01.attributes.0x130a000a`);
                expect(watt?.common.name).to.equal('watt');
                expect(adapter.states.get(`${data}.0x130afc01.attributes.0x130a000a`)?.val).to.equal(57.5);
                expect(adapter.objects.has(`${data}.0x0006.attributes.onOff`)).to.equal(true);

                const endpoint = peer.endpoints.for(1);
                const eve = Object.values(endpoint.behaviors.supported).find(
                    Type => ClusterBehavior.is(Type) && Type.cluster.id === EVE_CLUSTER,
                );
                if (eve === undefined || !ClusterBehavior.is(eve)) {
                    throw new Error('the plug has no Eve cluster');
                }
                adapter.states.delete(`${data}.0x130afc01.attributes.0x130a000a`);
                await node.handleChangedAttributes(endpoint, eve, ['watt']);
                expect(adapter.states.get(`${data}.0x130afc01.attributes.0x130a000a`)?.val).to.equal(57.5);
            } finally {
                await node.destroy();
            }
        });
    }).timeout(20000);

    it('writes a raw struct and octet string attribute and invokes a raw command in the shape matter.js expects', async () => {
        await withEvePeer(async (peer, adapter) => {
            const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
            const endpoint = peer.endpoints.for(1);
            const writes = new Array<{ behavior: unknown; values: unknown }>();
            const invokes = new Array<{ behavior: unknown; command: string; request: unknown }>();
            // Stand-ins that only record, but refuse a behavior, attribute or command name the endpoint does not have
            Object.defineProperty(endpoint, 'setStateOf', {
                value: async (behavior: string, values: Record<string, unknown>): Promise<void> => {
                    const state = endpoint.stateOf(behavior);
                    for (const name of Object.keys(values)) {
                        if (!(name in state)) {
                            throw new Error(`${behavior} has no attribute ${name}`);
                        }
                    }
                    writes.push({ behavior, values });
                },
            });
            Object.defineProperty(endpoint, 'commandsOf', {
                value: (behavior: string) => {
                    const implementation: unknown = endpoint.behaviors.supported[behavior]?.prototype;
                    return new Proxy(
                        {},
                        {
                            get: (_commands, command) => {
                                if (
                                    typeof command !== 'string' ||
                                    typeof implementation !== 'object' ||
                                    implementation === null ||
                                    !(command in implementation)
                                ) {
                                    throw new Error(`${behavior} has no command ${String(command)}`);
                                }
                                return async (request: unknown): Promise<void> => {
                                    invokes.push({ behavior, command, request });
                                };
                            },
                        },
                    );
                },
            });
            const aqara = `controller.${PEER_NODE_ID}.OnOffPlugInUnit-1.data.1.0x115ffc0f`;
            const send = (id: string, val: ioBroker.StateValue): Promise<void> =>
                SubscribeManager.observer(`${adapter.namespace}.${aqara}.${id}`, {
                    val,
                    ack: false,
                    ts: 0,
                    lc: 0,
                    from: 'test',
                });
            try {
                await node.applyConfiguration(
                    {
                        nodeId: NodeId(PEER_NODE_ID),
                        exposeMatterApplicationClusterData: true,
                        exposeMatterSystemClusterData: false,
                    },
                    true,
                );
                const structState = adapter.states.get(`${aqara}.attributes.0x0019`)?.val;
                const maskState = adapter.states.get(`${aqara}.attributes.0x0011`)?.val;
                expect(maskState, 'the read side shows hex').to.equal('"0f00"');
                expect(adapter.objects.get(`${aqara}.attributes.0x0019`)?.common.desc).to.contain('a JSON object');
                expect(adapter.objects.get(`${aqara}.attributes.0x0011`)?.common.desc).to.contain('hex byte string');
                expect(adapter.objects.get(`${aqara}.commands.previewEffect`)?.common.desc).to.contain('hex strings');
                if (typeof structState !== 'string' || maskState === undefined) {
                    throw new Error('the raw attribute states were not written');
                }

                // What the read side wrote must be accepted unchanged
                await send('attributes.0x0019', structState);
                await send('attributes.0x0011', maskState);
                await send('commands.previewEffect', '{"effectData":"4101ff"}');

                expect(adapter.warns).to.deep.equal([]);
                expect(writes).to.have.length(2);
                expect(writes[0].values).to.deep.equal({
                    installationConfiguration: { eavesWhiteLightCount: 2, eavesBlueLightCount: null },
                });
                expect(writes[1].values).to.deep.equal({ ledGridEnableMask: new Uint8Array([0x0f, 0x00]) });
                expect(invokes).to.have.length(1);
                expect(invokes[0].command).to.equal('previewEffect');
                expect(invokes[0].request).to.deep.equal({ effectData: new Uint8Array([0x41, 0x01, 0xff]) });

                await send('attributes.0x0019', '{"eavesWhiteLightCount":');
                await send('commands.previewEffect', '{"effectData":"xyz"}');
                expect(writes, 'no write for invalid input').to.have.length(2);
                expect(invokes, 'no invoke for invalid input').to.have.length(1);
                expect(adapter.warns).to.have.length(2);
                expect(adapter.warns[0]).to.contain('attributes.0x0019');
                expect(adapter.warns[0]).to.contain('expected a JSON object');
                expect(adapter.warns[1]).to.contain('commands.previewEffect');
            } finally {
                await node.destroy();
            }
            expect(SubscribeManager.subscribes.has(`${adapter.namespace}.${aqara}.commands.previewEffect`)).to.equal(
                false,
            );
        });
    }).timeout(20000);
});

describe('64-bit raw attribute states (controller)', () => {
    const root = `controller.${PEER_NODE_ID}.RootNode-0.data.0`;
    const plug = `controller.${PEER_NODE_ID}.OnOffPlugInUnit-1.data.1`;
    const breadcrumbId = `${root}.0x0030.attributes.breadcrumb`;
    const activePowerId = `${plug}.0x0090.attributes.activePower`;
    const vendorIdId = `${root}.0x0028.attributes.vendorId`;
    const UINT64_MAX = 18446744073709551615n;
    const INT64_MIN = -9223372036854775808n;

    const configuration = {
        nodeId: NodeId(PEER_NODE_ID),
        exposeMatterApplicationClusterData: true,
        exposeMatterSystemClusterData: true,
    };

    /** Records the attribute writes of the root endpoint, which a stand-in for setStateOf takes */
    function recordWrites(peer: ClientNode): Array<Record<string, unknown>> {
        const writes = new Array<Record<string, unknown>>();
        Object.defineProperty(peer.endpoints.for(0), 'setStateOf', {
            value: async (_behavior: string, values: Record<string, unknown>): Promise<void> => {
                writes.push(values);
            },
        });
        return writes;
    }

    function commissioningBehavior(peer: ClientNode): ClusterBehavior.Type {
        const commissioning = Object.values(peer.endpoints.for(0).behaviors.supported).find(
            Type => ClusterBehavior.is(Type) && Type.cluster.id === 0x0030,
        );
        if (commissioning === undefined || !ClusterBehavior.is(commissioning)) {
            throw new Error('the root endpoint has no GeneralCommissioning cluster');
        }
        return commissioning;
    }

    /** Reports a Breadcrumb change with `breadcrumb` as the value the peer now has */
    async function reportBreadcrumb(node: GeneralMatterNode, peer: ClientNode, breadcrumb: unknown): Promise<void> {
        const endpoint = peer.endpoints.for(0);
        const commissioning = commissioningBehavior(peer);
        Object.defineProperty(endpoint, 'stateOf', { value: () => ({ breadcrumb }), configurable: true });
        await node.handleChangedAttributes(endpoint, commissioning, ['breadcrumb']);
    }

    function send(adapter: MockControllerAdapter, id: string, val: ioBroker.StateValue): Promise<void> {
        return SubscribeManager.observer(`${adapter.namespace}.${id}`, { val, ack: false, ts: 0, lc: 0, from: 'test' });
    }

    it('keeps a 64-bit state a number while its values fit in a safe integer', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                try {
                    await node.applyConfiguration(configuration, true);
                    expect(adapter.objects.get(breadcrumbId)?.common.type).to.equal('number');
                    expect(adapter.objects.get(breadcrumbId)?.common.desc).to.contain('beyond ±(2^53 - 1)');
                    expect(adapter.states.get(breadcrumbId)?.val).to.equal(5);
                    expect(adapter.objects.get(activePowerId)?.common.type).to.equal('number');
                    expect(adapter.states.get(activePowerId)?.val).to.equal(null);

                    await reportBreadcrumb(node, peer, BigInt(Number.MAX_SAFE_INTEGER));
                    expect(adapter.objects.get(breadcrumbId)?.common.type).to.equal('number');
                    expect(adapter.states.get(breadcrumbId)?.val).to.equal(Number.MAX_SAFE_INTEGER);

                    expect(adapter.objects.get(vendorIdId)?.common.type, 'a 16-bit integer').to.equal('number');
                    expect(adapter.states.get(vendorIdId)?.val).to.equal(4442);
                    expect(adapter.typeMismatches).to.deep.equal([]);
                } finally {
                    await node.destroy();
                }
            },
            { breadcrumb: 5, activePower: null },
        );
    }).timeout(20000);

    it('turns the state mixed for a value beyond the safe integer range and shows it as exact text', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                try {
                    await node.applyConfiguration(configuration, true);
                    expect(adapter.objects.get(breadcrumbId)?.common.type).to.equal('mixed');
                    expect(adapter.states.get(breadcrumbId)?.val).to.equal('18446744073709551615');
                    expect(adapter.objects.get(activePowerId)?.common.type, 'negative').to.equal('mixed');
                    expect(adapter.states.get(activePowerId)?.val).to.equal('-9223372036854775808');

                    await reportBreadcrumb(node, peer, 7);
                    expect(adapter.objects.get(breadcrumbId)?.common.type, 'after a small value').to.equal('mixed');
                    expect(adapter.states.get(breadcrumbId)?.val).to.equal(7);
                    expect(adapter.typeMismatches).to.deep.equal([]);
                } finally {
                    await node.destroy();
                }
            },
            { breadcrumb: UINT64_MAX, activePower: INT64_MIN },
        );
    }).timeout(20000);

    it('keeps a mixed 64-bit state mixed when the node is set up again', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const first = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                try {
                    await first.applyConfiguration(configuration, true);
                    await reportBreadcrumb(first, peer, UINT64_MAX);
                    expect(adapter.objects.get(breadcrumbId)?.common.type).to.equal('mixed');
                    expect(adapter.typeMismatches).to.deep.equal([]);
                } finally {
                    await first.destroy();
                }
                Reflect.deleteProperty(peer.endpoints.for(0), 'stateOf');
                // A new instance has no memory of the change; only the object says the state is mixed
                const second = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                try {
                    await second.applyConfiguration(configuration, true);
                    expect(adapter.objects.get(breadcrumbId)?.common.type).to.equal('mixed');
                    expect(adapter.states.get(breadcrumbId)?.val).to.equal(5);
                    expect(adapter.typeMismatches).to.deep.equal([]);
                } finally {
                    await second.destroy();
                }
            },
            { breadcrumb: 5, activePower: 0 },
        );
    }).timeout(20000);

    it('writes the text and a number of a mixed 64-bit state back', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                const writes = recordWrites(peer);
                try {
                    await node.applyConfiguration(configuration, true);
                    const shown = adapter.states.get(breadcrumbId)?.val;
                    if (shown === undefined) {
                        throw new Error('the breadcrumb state was not written');
                    }
                    await send(adapter, breadcrumbId, shown);
                    await send(adapter, breadcrumbId, 7);
                    await send(adapter, breadcrumbId, '42');
                    expect(adapter.warns).to.deep.equal([]);
                    expect(writes).to.deep.equal([{ breadcrumb: UINT64_MAX }, { breadcrumb: 7 }, { breadcrumb: 42 }]);
                    expect(adapter.typeMismatches).to.deep.equal([]);
                } finally {
                    await node.destroy();
                }
            },
            { breadcrumb: UINT64_MAX, activePower: 0 },
        );
    }).timeout(20000);

    it('shows the latest value of a report that arrives before the state object exists', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                const endpoint = peer.endpoints.for(0);
                const commissioningId = commissioningBehavior(peer).id;
                // Setup reads the cluster state after it created the object; this one follows the report below
                let breadcrumb: number | bigint = 5;
                const maybeStateOf = endpoint.maybeStateOf.bind(endpoint);
                Object.defineProperty(endpoint, 'maybeStateOf', {
                    value: (type: string) => {
                        const state = maybeStateOf(type);
                        if (type !== commissioningId || state === undefined) {
                            return state;
                        }
                        return new Proxy(state, {
                            get: (target, property) => (property === '0' ? breadcrumb : Reflect.get(target, property)),
                        });
                    },
                });
                const extendObjectAsync = adapter.extendObjectAsync.bind(adapter);
                let reported = false;
                adapter.extendObjectAsync = async (id, obj) => {
                    if (id === breadcrumbId && !reported && !adapter.objects.has(id)) {
                        reported = true;
                        breadcrumb = UINT64_MAX;
                        await reportBreadcrumb(node, peer, UINT64_MAX);
                    }
                    await extendObjectAsync(id, obj);
                };
                try {
                    await node.applyConfiguration(configuration, true);
                    expect(reported, 'the report came in before the object existed').to.equal(true);
                    expect(adapter.partialObjects).to.deep.equal([]);
                    expect(adapter.writesWithoutObject).to.deep.equal([]);
                    expect(adapter.objects.get(breadcrumbId)?.common.name).to.equal('breadcrumb');
                    expect(adapter.objects.get(breadcrumbId)?.common.type).to.equal('mixed');
                    expect(adapter.states.get(breadcrumbId)?.val).to.equal('18446744073709551615');
                    expect(adapter.typeMismatches).to.deep.equal([]);
                } finally {
                    await node.destroy();
                }
            },
            { breadcrumb: 5, activePower: 0 },
        );
    }).timeout(20000);

    it('shows the value a report changed in the peer state while the state object is created', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                const initializer = peer.env.get(EndpointInitializer);
                if (!(initializer instanceof ClientEndpointInitializer)) {
                    throw new Error('the peer has no client endpoint initializer');
                }
                const extendObjectAsync = adapter.extendObjectAsync.bind(adapter);
                let reported = false;
                adapter.extendObjectAsync = async (id, obj) => {
                    if (id === breadcrumbId && !reported && !adapter.objects.has(id)) {
                        reported = true;
                        // The path a report from the peer takes into the client cache
                        await initializer.structure.applyWireChanges([
                            {
                                kind: 'update',
                                node: peer.id,
                                endpoint: 0,
                                version: 7,
                                behavior: commissioningBehavior(peer).id,
                                changes: { breadcrumb: 42 },
                            },
                        ]);
                        await node.handleChangedAttributes(peer.endpoints.for(0), commissioningBehavior(peer), [
                            'breadcrumb',
                        ]);
                    }
                    await extendObjectAsync(id, obj);
                };
                try {
                    await node.applyConfiguration(configuration, true);
                    expect(reported, 'the report came in before the object existed').to.equal(true);
                    const commissioning: Record<string, unknown> = peer.endpoints
                        .for(0)
                        .stateOf(commissioningBehavior(peer));
                    expect(commissioning.breadcrumb, 'the peer state holds the report').to.equal(42);
                    expect(adapter.writesWithoutObject).to.deep.equal([]);
                    expect(adapter.states.get(breadcrumbId)?.val).to.equal(42);
                } finally {
                    await node.destroy();
                }
            },
            { breadcrumb: 5, activePower: 0 },
        );
    }).timeout(20000);

    it('writes no event state before its object exists', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const raw = new RawClusterStates(
                    adapter as unknown as MatterAdapter,
                    String(PEER_NODE_ID),
                    'plug',
                    () => ({ exposeMatterSystemClusterData: true, exposeMatterApplicationClusterData: true }),
                );
                const deviceId = `controller.${PEER_NODE_ID}.RootNode-0`;
                const startUpId = `${deviceId}.data.0.0x0028.events.startUp`;
                const extendObjectAsync = adapter.extendObjectAsync.bind(adapter);
                let triggered = false;
                adapter.extendObjectAsync = async (id, obj) => {
                    if (id === startUpId && !triggered) {
                        triggered = true;
                        await raw.applyTriggeredEvent(0, 0x0028, 0, 'startUp', [{ softwareVersion: 1 }]);
                    }
                    await extendObjectAsync(id, obj);
                };
                try {
                    await raw.setupEndpoint(peer.endpoints.for(0), deviceId);
                    expect(triggered, 'the event came in before the object existed').to.equal(true);
                    expect(adapter.writesWithoutObject).to.deep.equal([]);

                    await raw.applyTriggeredEvent(0, 0x0028, 0, 'startUp', [{ softwareVersion: 2 }]);
                    expect(adapter.states.get(startUpId)?.val).to.contain('"softwareVersion":2');
                } finally {
                    await raw.unsubscribeAll();
                    raw.clear();
                }
            },
            { breadcrumb: 5, activePower: 0 },
        );
    }).timeout(20000);

    it('writes null, not NaN, for a value that is no number to a number state', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                try {
                    await node.applyConfiguration(configuration, true);
                    await reportBreadcrumb(node, peer, 'abc');
                    expect(adapter.objects.get(breadcrumbId)?.common.type).to.equal('number');
                    expect(adapter.states.get(breadcrumbId)?.val).to.equal(null);
                    expect(adapter.typeMismatches).to.deep.equal([]);
                } finally {
                    await node.destroy();
                }
            },
            { breadcrumb: 5, activePower: 0 },
        );
    }).timeout(20000);

    it('subscribes an attribute the peer lists twice once and releases it on destroy', async () => {
        await withEvePeer(
            async (peer, adapter) => {
                const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
                const subscribed = `${adapter.namespace}.${breadcrumbId}`;
                try {
                    await node.applyConfiguration(configuration, true);
                    expect(SubscribeManager.subscribes.get(subscribed)).to.have.length(1);
                } finally {
                    await node.destroy();
                }
                expect(SubscribeManager.subscribes.has(subscribed)).to.equal(false);
            },
            {
                breadcrumb: 5,
                activePower: 0,
                commissioningAttributeList: [0, 0, 65528, 65529, 65531, 65532, 65533],
            },
        );
    }).timeout(20000);
});
