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

/**
 * The admin pages subscribed to the GUI messages of this instance. A page that states a camera owner id owns the
 * camera sessions it starts under that id, so they end when its last subscription goes.
 */
export class GuiSubscriptions {
    readonly #cameraOwners = new Map<string, string | undefined>();

    get size(): number {
        return this.#cameraOwners.size;
    }

    get clientIds(): string[] {
        return [...this.#cameraOwners.keys()];
    }

    /** @returns true when the client was not subscribed before */
    subscribe(clientId: string, cameraOwner: string | undefined): boolean {
        const known = this.#cameraOwners.has(clientId);
        if (!known || cameraOwner !== undefined) {
            this.#cameraOwners.set(clientId, cameraOwner);
        }
        return !known;
    }

    /**
     * @returns the camera owner of the client when no other client states it: a page that reconnected has a new
     *   client id before its old one times out, and keeps its sessions.
     */
    unsubscribe(clientId: string): string | undefined {
        const owner = this.#cameraOwners.get(clientId);
        this.#cameraOwners.delete(clientId);
        if (owner === undefined || [...this.#cameraOwners.values()].includes(owner)) {
            return undefined;
        }
        return owner;
    }
}
