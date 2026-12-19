// Ported from matter-js/matterjs-server (dashboard `components/webrtc-stream-view.ts`), Apache-2.0,
// Copyright 2025-2026 Open Home Foundation.
// SPDX-License-Identifier: Apache-2.0
//
// Upstream this logic lives in a Lit element; here it is a plain class the React camera dialog drives. The browser
// is the WebRTC peer of the camera: the backend allocates the streams and relays the signalling, the media flows
// between the camera and this page.

import { I18n } from '@iobroker/gui-components';

import { CameraCommandError, type CameraClient } from './CameraClient';
import {
    buildSnapshotOverlays,
    buildVideoRequest,
    cameraErrorText,
    type CameraQualityBadge,
    type CameraStreamRef,
    type CameraTalkbackMode,
    cameraTalkbackMode,
    microphoneUnavailableReason,
    snapshotMimeType,
    streamQualityBadges,
    streamsToRelease,
} from './cameraApi';
import {
    CAMERA_STREAM_IN_USE_ERROR_CODE,
    type CameraCapabilitiesResult,
    type CameraNodeId,
    type CameraResolution,
    type CameraSessionEndedData,
    type CameraStartStreamResult,
    type CameraStreamEvictedData,
    type WebRtcAnswerData,
    type WebRtcCallbackData,
    type WebRtcIceCandidate,
    type WebRtcIceCandidatesData,
    type WebRtcOfferData,
} from './cameraTypes';

export type StreamState = 'idle' | 'connecting' | 'streaming' | 'error';

export interface CameraSnapshot {
    dataUri: string;
    resolution: CameraResolution;
    degraded: boolean;
}

interface CameraSession {
    id: number;
    result: CameraStartStreamResult;
}

/** One `start()`: everything it created, torn down together and never touched by another attempt. */
class StreamAttempt {
    /** Names the session in `camera_start_stream`, so its events and commands need no session id. */
    readonly key: string;
    session: CameraSession | null = null;
    /** Set when the camera or another page ended the session, so teardown must not end it again. */
    sessionEnded = false;
    /** One answered `camera_stop_stream` by key ends the session or cancels its start. */
    stopAnswered = false;
    /** The backend answered the start with an error, so no session exists to stop. */
    startRefused = false;
    releasable = new Array<CameraStreamRef>();
    /**
     * Candidates not sent yet. They wait until `camera_start_stream` is sent, since the key names no session
     * before that. They also wait while an earlier send is unanswered, so candidates the browser reports one
     * by one go out in few commands.
     */
    readonly localCandidates = new Array<WebRtcIceCandidate>();
    sendingCandidates = false;
    /** The camera's candidates received before its answer was applied. */
    readonly remoteCandidates = new Array<WebRtcIceCandidate>();
    stopSignalling: (() => void) | null = null;
    starting: Promise<unknown> | null = null;
    /** Resolves once the streams known at teardown are ended and released. */
    stopped: Promise<void> | null = null;
    /** Also covers a session that a `camera_start_stream` still in flight at teardown opens later. */
    settled: Promise<void> | null = null;
    /** Set only when the offer asked the camera for talkback. */
    talkTransceiver: RTCRtpTransceiver | null = null;
    talkbackMode: CameraTalkbackMode | null = null;
    micTrack: MediaStreamTrack | null = null;
    /** Bumped by every talk change and by teardown, so a microphone granted after either is stopped at once. */
    talkRequest = 0;

    constructor(
        readonly client: CameraClient,
        readonly pc: RTCPeerConnection,
    ) {
        this.key = client.nextSessionKey();
    }
}

export interface WebRtcStreamOptions {
    client: CameraClient;
    nodeId: CameraNodeId;
    endpointId: number;
    liveViewSupported: boolean;
    /** The element the stream plays in; looked up on use, as React may replace it. */
    video: () => HTMLVideoElement | null;
    onStateChange: (state: StreamState, errorMessage: string | null) => void;
    /** Talking became available or unavailable, or started or stopped. */
    onTalkChange: () => void;
}

/** The live view and the snapshots of one camera endpoint. */
export class WebRtcStream {
    readonly #options: WebRtcStreamOptions;

