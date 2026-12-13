import type { AdminConnection } from '@iobroker/gui-components';

import type { CameraGuiEvent } from '../../types';
import {
    CAMERA_COMMAND_MESSAGES,
    type CameraCommandName,
    type CameraCommands,
    type CameraSessionEndedData,
    type CameraStreamEvictedData,
    type WebRtcCallbackData,
} from './cameraTypes';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A camera command the backend refused, with the error code and details of the matterjs-server API. */
export class CameraCommandError extends Error {
    readonly errorCode: number;
    /** The parsed `details` of errors 102 to 106, `null` for other errors. */
    readonly details: Readonly<Record<string, unknown>> | null;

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
        this.details = isRecord(parsed) ? parsed : null;
    }
}

type Listener<T> = (data: T) => void;

/** The backend's answer to a `controllerCamera*` message; `R` is the result type of the matterjs-server API. */
type CameraMessageResponse<R> =
    | { result: R }
    | {
          error: string;
          errorCode?: number;
          /** JSON with the details of errors 102 to 106 */
          details?: string;
      };

function randomId(): string {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The `owner` id of one admin page; the page states it in its instance subscription and in every camera command. */
export function newCameraOwner(): string {
    return `gui-${randomId()}`;
}

/**
 * The camera commands and events of the adapter's controller, for one admin page.
 *
 * Takes the place of the matterjs-server `MatterClient` in the ported dashboard code: commands go as
 * `controllerCamera*` messages, and the events arrive through the page's instance subscription. Every page has its
 * own `owner` id, which the backend records for the sessions the page starts, so a page ignores the events of
 * sessions that other pages own. The backend ends a page's sessions when the subscription with its owner id ends.
 */
export class CameraClient {
    readonly owner: string;
    readonly #socket: AdminConnection;
    readonly #instance: number;
    readonly #webRtcCallbacks = new Set<Listener<WebRtcCallbackData>>();
    readonly #sessionEnded = new Set<Listener<CameraSessionEndedData>>();
    readonly #streamEvicted = new Set<Listener<CameraStreamEvictedData>>();
    #keyCount = 0;

    constructor(socket: AdminConnection, instance: number, owner: string) {
        this.#socket = socket;
        this.#instance = instance;
        this.owner = owner;
    }

    /** A `client_session_key` no other page uses: the backend shares one key space across pages. */
    nextSessionKey(): string {
        return `${this.owner}-${++this.#keyCount}`;
    }

    /**
     * @throws {CameraCommandError} when the backend refused the command
     * @throws {Error} when no answer came, so the command may still have taken effect
     */
    async sendCommand<C extends CameraCommandName>(
        command: C,
        args: CameraCommands[C]['args'],
    ): Promise<CameraCommands[C]['result']> {
        // The backend answers each command with the result type of the matterjs-server API; it is not checked here.
        const response = await this.#socket.sendTo<CameraMessageResponse<CameraCommands[C]['result']> | null>(
            `matter.${this.#instance}`,
            CAMERA_COMMAND_MESSAGES[command],
            { owner: this.owner, args },
        );
        // The ws client answers with the string 'timeout' when the backend did not answer in time.
        if (!response || typeof response !== 'object') {
            throw new Error(`No answer to ${command}`);
        }
        if ('error' in response) {
            throw new CameraCommandError(response.error, response.errorCode ?? 0, response.details);
        }
        return response.result;
    }

    /** Ends every session of this page without waiting for the answer, for a page that is going away. */
    releaseAll(): void {
        this.sendCommand('release_owner', {}).catch(error => console.warn('[camera] release_owner failed', error));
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
                CameraClient.#emit(this.#webRtcCallbacks, event.data);
                break;
            case 'camera_session_ended':
                // The page that ended the session has its own answer
                if (event.data.requested_by === this.owner) {
                    return;
                }
                CameraClient.#emit(this.#sessionEnded, event.data);
                break;
            case 'camera_stream_evicted':
                CameraClient.#emit(this.#streamEvicted, event.data);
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
