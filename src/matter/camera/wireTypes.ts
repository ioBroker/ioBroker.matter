// Ported from matter-js/matterjs-server (@matter-server/ws-client models), Apache-2.0,
// Copyright 2025-2026 Open Home Foundation.
// SPDX-License-Identifier: Apache-2.0
//
// The camera and WebRTC part of the matterjs-server WebSocket API (schema 14). The adapter keeps the same
// argument and result shapes for its `controllerCamera*` messages, so the ported code runs unchanged.

export type WebRtcEventType = 'offer' | 'answer' | 'ice_candidates' | 'end';

/** The `WebRTCTransportProvider` commands `send_webrtc_provider_command` relays. */
export type WebRtcProviderCommandName = 'ProvideOffer' | 'SolicitOffer' | 'ProvideAnswer' | 'ProvideIceCandidates';

/**
 * One ICE candidate, in the W3C `RTCIceCandidateInit` format. A candidate from an `ice_candidates`
 * event can be sent to `ProvideIceCandidates` unchanged.
 */
export interface WebRtcIceCandidate {
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
}

/** An ICE server, in the W3C `RTCIceServer` format. Events always report `urls` as a list. */
export interface CameraIceServer {
    /** One URL or a list of 1 to 10, each 1 to 2000 characters. */
    urls: string | string[];
    /** 1 to 508 characters. */
    username?: string;
    /** 1 to 512 characters. */
    credential?: string;
    /** TLS root certificate authority id. Required for `stuns:` and `turns:` URLs. */
    caid?: number;
}

