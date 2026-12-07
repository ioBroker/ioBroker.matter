import ChannelDetector from '@iobroker/type-detector';
import { createPromise, NodeConnectionState, ObserverGroup, type ClientNode, type Endpoint } from '@matter/main';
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
 * enumeration lacks.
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
    return Math.min(max ?? integer, Math.max(min ?? integer, integer));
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
 * Zone motion starts false, as zones report only changes, and is reset when the node is offline (Disconnected or
 * WaitingForDeviceDiscovery). While it reconnects, matter.js keeps the subscription's event position and replays the
 * events it missed, so the zones keep their state. A zone that stays triggered across an offline time reads false until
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
    #pendingPtz: CameraAvSettingsUserLevelManagement.Mptz = {};
    #ptzMove?: { timer: ioBroker.Timeout | null | undefined; done: Promise<void>; resolve: () => void };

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
        return super.enableDeviceTypeStates();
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
                    : async value => {
                          const converted = kind === 'boolean' ? booleanOf(value) : integerOf(value, limits, modulo);
                          const current = this.appEndpoint.maybeStateOf(CameraAvStreamManagementClient)?.[attribute];
                          if (converted === undefined) {
                              this.#warnInvalid(state, value);
                          } else {
                              await this.appEndpoint.setStateOf(CameraAvStreamManagementClient, {
                                  [attribute]: converted,
                              });
                              if (converted !== current) {
                                  return;
                              }
                          }
                          // The camera reports no change, so the state would keep the written value unacknowledged
                          await this.updateCustomIoBrokerState(
                              state,
                              this.appEndpoint.maybeStateOf(CameraAvStreamManagementClient)?.[attribute],
                          );
                      },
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
                changeHandler: async value => {
                    const converted = integerOf(value, limits);
                    const current = this.appEndpoint.maybeStateOf(
                        CameraAvSettingsUserLevelManagementClient,
                    )?.mptzPosition;
                    if (converted === undefined) {
                        this.#warnInvalid(state, value);
                    } else {
                        await this.#movePtz(field, converted);
                        if (converted !== current?.[field]) {
                            return;
                        }
                    }
                    // The camera reports no change, so the state would keep the written value unacknowledged
                    await this.updateCustomIoBrokerState(
                        state,
                        this.appEndpoint.maybeStateOf(CameraAvSettingsUserLevelManagementClient)?.mptzPosition,
                    );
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

        if (features.mechanicalPresets) {
            this.#presetIds = (ptz.mptzPresets ?? []).map(({ presetId }) => presetId);
            this.enableCustomStateForAttribute('ptzPreset', {
                common: { states: presetStates(ptz.mptzPresets) },
                changeHandler: value => this.#moveToPreset(value),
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

    /** Collects the axes written within {@link PTZ_COLLECT_MS} and resolves once the camera answered the move. */
    #movePtz(field: PtzField, value: number): Promise<void> {
        if (this.#destroyed) {
            return Promise.resolve();
        }
        this.#pendingPtz[field] = value;
        if (this.#ptzMove !== undefined) {
            return this.#ptzMove.done;
        }
        const { promise: done, resolver: resolve } = createPromise<void>();
        const send = (): void => {
            this.#ptzMove = undefined;
            const position = this.#pendingPtz;
            this.#pendingPtz = {};
            // Never rejects: a refused move is logged
            void this.#sendPtzPosition(position).finally(resolve);
        };
        const timer = this.#adapter.setTimeout(send, PTZ_COLLECT_MS);
        this.#ptzMove = { timer, done, resolve };
        // No timer while the adapter stops
        if (!timer) {
            send();
        }
        return done;
    }

    #warnInvalid(state: string, value: unknown): void {
        this.#adapter.log.warn(`${this.name}: ${JSON.stringify(value)} is no valid value for ${state}`);
    }

    async #sendPtzPosition(position: CameraAvSettingsUserLevelManagement.Mptz): Promise<void> {
        try {
            await this.appEndpoint.commandsOf(CameraAvSettingsUserLevelManagementClient).mptzSetPosition(position);
        } catch (error) {
            this.#warnPtzFailure(`move to ${JSON.stringify(position)}`, error);
        }
    }

    async #moveToPreset(value: unknown): Promise<void> {
        const presetId = integerOf(value, { values: this.#presetIds });
        if (presetId === undefined) {
            this.#adapter.log.warn(`${this.name}: the camera has no preset ${JSON.stringify(value)}`);
            return;
        }
        try {
            await this.appEndpoint.commandsOf(CameraAvSettingsUserLevelManagementClient).mptzMoveToPreset({ presetId });
        } catch (error) {
            this.#warnPtzFailure(`move to preset ${presetId}`, error);
        }
    }

    #warnPtzFailure(what: string, error: unknown): void {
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
        for (const { zoneId } of this.#zones) {
            await this.#updateCustomValue(cameraZoneStateName(zoneId), false);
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
     */
    async takeSnapshot(): Promise<void> {
        const nodeId = this.node.state.commissioning.peerAddress?.nodeId;
        const controller = this.#adapter.controllerNode;
        try {
            if (nodeId === undefined || controller === undefined) {
                throw new Error('the controller is not running');
            }
            const snapshot = await controller.captureCameraSnapshot(nodeId, this.appEndpoint.number);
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
        if (!this.#hasSnapshots) {
            await this.#adapter.extendObjectAsync(`${this.baseId}.URL`, {
                common: { desc: 'Stays empty: the camera cannot take snapshots' },
            });
        }
        // Zones report only changes, so they start without motion
        for (const { zoneId } of this.#zones) {
            await this.#updateCustomValue(cameraZoneStateName(zoneId), this.#triggeredZones.has(zoneId));
        }
        await this.#updateZoneMotion();
    }

    override async destroy(options?: { keepConnectionState?: boolean }): Promise<void> {
        this.#destroyed = true;
        this.#observers.close();
        const move = this.#ptzMove;
        if (move !== undefined) {
            this.#adapter.clearTimeout(move.timer);
            this.#ptzMove = undefined;
            move.resolve();
        }
        await super.destroy(options);
    }

    get ioBrokerDevice(): Camera {
        return this.#ioBrokerDevice;
    }
}

function presetStates(presets?: readonly CameraAvSettingsUserLevelManagement.MptzPreset[]): Record<string, string> {
    return Object.fromEntries(
        (presets ?? []).map(({ presetId, name }) => [presetId.toString(), name || `Preset ${presetId}`]),
    );
}
