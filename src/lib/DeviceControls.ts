import type { ControlRole, ControlState, ErrorResponse } from '@iobroker/dm-utils';
import type { DeviceControl } from '@iobroker/dm-utils/build/types/base';
import { ErrorCodes } from '@iobroker/dm-utils/build/types/errorCodes';
import {
    PAN_LEFT_ICON,
    PAN_RIGHT_ICON,
    TILT_DOWN_ICON,
    TILT_UP_ICON,
    VOLUME_ICON,
    VOLUME_OFF_ICON,
    ZOOM_IN_ICON,
    ZOOM_OUT_ICON,
} from './icons';

export type MatterDeviceControl = DeviceControl<'adapter', string>;

type PtzField = 'pan' | 'tilt' | 'zoom';

/** What the camera controls use of a camera; `CameraToIoBroker` provides it. */
export interface CameraControlSource {
    readonly name: string;
    readonly hasJpegSnapshots: boolean;
    takePicture(): Promise<string>;
    readonly ptzAxes: readonly PtzField[];
    /** False if the camera refused the step. */
    movePtzStep(field: PtzField, direction: 1 | -1): Promise<boolean>;
    readonly ptzPresets: readonly { value: string; label: string }[] | undefined;
    /** False if the camera has no such preset or refused the move. */
    moveToPreset(value: unknown): Promise<boolean>;
    readonly motionStateId: string | undefined;
}

/** What the speaker controls use of a speaker; `SpeakerToIoBroker` provides it. */
export interface SpeakerControlSource {
    readonly playerStateIds: { volume?: string; volumeActual?: string; mute?: string };
}

/** What the controls use of the adapter. */
export interface DeviceControlsHost {
    readonly namespace: string;
    readonly log: { debug(message: string): void };
    getText(word: string): ioBroker.Translated;
    setForeignStateAsync(id: string, state: ioBroker.StateValue, ack: boolean): Promise<unknown>;
}

/** Milliseconds between two pictures on the card of a camera that does not save power. */
export const CARD_PICTURE_INTERVAL_MS = 120_000;

/** The arrow and zoom buttons of a camera that moves mechanically, by the axis they move. */
const PTZ_BUTTONS: readonly {
    id: string;
    field: PtzField;
    direction: 1 | -1;
    role: ControlRole;
    icon: string;
    description: string;
}[] = [
    {
        id: 'ptzLeft',
        field: 'pan',
        direction: -1,
        role: 'button.camera.left',
        icon: PAN_LEFT_ICON,
        description: 'Pan left',
    },
    {
        id: 'ptzRight',
        field: 'pan',
        direction: 1,
        role: 'button.camera.right',
        icon: PAN_RIGHT_ICON,
        description: 'Pan right',
    },
    { id: 'ptzUp', field: 'tilt', direction: 1, role: 'button.camera.up', icon: TILT_UP_ICON, description: 'Tilt up' },
    {
        id: 'ptzDown',
        field: 'tilt',
        direction: -1,
        role: 'button.camera.down',
        icon: TILT_DOWN_ICON,
        description: 'Tilt down',
    },
    {
        id: 'ptzZoomIn',
        field: 'zoom',
        direction: 1,
        role: 'button.camera.zoomin',
        icon: ZOOM_IN_ICON,
        description: 'Zoom in',
    },
    {
        id: 'ptzZoomOut',
        field: 'zoom',
        direction: -1,
        role: 'button.camera.zoomout',
        icon: ZOOM_OUT_ICON,
        description: 'Zoom out',
    },
];

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * The controls of the device manager card of an endpoint. dm-gui-components 10.2+ shows those with a camera role as
 * the camera of the card (picture, pan-tilt-zoom, presets and motion) and those with a media role as a player; older
 * versions show them as ordinary controls. All but the motion need the connection: a GUI that knows
 * `needsConnection` disables them while the node is offline.
 */
export class DeviceControls {
    readonly #host: DeviceControlsHost;

    constructor(host: DeviceControlsHost) {
        this.#host = host;
    }

