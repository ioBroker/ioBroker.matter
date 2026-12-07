import { isCameraOwner } from '../matter/camera/CameraService';

/**
 * The `cameraOwner` an admin page states in the data of its `subscribeOnInstance` call. `payload` is the payload of
 * the socket adapter's `clientSubscribe` message, `{ type, sid, data }`, with the page's data in `data`.
 */
export function cameraOwnerOfSubscription(payload: unknown): string | undefined {
    if (typeof payload !== 'object' || payload === null || !('data' in payload)) {
        return undefined;
    }
    const { data } = payload;
    if (typeof data !== 'object' || data === null || !('cameraOwner' in data)) {
        return undefined;
    }
    return isCameraOwner(data.cameraOwner) ? data.cameraOwner : undefined;
}

/** Why js-controller ended a GUI subscription. */
export type GuiUnsubscribeReason = 'client' | 'disconnect' | 'clientSubscribeError' | 'timeout';

/** How long a page whose socket closed keeps its camera sessions; a page that reconnects subscribes again in time. */
export const CAMERA_OWNER_GRACE_MS = 20_000;

export interface GuiSubscriptionsOptions {
    /** Ends the camera sessions of `owner`, or of every page without one. Must not throw. */
    releaseCameraSessions(owner?: string): void;
    /** Runs `work` once after `ms`; the returned function cancels it. */
    schedule(work: () => void, ms: number): () => void;
}

/**
 * The admin pages subscribed to the GUI messages of this instance. A page that states a camera owner id owns the
 * camera sessions it starts under that id. They end when the page's last subscription goes: at once when the page
 * unsubscribed or its heartbeat expired, after {@link CAMERA_OWNER_GRACE_MS} when its socket closed. When no page
 * is left, the sessions of every page end the same way.
 */
export class GuiSubscriptions {
    readonly #options: GuiSubscriptionsOptions;
    readonly #cameraOwners = new Map<string, string | undefined>();
    /** Keyed by owner; `undefined` is the release of every page's sessions. */
    readonly #pendingReleases = new Map<string | undefined, () => void>();

    constructor(options: GuiSubscriptionsOptions) {
        this.#options = options;
    }

    get size(): number {
        return this.#cameraOwners.size;
    }

    get clientIds(): string[] {
        return [...this.#cameraOwners.keys()];
    }

    /** js-controller calls this once per client id; a heartbeat refresh does not reach the adapter. */
    subscribe(clientId: string, cameraOwner: string | undefined): void {
        this.#cameraOwners.set(clientId, cameraOwner);
        this.#cancelRelease(undefined);
        if (cameraOwner !== undefined) {
            this.#cancelRelease(cameraOwner);
        }
    }

    unsubscribe(clientId: string, reason: GuiUnsubscribeReason): void {
        if (!this.#cameraOwners.has(clientId)) {
            return;
        }
        const owner = this.#cameraOwners.get(clientId);
        this.#cameraOwners.delete(clientId);
        const delayed = reason === 'disconnect' || reason === 'clientSubscribeError';
        if (owner !== undefined && ![...this.#cameraOwners.values()].includes(owner)) {
            this.#release(owner, delayed);
        }
        if (this.#cameraOwners.size === 0) {
            this.#release(undefined, delayed);
        }
    }

    /** Cancels the pending releases, for the adapter's unload, which ends every session itself. */
    close(): void {
        for (const cancel of this.#pendingReleases.values()) {
            cancel();
        }
        this.#pendingReleases.clear();
    }

    #release(owner: string | undefined, delayed: boolean): void {
        if (!delayed) {
            this.#options.releaseCameraSessions(owner);
            return;
        }
        const cancel = this.#options.schedule(() => {
            this.#pendingReleases.delete(owner);
            this.#options.releaseCameraSessions(owner);
        }, CAMERA_OWNER_GRACE_MS);
        this.#pendingReleases.set(owner, cancel);
    }

    #cancelRelease(owner: string | undefined): void {
        this.#pendingReleases.get(owner)?.();
        this.#pendingReleases.delete(owner);
    }
}
