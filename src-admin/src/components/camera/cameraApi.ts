// Ported from matter-js/matterjs-server (dashboard `util/camera-api.ts`), Apache-2.0,
// Copyright 2025-2026 Open Home Foundation. The texts go through the adapter's translations.
// SPDX-License-Identifier: Apache-2.0

import { I18n } from '@iobroker/gui-components';

import { CameraCommandError } from './CameraClient';
import {
    CAMERA_NOT_SUPPORTED_ERROR_CODE,
    CAMERA_PRIVACY_MODE_ERROR_CODE,
    CAMERA_RESOURCE_EXHAUSTED_ERROR_CODE,
    CAMERA_STREAM_IN_USE_ERROR_CODE,
    CAMERA_STREAM_INCOMPATIBLE_ERROR_CODE,
    type CameraCapabilitiesResult,
    type CameraPrivacyMode,
    type CameraResolution,
    type CameraStartStreamResult,
    type CameraStartStreamVideoResult,
    type CameraStreamKind,
    type CameraVideoHints,
} from './cameraTypes';

export interface CameraStreamRef {
    kind: CameraStreamKind;
    stream_id: number;
}

/** What the user picked in the camera dialog; a null resolution is "Auto". */
export interface CameraStreamChoices {
    maxResolution: CameraResolution | null;
    watermarkEnabled: boolean;
    osdEnabled: boolean;
}

function distinctResolutions(resolutions: CameraResolution[]): CameraResolution[] {
    const seen = new Map<string, CameraResolution>();
    for (const { width, height } of resolutions) {
        const key = `${width}x${height}`;
        if (!seen.has(key)) {
            seen.set(key, { width, height });
        }
    }
    return [...seen.values()].sort((a, b) => b.width * b.height - a.width * a.height);
}

const COMMON_VIDEO_SIZES: CameraResolution[] = [
    { width: 640, height: 360 },
    { width: 640, height: 480 },
    { width: 1280, height: 720 },
    { width: 1920, height: 1080 },
    { width: 2560, height: 1440 },
    { width: 3840, height: 2160 },
];

/**
 * The camera's trade-off point sizes, which are sizes it states it encodes, and common sizes, from the camera's
 * minimum viewport up to its sensor. Each is sent as `max_resolution`. Nothing without a reported sensor size:
 * the list would be a guess.
 */
export function videoResolutionOptions(caps: CameraCapabilitiesResult | null): CameraResolution[] {
    if (caps === null || caps.video.sensor === undefined) {
        return [];
    }
    const sensor = caps.video.sensor;
    const floor = caps.video.min_viewport ?? { width: 0, height: 0 };
    const pointSizes = caps.video.rate_distortion_points.map(point => point.resolution);
    return distinctResolutions(
        [...pointSizes, ...COMMON_VIDEO_SIZES].filter(
            ({ width, height }) =>
                width >= floor.width && height >= floor.height && width <= sensor.width && height <= sensor.height,
        ),
    );
}

export function snapshotResolutionOptions(caps: CameraCapabilitiesResult | null): CameraResolution[] {
    return distinctResolutions(caps?.snapshot.capabilities.map(capability => capability.resolution) ?? []);
}

const AUTO_OPTION = 'auto';

export function resolutionOption(resolution: CameraResolution | null): string {
    return resolution ? `${resolution.width}x${resolution.height}` : AUTO_OPTION;
}

