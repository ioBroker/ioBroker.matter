import { ValueType } from '../../../lib/devices/DeviceStateObject';
import { StateAccessType } from '../../../lib/devices/GenericDevice';
import type { CustomStateDefinition, CustomStatesRecord } from './types';

const OFF_ON_AUTO = { 0: 'Off', 1: 'On', 2: 'Auto' };

/**
 * Custom states of a Matter camera (Matter 1.5): the settings of the AV Stream Management and the AV Settings User
 * Level Management clusters, motion from the Zone Management cluster and the snapshot button. Each state is only
 * created when the camera has the attribute, event or feature behind it.
 *
 * The roles are the ones of the device type `camera` of `@iobroker/type-detector`, so that the camera is detected as one
 * device. Generic roles such as `switch`, `level` or `button` would make it a light, a slider or a button as well.
 */
export const CameraCustomStates = {
    privacyLivestream: {
        name: 'privacyLivestream',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: {
            role: 'switch.camera.privacy',
            desc: 'Soft privacy mode for the live view: no live view and no snapshots while true',
        },
    },
    privacyRecording: {
        name: 'privacyRecording',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: {
            role: 'switch.camera.privacy.recording',
            desc: 'Soft privacy mode for recording and analysis: no video or audio for them while true',
        },
    },
    privacyHard: {
        name: 'privacyHard',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.Read,
        common: {
            role: 'indicator.camera.privacy',
            desc: 'The physical privacy switch or shutter of the camera is on: all streams and snapshots are paused',
        },
    },
    nightVision: {
        name: 'nightVision',
        valueType: ValueType.Enum,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.camera.nightvision', states: OFF_ON_AUTO },
    },
    nightVisionIllumination: {
        name: 'nightVisionIllumination',
        valueType: ValueType.Enum,
        accessType: StateAccessType.ReadWrite,
        common: {
            role: 'level.camera.nightvision.illumination',
            states: OFF_ON_AUTO,
            desc: 'Infrared illumination for night vision',
        },
    },
    hdr: {
        name: 'hdr',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.camera.hdr' },
    },
    imageRotation: {
        name: 'imageRotation',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.camera.rotation', unit: '°', min: 0, max: 359 },
    },
    imageFlipHorizontal: {
        name: 'imageFlipHorizontal',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.camera.flip.horizontal' },
    },
    imageFlipVertical: {
        name: 'imageFlipVertical',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.camera.flip.vertical' },
    },
    speakerMuted: {
        name: 'speakerMuted',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.camera.speaker.mute' },
    },
    speakerVolume: {
        name: 'speakerVolume',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.camera.speaker.volume' },
    },
    microphoneMuted: {
        name: 'microphoneMuted',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.camera.microphone.mute' },
    },
    microphoneVolume: {
        name: 'microphoneVolume',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.camera.microphone.volume' },
    },
    microphoneAgc: {
        name: 'microphoneAgc',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.camera.microphone.agc', desc: 'Automatic gain control of the microphone' },
    },
    statusLight: {
        name: 'statusLight',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.camera.led' },
    },
    statusLightBrightness: {
        name: 'statusLightBrightness',
        valueType: ValueType.Enum,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.camera.led.brightness', states: { 0: 'Auto', 1: 'Low', 2: 'Medium', 3: 'High' } },
    },
    localVideoRecording: {
        name: 'localVideoRecording',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.camera.recording.video', desc: 'Recording of video to the storage of the camera' },
    },
    localSnapshotRecording: {
        name: 'localSnapshotRecording',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: {
            role: 'switch.camera.recording.snapshot',
            desc: 'Recording of snapshots to the storage of the camera',
        },
    },
    frameRate: {
        name: 'frameRate',
        valueType: ValueType.Number,
        accessType: StateAccessType.Read,
        common: { role: 'value.camera.framerate', unit: 'fps' },
    },
    ptzPan: {
        name: 'ptzPan',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.camera.pan', unit: '°' },
    },
    ptzTilt: {
        name: 'ptzTilt',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.camera.tilt', unit: '°' },
    },
    ptzZoom: {
        name: 'ptzZoom',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.camera.zoom', min: 1 },
    },
    ptzPreset: {
        name: 'ptzPreset',
        valueType: ValueType.Enum,
        accessType: StateAccessType.Write,
        common: { role: 'level.camera.preset', desc: 'Moves the camera to a saved position' },
    },
    ptzMoving: {
        name: 'ptzMoving',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.Read,
        common: { role: 'indicator.working' },
    },
    motion: {
        name: 'motion',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.Read,
        common: { role: 'sensor.motion', desc: 'Motion in any zone of the camera' },
    },
    doorbell: {
        name: 'doorbell',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.Read,
        common: { role: 'button.press.doorbell', desc: 'true on each press of the doorbell button' },
    },
    snapshot: {
        name: 'snapshot',
        valueType: ValueType.Button,
        accessType: StateAccessType.Write,
        common: {
            role: 'button.camera.snapshot',
            desc: 'Takes a snapshot and stores it as the file the URL state names',
        },
    },
} as const satisfies Record<string, CustomStateDefinition>;

/** The custom state of a zone, for `zone<id>`. */
export function cameraZoneStateName(zoneId: number): string {
    return `zone${zoneId}`;
}

/**
 * The custom states of a camera: the fixed ones and one motion state per zone the camera reports. Zones are read once,
 * when the mapping is created; a zone added later appears once the node is mapped again.
 */
export function cameraCustomStates(zones: readonly { zoneId: number; name?: string }[]): CustomStatesRecord {
    const states: CustomStatesRecord = { ...CameraCustomStates };
    for (const { zoneId, name } of zones) {
        const stateName = cameraZoneStateName(zoneId);
        states[stateName] = {
            name: stateName,
            valueType: ValueType.Boolean,
            accessType: StateAccessType.Read,
            common: {
                role: 'sensor.motion.zone',
                desc: `${name ? `Motion in zone "${name}"` : `Motion in zone ${zoneId}`}. The camera only reports it once a trigger is set up for the zone, e.g. in the app of the camera`,
            },
        };
    }
    return states;
}