    capabilities: CameraCapabilitiesResult | null = null;
    /** Upper bound for the video stream; null lets the backend choose. */
    resolution: CameraResolution | null = null;
    watermarkEnabled = false;
    osdEnabled = false;
    /** Upper bound for snapshots; null lets the backend choose. */
    snapshotResolution: CameraResolution | null = null;

    #state: StreamState = 'idle';
    #attempt: StreamAttempt | null = null;
    readonly #retiring = new Set<StreamAttempt>();
    readonly #ownSnapshotStreams = new Set<number>();
    #stopCameraEvents: (() => void) | null = null;
    #snapshotChain: Promise<unknown> = Promise.resolve();
    #userMuted = true;

    constructor(options: WebRtcStreamOptions) {
        this.#options = options;
    }

    get state(): StreamState {
        return this.#state;
    }

    get videoStreamId(): number | null {
        return this.#attempt?.session?.result.video?.stream_id ?? null;
    }

    get audioOnlySession(): boolean {
        const result = this.#attempt?.session?.result;
        return result !== undefined && result.video === null && result.audio !== null;
    }

    get qualityBadges(): CameraQualityBadge[] {
        return streamQualityBadges(this.#attempt?.session?.result.video ?? null);
    }

    /** The user's choice; a half-duplex camera's audio is also muted while talking. */
    get muted(): boolean {
        return this.#userMuted;
    }

    setMuted(muted: boolean): void {
        this.#userMuted = muted;
        this.#applyPlaybackMute();
    }

    get talkAvailable(): boolean {
        return this.#attempt !== null && talkNegotiated(this.#attempt);
    }

    get talking(): boolean {
        return this.#attempt?.micTrack != null;
    }

    get talkMutesPlayback(): boolean {
        return this.#attempt?.talkbackMode === 'HalfDuplex';
    }

    /**
     * Rejects when talking is not available or the microphone cannot be captured or sent; the stream is then
     * not talking. Switching off rejects only when the sender cannot be cleared, after the microphone stopped.
     */
    async setTalking(talking: boolean): Promise<void> {
        const attempt = this.#attempt;
        const sender = attempt?.talkTransceiver?.sender;
        if (!talking) {
            if (attempt) {
                await this.#releaseMicrophone(attempt);
            }
            return;
        }
        if (!attempt || !sender || !talkNegotiated(attempt)) {
            throw new Error(I18n.t('Talking is not available for this stream'));
        }
        if (attempt.micTrack) {
            return;
        }
        const unavailable = microphoneUnavailableReason();
        if (unavailable !== null) {
            throw new Error(unavailable);
        }
        const request = ++attempt.talkRequest;

        let media: MediaStream;
        try {
            media = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (err) {
            if (attempt.talkRequest === request) {
                throw err;
            }
            return;
        }
        const track = media.getAudioTracks()[0];
        const current = attempt.talkRequest === request;
        if (!current || !track) {
            for (const captured of media.getTracks()) {
                captured.stop();
            }
            if (current) {
                throw new Error(I18n.t('No microphone found'));
            }
            return;
        }
        attempt.micTrack = track;
        // The browser ends the track when the device goes away or the permission is revoked.
        track.addEventListener('ended', () => this.#releaseMicrophoneIf(attempt, track), { once: true });
        this.#applyPlaybackMute();
        this.#options.onTalkChange();
        try {
            await sender.replaceTrack(track);
        } catch (err) {
            this.#releaseMicrophoneIf(attempt, track);
            throw err;
        }
    }

    #releaseMicrophoneIf(attempt: StreamAttempt, track: MediaStreamTrack): void {
        if (attempt.micTrack !== track) {
            return;
        }
        this.#releaseMicrophone(attempt)?.catch(warnSenderNotCleared);
    }

    /**
     * Stops the live microphone. On the current attempt it also announces the change (unless `announce` is
     * false) and clears the sender, returning that call; null when nothing was live or the attempt is retired.
     */
    #releaseMicrophone(attempt: StreamAttempt, announce = true): Promise<void> | null {
        attempt.talkRequest++;
        const track = attempt.micTrack;
        if (!track) {
            return null;
        }
        attempt.micTrack = null;
        track.stop();
        this.#applyPlaybackMute();
        const sender = attempt.talkTransceiver?.sender;
        if (this.#attempt !== attempt || !sender) {
            return null;
        }
        if (announce) {
            this.#options.onTalkChange();
        }
        return sender.replaceTrack(null);
    }

    #applyPlaybackMute(): void {
        const attempt = this.#attempt;
        const halfDuplexTalking = attempt?.micTrack != null && attempt.talkbackMode === 'HalfDuplex';
        const video = this.#options.video();
        if (video) {
            video.muted = this.#userMuted || halfDuplexTalking;
        }
    }

