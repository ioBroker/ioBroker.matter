import type { AdminConnection } from '@iobroker/gui-components';

import {
    CAMERA_COMMAND_MESSAGES,
    type CameraCommandName,
    type CameraCommands,
    type CameraSessionEndedData,
    type CameraStreamEvictedData,
    type WebRtcCallbackData,
} from './cameraTypes';

/** A camera event as the backend sends it with `sendToGui`. */
export interface CameraGuiEvent {
    command: 'cameraEvent';
    event: 'webrtc_callback' | 'camera_session_ended' | 'camera_stream_evicted';
    /** The page that owns the session; absent for events every page may act on. */
    owner?: string;
    data: Record<string, unknown>;
}

/** A camera command the backend refused, with the error code and details of the matterjs-server API. */
export class CameraCommandError extends Error {
    readonly errorCode: number;
    /** The parsed `details` of errors 102 to 106, `null` for other errors. */
    readonly details: Record<string, any> | null;

    constructor(message: string, errorCode: number, details?: string) {
        super(message);
        this.name = 'CameraCommandError';
        this.errorCode = errorCode;
        let parsed: unknown = null;
        if (details) {
            try {
                parsed = JSON.parse(details);
            } catch {
                parsed = null;
            }
        }
        this.details = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, any>) : null;
    }
}

type Listener<T> = (data: T) => void;

/** The backend's answer to a `controllerCamera*` message. */
interface CameraMessageResponse {
    result?: unknown;
    error?: string;
    errorCode?: number;
    /** JSON with the details of errors 102 to 106 */
    details?: string;
}

function randomId(): string {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The camera commands and events of the adapter's controller, for one admin page.
 *
 * Takes the place of the matterjs-server `MatterClient` in the ported dashboard code: commands go as
 * `controllerCamera*` messages, and the events arrive through the page's instance subscription. Every page has its
 * own `owner` id, which the backend records for the sessions the page starts, so a page ignores the events of
 * sessions that other pages own.
 */
export class CameraClient {
    readonly owner = `gui-${randomId()}`;
    readonly #socket: AdminConnection;
    readonly #instance: number;
    readonly #webRtcCallbacks = new Set<Listener<WebRtcCallbackData>>();
    readonly #sessionEnded = new Set<Listener<CameraSessionEndedData>>();
    readonly #streamEvicted = new Set<Listener<CameraStreamEvictedData>>();
    #keyCount = 0;

    constructor(socket: AdminConnection, instance: number) {
        this.#socket = socket;
        this.#instance = instance;
    }

    /** A `client_session_key` no other page uses: the backend shares one key space across pages. */
    nextSessionKey(): string {
        return `${this.owner}-${++this.#keyCount}`;
    }

    async sendCommand<C extends CameraCommandName>(
        command: C,
        args: CameraCommands[C]['args'],
    ): Promise<CameraCommands[C]['result']> {
        const response: CameraMessageResponse | null | undefined = await this.#socket.sendTo(
            `matter.${this.#instance}`,
            CAMERA_COMMAND_MESSAGES[command],
            { owner: this.owner, args },
        );
        if (!response) {
            throw new CameraCommandError(`No answer to ${command}`, 0);
        }
        if (response.error) {
            throw new CameraCommandError(response.error, response.errorCode ?? 0, response.details);
        }
        return response.result as CameraCommands[C]['result'];
    }

    addWebRtcCallbackListener(listener: Listener<WebRtcCallbackData>): () => void {
        this.#webRtcCallbacks.add(listener);
        return () => this.#webRtcCallbacks.delete(listener);
    }

    addCameraSessionEndedListener(listener: Listener<CameraSessionEndedData>): () => void {
        this.#sessionEnded.add(listener);
        return () => this.#sessionEnded.delete(listener);
    }

    addCameraStreamEvictedListener(listener: Listener<CameraStreamEvictedData>): () => void {
        this.#streamEvicted.add(listener);
        return () => this.#streamEvicted.delete(listener);
    }

    /** Hands an event of the backend to the listeners; events of sessions another page owns are dropped. */
    dispatch(event: CameraGuiEvent): void {
        if (event.owner !== undefined && event.owner !== this.owner) {
            return;
        }
        switch (event.event) {
            case 'webrtc_callback':
                CameraClient.#emit(this.#webRtcCallbacks, event.data as unknown as WebRtcCallbackData);
                break;
            case 'camera_session_ended':
                // The page that ended the session has its own answer
                if (event.data.requested_by === this.owner) {
                    return;
                }
                CameraClient.#emit(this.#sessionEnded, event.data as unknown as CameraSessionEndedData);
                break;
            case 'camera_stream_evicted':
                CameraClient.#emit(this.#streamEvicted, event.data as unknown as CameraStreamEvictedData);
                break;
        }
    }

    static #emit<T>(listeners: Set<Listener<T>>, data: T): void {
        for (const listener of [...listeners]) {
            try {
                listener(data);
            } catch (error) {
                console.warn('[camera] event listener failed', error);
            }
        }
    }
}
