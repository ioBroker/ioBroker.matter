import { type MaybePromise } from '@matter/main';
import { OnOffPlugInUnitRequirements } from '@matter/main/devices';
import { notifyIoBroker } from './notifyIoBroker';

export class EventedOnOffPlugInUnitOnOffServer extends OnOffPlugInUnitRequirements.OnOffServer {
    override on(): MaybePromise<void> {
        notifyIoBroker(this.endpoint, events => events.onOffControlled.emit(true));
        return super.on();
    }

    override off(): MaybePromise<void> {
        notifyIoBroker(this.endpoint, events => events.onOffControlled.emit(false));
        return super.off();
    }
}
