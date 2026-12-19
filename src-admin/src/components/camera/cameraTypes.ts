// The parts of the matterjs-server camera API (schema 14) the admin GUI uses.
// Ported from matter-js/matterjs-server (@matter-server/ws-client models), Apache-2.0,
// Copyright 2025-2026 Open Home Foundation.
// SPDX-License-Identifier: Apache-2.0
//
// The backend keeps the full set in src/matter/camera/wireTypes.ts; the two projects are compiled separately, so
// keep these in sync by hand. Node ids travel as numbers, or as decimal strings when they exceed 2^53.

export type CameraNodeId = number | string;

export interface WebRtcIceCandidate {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
}

export interface WebRtcOfferData {
    sdp: string;
}

export interface WebRtcAnswerData {
    sdp: string;
}

export interface WebRtcIceCandidatesData {
    ice_candidates: WebRtcIceCandidate[];
}

export interface WebRtcEndData {
    reason: number;
}

interface WebRtcCallbackBase {
    webrtc_session_id: number;
    node_id: CameraNodeId;
    endpoint_id: number;
    fabric_index: number;
    /** The `client_session_key` the owner gave `camera_start_stream`, when it gave one. */
    client_session_key?: string;
}

export type WebRtcCallbackData =
    | (WebRtcCallbackBase & { event_type: 'offer'; data: WebRtcOfferData | null })
    | (WebRtcCallbackBase & { event_type: 'answer'; data: WebRtcAnswerData | null })
    | (WebRtcCallbackBase & { event_type: 'ice_candidates'; data: WebRtcIceCandidatesData | null })
    | (WebRtcCallbackBase & { event_type: 'end'; data: WebRtcEndData | null });

export interface CameraResolution {
    width: number;
    height: number;
}

export interface CameraVideoHints {
    codecs?: string[];
    min_resolution?: CameraResolution;
    max_resolution?: CameraResolution;
    min_frame_rate?: number;
    max_frame_rate?: number;
    min_bit_rate?: number;
    max_bit_rate?: number;
    watermark_enabled?: boolean;
    osd_enabled?: boolean;
}

export interface CameraRateDistortionPoint {
    /** Video codec name, e.g. "H264". */
    codec: string;
    resolution: CameraResolution;
    min_bit_rate: number;
}

export interface CameraSnapshotCapability {
    resolution: CameraResolution;
    max_frame_rate: number;
    image_codec: string;
    requires_encoded_pixels: boolean;
    requires_hardware_encoder: boolean;
}

export interface CameraCapabilitiesResult {
    /** Absent until the camera reported its features, which is not the same as having none. */
    features?: string[];
    privacy: {
        hard_mode_on?: boolean;
        soft_livestream_mode_enabled?: boolean;
        soft_recording_mode_enabled?: boolean;
    };
    video: {
        sensor?: CameraResolution;
        min_viewport?: CameraResolution;
        rate_distortion_points: CameraRateDistortionPoint[];
        codecs: string[];
    };
    audio: {
        codecs: string[];
        two_way_talk_support?: string;
    };
    snapshot: {
        capabilities: CameraSnapshotCapability[];
    };
}

export type CameraStreamProvenance = 'allocated' | 'reused' | 'adopted';

export interface CameraEncoderBudgetNarrowing {
    max_resolution?: CameraResolution;
    max_frame_rate?: number;
}

export interface CameraStartStreamVideoResult {
    stream_id: number;
    codec: string;
    resolution: { min: CameraResolution; max: CameraResolution };
    frame_rate: { min: number; max: number };
    bit_rate: { min: number; max: number };
    provenance: CameraStreamProvenance;
    degraded: boolean;
    narrowed_by_encoder_budget?: CameraEncoderBudgetNarrowing;
    watermark_enabled?: boolean;
    osd_enabled?: boolean;
}

export interface CameraStartStreamAudioResult {
    stream_id: number;
    codec: string;
    provenance: CameraStreamProvenance;
}

export interface CameraStartStreamResult {
    webrtc_session_id: number;
    mode: 'provide_offer' | 'solicit_offer';
    video: CameraStartStreamVideoResult | null;
    audio: CameraStartStreamAudioResult | null;
    talkback: boolean;
}

