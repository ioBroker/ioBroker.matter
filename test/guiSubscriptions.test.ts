import { expect } from 'chai';
import {
    CAMERA_OWNER_GRACE_MS,
    cameraOwnerOfSubscription,
    GuiSubscriptions,
    type GuiUnsubscribeReason,
} from '../src/lib/GuiSubscriptions';

/** Subscriptions whose scheduled releases run only when the test fires them. */
function subscriptionsWithClock(): {
    subscriptions: GuiSubscriptions;
    released: Array<string | undefined>;
    /** Runs the releases scheduled `ms` from now. */
    elapse(ms: number): void;
    pending(): number;
} {
    const released = new Array<string | undefined>();
    let now = 0;
    const timers = new Set<{ at: number; work: () => void }>();
    const subscriptions = new GuiSubscriptions({
        releaseCameraSessions: owner => {
            released.push(owner);
        },
        schedule: (work, ms) => {
            const timer = { at: now + ms, work };
            timers.add(timer);
            return () => timers.delete(timer);
        },
    });
    return {
        subscriptions,
        released,
        elapse: ms => {
            now += ms;
            for (const timer of [...timers]) {
                if (timer.at <= now) {
                    timers.delete(timer);
                    timer.work();
                }
            }
        },
        pending: () => timers.size,
    };
}

describe('GuiSubscriptions', () => {
    describe('cameraOwnerOfSubscription', () => {
        it('reads the owner from the data the page subscribed with', () => {
            expect(cameraOwnerOfSubscription({ type: 'gui', sid: 'abc', data: { cameraOwner: 'gui-1' } })).to.equal(
                'gui-1',
            );
        });

        it('ignores a subscription without data, or with an owner that is no page id', () => {
            expect(cameraOwnerOfSubscription({ type: 'gui', sid: 'abc', data: null })).to.equal(undefined);
            expect(cameraOwnerOfSubscription({ type: 'gui', sid: 'abc' })).to.equal(undefined);
            expect(cameraOwnerOfSubscription(undefined)).to.equal(undefined);
            expect(cameraOwnerOfSubscription({ data: { cameraOwner: 5 } })).to.equal(undefined);
            expect(cameraOwnerOfSubscription({ data: { cameraOwner: '' } })).to.equal(undefined);
            expect(cameraOwnerOfSubscription({ data: { cameraOwner: 'x'.repeat(65) } })).to.equal(undefined);
        });
    });

    it('lists the subscribed clients', () => {
        const { subscriptions } = subscriptionsWithClock();
        subscriptions.subscribe('client-1', 'gui-1');
        subscriptions.subscribe('client-2', undefined);
        expect(subscriptions.size).to.equal(2);
        expect(subscriptions.clientIds).to.deep.equal(['client-1', 'client-2']);
    });

    for (const reason of ['client', 'timeout'] satisfies GuiUnsubscribeReason[]) {
        it(`ends the sessions of a page at once when it goes with reason '${reason}'`, () => {
            const { subscriptions, released } = subscriptionsWithClock();
            subscriptions.subscribe('client-1', 'gui-1');
            subscriptions.subscribe('client-2', 'gui-2');
            subscriptions.unsubscribe('client-1', reason);
            expect(released).to.deep.equal(['gui-1']);
            expect(subscriptions.size).to.equal(1);
        });
    }

    for (const reason of ['disconnect', 'clientSubscribeError'] satisfies GuiUnsubscribeReason[]) {
        it(`ends the sessions of a page whose socket went ('${reason}') once the grace period is over`, () => {
            const { subscriptions, released, elapse } = subscriptionsWithClock();
            subscriptions.subscribe('client-1', 'gui-1');
            subscriptions.subscribe('client-2', 'gui-2');
            subscriptions.unsubscribe('client-1', reason);
            elapse(CAMERA_OWNER_GRACE_MS - 1);
            expect(released).to.deep.equal([]);
            elapse(1);
            expect(released).to.deep.equal(['gui-1']);
        });
    }

    it('keeps the sessions of a page that subscribes again within the grace period', () => {
        const { subscriptions, released, elapse, pending } = subscriptionsWithClock();
        subscriptions.subscribe('old-socket', 'gui-1');
        subscriptions.subscribe('client-2', 'gui-2');
        subscriptions.unsubscribe('old-socket', 'disconnect');
        subscriptions.subscribe('new-socket', 'gui-1');
        elapse(CAMERA_OWNER_GRACE_MS);
        expect(released).to.deep.equal([]);
        expect(pending()).to.equal(0);
    });

    it('keeps the sessions of a page while another subscription of it is left', () => {
        const { subscriptions, released } = subscriptionsWithClock();
        subscriptions.subscribe('old-socket', 'gui-1');
        subscriptions.subscribe('new-socket', 'gui-1');
        subscriptions.unsubscribe('old-socket', 'timeout');
        expect(released).to.deep.equal([]);
        subscriptions.unsubscribe('new-socket', 'client');
        expect(released).to.deep.equal(['gui-1']);
    });

    it('ends nothing for a page that stated no owner, also when it is the last page', () => {
        const { subscriptions, released, pending } = subscriptionsWithClock();
        subscriptions.subscribe('client-1', undefined);
        subscriptions.unsubscribe('client-1', 'client');
        expect(released).to.deep.equal([]);
        expect(pending()).to.equal(0);
    });

    it('keeps a page in its grace period when the last other page leaves', () => {
        const { subscriptions, released, elapse } = subscriptionsWithClock();
        subscriptions.subscribe('client-1', 'gui-1');
        subscriptions.subscribe('client-2', 'gui-2');
        subscriptions.unsubscribe('client-1', 'disconnect');
        subscriptions.unsubscribe('client-2', 'client');
        expect(released).to.deep.equal(['gui-2']);
        subscriptions.subscribe('client-3', 'gui-1');
        elapse(CAMERA_OWNER_GRACE_MS);
        expect(released).to.deep.equal(['gui-2']);
    });

    it('ignores a client it does not know', () => {
        const { subscriptions, released } = subscriptionsWithClock();
        subscriptions.subscribe('client-1', 'gui-1');
        subscriptions.unsubscribe('client-1', 'disconnect');
        subscriptions.unsubscribe('unknown', 'client');
        expect(released).to.deep.equal([]);
    });

    it('cancels every pending release on close', () => {
        const { subscriptions, released, elapse, pending } = subscriptionsWithClock();
        subscriptions.subscribe('client-1', 'gui-1');
        subscriptions.unsubscribe('client-1', 'disconnect');
        expect(pending()).to.equal(1);
        subscriptions.close();
        expect(pending()).to.equal(0);
        elapse(CAMERA_OWNER_GRACE_MS);
        expect(released).to.deep.equal([]);
    });
});
