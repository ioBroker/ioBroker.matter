import { Logger, MaybePromise, type Endpoint } from '@matter/main';
import { IoBrokerEvents } from './IoBrokerEvents';

const logger = Logger.get('IoBrokerEvents');

/**
 * Sends an event to the ioBroker converter of `endpoint` without waiting for its handlers. A handler may write Matter
 * state of the endpoint, and that write can wait for the lock the running command holds. Nothing waits for the
 * result, so a failing handler is logged here. Events of commands that follow each other closely are not
 * serialized: their handlers can write ioBroker states interleaved.
 */
export function notifyIoBroker(endpoint: Endpoint, emit: (events: IoBrokerEvents.Events) => MaybePromise): void {
    MaybePromise.catch(
        () => endpoint.act(agent => emit(agent.get(IoBrokerEvents).events)),
        error => logger.warn(`${endpoint.toString()}: could not apply a command to the ioBroker device:`, error),
    );
}