    /** Ends the live view and releases the snapshot streams of this page; for when the dialog closes. */
    async dispose(): Promise<void> {
        try {
            await this.stop();
            await this.releaseSnapshotStreams();
        } finally {
            this.#stopCameraEvents?.();
            this.#stopCameraEvents = null;
        }
    }

    async start(): Promise<void> {
        if (!this.#options.liveViewSupported) {
            this.#fireStateChange('error', I18n.t('Live view is not supported on this device'));
            return;
        }
        const { client } = this.#options;
        if (this.#attempt) {
            return;
        }

        let pc: RTCPeerConnection;
        try {
            pc = new RTCPeerConnection({ iceServers: [] });
        } catch (err) {
            this.#fireStateChange('error', cameraErrorText(err));
            return;
        }
        const attempt = new StreamAttempt(client, pc);
        this.#attempt = attempt;
        this.#fireStateChange('connecting', null);
        this.#ensureCameraEvents(client);

        try {
            // A retiring attempt may still hold encoders or be opening a late session on this camera.
            await Promise.all([...this.#retiring].map(retiring => retiring.settled ?? Promise.resolve()));
            if (this.#attempt !== attempt) {
                return;
            }

            const video = buildVideoRequest(this.capabilities, {
                maxResolution: this.resolution,
                watermarkEnabled: this.watermarkEnabled,
                osdEnabled: this.osdEnabled,
            });
            if (video !== false) {
                pc.addTransceiver('video', { direction: 'recvonly' });
            }
            const talkbackMode = cameraTalkbackMode(this.capabilities);
            const audio = pc.addTransceiver('audio', { direction: talkbackMode ? 'sendrecv' : 'recvonly' });
            if (talkbackMode) {
                attempt.talkTransceiver = audio;
                attempt.talkbackMode = talkbackMode;
            }

            pc.onicecandidate = ev => {
                // The null event ends gathering for all m-lines and carries no m-line to send. The empty
                // candidate before it ends one m-line and is sent: §11.5.6.6 names ending gathering as a use.
                if (ev.candidate === null) {
                    return;
                }
                attempt.localCandidates.push({
                    candidate: ev.candidate.candidate,
                    sdpMid: ev.candidate.sdpMid,
                    sdpMLineIndex: ev.candidate.sdpMLineIndex,
                });
                void this.#sendLocalIceCandidates(attempt);
            };
            pc.onconnectionstatechange = () => {
                console.log('[camera] connectionState ->', pc.connectionState);
                // ICE never connected, or the backend ended the session while this page missed the event
                if (pc.connectionState === 'failed') {
                    const failure = new Error(
                        I18n.t('The connection to the camera failed. Is the camera reachable from this browser?'),
                    );
                    this.#fail(attempt, 'connection failed', failure).catch(error =>
                        console.warn('[camera] stopping the failed stream failed', error),
                    );
                }
            };
            pc.ontrack = ev => {
                const videoElement = this.#options.video();
                if (!videoElement) {
                    return;
                }
                // Cameras may put each track in its own MediaStream, so ev.streams[0] differs per track and
                // assigning it directly would let the audio stream replace the video stream.
                const existing = videoElement.srcObject instanceof MediaStream ? videoElement.srcObject : null;
                const stream = existing ?? new MediaStream();
                if (!stream.getTracks().includes(ev.track)) {
                    stream.addTrack(ev.track);
                }
                if (videoElement.srcObject !== stream) {
                    videoElement.srcObject = stream;
                }
            };

            attempt.stopSignalling = client.addWebRtcCallbackListener(event => this.#onWebRtcCallback(attempt, event));

            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            const sdp = pc.localDescription?.sdp;
            if (!sdp) {
                throw new Error('Failed to create local SDP offer');
            }
            if (this.#attempt !== attempt) {
                return;
            }

            const starting = client.sendCommand('camera_start_stream', {
                node_id: this.#options.nodeId,
                endpoint_id: this.#options.endpointId,
                stream_usage: 'LiveView',
                sdp,
                ...(video === undefined ? {} : { video }),
                ...(attempt.talkbackMode === null ? {} : { talkback: true }),
                client_session_key: attempt.key,
            });
            attempt.starting = starting;
            void this.#sendLocalIceCandidates(attempt);
            const result = await starting;
            attempt.session = { id: result.webrtc_session_id, result };
            attempt.releasable = streamsToRelease(result);
            if (this.#attempt !== attempt) {
                await attempt.settled;
                return;
            }
        } catch (err) {
            // Any other failure (a timeout, a lost answer) may leave a session the key can still end.
            if (attempt.session === null && err instanceof CameraCommandError) {
                attempt.startRefused = true;
            }
            await this.#fail(attempt, 'start failed', err);
        }
    }

    /** Ends the current attempt and waits for every attempt already being ended. */
    async stop(): Promise<void> {
        const stopped = this.#retireCurrent();
        await Promise.all([stopped, ...[...this.#retiring].map(retiring => retiring.stopped ?? Promise.resolve())]);
    }

    takeSnapshot(): Promise<CameraSnapshot> {
        return this.#runSerialized(() => this.#takeSnapshot());
    }

    /** Releases the snapshot streams this page's own captures allocated. */
    releaseSnapshotStreams(): Promise<void> {
        return this.#runSerialized(async () => {
            const { client } = this.#options;
            for (const streamId of [...this.#ownSnapshotStreams]) {
                this.#ownSnapshotStreams.delete(streamId);
                await this.#release(client, { kind: 'snapshot', stream_id: streamId });
            }
        });
    }

    #runSerialized<T>(op: () => Promise<T>): Promise<T> {
        const run = this.#snapshotChain.then(op, op);
        this.#snapshotChain = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    async #takeSnapshot(): Promise<CameraSnapshot> {
        const { client } = this.#options;
        this.#ensureCameraEvents(client);
        const result = await client.sendCommand('camera_snapshot', {
            node_id: this.#options.nodeId,
            endpoint_id: this.#options.endpointId,
            ...(this.snapshotResolution ? { max_resolution: this.snapshotResolution } : {}),
            ...buildSnapshotOverlays(this.capabilities, {
                watermarkEnabled: this.watermarkEnabled,
                osdEnabled: this.osdEnabled,
            }),
        });
        if (result.provenance === 'allocated') {
            this.#ownSnapshotStreams.add(result.stream_id);
        }
        return {
            dataUri: `data:${snapshotMimeType(result.codec)};base64,${result.data}`,
            resolution: result.resolution,
            degraded: result.degraded,
        };
    }

    /**
     * Detaches the current attempt at once, so a newer `start()` can take over, and ends its session in the
     * background.
     */
    #retireCurrent(): Promise<void> {
        const attempt = this.#attempt;
        if (!attempt) {
            return Promise.resolve();
        }
        this.#attempt = null;
        void this.#releaseMicrophone(attempt);
        attempt.stopSignalling?.();
        attempt.stopSignalling = null;
        attempt.pc.close();
        const video = this.#options.video();
        if (video?.srcObject) {
            video.srcObject = null;
        }
        if (this.#state === 'connecting' || this.#state === 'streaming') {
            this.#fireStateChange('idle', null);
        }

        const lateStart = attempt.session === null ? attempt.starting : null;
        const stopped = this.#endAttemptSession(attempt);
        attempt.stopped = stopped;
        attempt.settled = (
            lateStart
                ? stopped
                      .then(() => lateStart)
                      .then(
                          () => this.#endAttemptSession(attempt),
                          // A start that fails leaves nothing to end; the start path reports it.
                          () => undefined,
                      )
                : stopped
        ).finally(() => this.#retiring.delete(attempt));
        this.#retiring.add(attempt);
        return stopped;
    }

    /** Reports a failure of the current attempt and ends it; a retired attempt's failure is only logged. */
    async #fail(attempt: StreamAttempt, what: string, err: unknown): Promise<void> {
        console.warn(`[camera] ${what}`, err);
        if (this.#attempt !== attempt) {
            return;
        }
        this.#fireStateChange('error', cameraErrorText(err));
        await this.#retireCurrent();
    }

    #ensureCameraEvents(client: CameraClient): void {
        if (this.#stopCameraEvents) {
            return;
        }
        const stopEnded = client.addCameraSessionEndedListener(data => this.#onSessionEnded(data));
        const stopEvicted = client.addCameraStreamEvictedListener(data => this.#onStreamEvicted(data));
        this.#stopCameraEvents = () => {
            stopEnded();
            stopEvicted();
        };
    }

    #isThisCamera(data: { node_id: CameraNodeId; endpoint_id: number }): boolean {
        return String(data.node_id) === String(this.#options.nodeId) && data.endpoint_id === this.#options.endpointId;
    }

    #onSessionEnded(data: CameraSessionEndedData): void {
        const attempt = this.#attempt;
        if (!attempt || !this.#isThisCamera(data) || data.client_session_key !== attempt.key) {
            return;
        }
        attempt.sessionEnded = true;
        this.#retireCurrent().catch(err => console.warn('[camera] stop after session end failed', err));
    }

    #onStreamEvicted(data: CameraStreamEvictedData): void {
        if (!this.#isThisCamera(data)) {
            return;
        }
        if (data.kind === 'snapshot') {
            this.#ownSnapshotStreams.delete(data.stream_id);
        }
        for (const attempt of [this.#attempt, ...this.#retiring]) {
            if (!attempt) {
                continue;
            }
            attempt.releasable = attempt.releasable.filter(
                stream => stream.kind !== data.kind || stream.stream_id !== data.stream_id,
            );
        }
    }

    /** Also cancels a `camera_start_stream` still running, which then fails. */
    async #endAttemptSession(attempt: StreamAttempt): Promise<void> {
        const { client } = attempt;
        if (attempt.starting === null || attempt.startRefused) {
            return;
        }
        if (!attempt.sessionEnded && !attempt.stopAnswered) {
            try {
                await client.sendCommand('camera_stop_stream', {
                    node_id: this.#options.nodeId,
                    endpoint_id: this.#options.endpointId,
                    client_session_key: attempt.key,
                });
                attempt.stopAnswered = true;
            } catch (err) {
                console.warn('[camera] camera_stop_stream failed', err);
            }
        }
        // Read after the stop, so a stream evicted meanwhile is not released.
        const releasable = attempt.releasable;
        attempt.releasable = new Array<CameraStreamRef>();
        for (const stream of releasable) {
            await this.#release(client, stream);
        }
    }