export interface CameraSnapshotResult {
    /** Base64-encoded image bytes. */
    data: string;
    codec: string;
    resolution: CameraResolution;
    degraded: boolean;
    stream_id: number;
    provenance: CameraStreamProvenance;
}

export type CameraStreamKind = 'video' | 'audio' | 'snapshot';

export type CameraPrivacyMode = keyof CameraCapabilitiesResult['privacy'];

export interface CameraSessionEndedData {
    node_id: CameraNodeId;
    endpoint_id: number;
    webrtc_session_id: number;
    /** `released`: the adapter ended the session, as this page's subscription went away. */
    cause: 'peer' | 'other_connection' | 'camera_restarted' | 'camera_dropped' | 'node_removed' | 'released';
    reason?: number;
    client_session_key?: string;
    /** The page whose `camera_stop_stream` ended the session. */
    requested_by?: string;
}

export interface CameraStreamEvictedData {
    node_id: CameraNodeId;
    endpoint_id: number;
    kind: 'video' | 'snapshot';
    stream_id: number;
}

/** The camera commands and the `controllerCamera*` message each is sent as. */
export interface CameraCommands {
    camera_get_capabilities: {
        args: { node_id: CameraNodeId; endpoint_id: number };
        result: CameraCapabilitiesResult;
    };
    camera_start_stream: {
        args: {
            node_id: CameraNodeId;
            endpoint_id: number;
            stream_usage: 'LiveView' | 'Recording' | 'Analysis';
            sdp?: string;
            video?: CameraVideoHints | false;
            talkback?: boolean;
            client_session_key?: string;
        };
        result: CameraStartStreamResult;
    };
    camera_stop_stream: {
        args: { node_id: CameraNodeId; endpoint_id: number; webrtc_session_id?: number; client_session_key?: string };
        result: { ended: boolean };
    };
    camera_snapshot: {
        args: {
            node_id: CameraNodeId;
            endpoint_id: number;
            max_resolution?: CameraResolution;
            watermark_enabled?: boolean;
            osd_enabled?: boolean;
        };
        result: CameraSnapshotResult;
    };
    camera_release_stream: {
        args: { node_id: CameraNodeId; endpoint_id: number; kind: CameraStreamKind; stream_id: number };
        result: null;
    };
    camera_provide_answer: {
        args: { node_id: CameraNodeId; endpoint_id: number; webrtc_session_id: number; sdp: string };
        result: null;
    };
    camera_provide_ice_candidates: {
        args: {
            node_id: CameraNodeId;
            endpoint_id: number;
            ice_candidates: WebRtcIceCandidate[];
            webrtc_session_id?: number;
            client_session_key?: string;
        };
        result: null;
    };
    /** The adapter's own: ends every session of the page that sends it. */
    release_owner: {
        args: Record<string, never>;
        result: null;
    };
}

export type CameraCommandName = keyof CameraCommands;

export const CAMERA_COMMAND_MESSAGES: Record<CameraCommandName, string> = {
    camera_get_capabilities: 'controllerCameraGetCapabilities',
    camera_start_stream: 'controllerCameraStartStream',
    camera_stop_stream: 'controllerCameraStopStream',
    camera_snapshot: 'controllerCameraSnapshot',
    camera_release_stream: 'controllerCameraReleaseStream',
    camera_provide_answer: 'controllerCameraProvideAnswer',
    camera_provide_ice_candidates: 'controllerCameraProvideIceCandidates',
    release_owner: 'controllerCameraReleaseOwner',
};

/** The camera, the request or the offer rules the stream out; `details.reason` says which. */
export const CAMERA_STREAM_INCOMPATIBLE_ERROR_CODE = 102;
/** The camera refused the allocation for lack of capacity. */
export const CAMERA_RESOURCE_EXHAUSTED_ERROR_CODE = 103;
/** The stream cannot be released because it is still in use. */
export const CAMERA_STREAM_IN_USE_ERROR_CODE = 104;
/** The endpoint does not expose the clusters camera streaming needs. */
export const CAMERA_NOT_SUPPORTED_ERROR_CODE = 105;
/** A privacy switch of the camera blocks the stream or the snapshot. */
export const CAMERA_PRIVACY_MODE_ERROR_CODE = 106;
