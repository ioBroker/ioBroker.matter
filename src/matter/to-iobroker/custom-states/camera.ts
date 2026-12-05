import { ValueType } from '../../../lib/devices/DeviceStateObject';
import { StateAccessType } from '../../../lib/devices/GenericDevice';
import type { CustomStateDefinition, CustomStatesRecord } from './types';

const OFF_ON_AUTO = { 0: 'Off', 1: 'On', 2: 'Auto' };

/**
 * Custom states of a Matter camera (Matter 1.5): the settings of the AV Stream Management and the AV Settings User
 * Level Management clusters, motion from the Zone Management cluster and the snapshot button. Each state is only
 * created when the camera has the attribute, event or feature behind it.
 */
export const CameraCustomStates = {
    privacyLivestream: {
        name: 'privacyLivestream',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch', desc: 'Soft privacy mode for live streams: no live view while true' },
    },
    privacyRecording: {
        name: 'privacyRecording',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch', desc: 'Soft privacy mode for recordings and snapshots' },
    },
    privacyHard: {
        name: 'privacyHard',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.Read,
        common: { role: 'indicator', desc: 'The physical privacy switch or shutter of the camera is on' },
    },
    nightVision: {
        name: 'nightVision',
        valueType: ValueType.Enum,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.mode', states: OFF_ON_AUTO },
    },
    nightVisionIllumination: {
        name: 'nightVisionIllumination',
        valueType: ValueType.Enum,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.mode', states: OFF_ON_AUTO, desc: 'Infrared illumination for night vision' },
    },
    hdr: {
        name: 'hdr',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch' },
    },
    imageRotation: {
        name: 'imageRotation',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level', unit: '°', min: 0, max: 359 },
    },
    imageFlipHorizontal: {
        name: 'imageFlipHorizontal',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch' },
    },
    imageFlipVertical: {
        name: 'imageFlipVertical',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch' },
    },
    speakerMuted: {
        name: 'speakerMuted',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'media.mute' },
    },
    speakerVolume: {
        name: 'speakerVolume',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.volume' },
    },
    microphoneMuted: {
        name: 'microphoneMuted',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'media.mute' },
    },
    microphoneVolume: {
        name: 'microphoneVolume',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.volume' },
    },
    microphoneAgc: {
        name: 'microphoneAgc',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch', desc: 'Automatic gain control of the microphone' },
    },
    statusLight: {
        name: 'statusLight',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch.light' },
    },
    statusLightBrightness: {
        name: 'statusLightBrightness',
        valueType: ValueType.Enum,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level.mode', states: { 0: 'Auto', 1: 'Low', 2: 'Medium', 3: 'High' } },
    },
    localVideoRecording: {
        name: 'localVideoRecording',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch', desc: 'Recording of video to the storage of the camera' },
    },
    localSnapshotRecording: {
        name: 'localSnapshotRecording',
        valueType: ValueType.Boolean,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'switch', desc: 'Recording of snapshots to the storage of the camera' },
    },
    frameRate: {
        name: 'frameRate',
        valueType: ValueType.Number,
        accessType: StateAccessType.Read,
        common: { role: 'value', unit: 'fps' },
    },
    ptzPan: {
        name: 'ptzPan',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level', unit: '°' },
    },
    ptzTilt: {
        name: 'ptzTilt',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level', unit: '°' },
    },
    ptzZoom: {
        name: 'ptzZoom',
        valueType: ValueType.Number,
        accessType: StateAccessType.ReadWrite,
        common: { role: 'level', min: 1 },
    },
    ptzPreset: {
        name: 'ptzPreset',
        valueType: ValueType.Enum,
        accessType: StateAccessType.Write,
        common: { role: 'level.mode', desc: 'Moves the camera to a saved position' },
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
        common: { role: 'button.press', desc: 'true on each press of the doorbell button' },
    },
    snapshot: {
        name: 'snapshot',
        valueType: ValueType.Button,
        accessType: StateAccessType.Write,
        common: { role: 'button', desc: 'Takes a snapshot and stores it as the file the URL state names' },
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
            common: { role: 'sensor.motion', desc: name ? `Motion in zone "${name}"` : `Motion in zone ${zoneId}` },
        };
    }
    return states;
}
