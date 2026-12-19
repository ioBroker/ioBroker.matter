import ChannelDetector from '@iobroker/type-detector';
import {
    createPromise,
    EndpointNumber,
    NodeConnectionState,
    ObserverGroup,
    type ClientNode,
    type Endpoint,
} from '@matter/main';
import {
    CameraAvSettingsUserLevelManagementClient,
    CameraAvStreamManagementClient,
    OccupancySensingClient,
    SwitchClient,
    ZoneManagementClient,
} from '@matter/main/behaviors';
import {
    BasicInformation,
    CameraAvSettingsUserLevelManagement,
    CameraAvStreamManagement,
    OccupancySensing,
    Switch,
    ZoneManagement,
} from '@matter/main/clusters';
import { Status, StatusResponseError } from '@matter/main/types';
import { Camera } from '../../lib/devices/Camera';
import { PropertyType } from '../../lib/devices/DeviceStateObject';
import type { DetectedDevice, DeviceOptions } from '../../lib/devices/GenericDevice';
import type { MatterAdapter } from '../../main';
import { cameraCustomStates, cameraZoneStateName, type CustomStatesRecord } from './custom-states';
import { GenericDeviceToIoBroker } from './GenericDeviceToIoBroker';

type StreamAttribute = keyof CameraAvStreamManagement.Attributes;

/** A writable or read-only attribute of the AV Stream Management cluster and the custom state that shows it. */
interface StreamSetting {
    state: string;
    attribute: StreamAttribute;
    kind: 'boolean' | 'number';
    readOnly?: true;
    /** The attributes that hold the minimum and maximum of a level. */
    range?: readonly [StreamAttribute, StreamAttribute];
    /** A value that wraps around at this number, such as an angle. */
    modulo?: number;
}

const STREAM_SETTINGS: readonly StreamSetting[] = [
    { state: 'privacyLivestream', attribute: 'softLivestreamPrivacyModeEnabled', kind: 'boolean' },
    { state: 'privacyRecording', attribute: 'softRecordingPrivacyModeEnabled', kind: 'boolean' },
    { state: 'privacyHard', attribute: 'hardPrivacyModeOn', kind: 'boolean', readOnly: true },
    { state: 'nightVision', attribute: 'nightVision', kind: 'number' },
    { state: 'nightVisionIllumination', attribute: 'nightVisionIllum', kind: 'number' },
    { state: 'hdr', attribute: 'hdrModeEnabled', kind: 'boolean' },
    { state: 'imageRotation', attribute: 'imageRotation', kind: 'number', modulo: 360 },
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

type PtzAttribute = keyof CameraAvSettingsUserLevelManagement.Attributes;
type PtzField = keyof CameraAvSettingsUserLevelManagement.Mptz;

/** The axes of a mechanical pan-tilt-zoom camera, all reported in the one `MptzPosition` attribute. */
const PTZ_AXES = [
    { state: 'ptzPan', feature: 'mechanicalPan', field: 'pan', min: 'panMin', max: 'panMax' },
    { state: 'ptzTilt', feature: 'mechanicalTilt', field: 'tilt', min: 'tiltMin', max: 'tiltMax' },
    { state: 'ptzZoom', feature: 'mechanicalZoom', field: 'zoom', min: undefined, max: 'zoomMax' },
] as const satisfies readonly {
    state: string;
    feature: Uncapitalize<CameraAvSettingsUserLevelManagement.Features>;
    field: PtzField;
    min: PtzAttribute | undefined;
    max: PtzAttribute;
}[];

/** The lowest zoom; the spec gives no attribute for it. */
const PTZ_ZOOM_MIN = 1;

/** Writes to several axes within this time go to the camera as one move, as it refuses a move while it moves. */
const PTZ_COLLECT_MS = 100;

/** A step of the arrow and zoom buttons of the device manager is this part of the range of the axis. */
const PTZ_STEPS = 20;

/** The pictures of the device manager are at most this wide: its card and big view show no more. */
const PICTURE_WIDTH = 1280;

/** All views of the device manager share a picture younger than this, so their polls do not each ask the camera. */
const PICTURE_REUSE_MS = 2_000;

/** The field of `MptzRelativeMove` for each axis. */
const PTZ_DELTA_FIELDS = { pan: 'panDelta', tilt: 'tiltDelta', zoom: 'zoomDelta' } as const satisfies Record<
    PtzField,
    keyof CameraAvSettingsUserLevelManagement.MptzRelativeMoveRequest
>;

interface Limits {
    min?: number;
    max?: number;
    /** The only values an enumeration accepts. */
    values?: number[];
}

interface MotionZone {
    zoneId: number;
    name?: string;
}

/** The zones of a camera that report motion: privacy and focus zones never trigger. */
function motionZonesOf(endpoint: Endpoint): MotionZone[] {
    return (endpoint.maybeStateOf(ZoneManagementClient)?.zones ?? [])
        .filter(
            ({ twoDCartesianZone }) =>
                twoDCartesianZone === undefined || twoDCartesianZone.use === ZoneManagement.ZoneUse.Motion,
        )
        .map(({ zoneId, twoDCartesianZone }) => ({ zoneId, name: twoDCartesianZone?.name }));
}

function zoneOf(data: unknown): number | undefined {
    if (typeof data !== 'object' || data === null || !('zone' in data)) {
        return undefined;
    }
    return typeof data.zone === 'number' ? data.zone : undefined;
}

function booleanOf(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isNaN(value) ? undefined : value !== 0;
    }
    if (typeof value !== 'string') {
        return undefined;
    }
    switch (value.trim().toLowerCase()) {
        case 'true':
        case 'on':
        case '1':
            return true;
        case 'false':
        case 'off':
        case '0':
            return false;
        default:
            return undefined;
    }
}