    async #release(client: CameraClient, stream: CameraStreamRef): Promise<void> {
        try {
            await client.sendCommand('camera_release_stream', {
                node_id: this.#options.nodeId,
                endpoint_id: this.#options.endpointId,
                ...stream,
            });
        } catch (err) {
            const inUse = err instanceof CameraCommandError && err.errorCode === CAMERA_STREAM_IN_USE_ERROR_CODE;
            const log = inUse ? console.info : console.warn;
            log(`[camera] ${stream.kind} stream ${stream.stream_id} not released`, err);
        }
    }

    #onWebRtcCallback(attempt: StreamAttempt, event: WebRtcCallbackData): void {
        if (!this.#isThisCamera(event) || event.client_session_key !== attempt.key) {
            return;
        }
        this.#handleSignalling(attempt, event).catch(err =>
            console.warn('[camera] signalling failed', event.event_type, err),
        );
    }

    async #handleSignalling(attempt: StreamAttempt, event: WebRtcCallbackData): Promise<void> {
        if (this.#attempt !== attempt) {
            return;
        }
        switch (event.event_type) {
            case 'answer':
                return this.#handleAnswer(attempt, event.data);
            case 'ice_candidates':
                return handleRemoteIceCandidates(attempt, event.data);
            case 'offer':
                return this.#handleOffer(attempt, event.webrtc_session_id, event.data);
        }
    }

    async #handleAnswer(attempt: StreamAttempt, data: WebRtcAnswerData | null): Promise<void> {
        if (!data) {
            return;
        }
        try {
            await attempt.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        } catch (err) {
            return this.#fail(attempt, 'applying the answer failed', err);
        }
        if (this.#attempt !== attempt) {
            return;
        }
        await addRemoteIceCandidates(attempt.pc, attempt.remoteCandidates.splice(0));
        if (this.#attempt === attempt) {
            this.#fireStateChange('streaming', null);
        }
    }

    /**
     * A camera re-offer on an established session; answered through `camera_provide_answer`. An offer the
     * browser refuses leaves the session as it was; once it is applied, the camera waits for an answer, so
     * a failure after that ends the session.
     */
    async #handleOffer(attempt: StreamAttempt, webRtcSessionId: number, data: WebRtcOfferData | null): Promise<void> {
        const { client, pc } = attempt;
        if (!data) {
            return;
        }
        if (pc.signalingState !== 'stable') {
            console.info('[camera] camera offer ignored in signaling state', pc.signalingState);
            return;
        }
        const wasAvailable = talkNegotiated(attempt);
        await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
        try {
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            const available = talkNegotiated(attempt);
            const released = available ? null : this.#releaseMicrophone(attempt, false);
            released?.catch(warnSenderNotCleared);
            if (this.#attempt === attempt && (released !== null || available !== wasAvailable)) {
                this.#options.onTalkChange();
            }
            const sdp = pc.localDescription?.sdp;
            if (!sdp) {
                throw new Error('Failed to create local SDP answer');
            }
            await client.sendCommand('camera_provide_answer', {
                node_id: this.#options.nodeId,
                endpoint_id: this.#options.endpointId,
                webrtc_session_id: webRtcSessionId,
                sdp,
            });
        } catch (err) {
            await this.#fail(attempt, 'answering the camera offer failed', err);
        }
    }

    /**
     * Sends all held candidates in one command, one command at a time, until none are held. Does nothing before
     * `camera_start_stream` is sent, while a send is unanswered, or once the attempt is retired (a refused start
     * retires it at once). A failed send is logged and its candidates are not sent again. Never rejects.
     */
    async #sendLocalIceCandidates(attempt: StreamAttempt): Promise<void> {
        if (attempt.sendingCandidates) {
            return;
        }
        attempt.sendingCandidates = true;
        try {
            while (attempt.starting !== null && attempt.stopped === null && attempt.localCandidates.length > 0) {
                try {
                    await attempt.client.sendCommand('camera_provide_ice_candidates', {
                        node_id: this.#options.nodeId,
                        endpoint_id: this.#options.endpointId,
                        client_session_key: attempt.key,
                        ice_candidates: attempt.localCandidates.splice(0),
                    });
                } catch (err) {
                    console.warn('[camera] sending ICE candidates failed', err);
                }
            }
        } finally {
            attempt.sendingCandidates = false;
        }
    }

    #fireStateChange(state: StreamState, errorMessage: string | null): void {
        this.#state = state;
        this.#options.onStateChange(state, errorMessage);
    }
}

/** Talkback was offered, the camera accepted it and the browser negotiated a sending audio track. */
function talkNegotiated(attempt: StreamAttempt): boolean {
    const direction = attempt.talkTransceiver?.currentDirection;
    return (direction === 'sendrecv' || direction === 'sendonly') && attempt.session?.result.talkback === true;
}

/** The camera's candidates wait for its answer: the browser refuses them before the remote description. */
async function handleRemoteIceCandidates(attempt: StreamAttempt, data: WebRtcIceCandidatesData | null): Promise<void> {
    const candidates = data?.ice_candidates ?? [];
    if (attempt.pc.remoteDescription === null) {
        attempt.remoteCandidates.push(...candidates);
        return;
    }
    await addRemoteIceCandidates(attempt.pc, candidates);
}

async function addRemoteIceCandidates(pc: RTCPeerConnection, candidates: WebRtcIceCandidate[]): Promise<void> {
    for (const candidate of candidates) {
        try {
            await pc.addIceCandidate(candidate);
        } catch (err) {
            console.warn('[camera] failed to add remote ICE candidate', err, candidate);
        }
    }
}

function warnSenderNotCleared(err: unknown): void {
    console.warn('[camera] clearing the microphone from the sender failed', err);
}
