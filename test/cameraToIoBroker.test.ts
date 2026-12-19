import { expect } from 'chai';
import {
    AttributeId,
    ClusterId,
    ControllerBehavior,
    EndpointNumber,
    EventId,
    EventNumber,
    MockStorageService,
    NodeConnectionState,
    NodeId,
    ServerNode,
    StorageService,
    type ClientNode,
    type Endpoint,
    type Environment,
    type SupportedStorageTypes,
} from '@matter/main';
import { FabricAuthority } from '@matter/main/protocol';
import { Status, StatusResponseError } from '@matter/main/types';
import { GeneralMatterNode } from '../src/matter/GeneralMatterNode';
import type { MatterAdapter } from '../src/main';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import { getIoBrokerDeviceStates, type DetectionObjectProvider } from '../src/lib/deviceDetection';
import ioBrokerDeviceFabric from '../src/matter/to-iobroker/ioBrokerFactory';
import { CameraToIoBroker } from '../src/matter/to-iobroker/CameraToIoBroker';
import type { GenericDeviceToIoBroker } from '../src/matter/to-iobroker/GenericDeviceToIoBroker';

/**
 * Maps a Matter 1.5 camera endpoint to ioBroker states and drives reports, events and writes through it. The peer is
 * restored from storage, so no commissioning and no network is needed; commands and writes to the camera are caught
 * on its endpoint.
 */

type Store = Record<string, Record<string, SupportedStorageTypes>>;

const NAMESPACE = 'controller';
const FABRIC_LABEL = 'test-fabric';
const NODE_ID = 15398113178295236884n;
const BASE_ID = 'controller.node.camera';
const CAMERA_AV_STREAM_MANAGEMENT = 0x551;
const CAMERA_AV_SETTINGS = 0x552;
const ZONE_MANAGEMENT = 0x550;
const SWITCH = 0x3b;
const BASIC_INFORMATION = 0x28;
const OCCUPANCY_SENSING = 0x406;

function descriptor(deviceType: number, serverList: number[]): Record<string, SupportedStorageTypes> {
    return {
        '0': [{ deviceType, revision: 1 }],
        '1': serverList,
        '2': [],
        '3': [],
        '65528': [],
        '65529': [],
        '65531': [0, 1, 2, 3, 65528, 65529, 65531, 65532, 65533],
        '65532': { tagList: false },
        '65533': 2,
        __version__: 1,
    };
}

function cluster(
    attributes: Record<string, SupportedStorageTypes>,
    featureMap: Record<string, boolean>,
    acceptedCommands: number[] = [],
): Record<string, SupportedStorageTypes> {
    const ids = Object.keys(attributes).map(Number);
    return {
        ...attributes,
        '65528': [],
        '65529': acceptedCommands,
        '65531': [...ids, 65528, 65529, 65531, 65532, 65533],
        '65532': featureMap,
        '65533': 1,
        __version__: 1,
    };
}

interface CameraOptions {
    deviceType: number;
    /** The Switch cluster on the camera endpoint, as an audio doorbell has it. */
    doorbellButton?: boolean;
    /** Without it, the endpoint has none of the camera clusters. Default true. */
    avStream?: boolean;
    /** The AV Settings and Zone Management clusters. Default true. */
    ptzAndZones?: boolean;
    occupancy?: boolean;
    /** The Snapshot feature. Default true. */
    snapshot?: boolean;
    /** The ZoomMax attribute, which a camera with mechanical zoom must have. Default true. */
    zoomMax?: boolean;
    /** The image codecs of the SnapshotCapabilities attribute; without it, the camera reports no capabilities. */
    snapshotCodecs?: number[];
}

function seedCamera(store: Store, fabricIndex: number, options: CameraOptions): void {
    const avStream = options.avStream ?? true;
    const ptzAndZones = avStream && (options.ptzAndZones ?? true);
    const root = 'nodes.peer1.endpoints.0';
    store[`${root}.commissioning`] = {
        peerAddress: { fabricIndex, nodeId: NODE_ID },
        addresses: [{ ip: '127.0.0.1', port: 5540, type: 'udp' }],
        fabricIndexOnPeer: 1,
        deviceIdentifier: 'AAAAAAAAAAAAAAAA-BBBBBBBBBBBBBBBB._matter._tcp.local',
        discoveredAt: 1767704480040,
        ttl: 120000,
    };
    store[`${root}.29`] = { ...descriptor(22, [29, 40]), '3': [1] };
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

    const ep = 'nodes.peer1.endpoints.1';
    const serverList = [29];
    if (avStream) {
        serverList.push(CAMERA_AV_STREAM_MANAGEMENT);
    }
    if (ptzAndZones) {
        serverList.push(CAMERA_AV_SETTINGS, ZONE_MANAGEMENT);
    }
    if (options.doorbellButton) {
        serverList.push(SWITCH);
    }
    if (options.occupancy) {
        serverList.push(OCCUPANCY_SENSING);
    }
    store[`${ep}.29`] = descriptor(options.deviceType, serverList);
    if (options.occupancy) {
        store[`${ep}.${OCCUPANCY_SENSING}`] = cluster(
            {
                '0': { occupied: true }, // Occupancy
                '1': 3, // OccupancySensorType: PhysicalContact
                '2': { pir: false, ultrasonic: false, physicalContact: true }, // OccupancySensorTypeBitmap
            },
            {
                other: false,
                passiveInfrared: false,
                ultrasonic: false,
                physicalContact: true,
                activeInfrared: false,
                radar: false,
                rfSensing: false,
                vision: false,
            },
        );
    }
    if (!avStream) {
        seedSwitch(store, ep, options.doorbellButton);
        return;
    }
    store[`${ep}.${CAMERA_AV_STREAM_MANAGEMENT}`] = cluster(
        {
            '6': 4194304, // MaxContentBufferSize
            '11': 10000000, // MaxNetworkBandwidth
            '12': 25, // CurrentFrameRate
            '14': [], // SupportedStreamUsages
            '17': [], // AllocatedSnapshotStreams
            '18': [], // StreamUsagePriorities
            '19': false, // SoftRecordingPrivacyModeEnabled
            '20': false, // SoftLivestreamPrivacyModeEnabled
            '21': false, // HardPrivacyModeOn
            '22': 2, // NightVision: Auto
            '34': 90, // ImageRotation
            '25': false, // SpeakerMuted
            '26': 40, // SpeakerVolumeLevel
            '27': 200, // SpeakerMaxLevel
            '28': 10, // SpeakerMinLevel
            '39': true, // StatusLightEnabled
            ...(options.snapshotCodecs
                ? {
                      // SnapshotCapabilities
                      '10': options.snapshotCodecs.map(imageCodec => ({
                          resolution: { width: 640, height: 480 },
                          maxFrameRate: 30,
                          imageCodec,
                          requiresEncodedPixels: false,
                      })),
                  }
                : {}),
        },
        {
            audio: false,
            video: false,
            snapshot: options.snapshot ?? true,
            privacy: true,
            speaker: true,
            imageControl: true,
            watermark: false,
            onScreenDisplay: false,
            localStorage: false,
            highDynamicRange: false,
            nightVision: true,
        },
        // CaptureSnapshot (12) with the capabilities, as the snapshot of the device manager card requires it
        options.snapshotCodecs ? [5, 9, 11, 12] : [5, 9, 11],
    );
    if (ptzAndZones) {
        seedPtzAndZones(store, ep, options.zoomMax ?? true);
    }
    seedSwitch(store, ep, options.doorbellButton);
}

