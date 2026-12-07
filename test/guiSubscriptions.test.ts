import { expect } from 'chai';
import { cameraOwnerOfSubscription, GuiSubscriptions } from '../src/lib/GuiSubscriptions';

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

    it('reports a client as new only on its first subscription', () => {
        const subscriptions = new GuiSubscriptions();
        expect(subscriptions.subscribe('client-1', 'gui-1')).to.equal(true);
        expect(subscriptions.subscribe('client-1', 'gui-1')).to.equal(false);
        expect(subscriptions.size).to.equal(1);
        expect(subscriptions.clientIds).to.deep.equal(['client-1']);
    });

    it('names the owner of a page whose subscription ended', () => {
        const subscriptions = new GuiSubscriptions();
        subscriptions.subscribe('client-1', 'gui-1');
        subscriptions.subscribe('client-2', 'gui-2');
        expect(subscriptions.unsubscribe('client-1')).to.equal('gui-1');
        expect(subscriptions.size).to.equal(1);
    });

    it('names no owner while another subscription of the same page is left', () => {
        const subscriptions = new GuiSubscriptions();
        subscriptions.subscribe('old-socket', 'gui-1');
        subscriptions.subscribe('new-socket', 'gui-1');
        expect(subscriptions.unsubscribe('old-socket')).to.equal(undefined);
        expect(subscriptions.unsubscribe('new-socket')).to.equal('gui-1');
    });

    it('names no owner for a page that stated none or a client it does not know', () => {
        const subscriptions = new GuiSubscriptions();
        subscriptions.subscribe('client-1', undefined);
        expect(subscriptions.unsubscribe('client-1')).to.equal(undefined);
        expect(subscriptions.unsubscribe('unknown')).to.equal(undefined);
    });

    it('keeps the owner a client stated when it subscribes again without one', () => {
        const subscriptions = new GuiSubscriptions();
        subscriptions.subscribe('client-1', 'gui-1');
        subscriptions.subscribe('client-1', undefined);
        expect(subscriptions.unsubscribe('client-1')).to.equal('gui-1');
    });
});
