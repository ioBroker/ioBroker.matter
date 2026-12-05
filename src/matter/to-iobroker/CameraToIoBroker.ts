import ChannelDetector from '@iobroker/type-detector';
import type { ClientNode, Endpoint } from '@matter/main';
import {
    CameraAvSettingsUserLevelManagementClient,
    CameraAvStreamManagementClient,
    OccupancySensingClient,
    SwitchClient,
    ZoneManagementClient,
} from '@matter/main/behaviors';
import {
    CameraAvSettingsUserLevelManagement,
    CameraAvStreamManagement,
    OccupancySensing,
    Switch,
    ZoneManagement,
} from '@matter/main/clusters';
import { Camera } from '../../lib/devices/Camera';
import { PropertyType } from '../../lib/devices/DeviceStateObject';
import type { DetectedDevice, DeviceOptions } from '../../lib/devices/GenericDevice';
import type { MatterAdapter } from '../../main';
import {
    cameraCustomStates,
    cameraZoneStateName,
    type CustomStateCommon,
    type CustomStatesRecord,
} from './custom-states';
import { GenericDeviceToIoBroker } from './GenericDeviceToIoBroker';

/** A writable or read-only attribute of the AV Stream Management cluster and the custom state that shows it. */
interface StreamSetting {
    state: string;
    attribute: string;
    kind: 'boolean' | 'number';
    readOnly?: true;
    /** The attributes that hold the minimum and maximum of a level. */
    range?: [string, string];
}

const STREAM_SETTINGS: StreamSetting[] = [
    { state: 'privacyLivestream', attribute: 'softLivestreamPrivacyModeEnabled', kind: 'boolean' },
    { state: 'privacyRecording', attribute: 'softRecordingPrivacyModeEnabled', kind: 'boolean' },
    { state: 'privacyHard', attribute: 'hardPrivacyModeOn', kind: 'boolean', readOnly: true },
    { state: 'nightVision', attribute: 'nightVision', kind: 'number' },
    { state: 'nightVisionIllumination', attribute: 'nightVisionIllum', kind: 'number' },
    { state: 'hdr', attribute: 'hdrModeEnabled', kind: 'boolean' },
    { state: 'imageRotation', attribute: 'imageRotation', kind: 'number' },
    { state: 'imageFlipHorizontal', attribute: 'imageFlipHorizontal', kind: 'boolean' },
    { state: 'imageFlipVertical', attribute: 'imageFlipVertical', kind: 'boolean' },
    { state: 'speakerMuted', attribute: 'speakerMuted', kind: 'boolean' },
    {
        state: 'speakerVolume',
        attribute: 'speakerVolumeLevel',
        kind: 'number',
        range: ['speakerMinLevel', 'speakerMaxLevel'],
    },
    { state: 'microphoneMuted', attribute: 'microphoneMuted', kind: 'boolean' },
    {
        state: 'microphoneVolume',
        attribute: 'microphoneVolumeLevel',
        kind: 'number',
        range: ['microphoneMinLevel', 'microphoneMaxLevel'],
    },
    { state: 'microphoneAgc', attribute: 'microphoneAgcEnabled', kind: 'boolean' },
    { state: 'statusLight', attribute: 'statusLightEnabled', kind: 'boolean' },
    { state: 'statusLightBrightness', attribute: 'statusLightBrightness', kind: 'number' },
    { state: 'localVideoRecording', attribute: 'localVideoRecordingEnabled', kind: 'boolean' },
    { state: 'localSnapshotRecording', attribute: 'localSnapshotRecordingEnabled', kind: 'boolean' },
    { state: 'frameRate', attribute: 'currentFrameRate', kind: 'number', readOnly: true },
];

/** The axes of a mechanical pan-tilt-zoom camera, all reported in the one `MptzPosition` attribute. */
const PTZ_AXES = [
    { state: 'ptzPan', feature: 'mechanicalPan', field: 'pan', range: ['panMin', 'panMax'] },
    { state: 'ptzTilt', feature: 'mechanicalTilt', field: 'tilt', range: ['tiltMin', 'tiltMax'] },
    { state: 'ptzZoom', feature: 'mechanicalZoom', field: 'zoom', range: [undefined, 'zoomMax'] },
] as const;