function seedPtzAndZones(store: Store, ep: string, withZoomMax: boolean): void {
    store[`${ep}.${CAMERA_AV_SETTINGS}`] = cluster(
        {
            '0': { pan: 10, tilt: -5, zoom: 1 }, // MptzPosition
            '1': 4, // MaxPresets
            '2': [
                { presetId: 1, name: 'Door', settings: { pan: 0, tilt: 0, zoom: 1 } },
                { presetId: 2, name: '' },
            ],
            ...(withZoomMax ? { '4': 10 } : {}), // ZoomMax
            '5': -90, // TiltMin
            '6': 90, // TiltMax
            '7': -170, // PanMin
            '8': 170, // PanMax
            '9': 0, // MovementState: Idle
        },
        {
            digitalPtz: false,
            mechanicalPan: true,
            mechanicalTilt: true,
            mechanicalZoom: true,
            mechanicalPresets: true,
        },
        [0, 1, 2, 3, 4],
    );
    store[`${ep}.${ZONE_MANAGEMENT}`] = cluster(
        {
            '1': 4, // MaxZones
            '2': [
                {
                    zoneId: 1,
                    zoneType: 0,
                    zoneSource: 1,
                    twoDCartesianZone: { name: 'Garden', use: 0, vertices: [], color: '#00FF00' },
                },
                {
                    zoneId: 2,
                    zoneType: 0,
                    zoneSource: 1,
                    twoDCartesianZone: { name: 'Neighbour', use: 1, vertices: [] },
                },
                { zoneId: 3, zoneType: 0, zoneSource: 0 },
                {
                    zoneId: 4,
                    zoneType: 0,
                    zoneSource: 1,
                    twoDCartesianZone: { name: 'Street', use: 0, vertices: [] },
                },
            ],
            '3': [], // Triggers
            '4': 5, // SensitivityMax
        },
        { twoDimensionalCartesianZone: true, perZoneSensitivity: false, userDefined: false, focusZones: false },
    );
}