export interface WebRtcOfferData {
    sdp: string;
    ice_servers?: CameraIceServer[];
    ice_transport_policy?: string;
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
    node_id: number | bigint;
    endpoint_id: number;
    fabric_index: number;
    /** The `client_session_key` the session was started with. Absent when it was started without one. */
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

/** A size a caller wants. At least one side is stated; an unstated side follows the camera's aspect ratio. */
export type CameraResolutionTarget = { width: number; height?: number } | { width?: number; height: number };

/**
 * Limits for the video stream. Equal min and max ask for exactly that value; the call fails if the
 * camera cannot serve it. Leave fields unset unless needed, so existing streams can be shared.
 */
export interface CameraVideoHints {
    /**
     * Codec names in preference order, e.g. ["H265", "H264"], as `camera_get_capabilities` reports
     * them (case-insensitive). The call fails with error 102 if the camera supports none of them.
     */
    codecs?: string[];
    /** `width` and `height` are integers 1 to 65535. */
    min_resolution?: CameraResolution;
    /** See {@link CameraVideoHints.min_resolution} */
    max_resolution?: CameraResolution;
    /** Frames per second, an integer 1 to 65535. */
    min_frame_rate?: number;
    /** Frames per second, an integer 1 to 65535. */
    max_frame_rate?: number;
    /** Bits per second, an integer 1 to 4294967295. */
    min_bit_rate?: number;
    /** Bits per second, an integer 1 to 4294967295. */
    max_bit_rate?: number;
    /**
     * Whether the camera burns its manufacturer watermark into the picture.
     *
     * When set, only a stream with the same setting is used. `true` fails with error 102 on a camera
     * without the `Watermark` feature. When unset on a camera with the feature, no watermark is
     * requested and streams with one are not used; only the degraded fallback may still return one.
     */
    watermark_enabled?: boolean;
    /**
     * Whether the camera burns an on-screen display (date, time, device name) into the picture. Same
     * rules as `watermark_enabled`, for the `OnScreenDisplay` feature.
     */
    osd_enabled?: boolean;
}

/**
 * Exact values, not ranges; the call fails if the camera cannot meet one.
 *
 * Setting any of them makes audio required: without an audio stream the call fails with error 102
 * instead of going video-only. With none set, `audio` in the response is `null` if no audio stream
 * is available.
 */
export interface CameraAudioHints {
    /** Codec names, e.g. ["OPUS"], matched case-insensitively. */
    codecs?: string[];
    /**
     * An integer 1 to 8. Fails with error 102 if above `audio.channels` from `camera_get_capabilities`.
     */
    channel_count?: number;
    /** In Hz. Must be one of `audio.sample_rates` from `camera_get_capabilities`, or error 102. */
    sample_rate?: number;
    /** Bits per second, an integer 1 to 4294967295. Only a stream with this bit rate is reused. */
    bit_rate?: number;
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
    /** Image codec name, e.g. "JPEG"; pass it back as camera_snapshot's `codec`. */
    image_codec: string;
    requires_encoded_pixels: boolean;
    requires_hardware_encoder: boolean;
}

export interface CameraAllocatedVideoStream {
    video_stream_id: number;
    /** Stream usage name, e.g. "LiveView". */
    stream_usage: string;
    /** Video codec name, e.g. "H264". */
    video_codec: string;
    min_resolution: CameraResolution;
    max_resolution: CameraResolution;
    min_frame_rate: number;
    max_frame_rate: number;
    min_bit_rate: number;
    max_bit_rate: number;
    reference_count: number;
    allocated_by_server: boolean;
    /** Whether the camera draws its watermark on this stream. Always false without the `Watermark` feature. */
    watermark_enabled: boolean;
    /** Whether the camera draws an on-screen display on this stream. Always false without the `OnScreenDisplay` feature. */
    osd_enabled: boolean;
}

export interface CameraAllocatedAudioStream {
    audio_stream_id: number;
    /** Stream usage name, e.g. "LiveView". */
    stream_usage: string;
    /** Audio codec name, e.g. "OPUS". */
    audio_codec: string;
    channel_count: number;
    sample_rate: number;
    bit_rate: number;
    bit_depth: number;
    reference_count: number;
    allocated_by_server: boolean;
}

export interface CameraAllocatedSnapshotStream {
    snapshot_stream_id: number;
    /** Image codec name, e.g. "JPEG". */
    image_codec: string;
    /**
     * Smallest frame size the stream was allocated for. Streams this server allocates use the same
     * value for both bounds.
     */
    min_resolution: CameraResolution;
    /** Largest frame size the stream was allocated for. */
    max_resolution: CameraResolution;
    reference_count: number;
    allocated_by_server: boolean;
    /** Frames per second the stream reserves. */
    frame_rate: number;
    /** Whether the stream uses `max_resolution` times `frame_rate` of the camera's `max_encoded_pixel_rate`. */
    encoded_pixels: boolean;
    /**
     * Whether the stream uses one of the camera's `max_concurrent_encoders`. It keeps the encoder
     * until released, even when `reference_count` is 0. Release it to make room after error 103.
     */
    hardware_encoder: boolean;
    /**
     * Whether the camera draws its watermark on this stream. Trust this over the `camera_snapshot`
     * request: the camera may use the video stream's setting instead.
     */
    watermark_enabled: boolean;
    /** Whether the camera draws an on-screen display on this stream. See {@link CameraAllocatedSnapshotStream.watermark_enabled} */
    osd_enabled: boolean;
}

/**
 * A WebRTC session the camera reports for this server's fabric. After a server restart, this is the
 * only way to learn session ids.
 */
export interface CameraWebRtcSession {
    /** Pass it to `camera_stop_stream` to end the session. */
    webrtc_session_id: number;
    /** The controller the camera sees as the session's peer. */
    peer_node_id: number | bigint;
    peer_endpoint_id: number;
    /** Stream usage name, e.g. "LiveView". */
    stream_usage: string;
    video_stream_ids: number[];
    audio_stream_ids: number[];
    /** True when this server is the session's peer. Only then can `camera_stop_stream` end it. */
    established_by_this_server: boolean;
}

export interface CameraCapabilitiesResult {
    /**
     * The camera's AV Stream Management features: `Audio`, `Video`, `Snapshot`, `Privacy`, `Speaker`,
     * `ImageControl`, `Watermark`, `OnScreenDisplay`, `LocalStorage`, `HighDynamicRange`,
     * `NightVision`. Use this instead of the cluster's `FeatureMap`. Requesting a missing feature
     * fails with error 102.
     *
     * **Absent** means the camera has not reported its features yet, not that it has none. The server
     * then checks nothing against features.
     */
    features?: string[];
    /**
     * The camera's privacy switches; a key is absent when the camera has no such switch.
     *
     * While a switch is on, these calls fail with error 106:
     * - `hard_mode_on`: every session and snapshot.
     * - `soft_livestream_mode_enabled`: `LiveView` sessions and every snapshot.
     * - `soft_recording_mode_enabled`: `Recording` and `Analysis` sessions.
     *
     * Change the soft switches with `write_attribute` on the AV Stream Management cluster.
     */
    privacy: {
        soft_recording_mode_enabled?: boolean;
        soft_livestream_mode_enabled?: boolean;
        hard_mode_on?: boolean;
    };
    video: {
        sensor?: CameraResolution;
        min_viewport?: CameraResolution;
        max_fps?: number;
        max_hdr_fps?: number;
        hdr_capable?: boolean;
        rate_distortion_points: CameraRateDistortionPoint[];
        /**
         * Codec names from `rate_distortion_points`, usable as `camera_start_stream` video `codecs`.
         * When empty, `camera_start_stream` accepts any codec the cluster defines and the camera decides.
         */
        codecs: string[];
    };
    audio: {
        /** Codec names, usable as `camera_start_stream` audio `codecs`. */
        codecs: string[];
        /** Largest channel count the camera accepts; the `channel_count` hint must not exceed it. */
        channels?: number;
        /** Sample rates the camera accepts; the `sample_rate` hint must be one of them. */
        sample_rates: number[];
        /** Bit depths the camera accepts. The server picks one; there is no hint for it. */
        bit_depths: number[];
        /** Talkback support name: "NotSupported", "HalfDuplex" or "FullDuplex". */
        two_way_talk_support?: string;
    };
    snapshot: {
        capabilities: CameraSnapshotCapability[];
    };
    limits: {
        max_encoded_pixel_rate?: number;
        max_concurrent_encoders?: number;
        /** Bits per second. The server caps a stream's `max_bit_rate` at this value. */
        max_network_bandwidth?: number;
        /** Stream usage names, usable as `camera_start_stream` `stream_usage`. */
        supported_stream_usages: string[];
        stream_usage_priorities: string[];
    };
    allocated: {
        video: CameraAllocatedVideoStream[];
        audio: CameraAllocatedAudioStream[];
        snapshot: CameraAllocatedSnapshotStream[];
    };
    /** The camera's current WebRTC sessions. They are what a stream's `reference_count` counts. */
    sessions: CameraWebRtcSession[];
}

/**
 * Where the stream of a `camera_start_stream` or `camera_snapshot` result came from.
 *
 * - `allocated` — this call allocated the stream.
 * - `reused` — this server allocated the stream earlier in this run.
 * - `adopted` — the stream already existed and this server did not allocate it; most likely another
 *   controller did (`allocated_by_server: false`).
 *
 * `camera_release_stream` treats all three the same.
 */
export const CAMERA_STREAM_PROVENANCES = ['allocated', 'reused', 'adopted'] as const;

/** Where a `camera_start_stream` or `camera_snapshot` stream came from. See {@link CAMERA_STREAM_PROVENANCES} */
export type CameraStreamProvenance = (typeof CAMERA_STREAM_PROVENANCES)[number];

/**
 * The ceilings lowered to fit the camera's encoder budget, each with the value it would have had
 * otherwise. See {@link CameraStartStreamVideoResult.narrowed_by_encoder_budget}
 */
export interface CameraEncoderBudgetNarrowing {
    max_frame_rate?: number;
    max_resolution?: CameraResolution;
}

export interface CameraStartStreamVideoResult {
    /** The id `camera_release_stream` takes with `kind: "video"`. */
    stream_id: number;
    /** Video codec name, e.g. "H264". */
    codec: string;
    resolution: { min: CameraResolution; max: CameraResolution };
    frame_rate: { min: number; max: number };
    bit_rate: { min: number; max: number };
    /** Where the stream came from. See {@link CAMERA_STREAM_PROVENANCES} */
    provenance: CameraStreamProvenance;
    /**
     * True when the stream is outside the range the server would normally allocate. It still meets
     * every limit the caller set.
     */
    degraded: boolean;
    /**
     * Video stream ids this request deallocated; absent when none. They may have belonged to another
     * controller. Reported even when an existing stream served the request in the end.
     */
    evicted_stream_ids?: number[];
    /**
     * The ceilings lowered to fit the camera's `max_encoded_pixel_rate`, which existing streams
     * partly use; absent when none. Only for new streams. Set `min_frame_rate` to keep the frame rate
     * and lower the resolution instead. `frame_rate.max` can be lower still if the camera refused the
     * first attempt.
     */
    narrowed_by_encoder_budget?: CameraEncoderBudgetNarrowing;
    /**
     * Whether the stream carries the camera's watermark. Can be true even if the request did not set
     * it. For a new stream this is the requested value; `allocated.video[]` in
     * `camera_get_capabilities` shows what the camera actually uses.
     */
    watermark_enabled: boolean;
    /** Whether the camera draws an on-screen display on it. See {@link CameraStartStreamVideoResult.watermark_enabled} */
    osd_enabled: boolean;
}

export interface CameraStartStreamAudioResult {
    /** The id `camera_release_stream` takes with `kind: "audio"`. */
    stream_id: number;
    /** Audio codec name, e.g. "OPUS". */
    codec: string;
    channel_count: number;
    sample_rate: number;
    bit_rate: number;
    bit_depth: number;
    /** Where the stream came from. See {@link CAMERA_STREAM_PROVENANCES} */
    provenance: CameraStreamProvenance;
}

export interface CameraStartStreamResult {
    webrtc_session_id: number;
    mode: 'solicit_offer' | 'provide_offer';
    video: CameraStartStreamVideoResult | null;
    audio: CameraStartStreamAudioResult | null;
    /**
     * True when `talkback` was asked for, the offer's audio can send, the camera states `HalfDuplex` or
     * `FullDuplex` and `audio` is not null. The audio direction in the camera's answer is the final word.
     */
    talkback: boolean;
}

/**
 * Every hint an error-102 `bound` can name. `min_resolution`, `min_frame_rate` and `min_bit_rate` are
 * `video` hints; `sample_rate` and `channel_count` are `audio` hints.
 */
export const CAMERA_BOUND_FIELDS = [
    'min_resolution',
    'min_frame_rate',
    'min_bit_rate',
    'sample_rate',
    'channel_count',
] as const;

/** The hint key an error-102 `bound` names. See {@link CAMERA_BOUND_FIELDS} */
export type CameraBoundField = (typeof CAMERA_BOUND_FIELDS)[number];

/**
 * Every `reason` an error-102 payload can have, and what the client can do:
 *
 * - `codec` — the camera and the request (or its SDP offer) share no codec. Change `video.codecs`,
 *   `audio.codecs` or the codecs in the SDP.
 * - `bounds` — the camera cannot meet a resolution, frame-rate or bit-rate limit. `bound` names it
 *   when the server could tell before asking the camera.
 * - `feature` — the camera lacks a feature the request needs; `feature` names it. The request cannot
 *   fix this.
 * - `capability` — the camera has the feature but reports nothing usable, such as an empty
 *   `snapshot.capabilities`. The request cannot fix this.
 * - `offer` — the SDP rejects this track, does not receive it, or has no media section for it.
 *   `track` names the track. Change the SDP.
 * - `no_media` — no track is left, so the session would have no media. Request a track.
 * - `level` — the server cannot read the decode level in the SDP's `a=fmtp` line. Change that line.
 */
export const CAMERA_INCOMPATIBLE_REASONS = [
    'codec',
    'bounds',
    'feature',
    'capability',
    'offer',
    'no_media',
    'level',
] as const;

/** The `reason` an error-102 payload states. See {@link CAMERA_INCOMPATIBLE_REASONS} */
export type CameraStreamIncompatibleReason = (typeof CAMERA_INCOMPATIBLE_REASONS)[number];

/** One privacy switch, as `camera_get_capabilities` reports it and error 106 names it. */
export type CameraPrivacyMode = keyof CameraCapabilitiesResult['privacy'];

/** Which track a stream belongs to, as `camera_release_stream` and error 103 spell it. */
export type CameraStreamKind = 'video' | 'audio' | 'snapshot';

/**
 * Why a session opened with `camera_start_stream` ended.
 *
 * - `peer`: the camera sent `End`; `reason` carries its `WebRTCEndReasonEnum` value.
 * - `other_connection`: another connection sent `camera_stop_stream` or a `device_command` `EndSession`.
 * - `camera_restarted`: the camera restarted. Either the session is gone from its `CurrentSessions` in the
 *   endpoint's first change of that attribute within 30 seconds after a `StartUp` event (only the first change
 *   counts, even one that removes nothing), or the camera gave
 *   the session's id to a new session (also possible after its id counter wrapped).
 * - `camera_dropped`: the session is gone from the camera's `CurrentSessions` without an `End`, in a report
 *   not counted as a restart.
 * - `node_removed`: the node was removed from the fabric.
 */
export type CameraSessionEndCause =
    | 'peer'
    | 'other_connection'
    | 'camera_restarted'
    | 'camera_dropped'
    | 'node_removed';

/** The `camera_session_ended` payload. */
export interface CameraSessionEndedData {
    node_id: number | bigint;
    endpoint_id: number;
    webrtc_session_id: number;
    cause: CameraSessionEndCause;
    /** `cause: "peer"` only, and only when the camera stated one: its `WebRTCEndReasonEnum` value. */
    reason?: number;
    /** The `client_session_key` the session was started with. Absent when it was started without one. */
    client_session_key?: string;
}

/**
 * Names a session in `camera_stop_stream` and `camera_provide_ice_candidates`: the camera's id, or the
 * `client_session_key` this connection gave `camera_start_stream`. Exactly one of the two.
 */
export type CameraSessionReference =
    | { webrtc_session_id: number; client_session_key?: never }
    | { client_session_key: string; webrtc_session_id?: never };

/** The `camera_stream_evicted` payload: a stream that no longer exists on the camera. */
export interface CameraStreamEvictedData {
    node_id: number | bigint;
    endpoint_id: number;
    kind: 'video' | 'snapshot';
    stream_id: number;
}

/** One entry of error 103's `allocated`: a stream holding capacity the refused request needed. */
export interface CameraOccupyingStream {
    /** Can differ from the requested kind: a refused snapshot reports video streams. */
    kind: CameraStreamKind;
    stream_id: number;
    reference_count: number;
}

/** The caller limit the server ruled out before asking the camera. */
export interface CameraStreamIncompatibleBound {
    field: CameraBoundField;
    /** The value the caller stated, as text: `"1920x1080"` for a resolution, digits otherwise. */
    requested: string;
    /**
     * What the limit ran into, as text: the highest possible value for a range, or the camera's list
     * of values for `sample_rate`.
     */
    limit: string;
}

/** The fields every error-102 `details` object carries, whatever its `reason`. */
interface CameraStreamIncompatibleErrorFacts {
    message: string;
    /** The camera's codec names. Empty when the camera did not refuse, for example when the offer did. */
    device: string[];
    requested: string[];
    /** Matter status code from the camera, when the camera rejected the request. */
    device_status?: number;
}

/** The fields an error-102 failure about one of `camera_start_stream`'s two tracks can name. */
interface CameraStreamIncompatibleErrorTrackFacts extends CameraStreamIncompatibleErrorFacts {
    /** Which `camera_start_stream` track failed. Absent for commands without tracks, such as `camera_snapshot`. */
    track?: 'video' | 'audio';
}

/**
 * Error 102's `details`. Reason-specific fields exist only for their reason; `no_media` has no
 * `track`. See {@link CAMERA_INCOMPATIBLE_REASONS}
 */
export type CameraStreamIncompatibleErrorDetails =
    | (CameraStreamIncompatibleErrorTrackFacts & {
          reason: 'feature';
          /** The missing feature, spelled as in `camera_get_capabilities` `features`. */
          feature: string;
      })
    | (CameraStreamIncompatibleErrorTrackFacts & {
          reason: 'bounds';
          /** Present when the server ruled the limit out before asking the camera. */
          bound?: CameraStreamIncompatibleBound;
      })
    | (CameraStreamIncompatibleErrorTrackFacts & { reason: 'codec' | 'capability' | 'offer' | 'level' })
    | (CameraStreamIncompatibleErrorFacts & { reason: 'no_media' });

/** Error 103's `details`. */
export interface CameraResourceExhaustedErrorDetails {
    message: string;
    allocated: CameraOccupyingStream[];
    max_concurrent_encoders?: number;
    max_encoded_pixel_rate?: number;
}

/** Error 104's `details`. `reference_count` is the last count the server read; absent when it was 0. */
export interface CameraStreamInUseErrorDetails {
    message: string;
    stream_id: number;
    reference_count?: number;
}

/** Error 105's `details`. */
export interface CameraNotSupportedErrorDetails {
    message: string;
    missing_clusters: number[];
}

/**
 * Error 106's `details`. `modes` lists every switch that blocks the call; `device_status` is the one
 * status the camera answered.
 */
export interface CameraPrivacyModeErrorDetails {
    message: string;
    modes: CameraPrivacyMode[];
    device_status: number;
}

export interface CameraSnapshotResult {
    /** Base64-encoded image bytes. */
    data: string;
    /** Image codec name, e.g. "JPEG". */
    codec: string;
    resolution: CameraResolution;
    /**
     * Without `resolution`: the image has fewer pixels than the best capability the request allowed. With
     * `resolution`: in every side the target states, the image is smaller than the target and than the
     * capability the target selected.
     */
    degraded: boolean;
    /**
     * The snapshot stream the image came from. It stays allocated; free it with `camera_release_stream`.
     * Until then, a stream that uses the hardware encoder can block new video streams on a camera with
     * one encoder.
     */
    stream_id: number;
    /** Where the stream came from. See {@link CAMERA_STREAM_PROVENANCES} */
    provenance: CameraStreamProvenance;
}

/** The camera commands of the matterjs-server API that the adapter offers as `controllerCamera*` messages. */
export interface APICommands {
    /**
     * `ProvideOffer` and `SolicitOffer` start a session and answer with its id; `ProvideAnswer` and
     * `ProvideIceCandidates` act on an existing session and answer `null`.
     *
     * For clients that allocate their own streams. For sessions from `camera_start_stream`, use
     * `camera_provide_answer`, `camera_provide_ice_candidates` and `camera_stop_stream`.
     */
    send_webrtc_provider_command: {
        requestArgs: {
            node_id: number | bigint;
            endpoint_id: number;
            command_name: WebRtcProviderCommandName;
            payload: Record<string, unknown>;
        };
        response: unknown;
    };
    /** Read-only: what the camera reports and what is allocated on it. */
    camera_get_capabilities: {
        requestArgs: { node_id: number | bigint; endpoint_id: number };
        response: CameraCapabilitiesResult;
    };
    /** Sends `ProvideOffer` when `sdp` is set, `SolicitOffer` otherwise. `video: false` or `audio: false` leaves out that track. */
    camera_start_stream: {
        requestArgs: {
            node_id: number | bigint;
            endpoint_id: number;
            /**
             * `LiveView`, `Recording` or `Analysis`, as listed in `camera_get_capabilities`
             * `supported_stream_usages` (case-insensitive). `Internal` is refused.
             */
            stream_usage: string;
            sdp?: string;
            video?: CameraVideoHints | false;
            audio?: CameraAudioHints | false;
            /** Up to 10 entries. */
            ice_servers?: CameraIceServer[];
            /** 1 to 16 characters. */
            ice_transport_policy?: string;
            metadata_enabled?: boolean;
            /**
             * Whether the server may deallocate an unused stream to make room. Defaults to true;
             * evicted ids are in `video.evicted_stream_ids`. Set false to keep other controllers'
             * streams; the request can then still succeed with `video.degraded` true.
             */
            allow_eviction?: boolean;
            /**
             * Defaults to false: the server rewrites the offer's sending audio sections so the camera is not
             * asked to play audio. `true` forwards the offer unchanged and requires `sdp`.
             */
            talkback?: boolean;
            /**
             * 1 to 128 characters, unique among this connection's sessions that are starting or open. Echoed
             * on every `webrtc_callback` and `camera_session_ended` event of the session, and accepted by
             * `camera_stop_stream` and `camera_provide_ice_candidates` in place of `webrtc_session_id`, also
             * while this command is still running.
             */
            client_session_key?: string;
        };
        response: CameraStartStreamResult;
    };
    /**
     * Ends the WebRTC session; its streams stay allocated. Also works for sessions from before a server
     * restart. `ended` is false when the camera answers `NOT_FOUND`: an unknown id or another
     * controller's session. Other failures throw.
     */
    camera_stop_stream: {
        /**
         * A `client_session_key` whose `camera_start_stream` is still running cancels that start: it fails
         * with error 7, and `ended` says whether the camera had opened a session that the server then ended.
         */
        requestArgs: { node_id: number | bigint; endpoint_id: number } & CameraSessionReference;
        response: { ended: boolean };
    };
    /**
     * Sends the SDP answer (`ProvideAnswer`) after `camera_start_stream` without `sdp`. The camera's
     * offer arrives as a `webrtc_callback` `offer` event. An unknown session id fails with `NOT_FOUND`.
     */
    camera_provide_answer: {
        requestArgs: {
            node_id: number | bigint;
            endpoint_id: number;
            webrtc_session_id: number;
            sdp: string;
        };
        response: null;
    };
    /**
     * Sends ICE candidates to an existing session (`ProvideIceCandidates`). Entries have the same shape
     * as in a `webrtc_callback` `ice_candidates` event.
     */
    camera_provide_ice_candidates: {
        /**
         * A `client_session_key` whose `camera_start_stream` is still running queues the candidates; they
         * are sent once that command has answered, and this command answers when they were sent.
         */
        requestArgs: {
            node_id: number | bigint;
            endpoint_id: number;
            /** At least one entry. */
            ice_candidates: WebRtcIceCandidate[];
        } & CameraSessionReference;
        response: null;
    };
    camera_snapshot: {
        requestArgs: {
            node_id: number | bigint;
            endpoint_id: number;
            /** Ceiling: a capability larger than this in either dimension is not used. */
            max_resolution?: { width: number; height: number };
            /**
             * The size wanted, such as a thumbnail's. The server uses the smallest capability that reaches
             * it in every stated dimension (within `max_resolution`), or the largest allowed one when none
             * does, and asks the camera for the target fitted into that capability's aspect ratio, so the
             * camera can scale the image down. A camera that cannot scale returns the capability's own
             * size. `degraded` compares each side the target states with the smaller of the target and that
             * capability. Absent: the largest allowed capability.
             */
            resolution?: CameraResolutionTarget;
            /** Image codec name from `camera_get_capabilities`, e.g. "JPEG". */
            codec?: string;
            /**
             * Whether the camera burns its manufacturer watermark into the image. `true` fails with
             * error 102 on a camera without the `Watermark` feature. When unset on a camera with the
             * feature, no watermark is requested and snapshot streams with one are not used. The camera
             * may apply the video stream's setting instead; `camera_get_capabilities` shows the result.
             */
            watermark_enabled?: boolean;
            /** Whether the camera burns an on-screen display into the image. See {@link watermark_enabled} */
            osd_enabled?: boolean;
        };
        response: CameraSnapshotResult;
    };
    /** Deallocates a stream, whoever allocated it. Fails with error 104 while the stream is in use. */
    camera_release_stream: {
        requestArgs: {
            node_id: number | bigint;
            endpoint_id: number;
            kind: 'video' | 'audio' | 'snapshot';
            stream_id: number;
        };
        response: null;
    };
}

/** Utility type to extract request args for a command */
export type ArgsOf<R extends keyof APICommands> = APICommands[R]['requestArgs'];

/** Utility type to extract response type for a command */
export type ResponseOf<R extends keyof APICommands> = APICommands[R]['response'];

/**
 * OHF extension: the camera, the caller's offer or the request rules the stream out; `details.reason`
 * says which. See {@link CAMERA_INCOMPATIBLE_REASONS}
 */
export const CAMERA_STREAM_INCOMPATIBLE_ERROR_CODE = 102;
/** OHF extension: the camera refused the allocation for lack of capacity. */
export const CAMERA_RESOURCE_EXHAUSTED_ERROR_CODE = 103;
/** OHF extension: the stream cannot be released because it is still in use. */
export const CAMERA_STREAM_IN_USE_ERROR_CODE = 104;
/** OHF extension: endpoint does not expose the clusters camera streaming needs. */
export const CAMERA_NOT_SUPPORTED_ERROR_CODE = 105;
/**
 * OHF extension: a camera privacy switch blocks `camera_start_stream` or `camera_snapshot`.
 * `details` are {@link CameraPrivacyModeErrorDetails}.
 */
export const CAMERA_PRIVACY_MODE_ERROR_CODE = 106;