interface MotionZone {
    zoneId: number;
    name?: string;
}

/** The zones of a camera that report motion: privacy and focus zones never trigger. */
function motionZonesOf(endpoint: Endpoint): MotionZone[] {
    const zones = (endpoint.maybeStateOf(ZoneManagementClient)?.zones ?? []) as ZoneManagement.ZoneInformation[];
    return zones
        .filter(
            ({ twoDCartesianZone }) =>
                twoDCartesianZone === undefined || twoDCartesianZone.use === ZoneManagement.ZoneUse.Motion,
        )
        .map(({ zoneId, twoDCartesianZone }) => ({ zoneId, name: twoDCartesianZone?.name }));
}

/** js-controller only stores files below an object of type `meta`. */
async function ensureFileStorage(adapter: MatterAdapter): Promise<void> {
    const existing = await adapter.getForeignObjectAsync(adapter.namespace);
    if (existing?.type === 'meta') {
        return;
    }
    if (existing) {
        throw new Error(`${adapter.namespace} exists, but is not a meta object, so no file can be stored below it`);
    }
    await adapter.setForeignObjectAsync(adapter.namespace, {
        type: 'meta',
        common: { name: 'Matter', type: 'meta.user' },
        native: {},
    });
}

/**
 * A Matter 1.5 camera endpoint (Camera, Snapshot Camera, Intercom, Audio Doorbell): the settings of the camera, its
 * pan-tilt-zoom, motion in its zones, the doorbell button, and snapshots stored as a file whose URL is the URL state.
 */
export class CameraToIoBroker extends GenericDeviceToIoBroker<CustomStatesRecord> {
    readonly #ioBrokerDevice: Camera;
    readonly #adapter: MatterAdapter;
    readonly #zones: MotionZone[];
    readonly #triggeredZones = new Set<number>();
    #motionFromOccupancy = false;