function seedSwitch(store: Store, ep: string, doorbellButton?: boolean): void {
    if (doorbellButton) {
        store[`${ep}.${SWITCH}`] = {
            '0': 1, // NumberOfPositions
            '1': 0, // CurrentPosition
            '65528': [],
            '65529': [],
            '65531': [0, 1, 65528, 65529, 65531, 65532, 65533],
            '65532': {
                latchingSwitch: false,
                momentarySwitch: true,
                momentarySwitchRelease: false,
                momentarySwitchLongPress: false,
                momentarySwitchMultiPress: false,
                actionSwitch: false,
            },
            '65533': 2,
            __version__: 1,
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

interface SnapshotOptions {
    codec?: number;
    resolution?: { width?: number; height?: number };
}

interface SnapshotCall extends SnapshotOptions {
    nodeId: bigint;
    endpointId: number;
}

/** The mock adapter, plus file storage and the controller the snapshot state asks. */
class CameraTestAdapter extends MockControllerAdapter {
    readonly files = new Map<string, Buffer>();
    readonly snapshotCalls = new Array<SnapshotCall>();
    readonly warnings = new Array<string>();
    snapshotFailure?: Error;
    snapshotCodec = 0;
    /** Models an adapter that is stopping, whose setTimeout returns no timer. */
    timersStopped = false;
    controllerNode?: {
        captureCameraSnapshot: (nodeId: bigint, endpointId: number, options?: SnapshotOptions) => Promise<unknown>;
    } = {
        captureCameraSnapshot: async (nodeId: bigint, endpointId: number, options?: SnapshotOptions) => {
            this.snapshotCalls.push({ nodeId, endpointId, ...options });
            if (this.snapshotFailure) {
                throw this.snapshotFailure;
            }
            return {
                data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
                imageCodec: this.snapshotCodec,
                resolution: { width: 640, height: 480 },
                degraded: false,
                snapshotStreamId: 1,
            };
        },
    };

    constructor() {
        super();
        // The mock drops warnings, but the snapshot reports its failures as one
        (this.log as { warn: (message: string) => void }).warn = (message: string): void => {
            this.warnings.push(message);
        };
    }

    setTimeout(callback: () => void, ms: number): NodeJS.Timeout | undefined {
        return this.timersStopped ? undefined : super.setTimeout(callback, ms);
    }

    async writeFileAsync(namespace: string, name: string, data: Buffer): Promise<void> {
        const meta = this.objects.get(namespace);
        if (meta?.type !== 'meta') {
            throw new Error(`${namespace} is not an object of type "meta"`);
        }
        this.files.set(`${namespace}/${name}`, data);
    }

    async fileExistsAsync(namespace: string, name: string): Promise<boolean> {
        return this.files.has(`${namespace}/${name}`);
    }

    async delFileAsync(namespace: string, name: string): Promise<void> {
        if (!this.files.delete(`${namespace}/${name}`)) {
            throw new Error('Not exists');
        }
    }
}

interface CameraWrites {
    attributes: Record<string, unknown>[];
    commands: { name: string; request: unknown }[];
    /** The status the camera answers commands with; success when unset. */
    commandStatus?: Status;
    /** The status the camera answers attribute writes with; success when unset. */
    writeStatus?: Status;
}

/** Catches what the mapping sends to the camera, which is offline in these tests. */
function catchCameraWrites(endpoint: Endpoint): CameraWrites {
    const writes: CameraWrites = { attributes: [], commands: [] };
    const target = endpoint as unknown as {
        setStateOf: (type: unknown, values: Record<string, unknown>) => Promise<void>;
        commandsOf: (type: unknown) => Record<string, (request: unknown) => Promise<void>>;
    };
    target.setStateOf = async (_type, values) => {
        writes.attributes.push(values);
        if (writes.writeStatus !== undefined) {
            throw new StatusResponseError('refused', writes.writeStatus);
        }
    };
    target.commandsOf = () =>
        new Proxy(
            {},
            {
                get:
                    (_target, name: string) =>
                    async (request: unknown): Promise<void> => {
                        writes.commands.push({ name, request });
                        if (writes.commandStatus !== undefined) {
                            throw new StatusResponseError('refused', writes.commandStatus);
                        }
                    },
            },
        );
    return writes;
}

async function withCameraPeer<T>(
    options: CameraOptions,
    action: (peer: ClientNode, adapter: CameraTestAdapter) => Promise<T>,
): Promise<T> {
    const environment = await createMatterTestEnvironment('camera-to-iobroker');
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
    seedCamera(storage.store(NAMESPACE).data, fabricIndex, options);

    const controller = await createControllerNode(environment);
    const adapter = new CameraTestAdapter();
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);
    try {
        const [peer] = [...controller.peers];
        return await action(peer, adapter);
    } finally {
        adapter.clearAllTimers();
        SubscribeManager.subscribes.clear();
        await controller.close();
    }
}

async function withCamera(
    options: CameraOptions,
    action: (device: GenericDeviceToIoBroker, adapter: CameraTestAdapter, writes: CameraWrites) => Promise<void>,
): Promise<void> {
    await withCameraPeer(options, async (peer, adapter) => {
        const device = await mapCamera(peer, adapter);
        try {
            await action(device, adapter, catchCameraWrites(peer.endpoints.for(1)));
        } finally {
            await device.destroy();
        }
    });
}

async function mapCamera(peer: ClientNode, adapter: CameraTestAdapter): Promise<GenericDeviceToIoBroker> {
    await adapter.extendObjectAsync(BASE_ID, { type: 'device', common: { name: 'camera' }, native: {} });
    return ioBrokerDeviceFabric(
        peer,
        peer.endpoints.for(1),
        peer,
        adapter as unknown as ioBroker.Adapter,
        BASE_ID,
        'controller.node.info.connection',
        'camera',
    );
}

const CAMERA = 0x142;
const AUDIO_DOORBELL = 0x141;
const INTERCOM = 0x140;
const VIDEO_DOORBELL = 0x143;
const FLOODLIGHT_CAMERA = 0x144;
const SNAPSHOT_CAMERA = 0x145;
const DOORBELL = 0x148;

const LACKS_CLUSTER = 'lacks a cluster it requires';

/** Lets the work an observer started without awaiting it finish. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20));

const report = (
    device: GenericDeviceToIoBroker,
    clusterId: number,
    attributeId: number,
    attributeName: string,
    value: unknown,
): Promise<void> =>
    device.handleChangedAttribute({
        endpointId: EndpointNumber(1),
        clusterId: ClusterId(clusterId),
        attributeId: AttributeId(attributeId),
        attributeName,
        value,
    });

let eventNumber = 1n;
const trigger = (
    device: GenericDeviceToIoBroker,
    clusterId: number,
    eventId: number,
    eventName: string,
    data: unknown,
    endpointId = 1,
): Promise<void> =>
    device.handleTriggeredEvent({
        endpointId: EndpointNumber(endpointId),
        clusterId: ClusterId(clusterId),
        eventId: EventId(eventId),
        eventName,
        events: [{ eventNumber: EventNumber(eventNumber++), priority: 1, epochTimestamp: Date.now(), data }],
    });

const write = (adapter: MockControllerAdapter, name: string, val: ioBroker.StateValue): Promise<void> =>
    SubscribeManager.observer(`${adapter.namespace}.${BASE_ID}.${name}`, {
        val,
        ack: false,
        ts: Date.now(),
        lc: Date.now(),
        from: 'test',
        q: 0,
    });

describe('CameraToIoBroker (controller: Matter cameras to ioBroker states)', () => {
    it('creates the states of what the camera has, with its current values', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
            expect(device.constructor.name).to.equal('CameraToIoBroker');
            expect(device.ioBrokerDevice.deviceType).to.equal('camera');

            const states = adapter.statesBelow(BASE_ID);
            expect(states).to.include.members([
                'URL',
                'privacyLivestream',
                'privacyRecording',
                'privacyHard',
                'nightVision',
                'speakerMuted',
                'speakerVolume',
                'statusLight',
                'frameRate',
                'ptzPan',
                'ptzTilt',
                'ptzZoom',
                'ptzMoving',
                'ptzPreset',
                'motion',
                'zone1',
                'zone3',
                'snapshot',
            ]);
            // The camera has no attribute, feature or cluster for these
            expect(
                states.filter(name => ['hdr', 'microphoneMuted', 'imageFlipHorizontal', 'doorbell'].includes(name)),
            ).to.deep.equal([]);
            // A privacy zone never reports motion
            expect(states).to.not.include('zone2');
            // The camera has no trigger for zone 4 yet, but one can be set up in its app
            expect(states).to.include('zone4');

            expect(adapter.valueOf(BASE_ID, 'privacyLivestream')).to.equal(false);
            expect(adapter.valueOf(BASE_ID, 'nightVision')).to.equal(2);
            expect(adapter.valueOf(BASE_ID, 'speakerVolume')).to.equal(40);
            expect(adapter.valueOf(BASE_ID, 'statusLight')).to.equal(true);
            expect(adapter.valueOf(BASE_ID, 'frameRate')).to.equal(25);
            expect(adapter.valueOf(BASE_ID, 'ptzPan')).to.equal(10);
            expect(adapter.valueOf(BASE_ID, 'ptzTilt')).to.equal(-5);
            expect(adapter.valueOf(BASE_ID, 'ptzZoom')).to.equal(1);
            expect(adapter.valueOf(BASE_ID, 'ptzMoving')).to.equal(false);
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(false);
            expect(adapter.valueOf(BASE_ID, 'zone1')).to.equal(false);

            const common = (name: string): ioBroker.StateCommon =>
                adapter.objects.get(`${BASE_ID}.${name}`)!.common as ioBroker.StateCommon;
            expect(common('speakerVolume')).to.include({ min: 10, max: 200 });
            expect(common('ptzPan')).to.include({ min: -170, max: 170 });
            expect(common('ptzZoom')).to.include({ min: 1, max: 10 });
            expect(common('privacyHard')).to.include({ write: false });
            expect(common('nightVision').states).to.deep.equal({ '0': 'Off', '1': 'On', '2': 'Auto' });
            expect(common('ptzPreset').states).to.deep.equal({ '1': 'Door', '2': 'Preset 2' });
            expect(common('zone1').desc).to.match(/^Motion in zone "Garden"\. .*trigger/);
            expect(common('URL').desc).to.equal('The file of the last snapshot');
        });
    }).timeout(20000);

    it('follows reports of the camera', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
            await report(device, CAMERA_AV_STREAM_MANAGEMENT, 20, 'softLivestreamPrivacyModeEnabled', true);
            expect(adapter.valueOf(BASE_ID, 'privacyLivestream')).to.equal(true);

            await report(device, CAMERA_AV_STREAM_MANAGEMENT, 21, 'hardPrivacyModeOn', true);
            expect(adapter.valueOf(BASE_ID, 'privacyHard')).to.equal(true);

            await report(device, CAMERA_AV_STREAM_MANAGEMENT, 22, 'nightVision', 1);
            expect(adapter.valueOf(BASE_ID, 'nightVision')).to.equal(1);

            // One attribute carries all three axes
            await report(device, CAMERA_AV_SETTINGS, 0, 'mptzPosition', { pan: -20, tilt: 30, zoom: 4 });
            expect(adapter.valueOf(BASE_ID, 'ptzPan')).to.equal(-20);
            expect(adapter.valueOf(BASE_ID, 'ptzTilt')).to.equal(30);
            expect(adapter.valueOf(BASE_ID, 'ptzZoom')).to.equal(4);

            await report(device, CAMERA_AV_SETTINGS, 9, 'movementState', 1);
            expect(adapter.valueOf(BASE_ID, 'ptzMoving')).to.equal(true);
        });
    }).timeout(20000);

    it('shows motion per zone and for the whole camera', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
            await trigger(device, ZONE_MANAGEMENT, 0, 'zoneTriggered', { zone: 1, reason: 0 });
            expect(adapter.valueOf(BASE_ID, 'zone1')).to.equal(true);
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(true);

            await trigger(device, ZONE_MANAGEMENT, 0, 'zoneTriggered', { zone: 3, reason: 0 });
            await trigger(device, ZONE_MANAGEMENT, 1, 'zoneStopped', { zone: 1, reason: 1 });
            expect(adapter.valueOf(BASE_ID, 'zone1')).to.equal(false);
            expect(adapter.valueOf(BASE_ID, 'zone3')).to.equal(true);
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(true);

            await trigger(device, ZONE_MANAGEMENT, 1, 'zoneStopped', { zone: 3, reason: 0 });
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(false);

            // A zone created after the mapping has no state of its own, but still is motion
            await trigger(device, ZONE_MANAGEMENT, 0, 'zoneTriggered', { zone: 7, reason: 0 });
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(true);
            expect(adapter.errors).to.deep.equal([]);
        });
    }).timeout(20000);

    it('writes settings and moves the camera', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter, writes) => {
            await write(adapter, 'privacyLivestream', true);
            await write(adapter, 'nightVision', 0);
            await write(adapter, 'speakerVolume', 120);
            expect(writes.attributes).to.deep.equal([
                { softLivestreamPrivacyModeEnabled: true },
                { nightVision: 0 },
                { speakerVolumeLevel: 120 },
            ]);

            await write(adapter, 'ptzTilt', 45);
            await write(adapter, 'ptzPreset', 1);
            expect(writes.commands).to.deep.equal([
                { name: 'mptzSetPosition', request: { tilt: 45 } },
                { name: 'mptzMoveToPreset', request: { presetId: 1 } },
            ]);

            // The hard privacy switch is a physical one
            await write(adapter, 'privacyHard', false);
            expect(writes.attributes).to.have.length(3);
        });
    }).timeout(20000);

    it('stores a snapshot as a file and sets the URL to it', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter) => {
            await write(adapter, 'snapshot', true);

            expect(adapter.snapshotCalls).to.deep.equal([{ nodeId: NODE_ID, endpointId: 1 }]);
            expect(adapter.objects.get('matter.0')).to.deep.include({ type: 'meta' });
            const file = `matter.0/cameras/${NODE_ID}-1.jpg`;
            expect([...adapter.files.keys()]).to.deep.equal([file]);
            expect([...adapter.files.get(file)!]).to.deep.equal([0xff, 0xd8, 0xff, 0xd9]);
            expect(adapter.valueOf(BASE_ID, 'URL')).to.match(new RegExp(`^/${file.replace(/\./g, '\\.')}\\?ts=\\d+$`));
        });
    }).timeout(20000);

    it('keeps the last snapshot when a new one fails', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter) => {
            await write(adapter, 'snapshot', true);
            const url = adapter.valueOf(BASE_ID, 'URL');

            adapter.snapshotFailure = new Error('The camera is in privacy mode');
            await write(adapter, 'snapshot', true);
            expect(adapter.valueOf(BASE_ID, 'URL')).to.equal(url);
            expect(adapter.warnings.some(message => message.includes('The camera is in privacy mode'))).to.equal(true);
        });
    }).timeout(20000);

    it('is detected as a camera with its URL', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter) => {
            const urlId = `${adapter.namespace}.${BASE_ID}.URL`;
            const detected = await getIoBrokerDeviceStates(adapter as unknown as DetectionObjectProvider, urlId);
            expect(detected?.type).to.equal('camera');
            expect(detected?.states.find(state => state.name === 'URL')?.id).to.equal(urlId);
        });
    }).timeout(20000);

    it('shows a press of the button of an audio doorbell', async () => {
        await withCamera(
            { deviceType: AUDIO_DOORBELL, doorbellButton: true, snapshot: false },
            async (device, adapter) => {
                expect(device.constructor.name).to.equal('CameraToIoBroker');
                expect(adapter.statesBelow(BASE_ID)).to.include('doorbell');
                // The type detector needs the URL, but without snapshots it stays empty
                expect(adapter.statesBelow(BASE_ID)).to.include('URL');
                expect(adapter.objects.get(`${BASE_ID}.URL`)?.common.desc).to.match(/cannot take snapshots/);
                expect(adapter.statesBelow(BASE_ID)).to.not.include('snapshot');

                await trigger(device, SWITCH, 1, 'initialPress', { newPosition: 1 });
                expect(adapter.states.get(`${BASE_ID}.doorbell`)).to.include({ val: true, ack: true });
            },
        );
    }).timeout(20000);
    it('keeps the zone states while the node is Reconnecting', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
            await trigger(device, ZONE_MANAGEMENT, 0, 'zoneTriggered', { zone: 1, reason: 0 });
            device.node.lifecycle.connectionStateChanged.emit(NodeConnectionState.Reconnecting);
            await settle();
            expect(adapter.valueOf(BASE_ID, 'zone1')).to.equal(true);
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(true);
        });
    }).timeout(20000);

    for (const state of [NodeConnectionState.Disconnected, NodeConnectionState.WaitingForDeviceDiscovery]) {
        it(`resets motion when the camera is offline (${NodeConnectionState[state]})`, async () => {
            await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
                await trigger(device, ZONE_MANAGEMENT, 0, 'zoneTriggered', { zone: 1, reason: 0 });
                expect(adapter.valueOf(BASE_ID, 'zone1')).to.equal(true);

                device.node.lifecycle.connectionStateChanged.emit(state);
                await settle();
                expect(adapter.valueOf(BASE_ID, 'zone1')).to.equal(false);
                expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(false);

                // The zone counts again from the next event on
                await trigger(device, ZONE_MANAGEMENT, 0, 'zoneTriggered', { zone: 3, reason: 0 });
                await trigger(device, ZONE_MANAGEMENT, 1, 'zoneStopped', { zone: 3, reason: 0 });
                expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(false);
            });
        }).timeout(20000);
    }

    it('resets motion when the camera reports that it started up', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
            await trigger(device, ZONE_MANAGEMENT, 0, 'zoneTriggered', { zone: 1, reason: 0 });
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(true);

            await trigger(device, BASIC_INFORMATION, 0, 'startUp', { softwareVersion: 1 }, 0);
            expect(adapter.valueOf(BASE_ID, 'zone1')).to.equal(false);
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(false);
        });
    }).timeout(20000);

    it('ignores a zone event without a zone', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
            await trigger(device, ZONE_MANAGEMENT, 0, 'zoneTriggered', { reason: 0 });
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(false);
        });
    }).timeout(20000);

    it('moves several axes written together in one command', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter, writes) => {
            await Promise.all([write(adapter, 'ptzPan', 20), write(adapter, 'ptzTilt', 45)]);
            expect(writes.commands).to.deep.equal([{ name: 'mptzSetPosition', request: { pan: 20, tilt: 45 } }]);
            // The states follow what the camera reports, not the values written
            expect(adapter.valueOf(BASE_ID, 'ptzPan')).to.equal(10);

            await write(adapter, 'ptzZoom', 3);
            expect(writes.commands[1]).to.deep.equal({ name: 'mptzSetPosition', request: { zoom: 3 } });

            // The current pan and then a new one in the same move: the camera moves to the new one, so the state
            // keeps the last written value until the camera reports
            adapter.states.set(`${BASE_ID}.ptzPan`, { val: 20, ack: false, ts: Date.now() } as ioBroker.State);
            await Promise.all([write(adapter, 'ptzPan', 10), write(adapter, 'ptzPan', 20)]);
            expect(writes.commands[2]).to.deep.equal({ name: 'mptzSetPosition', request: { pan: 20 } });
            expect(adapter.states.get(`${BASE_ID}.ptzPan`)).to.include({ val: 20, ack: false });
        });
    }).timeout(20000);

    it('says why the camera refused a move while it moves', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter, writes) => {
            writes.commandStatus = Status.Busy;
            await write(adapter, 'ptzPan', 20);
            await write(adapter, 'ptzPreset', 1);
            const refusals = adapter.warnings.filter(message => message.includes('it is still moving'));
            expect(refusals).to.have.length(2);
            expect(adapter.errors).to.deep.equal([]);
        });
    }).timeout(20000);

    it('clamps, parses and rejects written values', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter, writes) => {
            await write(adapter, 'speakerVolume', 500);
            await write(adapter, 'speakerVolume', '25');
            await write(adapter, 'privacyLivestream', 'false');
            await write(adapter, 'statusLight', 0);
            await write(adapter, 'statusLight', 'ON');
            await write(adapter, 'statusLight', 'Off');
            await write(adapter, 'statusLight', 2);
            await write(adapter, 'imageRotation', 450);
            await write(adapter, 'imageRotation', -90);
            expect(writes.attributes).to.deep.equal([
                { speakerVolumeLevel: 200 },
                { speakerVolumeLevel: 25 },
                { softLivestreamPrivacyModeEnabled: false },
                { statusLightEnabled: false },
                { statusLightEnabled: true },
                { statusLightEnabled: false },
                { statusLightEnabled: true },
                { imageRotation: 90 },
                { imageRotation: 270 },
            ]);

            await write(adapter, 'speakerVolume', 'loud');
            await write(adapter, 'privacyLivestream', 'yes');
            await write(adapter, 'nightVision', 7);
            expect(writes.attributes).to.have.length(9);

            await write(adapter, 'ptzPan', 1000);
            await write(adapter, 'ptzZoom', 0);
            await write(adapter, 'ptzTilt', 'up');
            await write(adapter, 'ptzPreset', 9);
            expect(writes.commands).to.deep.equal([
                { name: 'mptzSetPosition', request: { pan: 170 } },
                { name: 'mptzSetPosition', request: { zoom: 1 } },
            ]);
            expect(adapter.warnings.filter(message => message.includes('no valid value'))).to.have.length(4);
            expect(adapter.warnings.some(message => message.includes('has no preset 9'))).to.equal(true);
        });
    }).timeout(20000);

    it('keeps the zoom at 1 or more when the camera reports no ZoomMax, which matter.js reads as 0', async () => {
        await withCamera({ deviceType: CAMERA, zoomMax: false }, async (_device, adapter, writes) => {
            await write(adapter, 'ptzZoom', 0);
            expect(writes.commands).to.deep.equal([{ name: 'mptzSetPosition', request: { zoom: 1 } }]);
        });
    }).timeout(20000);

    it('lists the presets the camera reports', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter, writes) => {
            await report(device, CAMERA_AV_SETTINGS, 2, 'mptzPresets', [
                { presetId: 1, name: 'Door', settings: {} },
                { presetId: 3, name: 'Garage', settings: {} },
            ]);
            const common = adapter.objects.get(`${BASE_ID}.ptzPreset`)!.common as ioBroker.StateCommon;
            expect(common.states).to.deep.equal({ '1': 'Door', '3': 'Garage' });

            await write(adapter, 'ptzPreset', 3);
            await write(adapter, 'ptzPreset', 'Garage');
            expect(writes.commands).to.deep.equal([
                { name: 'mptzMoveToPreset', request: { presetId: 3 } },
                { name: 'mptzMoveToPreset', request: { presetId: 3 } },
            ]);
        });
    }).timeout(20000);

    it('selects the written preset when two presets share a name', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter, writes) => {
            await report(device, CAMERA_AV_SETTINGS, 2, 'mptzPresets', [
                { presetId: 1, name: 'Door', settings: {} },
                { presetId: 2, name: 'Door', settings: {} },
                { presetId: 3, name: 'Door (2)', settings: {} },
            ]);
            const common = adapter.objects.get(`${BASE_ID}.ptzPreset`)!.common as ioBroker.StateCommon;
            expect(common.states).to.deep.equal({ '1': 'Door (1)', '2': 'Door (2)', '3': 'Door (2) (3)' });

            await write(adapter, 'ptzPreset', 2);
            await write(adapter, 'ptzPreset', 3);
            expect(writes.commands).to.deep.equal([
                { name: 'mptzMoveToPreset', request: { presetId: 2 } },
                { name: 'mptzMoveToPreset', request: { presetId: 3 } },
            ]);
        });
    }).timeout(20000);

    it('drops presets the camera removed while the adapter was not running', async () => {
        await withCameraPeer({ deviceType: CAMERA }, async (peer, adapter) => {
            await adapter.extendObjectAsync(`${BASE_ID}.ptzPreset`, {
                type: 'state',
                common: {
                    name: 'ptzPreset',
                    type: 'number',
                    role: 'level',
                    read: true,
                    write: true,
                    states: { '1': 'Door', '2': 'Preset 2', '7': 'Removed' },
                },
                native: {},
            });
            const device = await mapCamera(peer, adapter);
            try {
                const common = adapter.objects.get(`${BASE_ID}.ptzPreset`)!.common as ioBroker.StateCommon;
                expect(common.states).to.deep.equal({ '1': 'Door', '2': 'Preset 2' });
            } finally {
                await device.destroy();
            }
        });
    }).timeout(20000);

    it('stores no snapshot that arrives after the mapping was destroyed', async () => {
        await withCameraPeer({ deviceType: CAMERA }, async (peer, adapter) => {
            const device = await mapCamera(peer, adapter);
            const controller = adapter.controllerNode!;
            const capture = controller.captureCameraSnapshot;
            controller.captureCameraSnapshot = async (nodeId, endpointId) => {
                await device.destroy();
                return capture(nodeId, endpointId);
            };
            await write(adapter, 'snapshot', true);
            expect([...adapter.files.keys()]).to.deep.equal([]);
            expect(adapter.valueOf(BASE_ID, 'URL')).to.not.match(/\?ts=/);
        });
    }).timeout(20000);

    it('keeps only the snapshot of the last format', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter) => {
            await write(adapter, 'snapshot', true);
            adapter.snapshotCodec = 1; // HEIC
            await write(adapter, 'snapshot', true);
            expect([...adapter.files.keys()]).to.deep.equal([`matter.0/cameras/${NODE_ID}-1.heic`]);
            expect(adapter.valueOf(BASE_ID, 'URL')).to.match(/\.heic\?ts=\d+$/);
        });
    }).timeout(20000);

    it('takes overlapping snapshots one after another', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
            if (!(device instanceof CameraToIoBroker)) {
                throw new Error('not mapped as a camera');
            }
            const controller = adapter.controllerNode!;
            const capture = controller.captureCameraSnapshot;
            let running = 0;
            let mostRunning = 0;
            controller.captureCameraSnapshot = async (nodeId, endpointId) => {
                mostRunning = Math.max(mostRunning, ++running);
                await settle();
                running--;
                return capture(nodeId, endpointId);
            };
            await Promise.all([device.takeSnapshot(), device.takeSnapshot()]);
            expect(adapter.snapshotCalls).to.have.length(2);
            expect(mostRunning).to.equal(1);
        });
    }).timeout(20000);

    it('shows the value of the camera with ack after every write that the camera does not report back', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter, writes) => {
            const writeUnacked = async (name: string, val: ioBroker.StateValue): Promise<void> => {
                adapter.states.set(`${BASE_ID}.${name}`, { val, ack: false, ts: Date.now() } as ioBroker.State);
                await write(adapter, name, val);
            };
            const stateOf = (name: string): ioBroker.State | undefined => adapter.states.get(`${BASE_ID}.${name}`);

            // Invalid values
            await writeUnacked('speakerVolume', 'loud');
            expect(stateOf('speakerVolume')).to.include({ val: 40, ack: true });
            await writeUnacked('privacyLivestream', 'yes');
            expect(stateOf('privacyLivestream')).to.include({ val: false, ack: true });
            await writeUnacked('nightVision', 7);
            expect(stateOf('nightVision')).to.include({ val: 2, ack: true });
            await writeUnacked('ptzTilt', 'up');
            expect(stateOf('ptzTilt')).to.include({ val: -5, ack: true });

            // Values the camera already has: zoom 0 is clamped to 1
            await writeUnacked('ptzZoom', 0);
            expect(writes.commands).to.deep.equal([{ name: 'mptzSetPosition', request: { zoom: 1 } }]);
            expect(stateOf('ptzZoom')).to.include({ val: 1, ack: true });
            await writeUnacked('speakerVolume', 40);
            expect(stateOf('speakerVolume')).to.include({ val: 40, ack: true });

            // Changes the camera refuses
            writes.writeStatus = Status.ConstraintError;
            await writeUnacked('speakerVolume', 120);
            expect(stateOf('speakerVolume')).to.include({ val: 40, ack: true });
            writes.commandStatus = Status.Busy;
            await writeUnacked('ptzPan', 20);
            expect(stateOf('ptzPan')).to.include({ val: 10, ack: true });
            expect(adapter.errors).to.deep.equal([]);

            // An accepted change stays as written until the camera reports it
            writes.writeStatus = undefined;
            writes.commandStatus = undefined;
            await writeUnacked('speakerVolume', 120);
            expect(stateOf('speakerVolume')).to.include({ val: 120, ack: false });
            await writeUnacked('ptzPan', 20);
            expect(stateOf('ptzPan')).to.include({ val: 20, ack: false });
        });
    }).timeout(20000);

    it('sends no move while the adapter unloads', async () => {
        await withCamera({ deviceType: CAMERA }, async (_device, adapter, writes) => {
            adapter.timersStopped = true;
            adapter.states.set(`${BASE_ID}.ptzPan`, { val: 20, ack: false, ts: Date.now() } as ioBroker.State);
            await write(adapter, 'ptzPan', 20);
            expect(writes.commands).to.deep.equal([]);
            expect(adapter.states.get(`${BASE_ID}.ptzPan`)).to.include({ val: 10, ack: true });
        });
    }).timeout(20000);

    it('describes the URL by whether the camera takes snapshots', async () => {
        await withCameraPeer({ deviceType: CAMERA }, async (peer, adapter) => {
            // An object from a time the camera had no snapshots yet
            await adapter.setForeignObjectAsync(`${BASE_ID}.URL`, {
                type: 'state',
                common: {
                    name: 'URL',
                    type: 'string',
                    role: 'link.camera',
                    read: true,
                    write: false,
                    desc: 'Stays empty: the camera cannot take snapshots',
                },
                native: {},
            });
            const device = await mapCamera(peer, adapter);
            try {
                expect(adapter.objects.get(`${BASE_ID}.URL`)?.common.desc).to.equal('The file of the last snapshot');
            } finally {
                await device.destroy();
            }
        });
    }).timeout(20000);

    it('drops a move still being collected when the mapping ends', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter, writes) => {
            adapter.states.set(`${BASE_ID}.ptzPan`, { val: 20, ack: false, ts: Date.now() } as ioBroker.State);
            const move = write(adapter, 'ptzPan', 20);
            await device.destroy();
            await move;
            await new Promise(resolve => setTimeout(resolve, 150));
            expect(writes.commands).to.deep.equal([]);
            // The mapping writes no state after it ended
            expect(adapter.states.get(`${BASE_ID}.ptzPan`)).to.include({ val: 20, ack: false });
        });
    }).timeout(20000);

    it('shows motion from the occupancy sensing of a camera without zones', async () => {
        await withCamera({ deviceType: CAMERA, ptzAndZones: false, occupancy: true }, async (device, adapter) => {
            const states = adapter.statesBelow(BASE_ID);
            expect(states).to.include('motion');
            expect(states.filter(name => name.startsWith('ptz') || name.startsWith('zone'))).to.deep.equal([]);
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(true);

            await report(device, OCCUPANCY_SENSING, 0, 'occupancy', { occupied: false });
            expect(adapter.valueOf(BASE_ID, 'motion')).to.equal(false);
        });
    }).timeout(20000);
});

/** The mapping as the camera it must be; fails the test if it is not one. */
function asCamera(device: GenericDeviceToIoBroker): CameraToIoBroker {
    if (!(device instanceof CameraToIoBroker)) {
        throw new Error('not mapped as a camera');
    }
    return device;
}

describe('CameraToIoBroker for the device manager card', () => {
    const JPEG = 0;
    const HEIC = 1;

    it('takes a JPEG picture as a data URL, without a file', async () => {
        await withCamera({ deviceType: CAMERA, snapshotCodecs: [HEIC, JPEG] }, async (device, adapter) => {
            const camera = asCamera(device);
            expect(camera.hasJpegSnapshots).to.equal(true);

            expect(await camera.takePicture()).to.equal('data:image/jpeg;base64,/9j/2Q==');
            expect(adapter.snapshotCalls).to.deep.equal([
                { nodeId: NODE_ID, endpointId: 1, codec: JPEG, resolution: { width: 1280 } },
            ]);
            expect(adapter.files.size).to.equal(0);
        });
    }).timeout(20000);

    it('shares a picture between the views while it is taken and for 2 s after', async () => {
        await withCamera({ deviceType: CAMERA, snapshotCodecs: [JPEG] }, async (device, adapter) => {
            const camera = asCamera(device);
            const now = performance.now.bind(performance);
            let offset = 0;
            performance.now = () => now() + offset;
            try {
                await Promise.all([camera.takePicture(), camera.takePicture()]);
                await camera.takePicture();
                expect(adapter.snapshotCalls).to.have.length(1);

                offset = 2_000;
                await camera.takePicture();
                expect(adapter.snapshotCalls).to.have.length(2);
            } finally {
                performance.now = now;
            }
        });
    }).timeout(20000);

    it('asks the camera again after a picture failed', async () => {
        await withCamera({ deviceType: CAMERA, snapshotCodecs: [JPEG] }, async (device, adapter) => {
            const camera = asCamera(device);
            adapter.snapshotFailure = new Error('The camera is in privacy mode');
            await camera.takePicture().catch(() => undefined);
            adapter.snapshotFailure = undefined;
            expect(await camera.takePicture()).to.equal('data:image/jpeg;base64,/9j/2Q==');
            expect(adapter.snapshotCalls).to.have.length(2);
        });
    }).timeout(20000);

    it('offers no picture for a camera that takes no JPEG snapshots', async () => {
        await withCamera({ deviceType: CAMERA, snapshotCodecs: [HEIC] }, async device => {
            expect(asCamera(device).hasJpegSnapshots).to.equal(false);
        });
        await withCamera({ deviceType: CAMERA }, async device => {
            expect(asCamera(device).hasJpegSnapshots).to.equal(false);
        });
    }).timeout(20000);

    it('rejects a picture the camera cannot take', async () => {
        await withCamera({ deviceType: CAMERA, snapshotCodecs: [JPEG] }, async (device, adapter) => {
            adapter.snapshotFailure = new Error('The camera is in privacy mode');
            let error: unknown;
            try {
                await asCamera(device).takePicture();
            } catch (e) {
                error = e;
            }
            expect(error).to.be.instanceOf(Error).with.property('message', 'The camera is in privacy mode');
        });
    }).timeout(20000);

    it('moves one step per button: a twentieth of the range of the axis, at least 1', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, _adapter, writes) => {
            const camera = asCamera(device);
            expect(camera.ptzAxes).to.deep.equal(['pan', 'tilt', 'zoom']);

            await camera.movePtzStep('pan', -1);
            await camera.movePtzStep('tilt', 1);
            // Zoom 1 to 10: a twentieth rounds to 0, so the step is 1
            await camera.movePtzStep('zoom', 1);
            expect(writes.commands).to.deep.equal([
                { name: 'mptzRelativeMove', request: { panDelta: -17 } },
                { name: 'mptzRelativeMove', request: { tiltDelta: 9 } },
                { name: 'mptzRelativeMove', request: { zoomDelta: 1 } },
            ]);
        });
    }).timeout(20000);

    it('drops a step while the camera still moves and warns of any other refusal', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter, writes) => {
            const camera = asCamera(device);
            const refusals = (): string[] => adapter.warnings.filter(message => message.includes('refused'));

            writes.commandStatus = Status.Busy;
            expect(await camera.movePtzStep('pan', 1)).to.equal(true);
            expect(refusals()).to.deep.equal([]);

            writes.commandStatus = Status.Failure;
            expect(await camera.movePtzStep('pan', 1)).to.equal(false);
            expect(refusals()).to.have.length(1);
            expect(refusals()[0]).to.include('move pan by 17');
            expect(adapter.errors).to.deep.equal([]);
        });
    }).timeout(20000);

    it('drops a step while the previous one still runs', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, _adapter, writes) => {
            const camera = asCamera(device);
            const steps = await Promise.all([camera.movePtzStep('pan', 1), camera.movePtzStep('pan', 1)]);
            expect(steps).to.deep.equal([true, true]);
            expect(writes.commands).to.deep.equal([{ name: 'mptzRelativeMove', request: { panDelta: 17 } }]);

            await camera.movePtzStep('pan', 1);
            expect(writes.commands).to.have.length(2);
        });
    }).timeout(20000);

    it('lists the presets with the labels of the preset state and moves to one', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, _adapter, writes) => {
            const camera = asCamera(device);
            expect(camera.ptzPresets).to.deep.equal([
                { value: '1', label: 'Door' },
                { value: '2', label: 'Preset 2' },
            ]);
            expect(await camera.moveToPreset('2')).to.equal(true);
            expect(writes.commands).to.deep.equal([{ name: 'mptzMoveToPreset', request: { presetId: 2 } }]);

            expect(await camera.moveToPreset('7')).to.equal(false);
            writes.commandStatus = Status.Failure;
            expect(await camera.moveToPreset('1')).to.equal(false);
        });
    }).timeout(20000);

    it('names the motion state', async () => {
        await withCamera({ deviceType: CAMERA }, async (device, adapter) => {
            expect(asCamera(device).motionStateId).to.equal(`${adapter.namespace}.${BASE_ID}.motion`);
        });
    }).timeout(20000);

    it('has no buttons, presets or motion without pan-tilt-zoom and zones', async () => {
        await withCamera({ deviceType: CAMERA, ptzAndZones: false }, async device => {
            const camera = asCamera(device);
            expect(camera.ptzAxes).to.deep.equal([]);
            expect(camera.ptzPresets).to.equal(undefined);
            expect(camera.motionStateId).to.equal(undefined);
        });
    }).timeout(20000);
});