/** Inverse of {@link resolutionOption}; anything that is not `<width>x<height>` reads as "Auto". */
export function parseResolutionOption(value: string): CameraResolution | null {
    const match = /^(\d+)x(\d+)$/.exec(value);
    return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

export function hasCameraFeature(caps: CameraCapabilitiesResult | null, feature: string): boolean {
    return caps?.features?.includes(feature) ?? false;
}

/** Only a reported feature list can say the camera has no video; absent `features` means not reported yet. */
export function isAudioOnlyCamera(caps: CameraCapabilitiesResult | null): boolean {
    const features = caps?.features;
    return features !== undefined && !features.includes('Video');
}

export type CameraTalkbackMode = 'HalfDuplex' | 'FullDuplex';

/** How the camera plays back audio sent to it; null when it has no speaker or no two-way talk. */
export function cameraTalkbackMode(caps: CameraCapabilitiesResult | null): CameraTalkbackMode | null {
    if (!hasCameraFeature(caps, 'Speaker')) {
        return null;
    }
    const support = caps?.audio.two_way_talk_support;
    return support === 'HalfDuplex' || support === 'FullDuplex' ? support : null;
}

/** Why the microphone cannot be captured here, or null when it can. */
export function microphoneUnavailableReason(): string | null {
    if (globalThis.isSecureContext !== true) {
        return I18n.t('Talking needs the admin opened over HTTPS or on localhost');
    }
    if (typeof globalThis.navigator?.mediaDevices?.getUserMedia !== 'function') {
        return I18n.t('This browser does not offer microphone capture');
    }
    return null;
}

function errorText(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

export function microphoneErrorText(error: unknown): string {
    if (error instanceof DOMException) {
        switch (error.name) {
            case 'NotAllowedError':
                return I18n.t('Microphone access was denied');
            case 'NotFoundError':
                return I18n.t('No microphone found');
            case 'NotReadableError':
                return I18n.t('Microphone is in use by another application');
        }
    }
    return errorText(error);
}

/**
 * The `video` argument for `camera_start_stream`; undefined means leave the key out. A camera with the
 * `Video` feature always gets an object, which requires video; an audio-only camera gets `false`. While
 * the features are unknown, video is required only when the user picked a hint. Overlay flags are set
 * only on a camera with that feature.
 */
export function buildVideoRequest(
    caps: CameraCapabilitiesResult | null,
    choices: CameraStreamChoices,
): CameraVideoHints | false | undefined {
    if (isAudioOnlyCamera(caps)) {
        return false;
    }
    const hints: CameraVideoHints = {};
    if (choices.maxResolution) {
        hints.max_resolution = choices.maxResolution;
    }
    if (hasCameraFeature(caps, 'Watermark')) {
        hints.watermark_enabled = choices.watermarkEnabled;
    }
    if (hasCameraFeature(caps, 'OnScreenDisplay')) {
        hints.osd_enabled = choices.osdEnabled;
    }
    return hasCameraFeature(caps, 'Video') || Object.keys(hints).length > 0 ? hints : undefined;
}

export function buildSnapshotOverlays(
    caps: CameraCapabilitiesResult | null,
    choices: Pick<CameraStreamChoices, 'watermarkEnabled' | 'osdEnabled'>,
): { watermark_enabled?: boolean; osd_enabled?: boolean } {
    return {
        ...(hasCameraFeature(caps, 'Watermark') ? { watermark_enabled: choices.watermarkEnabled } : {}),
        ...(hasCameraFeature(caps, 'OnScreenDisplay') ? { osd_enabled: choices.osdEnabled } : {}),
    };
}

/** Streams this page allocated for the session; `reused` and `adopted` streams belong to others. */
export function streamsToRelease(result: CameraStartStreamResult): CameraStreamRef[] {
    const streams = new Array<CameraStreamRef>();
    if (result.video?.provenance === 'allocated') {
        streams.push({ kind: 'video', stream_id: result.video.stream_id });
    }
    if (result.audio?.provenance === 'allocated') {
        streams.push({ kind: 'audio', stream_id: result.audio.stream_id });
    }
    return streams;
}

export function snapshotMimeType(codec: string): string {
    return codec.toUpperCase() === 'HEIC' ? 'image/heic' : 'image/jpeg';
}

export interface CameraQualityBadge {
    label: string;
    detail: string;
}

function formatResolution({ width, height }: CameraResolution): string {
    return `${width}×${height}`;
}

/** The first badge names what the camera delivers, which the "Up to" choice may not reach. */
export function streamQualityBadges(video: CameraStartStreamVideoResult | null): CameraQualityBadge[] {
    const badges = new Array<CameraQualityBadge>();
    if (!video) {
        return badges;
    }
    const { min, max } = video.frame_rate;
    const frameRate = min === max ? `${max} fps` : `${min}–${max} fps`;
    badges.push({
        label: `${video.codec} · ${formatResolution(video.resolution.max)} · ${frameRate}`,
        detail: I18n.t(
            'Stream %s: up to %s at %s, up to %s bit/s',
            video.stream_id,
            formatResolution(video.resolution.max),
            frameRate,
            video.bit_rate.max,
        ),
    });
    if (video.degraded) {
        badges.push({
            label: I18n.t('Degraded'),
            detail: I18n.t(
                'Outside the default stream range: up to %s at %s fps',
                formatResolution(video.resolution.max),
                video.frame_rate.max,
            ),
        });
    }
    const narrowed = video.narrowed_by_encoder_budget;
    if (narrowed) {
        const lowered = new Array<string>();
        if (narrowed.max_resolution) {
            lowered.push(`${formatResolution(narrowed.max_resolution)} → ${formatResolution(video.resolution.max)}`);
        }
        if (narrowed.max_frame_rate !== undefined) {
            lowered.push(`${narrowed.max_frame_rate} → ${video.frame_rate.max} fps`);
        }
        badges.push({
            label: I18n.t('Narrowed'),
            detail: I18n.t("Lowered to fit the camera's encoder budget: %s", lowered.join(', ')),
        });
    }
    return badges;
}

function privacyModeText(mode: CameraPrivacyMode): string {
    switch (mode) {
        case 'hard_mode_on':
            return I18n.t('hardware privacy switch');
        case 'soft_livestream_mode_enabled':
            return I18n.t('live stream privacy mode');
        case 'soft_recording_mode_enabled':
            return I18n.t('recording privacy mode');
    }
    return mode;
}

function errorCodeText(errorCode: number): string | undefined {
    switch (errorCode) {
        case CAMERA_STREAM_INCOMPATIBLE_ERROR_CODE:
            return I18n.t('Camera cannot serve the requested stream');
        case CAMERA_RESOURCE_EXHAUSTED_ERROR_CODE:
            return I18n.t('Camera has no capacity for this stream');
        case CAMERA_STREAM_IN_USE_ERROR_CODE:
            return I18n.t('Stream is still in use');
        case CAMERA_NOT_SUPPORTED_ERROR_CODE:
            return I18n.t('Endpoint does not support camera streaming');
        case CAMERA_PRIVACY_MODE_ERROR_CODE:
            return I18n.t('Camera privacy mode is enabled');
    }
    return undefined;
}

/** A details field as text; the backend sends strings and numbers. */
function fieldText(value: unknown): string {
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : (JSON.stringify(value) ?? '');
}

function isPrivacyMode(value: string): value is CameraPrivacyMode {
    return (
        value === 'hard_mode_on' || value === 'soft_livestream_mode_enabled' || value === 'soft_recording_mode_enabled'
    );
}

function listOf<T>(value: unknown, isEntry: (entry: unknown) => entry is T): T[] {
    return Array.isArray(value) ? value.filter(isEntry) : [];
}

function isNumber(value: unknown): value is number {
    return typeof value === 'number';
}

function isString(value: unknown): value is string {
    return typeof value === 'string';
}

/** Error 102's `bound`: the request field over the camera's limit. */
function boundText(bound: unknown): string | undefined {
    if (typeof bound !== 'object' || bound === null) {
        return undefined;
    }
    const field = 'field' in bound ? bound.field : undefined;
    const requested = 'requested' in bound ? bound.requested : undefined;
    const limit = 'limit' in bound ? bound.limit : undefined;
    return `${fieldText(field)} ${fieldText(requested)} > ${fieldText(limit)}`;
}

export function cameraErrorText(error: unknown): string {
    if (!(error instanceof CameraCommandError)) {
        return errorText(error);
    }
    const details = error.details;
    const base = errorCodeText(error.errorCode) ?? error.message;
    if (details === null) {
        return base;
    }
    switch (error.errorCode) {
        case CAMERA_STREAM_INCOMPATIBLE_ERROR_CODE:
            switch (details.reason) {
                case 'feature':
                    return `${base}: ${fieldText(details.feature)}`;
                case 'bounds': {
                    const bound = boundText(details.bound);
                    return bound ? `${base}: ${bound}` : base;
                }
                case 'no_media':
                    return base;
                default:
                    return details.track
                        ? `${base} (${fieldText(details.track)}, ${fieldText(details.reason)})`
                        : `${base} (${fieldText(details.reason)})`;
            }
        case CAMERA_PRIVACY_MODE_ERROR_CODE: {
            const modes = listOf(details.modes, isString).map(mode =>
                isPrivacyMode(mode) ? privacyModeText(mode) : mode,
            );
            return modes.length > 0 ? `${base}: ${modes.join(', ')}` : base;
        }
        case CAMERA_RESOURCE_EXHAUSTED_ERROR_CODE:
            return `${base}. ${I18n.t('End other sessions or release streams')}`;
        case CAMERA_STREAM_IN_USE_ERROR_CODE:
            return `${base} (#${fieldText(details.stream_id)})`;
        case CAMERA_NOT_SUPPORTED_ERROR_CODE: {
            const clusters = listOf(details.missing_clusters, isNumber).map(
                id => `0x${id.toString(16).padStart(4, '0')}`,
            );
            return clusters.length > 0 ? `${base}. ${I18n.t('Missing clusters: %s', clusters.join(', '))}` : base;
        }
    }
    return error.message;
}