    constructor(
        node: ClientNode,
        endpoint: Endpoint,
        rootEndpoint: Endpoint,
        adapter: MatterAdapter,
        endpointDeviceBaseId: string,
        deviceTypeName: string,
        defaultConnectionStateId: string,
        defaultName: string,
    ) {
        super(
            adapter,
            node,
            endpoint,
            rootEndpoint,
            endpointDeviceBaseId,
            deviceTypeName,
            defaultConnectionStateId,
            defaultName,
            cameraCustomStates(motionZonesOf(endpoint)),
        );
        this.#adapter = adapter;
        this.#zones = motionZonesOf(endpoint);

        this.#ioBrokerDevice = new Camera(
            { ...ChannelDetector.getPatterns().camera, isIoBrokerDevice: false } as DetectedDevice,
            adapter,
            this.enableDeviceTypeStates(),
            this.customStateDefinitions,
        );
    }

    protected enableDeviceTypeStates(): DeviceOptions {
        // The URL of the last snapshot; set when one is taken
        this.enableDeviceTypeStateForAttribute(PropertyType.Url);
        this.#enableStreamSettingStates();
        this.#enablePtzStates();
        this.#enableMotionStates();
        this.#enableDoorbellState();
        this.#enableSnapshotState();
        return super.enableDeviceTypeStates();
    }

    #enableStreamSettingStates(): void {
        const settings = this.appEndpoint.maybeStateOf(CameraAvStreamManagementClient) as
            Record<string, unknown> | undefined;
        if (settings === undefined) {
            return;
        }
        const endpointId = this.appEndpoint.number;
        const clusterId = CameraAvStreamManagement.Cluster.id;
        for (const { state, attribute, kind, readOnly, range } of STREAM_SETTINGS) {
            let common: CustomStateCommon | undefined;
            if (range !== undefined) {
                const [min, max] = range.map(name => settings[name]);
                common = {
                    min: typeof min === 'number' ? min : undefined,
                    max: typeof max === 'number' ? max : undefined,
                };
            }
            this.enableCustomStateForAttribute(state, {
                endpointId,
                clusterId,
                attributeName: attribute,
                common,
                changeHandler: readOnly
                    ? undefined
                    : async value => {
                          await this.appEndpoint.setStateOf(CameraAvStreamManagementClient, {
                              [attribute]: kind === 'boolean' ? !!value : Number(value),
                          });
                      },
            });
        }
    }

    #enablePtzStates(): void {
        const ptz = this.appEndpoint.maybeStateOf(CameraAvSettingsUserLevelManagementClient) as
            Record<string, any> | undefined;
        const features = this.appEndpoint.behaviors.typeFor(CameraAvSettingsUserLevelManagementClient)?.features as
            Record<string, boolean> | undefined;
        if (ptz === undefined || features === undefined) {
            return;
        }
        const endpointId = this.appEndpoint.number;
        const clusterId = CameraAvSettingsUserLevelManagement.Cluster.id;

        const axes = PTZ_AXES.filter(({ feature }) => features[feature]);
        for (const { state, field, range } of axes) {
            const [min, max] = range.map(name => (name === undefined ? 1 : ptz[name]));
            this.enableCustomStateForAttribute(state, {
                endpointId,
                clusterId,
                attributeName: 'mptzPosition',
                convertValue: (position?: CameraAvSettingsUserLevelManagement.Mptz) => position?.[field],
                common: {
                    min: typeof min === 'number' ? min : undefined,
                    max: typeof max === 'number' ? max : undefined,
                },
                changeHandler: async value => {
                    await this.appEndpoint
                        .commandsOf(CameraAvSettingsUserLevelManagementClient)
                        .mptzSetPosition({ [field]: Number(value) });
                },
            });
        }
        if (axes.length > 0) {
            // One attribute holds all axes, so one handler updates all of their states
            this.registerStateChangeHandlerForAttribute({
                endpointId,
                clusterId,
                attributeName: 'mptzPosition',
                matterValueChanged: async (position?: CameraAvSettingsUserLevelManagement.Mptz) => {
                    for (const { state } of axes) {
                        await this.updateCustomIoBrokerState(state, position);
                    }
                },
            });
            this.enableCustomStateForAttribute('ptzMoving', {
                endpointId,
                clusterId,
                attributeName: 'movementState',
                convertValue: (state?: CameraAvSettingsUserLevelManagement.PhysicalMovement) =>
                    state === CameraAvSettingsUserLevelManagement.PhysicalMovement.Moving,
            });
        }

        const presets = (ptz.mptzPresets ?? []) as CameraAvSettingsUserLevelManagement.MptzPreset[];
        if (features.mechanicalPresets && presets.length > 0) {
            this.enableCustomStateForAttribute('ptzPreset', {
                common: {
                    states: Object.fromEntries(
                        presets.map(({ presetId, name }) => [presetId.toString(), name || `Preset ${presetId}`]),
                    ),
                },
                changeHandler: async value => {
                    await this.appEndpoint
                        .commandsOf(CameraAvSettingsUserLevelManagementClient)
                        .mptzMoveToPreset({ presetId: Number(value) });
                },
            });
        }
    }

    #enableMotionStates(): void {
        const endpointId = this.appEndpoint.number;
        if (this.appEndpoint.behaviors.has(OccupancySensingClient)) {
            this.#motionFromOccupancy = true;
            this.enableCustomStateForAttribute('motion', {
                endpointId,
                clusterId: OccupancySensing.Cluster.id,
                attributeName: 'occupancy',
                convertValue: (occupancy?: { occupied?: boolean }) => !!occupancy?.occupied,
            });
        }
        if (!this.appEndpoint.behaviors.has(ZoneManagementClient)) {
            return;
        }
        if (!this.#motionFromOccupancy) {
            this.enableCustomStateForAttribute('motion', {});
        }
        for (const { zoneId } of this.#zones) {
            this.enableCustomStateForAttribute(cameraZoneStateName(zoneId), {});
        }
        const clusterId = ZoneManagement.Cluster.id;
        this.registerHandlerForEvent({
            endpointId,
            clusterId,
            eventName: 'zoneTriggered',
            handler: event => this.#zoneChanged((event.data as ZoneManagement.ZoneTriggeredEvent).zone, true),
        });
        this.registerHandlerForEvent({
            endpointId,
            clusterId,
            eventName: 'zoneStopped',
            handler: event => this.#zoneChanged((event.data as ZoneManagement.ZoneStoppedEvent).zone, false),
        });
    }

    async #zoneChanged(zoneId: number, triggered: boolean): Promise<void> {
        if (triggered) {
            this.#triggeredZones.add(zoneId);
        } else {
            this.#triggeredZones.delete(zoneId);
        }
        await this.#updateCustomValue(cameraZoneStateName(zoneId), triggered);
        if (!this.#motionFromOccupancy) {
            await this.#updateCustomValue('motion', this.#triggeredZones.size > 0);
        }
    }

    /** The button of an audio doorbell, which has the Switch cluster on its camera endpoint. */
    #enableDoorbellState(): void {
        if (!this.appEndpoint.behaviors.has(SwitchClient)) {
            return;
        }
        this.enableCustomStateForAttribute('doorbell', {});
        this.registerHandlerForEvent({
            endpointId: this.appEndpoint.number,
            clusterId: Switch.Cluster.id,
            eventName: 'initialPress',
            handler: () => this.#updateCustomValue('doorbell', true),
        });
    }

    #enableSnapshotState(): void {
        if (!this.appEndpoint.behaviors.typeFor(CameraAvStreamManagementClient)?.features.snapshot) {
            return;
        }
        this.enableCustomStateForAttribute('snapshot', { changeHandler: () => this.takeSnapshot() });
    }

    /**
     * Takes a snapshot, stores it as `cameras/<node>-<endpoint>.jpg` in the files of the adapter instance and sets the
     * URL state to it. The URL carries the time of the snapshot, so that an image widget loads the new picture.
     */
    async takeSnapshot(): Promise<void> {
        const nodeId = this.node.state.commissioning.peerAddress?.nodeId;
        const controller = this.#adapter.controllerNode;
        try {
            if (nodeId === undefined || controller === undefined) {
                throw new Error('the controller is not running');
            }
            const snapshot = await controller.captureCameraSnapshot(nodeId, this.appEndpoint.number);
            const extension = snapshot.imageCodec === CameraAvStreamManagement.ImageCodec.Heic ? 'heic' : 'jpg';
            const fileName = `cameras/${nodeId}-${this.appEndpoint.number}.${extension}`;
            await ensureFileStorage(this.#adapter);
            await this.#adapter.writeFileAsync(this.#adapter.namespace, fileName, Buffer.from(snapshot.data));
            await this.#ioBrokerDevice.updateUrl(`/${this.#adapter.namespace}/${fileName}?ts=${Date.now()}`);
        } catch (error) {
            this.#adapter.log.warn(`Cannot take a snapshot of ${this.name}: ${(error as Error).message ?? error}`);
        }
    }

    async #updateCustomValue(name: string, value: boolean): Promise<void> {
        if (this.#ioBrokerDevice.hasCustomState(name)) {
            await this.#ioBrokerDevice.updateCustomValue(name, value);
        }
    }

    async initializeStates(): Promise<void> {
        await super.initializeStates();
        // Zones report only changes, so they start without motion
        for (const { zoneId } of this.#zones) {
            await this.#updateCustomValue(cameraZoneStateName(zoneId), this.#triggeredZones.has(zoneId));
        }
        if (!this.#motionFromOccupancy) {
            await this.#updateCustomValue('motion', this.#triggeredZones.size > 0);
        }
    }

    get ioBrokerDevice(): Camera {
        return this.#ioBrokerDevice;
    }
}
