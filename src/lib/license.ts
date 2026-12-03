import jwt from 'jsonwebtoken';

/**
 * Outcome of asking iobroker.pro for the subscriptions of a user.
 *
 * `unknown` means the server could not answer (no network, DNS not ready, server error). That says nothing about
 * the subscription, so it must not be handled like `invalid`: a start before the router is up would otherwise
 * drop every device above the free limit from the bridges.
 */
export type LicenseVerdict =
    | {
          status: 'valid';
          /** The signed subscription that unlocked the adapter, kept to verify it offline later; absent for testers */
          token?: string;
      }
    | { status: 'invalid'; reason: string }
    | { status: 'unknown'; error: string };

/** Fetches `path` of the iobroker.pro user API and returns the response body; throws like axios */
export type LicenseRequest = (path: string) => Promise<unknown>;

interface SubscriptionPayload {
    name?: string;
    email?: string;
    valid_till?: string; // ISO 8601 date string
}

/**
 * Whether a signed subscription unlocks the adapter at `now`: a remote or assistant subscription that is not expired.
 * With `login`, it must also belong to that iobroker.pro login (its signed `email`). A subscription verified offline
 * needs this, as nothing else ties the stored token to the configured account.
 *
 * @throws {jwt.JsonWebTokenError} when the signature does not verify against `cert`
 */
export function subscriptionValidAt(token: string, cert: string, now: Date, login?: string): boolean {
    const decoded = jwt.verify(token, cert, { algorithms: ['RS256'] }) as SubscriptionPayload;
    if (login !== undefined && decoded.email?.toLowerCase() !== login.trim().toLowerCase()) {
        return false;
    }
    return (
        !!decoded.name &&
        (decoded.name.startsWith('remote.') || decoded.name.startsWith('assistant.')) &&
        new Date(decoded.valid_till ?? '') > now
    );
}

function failure(error: any): LicenseVerdict {
    if (error?.response?.status === 401) {
        return { status: 'invalid', reason: 'User login or password is wrong' };
    }
    return { status: 'unknown', error: `${error}` };
}

/**
 * Ask iobroker.pro whether the user has a subscription that unlocks the adapter.
 *
 * @param request fetches a path of the user API with the user's credentials
 * @param cert the certificate the subscriptions are signed with
 * @param now the time the subscriptions must be valid at
 * @param warn receives subscriptions whose signature does not verify
 */
export async function verifyLicenseOnline(
    request: LicenseRequest,
    cert: string,
    now: Date,
    warn: (message: string) => void,
): Promise<LicenseVerdict> {
    let subscriptions: unknown;
    try {
        subscriptions = await request('/api/v1/subscriptions');
    } catch (error) {
        return failure(error);
    }
    // A body of another shape, e.g. the page of a captive portal, is no answer of the user API
    if (!Array.isArray(subscriptions)) {
        return { status: 'unknown', error: 'Unexpected answer of iobroker.pro to the subscriptions request' };
    }
    for (const subscription of subscriptions as { json: string }[]) {
        try {
            if (subscriptionValidAt(subscription.json, cert, now)) {
                return { status: 'valid', token: subscription.json };
            }
        } catch (error) {
            warn(`Cannot verify license: ${error}`);
        }
    }

    let user: unknown;
    try {
        user = await request('/api/v1/user');
    } catch (error) {
        return failure(error);
    }
    if (typeof user !== 'object' || user === null) {
        return { status: 'unknown', error: 'Unexpected answer of iobroker.pro to the user request' };
    }
    if ('tester' in user && user.tester === true) {
        return { status: 'valid' };
    }
    return { status: 'invalid', reason: 'No valid ioBroker.pro subscription found' };
}
