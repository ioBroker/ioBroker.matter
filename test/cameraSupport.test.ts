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
import { CameraAvStreamManagement } from '@matter/main/clusters/camera-av-stream-management';
import { WebRtcTransportProvider } from '@matter/main/clusters/web-rtc-transport-provider';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import ioBrokerDeviceFabric from '../src/matter/to-iobroker/ioBrokerFactory';
import type { GenericDeviceToIoBroker } from '../src/matter/to-iobroker/GenericDeviceToIoBroker';

/** What the camera view offers for a controller device, read from a peer restored from storage. */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const CAMERA_DEVICE_TYPE = 0x0142;
const BASE_ID = 'controller.node.camera';

type AvsmFeature = 'audio' | 'video' | 'snapshot';

interface CameraSeed {
    /** `undefined`: no Camera AV Stream Management on the endpoint. */
    features: AvsmFeature[] | undefined;
    webRtcProvider: boolean;
    /** CaptureSnapshot in the AcceptedCommandList; defaults to whether the Snapshot feature is set. */
    acceptsCaptureSnapshot?: boolean;
    snapshotCapabilities?: number;
}

const CAPTURE_SNAPSHOT = CameraAvStreamManagement.commands.captureSnapshot.id;
const SNAPSHOT_CAPABILITIES = CameraAvStreamManagement.attributes.snapshotCapabilities.id;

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

function cluster(
    featureMap: Record<string, boolean>,
    version: number,
    acceptedCommands: number[] = [],
    attributes: Record<string, SupportedStorageTypes> = {},
): Record<string, SupportedStorageTypes> {
    return {
        '65528': [],
        '65529': acceptedCommands,
        '65531': [...Object.keys(attributes).map(Number), 65528, 65529, 65531, 65532, 65533],
        '65532': featureMap,
        '65533': 1,
        ...attributes,
        __version__: version,
    };
}

function snapshotCapability(): SupportedStorageTypes {
    return {
        '0': { '0': 1920, '1': 1080 },
        '1': 1,
        '2': 0,
        '3': false,
    };
}

function seedCamera(store: Store, fabricIndex: number, seed: CameraSeed): void {
    const { features, webRtcProvider } = seed;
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
        '3': 'Test Camera',
        '4': 67,
        '5': '',
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 4, 5, 65528, 65529, 65531, 65532, 65533],
        '65532': {},
        '65533': 2,
        __version__: 2,
    };
    const serverList = [29];
    if (features !== undefined) {
        serverList.push(CameraAvStreamManagement.id);
        const featureMap = Object.fromEntries(
            (['audio', 'video', 'snapshot'] as const).map(feature => [feature, features.includes(feature)]),
        );
        const accepts = seed.acceptsCaptureSnapshot ?? features.includes('snapshot');
        const attributes =
            seed.snapshotCapabilities === undefined
                ? {}
                : {
                      [SNAPSHOT_CAPABILITIES]: Array.from({ length: seed.snapshotCapabilities }, snapshotCapability),
                  };
        store[`nodes.peer1.endpoints.1.${CameraAvStreamManagement.id}`] = cluster(
            featureMap,
            4,
            accepts ? [CAPTURE_SNAPSHOT] : [],
            attributes,
        );
    }
    if (webRtcProvider) {
        serverList.push(WebRtcTransportProvider.id);
        store[`nodes.peer1.endpoints.1.${WebRtcTransportProvider.id}`] = cluster({ metadata: false }, 5);
    }
    store['nodes.peer1.endpoints.1.29'] = descriptor(CAMERA_DEVICE_TYPE, serverList, []);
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

async function cameraSupportOf(seed: CameraSeed): Promise<GenericDeviceToIoBroker['cameraSupport']> {
    const environment = await createMatterTestEnvironment('camera-support');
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
    seedCamera(storage.store(NAMESPACE).data, fabricIndex, seed);

    const controller = await createControllerNode(environment);
    const adapter = new MockControllerAdapter();
    // The mock does not implement the full ioBroker.Adapter interface, only what the converters call
    const ioBrokerAdapter = adapter as unknown as ioBroker.Adapter;
    const previousAdapter = SubscribeManager.adapter;
    SubscribeManager.setAdapter(ioBrokerAdapter);
    let device: GenericDeviceToIoBroker | undefined;
    try {
        const [peer] = [...controller.peers];
        const endpoint = peer.endpoints.for(1);
        await adapter.extendObjectAsync(BASE_ID, { type: 'device', common: { name: 'camera' }, native: {} });
        device = await ioBrokerDeviceFabric(
            peer,
            endpoint,
            peer,
            ioBrokerAdapter,
            BASE_ID,
            'controller.node.info.connection',
            'camera',
        );
        return device.cameraSupport;
    } finally {
        await device?.destroy();
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        SubscribeManager.setAdapter(previousAdapter);
        await controller.close();
    }
}

describe('camera support of a controller device', () => {
    it('offers live view and snapshots for a camera with video and snapshot', async () => {
        expect(await cameraSupportOf({ features: ['audio', 'video', 'snapshot'], webRtcProvider: true })).to.deep.equal(
            { liveView: true, snapshot: true },
        );
    });

    it('offers live view but no snapshot for an audio-only device such as an audio doorbell', async () => {
        expect(await cameraSupportOf({ features: ['audio'], webRtcProvider: true })).to.deep.equal({
            liveView: true,
            snapshot: false,
        });
    });

    it('offers only snapshots without a WebRTC Transport Provider', async () => {
        expect(await cameraSupportOf({ features: ['video', 'snapshot'], webRtcProvider: false })).to.deep.equal({
            liveView: false,
            snapshot: true,
        });
    });

    it('offers no live view for a stream manager without video or audio', async () => {
        expect(await cameraSupportOf({ features: ['snapshot'], webRtcProvider: true })).to.deep.equal({
            liveView: false,
            snapshot: true,
        });
    });

    it('offers nothing when neither works', async () => {
        expect(await cameraSupportOf({ features: ['video'], webRtcProvider: false })).to.equal(undefined);
        expect(await cameraSupportOf({ features: undefined, webRtcProvider: true })).to.equal(undefined);
    });

    describe('snapshot, as the matterjs-server dashboard decides it', () => {
        it('falls back to a non-empty SnapshotCapabilities list without the feature bit', async () => {
            const support = await cameraSupportOf({
                features: ['video'],
                webRtcProvider: true,
                acceptsCaptureSnapshot: true,
                snapshotCapabilities: 1,
            });
            expect(support?.snapshot).to.equal(true);
        });

        it('is false without the feature bit or capabilities', async () => {
            const support = await cameraSupportOf({
                features: ['video'],
                webRtcProvider: true,
                acceptsCaptureSnapshot: true,
                snapshotCapabilities: 0,
            });
            expect(support?.snapshot).to.equal(false);
        });

        it('is false when CaptureSnapshot is not accepted', async () => {
            const support = await cameraSupportOf({
                features: ['video', 'snapshot'],
                webRtcProvider: true,
                acceptsCaptureSnapshot: false,
            });
            expect(support?.snapshot).to.equal(false);
        });
    });
});