describe('ioBrokerDeviceFabric for cameras', () => {
    it('maps a camera without the camera cluster by its raw clusters', async () => {
        await withCamera({ deviceType: CAMERA, avStream: false }, async (device, adapter) => {
            expect(device.constructor.name).to.equal('UtilityOnlyToIoBroker');
            expect(device.deviceTypeSupported).to.equal(false);
            expect(adapter.infos.some(message => message.includes(LACKS_CLUSTER))).to.equal(true);
        });
    }).timeout(20000);

    it('exposes the raw clusters of a camera without the camera cluster', async () => {
        await withCameraPeer({ deviceType: CAMERA, avStream: false }, async (peer, adapter) => {
            const node = new GeneralMatterNode(adapter as unknown as MatterAdapter, peer, {}, () => false);
            try {
                await node.applyConfiguration(
                    {
                        nodeId: NodeId(NODE_ID),
                        exposeMatterApplicationClusterData: false,
                        exposeMatterSystemClusterData: false,
                    },
                    true,
                );
                const endpointDevice = [...adapter.objects.values()].find(
                    ({ type, native }) => type === 'device' && native.endpointId === 1,
                );
                expect(endpointDevice?.native.exposeMatterApplicationClusterData).to.equal(true);
            } finally {
                await node.destroy();
            }
        });
    }).timeout(20000);

    it('maps an intercom without the camera cluster on its endpoint as lacking it', async () => {
        await withCamera({ deviceType: INTERCOM, avStream: false }, async (device, adapter) => {
            expect(device.deviceTypeSupported).to.equal(false);
            expect(adapter.infos.some(message => message.includes(LACKS_CLUSTER))).to.equal(true);
        });
    }).timeout(20000);

    for (const [name, deviceType] of [
        ['video doorbell', VIDEO_DOORBELL],
        ['floodlight camera', FLOODLIGHT_CAMERA],
    ] as const) {
        it(`maps the endpoint of a ${name} that has its camera on a child endpoint`, async () => {
            await withCamera({ deviceType, avStream: false }, async (device, adapter) => {
                expect(device.constructor.name).to.equal('UtilityOnlyToIoBroker');
                expect(device.deviceTypeSupported).to.equal(true);
                expect(adapter.infos.some(message => message.includes(LACKS_CLUSTER))).to.equal(false);
            });
        }).timeout(20000);
    }

    it('maps an intercom with the camera cluster on its endpoint as a camera', async () => {
        await withCamera({ deviceType: INTERCOM, snapshot: false }, async (device, adapter) => {
            expect(device.constructor.name).to.equal('CameraToIoBroker');
            const urlId = `${adapter.namespace}.${BASE_ID}.URL`;
            const detected = await getIoBrokerDeviceStates(adapter as unknown as DetectionObjectProvider, urlId);
            expect(detected?.type).to.equal('camera');
        });
    }).timeout(20000);

    it('maps a snapshot camera as a camera', async () => {
        await withCamera({ deviceType: SNAPSHOT_CAMERA, ptzAndZones: false }, async (device, adapter) => {
            expect(device.constructor.name).to.equal('CameraToIoBroker');
            expect(adapter.statesBelow(BASE_ID)).to.include.members(['URL', 'snapshot']);
        });
    }).timeout(20000);

    it('maps the doorbell of a video doorbell as a switch', async () => {
        await withCamera({ deviceType: DOORBELL, avStream: false, doorbellButton: true }, async device => {
            expect(device.constructor.name).to.equal('GenericSwitchToIoBroker');
        });
    }).timeout(20000);
});