/**
 * A state value as an integer within the limits, or wrapped around `modulo`; undefined for no number or a value an
 * enumeration lacks. When the limits cross, as with an absent ZoomMax that matter.js reads as 0, the minimum wins.
 */
function integerOf(value: unknown, { min, max, values }: Limits, modulo?: number): number | undefined {
    const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(number)) {
        return undefined;
    }
    const integer = Math.round(number);
    if (modulo !== undefined) {
        return ((integer % modulo) + modulo) % modulo;
    }
    if (values !== undefined) {
        return values.includes(integer) ? integer : undefined;
    }
    return Math.max(min ?? -Infinity, Math.min(max ?? Infinity, integer));
}

function numberOrUndefined(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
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
 * A Matter 1.5 camera endpoint: a Camera, Snapshot Camera, Intercom or Audio Doorbell, and the camera child endpoint
 * of a Video Doorbell or a Floodlight Camera. It shows the settings of the camera, its pan-tilt-zoom, motion in its
 * zones and the button of an audio doorbell. A camera with snapshots gets a snapshot button that stores the picture as
 * a file whose URL is the URL state.
 *
 * After each write from ioBroker the state shows the value of the camera with ack: an accepted change through the
 * report of the camera, any other attempt (an invalid value, no change, refused) at once.
 *
 * Zone motion starts false, as zones report only changes. It is reset when the node is offline (Disconnected or
 * WaitingForDeviceDiscovery) and when the camera reports its StartUp event. matter.js replays the events missed while
 * offline, but only those still in the camera's event buffer, which a reboot clears. A reboot can also pass only
 * through Reconnecting, so StartUp is the signal for it. A zone that stays triggered across a reset reads false until
 * its next ZoneTriggered event.
 */
export class CameraToIoBroker extends GenericDeviceToIoBroker<CustomStatesRecord> {
    readonly #ioBrokerDevice: Camera;
    readonly #adapter: MatterAdapter;
    readonly #zones: MotionZone[];
    readonly #triggeredZones = new Set<number>();
    readonly #observers = new ObserverGroup();
    #motionFromOccupancy = false;
    #presetIds = new Array<number>();
    #destroyed = false;
    #picture?: { data: Promise<string>; takenAt?: number };
    #ptzStepRunning = false;
    #snapshotQueue = Promise.resolve();
    #pendingPtz: CameraAvSettingsUserLevelManagement.Mptz = {};
    #ptzMove?: {
        timer: ioBroker.Timeout | null | undefined;
        done: Promise<CameraAvSettingsUserLevelManagement.Mptz | undefined>;
        resolve: (sent: CameraAvSettingsUserLevelManagement.Mptz | undefined) => void;
    };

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
        const zones = motionZonesOf(endpoint);
        super(
            adapter,
            node,
            endpoint,
            rootEndpoint,
            endpointDeviceBaseId,
            deviceTypeName,
            defaultConnectionStateId,
            defaultName,
            cameraCustomStates(zones),
        );
        this.#adapter = adapter;
        this.#zones = zones;

        this.#ioBrokerDevice = new Camera(
            { ...ChannelDetector.getPatterns().camera, isIoBrokerDevice: false } as DetectedDevice,
            adapter,
            this.enableDeviceTypeStates(),
            this.customStateDefinitions,
        );
    }

    protected enableDeviceTypeStates(): DeviceOptions {
        this.#enableStreamSettingStates();
        this.#enablePtzStates();
        this.#enableMotionStates();
        this.#enableDoorbellState();
        this.#enableSnapshotStates();
        const options = super.enableDeviceTypeStates();
        const url = options.additionalStateData?.[PropertyType.Url];
        if (url !== undefined) {
            url.defaultDesc = this.#hasSnapshots
                ? 'The file of the last snapshot'
                : 'Stays empty: the camera cannot take snapshots';
        }
        return options;
    }

    /** The limits of a number state: those the camera reports, else those of the state definition. */
    #limitsOf(state: string, deviceMin: unknown, deviceMax: unknown): Limits {
        const common = this.customStateDefinitions[state]?.common;
        const states = common?.states;
        if (states !== undefined && typeof states === 'object' && !Array.isArray(states)) {
            return { values: Object.keys(states).map(Number) };
        }
        return {
            min: numberOrUndefined(deviceMin) ?? common?.min,
            max: numberOrUndefined(deviceMax) ?? common?.max,
        };
    }

    #enableStreamSettingStates(): void {
        const settings = this.appEndpoint.maybeStateOf(CameraAvStreamManagementClient);
        if (settings === undefined) {
            return;
        }
        const endpointId = this.appEndpoint.number;
        const clusterId = CameraAvStreamManagement.Cluster.id;
        for (const { state, attribute, kind, readOnly, range, modulo } of STREAM_SETTINGS) {
            const [deviceMin, deviceMax] = range?.map(name => settings[name]) ?? [];
            const limits = this.#limitsOf(state, deviceMin, deviceMax);
            this.enableCustomStateForAttribute(state, {
                endpointId,
                clusterId,
                attributeName: attribute,
                common: range === undefined ? undefined : { min: limits.min, max: limits.max },
                changeHandler: readOnly
                    ? undefined
                    : this.#writeHandler(
                          state,
                          () => this.appEndpoint.maybeStateOf(CameraAvStreamManagementClient)?.[attribute],
                          async (value, current) => {
                              const converted =
                                  kind === 'boolean' ? booleanOf(value) : integerOf(value, limits, modulo);
                              if (converted === undefined) {
                                  this.#warnInvalid(state, value);
                                  return false;
                              }
                              await this.appEndpoint.setStateOf(CameraAvStreamManagementClient, {
                                  [attribute]: converted,
                              });
                              return converted !== current;
                          },
                      ),
            });
        }
    }

    #enablePtzStates(): void {
        const ptz = this.appEndpoint.maybeStateOf(CameraAvSettingsUserLevelManagementClient);
        const features = this.appEndpoint.behaviors.typeFor(CameraAvSettingsUserLevelManagementClient)?.features;
        if (ptz === undefined || features === undefined) {
            return;
        }
        const endpointId = this.appEndpoint.number;
        const clusterId = CameraAvSettingsUserLevelManagement.Cluster.id;

        const axes = PTZ_AXES.filter(({ feature }) => features[feature]);
        for (const { state, field, min, max } of axes) {
            const limits = {
                min: min === undefined ? PTZ_ZOOM_MIN : numberOrUndefined(ptz[min]),
                max: numberOrUndefined(ptz[max]),
            };
            this.enableCustomStateForAttribute(state, {
                endpointId,
                clusterId,
                attributeName: 'mptzPosition',
                convertValue: (position?: CameraAvSettingsUserLevelManagement.Mptz) => position?.[field],
                common: limits,
                changeHandler: this.#writeHandler(
                    state,
                    () => this.appEndpoint.maybeStateOf(CameraAvSettingsUserLevelManagementClient)?.mptzPosition,
                    async (value, current) => {
                        const converted = integerOf(value, limits);
                        if (converted === undefined) {
                            this.#warnInvalid(state, value);
                            return false;
                        }
                        // Another write to the axis in the same move can have replaced this value
                        const sent = await this.#movePtz(field, converted);
                        return sent?.[field] !== undefined && sent[field] !== current?.[field];
                    },
                ),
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

        if (features.mechanicalPresets) {
            this.#presetIds = (ptz.mptzPresets ?? []).map(({ presetId }) => presetId);
            this.enableCustomStateForAttribute('ptzPreset', {
                // Unknown presets keep the stored list until the first report, rather than emptying it
                common: ptz.mptzPresets === undefined ? undefined : { states: presetStates(ptz.mptzPresets) },
                changeHandler: async value => {
                    await this.moveToPreset(value);
                },
            });
            this.registerStateChangeHandlerForAttribute({
                endpointId,
                clusterId,
                attributeName: 'mptzPresets',
                matterValueChanged: (presets?: CameraAvSettingsUserLevelManagement.MptzPreset[]) =>
                    this.#updatePresetStates(presets),
            });
        }
    }

    /**
     * The change handler of a state the camera reports back. `attempt` gets the camera's value before the write and
     * resolves true only when the camera accepted a change, which its report then shows. Otherwise the camera's value
     * is shown again, so that the state does not keep an unacknowledged value.
     */
    #writeHandler<V>(
        state: string,
        currentValue: () => V | undefined,
        attempt: (value: unknown, current: V | undefined) => Promise<boolean>,
    ): (value: unknown) => Promise<void> {
        return async value => {
            let reported = false;
            try {
                reported = await attempt(value, currentValue());
            } catch (error) {
                this.#warnRefused(`set ${state} to ${JSON.stringify(value)}`, error);
            }
            const current = currentValue();
            if (reported || this.#destroyed || current === undefined) {
                return;
            }
            await this.updateCustomIoBrokerState(state, current);
        };
    }

    /**
     * Collects the axes written within {@link PTZ_COLLECT_MS} into one move. Resolves with the position the camera
     * accepted, or undefined when it refused or nothing was sent.
     */
    #movePtz(field: PtzField, value: number): Promise<CameraAvSettingsUserLevelManagement.Mptz | undefined> {
        if (this.#destroyed) {
            return Promise.resolve(undefined);
        }
        this.#pendingPtz[field] = value;
        if (this.#ptzMove !== undefined) {
            return this.#ptzMove.done;
        }
        const { promise: done, resolver: resolve } = createPromise<
            CameraAvSettingsUserLevelManagement.Mptz | undefined
        >();
        const timer = this.#adapter.setTimeout(() => {
            this.#ptzMove = undefined;
            const position = this.#pendingPtz;
            this.#pendingPtz = {};
            // Never rejects: a refused move is logged
            void this.#sendPtzPosition(position).then(accepted => resolve(accepted ? position : undefined));
        }, PTZ_COLLECT_MS);
        if (!timer) {
            // The adapter is unloading, so the node is closing
            this.#pendingPtz = {};
            return Promise.resolve(undefined);
        }
        this.#ptzMove = { timer, done, resolve };
        return done;
    }

    #warnInvalid(state: string, value: unknown): void {
        this.#adapter.log.warn(`${this.name}: ${JSON.stringify(value)} is no valid value for ${state}`);
    }

    async #sendPtzPosition(position: CameraAvSettingsUserLevelManagement.Mptz): Promise<boolean> {
        try {
            await this.appEndpoint.commandsOf(CameraAvSettingsUserLevelManagementClient).mptzSetPosition(position);
            return true;
        } catch (error) {
            this.#warnRefused(`move to ${JSON.stringify(position)}`, error);
            return false;
        }
    }

    /**
     * Moves the camera to the preset with the id `value`. Never rejects: false if the camera has no such preset or
     * refused the move, which is logged.
     */
    async moveToPreset(value: unknown): Promise<boolean> {
        const presetId = integerOf(value, { values: this.#presetIds });
        if (presetId === undefined) {
            this.#adapter.log.warn(`${this.name}: the camera has no preset ${JSON.stringify(value)}`);
            return false;
        }
        try {
            await this.appEndpoint.commandsOf(CameraAvSettingsUserLevelManagementClient).mptzMoveToPreset({ presetId });
            return true;
        } catch (error) {
            this.#warnRefused(`move to preset ${presetId}`, error);
            return false;
        }
    }

    #warnRefused(what: string, error: unknown): void {
        const reason =
            StatusResponseError.of(error)?.code === Status.Busy
                ? 'it is still moving, try again once ptzMoving is false'
                : errorText(error);
        this.#adapter.log.warn(`${this.name}: the camera refused to ${what}: ${reason}`);
    }

    async #updatePresetStates(presets?: CameraAvSettingsUserLevelManagement.MptzPreset[]): Promise<void> {
        this.#presetIds = (presets ?? []).map(({ presetId }) => presetId);
        if (this.#ioBrokerDevice.hasCustomState('ptzPreset')) {
            await this.#ioBrokerDevice.updateCustomModes('ptzPreset', presetStates(presets));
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
            handler: event => this.#zoneChanged(zoneOf(event.data), true),
        });
        this.registerHandlerForEvent({
            endpointId,
            clusterId,
            eventName: 'zoneStopped',
            handler: event => this.#zoneChanged(zoneOf(event.data), false),
        });
        // A camera reboot or a lost event buffer while offline would leave a zone triggered
        this.#observers.on(this.node.lifecycle.connectionStateChanged, state => {
            if (state === NodeConnectionState.Disconnected || state === NodeConnectionState.WaitingForDeviceDiscovery) {
                this.#clearZones().catch(error =>
                    this.#adapter.log.warn(`${this.name}: cannot reset the motion states: ${errorText(error)}`),
                );
            }
        });
        this.registerHandlerForEvent({
            endpointId: EndpointNumber(0),
            clusterId: BasicInformation.id,
            eventName: 'startUp',
            handler: () => this.#clearZones(),
        });
    }

    async #zoneChanged(zoneId: number | undefined, triggered: boolean): Promise<void> {
        if (zoneId === undefined) {
            return;
        }
        if (triggered) {
            this.#triggeredZones.add(zoneId);
        } else {
            this.#triggeredZones.delete(zoneId);
        }
        await this.#updateCustomValue(cameraZoneStateName(zoneId), triggered);
        await this.#updateZoneMotion();
    }

    async #clearZones(): Promise<void> {
        this.#triggeredZones.clear();
        await this.#writeZoneStates();
    }

    /** Writes what `#triggeredZones` holds when each write starts, so a trigger arriving meanwhile is not undone. */
    async #writeZoneStates(): Promise<void> {
        for (const { zoneId } of this.#zones) {
            await this.#updateCustomValue(cameraZoneStateName(zoneId), this.#triggeredZones.has(zoneId));
        }
        await this.#updateZoneMotion();
    }

    async #updateZoneMotion(): Promise<void> {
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

    get #hasSnapshots(): boolean {
        return !!this.appEndpoint.behaviors.typeFor(CameraAvStreamManagementClient)?.features.snapshot;
    }

    /** The type detector needs the URL to detect a camera, so it exists even where no snapshot can fill it. */
    #enableSnapshotStates(): void {
        this.enableDeviceTypeStateForAttribute(PropertyType.Url);
        if (this.#hasSnapshots) {
            this.enableCustomStateForAttribute('snapshot', { changeHandler: () => this.takeSnapshot() });
        }
    }

    /**
     * Takes a snapshot, stores it as `cameras/<node>-<endpoint>.jpg` or `.heic`, as the camera encodes it, in the files
     * of the adapter instance and sets the URL state to it. The file of the other format is deleted, so only the last
     * snapshot remains. The URL carries the time of the snapshot, so that an image widget loads the new picture.
     *
     * Snapshots of one camera run one after another: two overlapping snapshots in different formats would each delete
     * the file of the other. Never rejects; a failure is logged.
     */
    takeSnapshot(): Promise<void> {
        const snapshot = this.#snapshotQueue.then(() => this.#takeSnapshot());
        this.#snapshotQueue = snapshot;
        return snapshot;
    }

    async #takeSnapshot(): Promise<void> {
        try {
            const nodeId = this.node.state.commissioning.peerAddress?.nodeId;
            const controller = this.#adapter.controllerNode;
            if (nodeId === undefined || controller === undefined) {
                throw new Error('the controller is not running');
            }
            const snapshot = await controller.captureCameraSnapshot(nodeId, this.appEndpoint.number);
            // A rebuilt or removed node must not get a picture after its mapping is gone
            if (this.#destroyed) {
                return;
            }
            const isHeic = snapshot.imageCodec === CameraAvStreamManagement.ImageCodec.Heic;
            const baseName = `cameras/${nodeId}-${this.appEndpoint.number}`;
            const fileName = `${baseName}.${isHeic ? 'heic' : 'jpg'}`;
            await ensureFileStorage(this.#adapter);
            await this.#adapter.writeFileAsync(this.#adapter.namespace, fileName, Buffer.from(snapshot.data));
            await this.#ioBrokerDevice.updateUrl(`/${this.#adapter.namespace}/${fileName}?ts=${Date.now()}`);
            await this.#deleteFile(`${baseName}.${isHeic ? 'jpg' : 'heic'}`);
        } catch (error) {
            this.#adapter.log.warn(`Cannot take a snapshot of ${this.name}: ${errorText(error)}`);
        }
    }

    /** Whether the camera takes JPEG snapshots, which browsers show, unlike HEIC. */
    get hasJpegSnapshots(): boolean {
        if (!this.cameraSupport?.snapshot) {
            return false;
        }
        const capabilities = this.appEndpoint.maybeStateOf(CameraAvStreamManagementClient)?.snapshotCapabilities ?? [];
        return capabilities.some(({ imageCodec }) => imageCodec === CameraAvStreamManagement.ImageCodec.Jpeg);
    }

    /**
     * A JPEG snapshot for the views of the device manager as a `data:` URL, at most {@link PICTURE_WIDTH} wide. Unlike
     * {@link takeSnapshot} it stores no file. Calls while one is taken, or within {@link PICTURE_REUSE_MS} after it,
     * get that picture. Rejects when the camera cannot take it.
     */
    takePicture(): Promise<string> {
        const shared = this.#picture;
        if (
            shared !== undefined &&
            (shared.takenAt === undefined || performance.now() - shared.takenAt < PICTURE_REUSE_MS)
        ) {
            return shared.data;
        }
        const picture: { data: Promise<string>; takenAt?: number } = { data: this.#capturePicture() };
        this.#picture = picture;
        picture.data.then(
            () => (picture.takenAt = performance.now()),
            () => {
                if (this.#picture === picture) {
                    this.#picture = undefined;
                }
            },
        );
        return picture.data;
    }

    async #capturePicture(): Promise<string> {
        const nodeId = this.node.state.commissioning.peerAddress?.nodeId;
        const controller = this.#adapter.controllerNode;
        if (nodeId === undefined || controller === undefined) {
            throw new Error('the controller is not running');
        }
        const snapshot = await controller.captureCameraSnapshot(nodeId, this.appEndpoint.number, {
            codec: CameraAvStreamManagement.ImageCodec.Jpeg,
            resolution: { width: PICTURE_WIDTH },
        });
        return `data:image/jpeg;base64,${Buffer.from(snapshot.data).toString('base64')}`;
    }

    /** The axes the camera moves mechanically, for the arrow and zoom buttons of the device manager. */
    get ptzAxes(): PtzField[] {
        const features = this.appEndpoint.behaviors.typeFor(CameraAvSettingsUserLevelManagementClient)?.features;
        if (features === undefined || !this.appEndpoint.maybeStateOf(CameraAvSettingsUserLevelManagementClient)) {
            return [];
        }
        return PTZ_AXES.filter(({ feature }) => features[feature]).map(({ field }) => field);
    }

    /**
     * Moves the camera one step on an axis: a {@link PTZ_STEPS}th of its range, at least 1. The device manager sends a
     * step every 400 ms while its button is held without waiting for the previous one. A step is dropped while the
     * previous one still runs, and when the camera answers Busy, so the camera does not move on after the button is
     * let go. Never rejects: false if the camera cannot move on that axis or refused the step, which is logged.
     */
    async movePtzStep(field: PtzField, direction: 1 | -1): Promise<boolean> {
        const axis = PTZ_AXES.find(axis => axis.field === field);
        const ptz = this.appEndpoint.maybeStateOf(CameraAvSettingsUserLevelManagementClient);
        if (axis === undefined || ptz === undefined || this.#destroyed) {
            return false;
        }
        if (this.#ptzStepRunning) {
            this.#adapter.log.debug(`${this.name}: the previous step still runs, the step ${field} is dropped`);
            return true;
        }
        const min = axis.min === undefined ? PTZ_ZOOM_MIN : numberOrUndefined(ptz[axis.min]);
        const max = numberOrUndefined(ptz[axis.max]);
        const step =
            min !== undefined && max !== undefined && max > min ? Math.max(1, Math.round((max - min) / PTZ_STEPS)) : 1;
        const delta = direction * step;
        this.#ptzStepRunning = true;
        try {
            await this.appEndpoint
                .commandsOf(CameraAvSettingsUserLevelManagementClient)
                .mptzRelativeMove({ [PTZ_DELTA_FIELDS[field]]: delta });
            return true;
        } catch (error) {
            if (StatusResponseError.of(error)?.code === Status.Busy) {
                this.#adapter.log.debug(`${this.name}: the camera is busy, the step ${field} ${delta} is dropped`);
                return true;
            }
            this.#warnRefused(`move ${field} by ${delta}`, error);
            return false;
        } finally {
            this.#ptzStepRunning = false;
        }
    }

    /**
     * The presets of the camera with the labels of the preset state: undefined without the MechanicalPresets feature,
     * empty while the camera reports none.
     */
    get ptzPresets(): { value: string; label: string }[] | undefined {
        const features = this.appEndpoint.behaviors.typeFor(CameraAvSettingsUserLevelManagementClient)?.features;
        if (!features?.mechanicalPresets) {
            return undefined;
        }
        const presets = this.appEndpoint.maybeStateOf(CameraAvSettingsUserLevelManagementClient)?.mptzPresets;
        return Object.entries(presetStates(presets)).map(([value, label]) => ({ value, label }));
    }

    /** The state that is true while the camera sees motion, if the camera reports motion. */
    get motionStateId(): string | undefined {
        return this.#ioBrokerDevice.getCustomStateId('motion');
    }

    async #deleteFile(fileName: string): Promise<void> {
        try {
            if (await this.#adapter.fileExistsAsync(this.#adapter.namespace, fileName)) {
                await this.#adapter.delFileAsync(this.#adapter.namespace, fileName);
            }
        } catch (error) {
            this.#adapter.log.debug(`Cannot delete the old snapshot ${fileName} of ${this.name}: ${errorText(error)}`);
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
        await this.#writeZoneStates();
    }

    override async destroy(options?: { keepConnectionState?: boolean }): Promise<void> {
        this.#destroyed = true;
        this.#observers.close();
        const move = this.#ptzMove;
        if (move !== undefined) {
            this.#adapter.clearTimeout(move.timer);
            this.#ptzMove = undefined;
            move.resolve(undefined);
        }
        await super.destroy(options);
    }

    get ioBrokerDevice(): Camera {
        return this.#ioBrokerDevice;
    }
}

/**
 * The labels of the preset state. Preset names need not be unique (spec 11.3.5.4.2), but a written label selects the
 * first preset that has it, so every label must be unique: a repeated name, or one an earlier label already took,
 * gets the preset id.
 */
function presetStates(presets?: readonly CameraAvSettingsUserLevelManagement.MptzPreset[]): Record<string, string> {
    const named = (presets ?? []).map(({ presetId, name }) => ({ presetId, name: name || `Preset ${presetId}` }));
    const repeated = (name: string): boolean => named.filter(preset => preset.name === name).length > 1;
    const used = new Set<string>();
    const states: Record<string, string> = {};
    for (const { presetId, name } of named) {
        let label = repeated(name) ? `${name} (${presetId})` : name;
        while (used.has(label)) {
            label = `${label} (${presetId})`;
        }
        used.add(label);
        states[presetId.toString()] = label;
    }
    return states;
}
