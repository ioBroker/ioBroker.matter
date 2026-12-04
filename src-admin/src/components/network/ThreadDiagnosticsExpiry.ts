/**
 * Lifetime tracking for Thread diagnostics batches. Ported from the expiry part of upstream
 * matterjs-server `BorderRouterStore` (#1073).
 */

import type { ThreadDiagnosticsBatch } from './NetworkTypes';

/** setTimeout stores its delay in a signed 32-bit int; anything larger wraps to "fire now". */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Elapsed-time clock for batch lifetimes. A batch says how long it stays current, so measuring it
 * on the wall clock would let an NTP step or a manual clock change expire or revive every held
 * batch at once.
 */
export function monotonicNow(): number {
    return performance.now();
}

/**
 * Records when each held diagnostics batch stops being current, keyed by uppercase extPanId hex.
 *
 * A batch states how long it stays current ({@link ThreadDiagnosticsBatch.expiresInMs}); past that
 * the backend stops serving it, and keeping it would let stale diagnostics go on vouching for
 * external devices the mesh may no longer have. Acting on the deadline is the owner's job: this
 * class records it ({@link nextExpiryAt}) and names what has run out ({@link takeExpired}). Call
 * {@link track} for every batch the owner stores, in the same order the owner stores them.
 */
export class ThreadDiagnosticsExpiry {
    // Deadline per extPanId on the monotonic clock: a batch states a duration rather than an
    // instant, so neither the backend's clock nor a step of this device's wall clock can move it.
    #expiry = new Map<string, number>();

    /** Earliest batch deadline on the {@link monotonicNow} scale, or undefined when nothing expires. */
    get nextExpiryAt(): number | undefined {
        let earliest: number | undefined;
        for (const at of this.#expiry.values()) {
            if (earliest === undefined || at < earliest) {
                earliest = at;
            }
        }
        return earliest;
    }

    /**
     * Record when `batch` stops being current.
     *
     * Only an absent lifetime means "never expires". A lifetime of zero is the opposite — the
     * backend clamps it there once a batch has run out, which a delayed send can deliver — so it
     * yields a deadline already in the past and the batch goes at the next check. A value that is
     * not a finite number cannot be a deadline at all: arithmetic on it makes every comparison
     * false and spins the caller's reschedule loop, so it is treated as no lifetime.
     */
    track(batch: ThreadDiagnosticsBatch, now = monotonicNow()): void {
        const key = batch.extPanIdHex.toUpperCase();
        const lifetime = batch.expiresInMs;
        if (lifetime === undefined || !Number.isFinite(lifetime)) {
            this.#expiry.delete(key);
            return;
        }
        this.#expiry.set(key, now + lifetime);
    }

    /**
     * Forget every deadline that has passed and return the keys of those batches, which the owner
     * must now drop.
     */
    takeExpired(now = monotonicNow()): string[] {
        const expired = new Array<string>();
        for (const [key, at] of this.#expiry) {
            if (at <= now) {
                expired.push(key);
            }
        }
        for (const key of expired) {
            this.#expiry.delete(key);
        }
        return expired;
    }
}