    /**
     * The controls of a camera. The card asks for a new picture every {@link CARD_PICTURE_INTERVAL_MS}; with
     * `savesPower` (a sleeping or battery powered camera) only on a click.
     *
     * dm-utils keeps the controls of a card until it reloads, while a new configuration of the node maps the camera
     * again. So the picture, the steps and the preset moves go to `current()`, the camera as it is mapped at the
     * request. Which controls the card has, the preset options and the motion state come from the camera at this call.
     */
    camera(current: () => CameraControlSource | undefined, savesPower: boolean): MatterDeviceControl[] {
        const controls = new Array<MatterDeviceControl>();
        const camera = current();
        if (camera === undefined) {
            return controls;
        }
        if (camera.hasJpegSnapshots) {
            controls.push({
                id: 'picture',
                type: 'info',
                role: 'link.camera',
                needsConnection: true,
                refreshInterval: savesPower ? 0 : CARD_PICTURE_INTERVAL_MS,
                getStateHandler: () => this.#picture(current()),
            });
        }

        const axes = camera.ptzAxes;
        for (const { id, field, direction, role, icon, description } of PTZ_BUTTONS) {
            if (axes.includes(field)) {
                controls.push({
                    id,
                    type: 'button',
                    role,
                    icon,
                    description: this.#host.getText(description),
                    needsConnection: true,
                    handler: async (_deviceId, _controlId, value) => {
                        // `false`: the button was let go. Each step ends by itself, so there is nothing to stop.
                        if (value === false) {
                            return this.#sent(value);
                        }
                        const now = current();
                        if (now === undefined || !(await now.movePtzStep(field, direction))) {
                            return this.#refused(`${camera.name}: the camera did not move ${field}`);
                        }
                        return this.#sent(value);
                    },
                });
            }
        }

        const presets = camera.ptzPresets;
        if (presets?.length) {
            controls.push({
                id: 'ptzPreset',
                type: 'select',
                role: 'level.camera.ptz',
                label: this.#host.getText('Preset'),
                options: [...presets],
                noTranslation: true,
                needsConnection: true,
                handler: async (_deviceId, _controlId, value) => {
                    const now = current();
                    if (now === undefined || !(await now.moveToPreset(value))) {
                        return this.#refused(`${camera.name}: the camera did not move to preset ${String(value)}`);
                    }
                    return this.#sent(value);
                },
            });
        }

        const motionStateId = camera.motionStateId;
        if (motionStateId) {
            // dm-utils reads the state itself, as the control has a `stateId` and no `getStateHandler`
            controls.push({
                id: 'motion',
                type: 'info',
                role: 'sensor.motion',
                stateId: motionStateId,
                textTrue: this.#host.getText('Motion detected'),
                textFalse: this.#host.getText('No motion'),
            });
        }
        return controls;
    }

    /** The controls of a speaker: the slider shows the reported volume if the speaker has that state. */
    speaker(speaker: SpeakerControlSource): MatterDeviceControl[] {
        const { volume, volumeActual, mute } = speaker.playerStateIds;
        const controls = new Array<MatterDeviceControl>();
        if (volume) {
            controls.push({
                id: 'volume',
                type: 'slider',
                role: 'level.volume',
                stateId: volumeActual ?? volume,
                min: 0,
                max: 100,
                unit: '%',
                icon: VOLUME_ICON,
                label: this.#host.getText('Volume'),
                needsConnection: true,
                handler: (_deviceId, _controlId, value) => this.#write(volume, value),
            });
        }
        if (mute) {
            controls.push({
                id: 'mute',
                type: 'icon',
                role: 'media.mute',
                stateId: mute,
                icon: VOLUME_ICON,
                iconOn: VOLUME_OFF_ICON,
                description: this.#host.getText('Mute'),
                needsConnection: true,
                handler: (_deviceId, _controlId, value) => this.#write(mute, !!value),
            });
        }
        return controls;
    }

    /** A failed picture is an empty one: the GUI shows it as failed and asks again, an error would be a toast each time. */
    async #picture(camera: CameraControlSource | undefined): Promise<ioBroker.State> {
        let picture = '';
        if (camera !== undefined) {
            try {
                picture = await camera.takePicture();
            } catch (error) {
                this.#host.log.debug(`Cannot take a picture of ${camera.name}: ${errorText(error)}`);
            }
        }
        const ts = Date.now();
        return { val: picture, ack: true, ts, lc: ts, from: `system.adapter.${this.#host.namespace}` };
    }

    /**
     * Writes a control to its state as a user would: without ack, so the device sends it to the node and confirms it
     * with ack once the node reports it.
     */
    async #write(stateId: string, value: ControlState): Promise<ErrorResponse | ioBroker.State> {
        try {
            await this.#host.setForeignStateAsync(stateId, value, false);
        } catch (error) {
            return this.#refused(`Cannot write ${stateId}: ${errorText(error)}`);
        }
        return this.#sent(value);
    }

    #refused(message: string): ErrorResponse {
        return { error: { code: ErrorCodes.E_DEVICE_CONTROL_UNKNOWN, message } };
    }

    /** What the GUI shows after a control was sent: the sent value, until the state reports the node's one. */
    #sent(value: ControlState): ioBroker.State {
        const ts = Date.now();
        return { val: value, ack: false, ts, lc: ts, from: `system.adapter.${this.#host.namespace}` };
    }
}
