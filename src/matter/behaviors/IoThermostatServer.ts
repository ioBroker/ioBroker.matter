import { ThermostatServer } from '@matter/main/behaviors';
import { Thermostat } from '@matter/main/clusters';
import { hasRemoteActor } from '@matter/main/protocol';
import { Status, StatusResponseError } from '@matter/main/types';

/**
 * Thermostat server that refuses a client SystemMode the ioBroker device cannot run, with CONSTRAINT_ERROR. matter.js
 * only checks the mode against ControlSequenceOfOperation (4.3.11.22), which allows Off, FanOnly, Dry and Sleep on
 * every thermostat, so the client would see a mode that nothing on the device follows. Only writes of a remote actor
 * are checked; the adapter itself only reports modes of {@link State.supportedSystemModes}.
 */
export class IoThermostatServer extends ThermostatServer {
    declare state: IoThermostatServer.State;

    override async initialize(): Promise<void> {
        await super.initialize();
        this.reactTo(this.events.systemMode$Changing, this.#systemModeChanging);
    }

    #systemModeChanging(systemMode: Thermostat.SystemMode): void {
        if (hasRemoteActor(this.context) && !this.state.supportedSystemModes.includes(systemMode)) {
            throw new StatusResponseError(
                `SystemMode ${Thermostat.SystemMode[systemMode]} is not supported by the device`,
                Status.ConstraintError,
            );
        }
    }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace IoThermostatServer {
    export class State extends ThermostatServer.State {
        /** The SystemModes the ioBroker device can run, see `SystemModeMapping`. */
        supportedSystemModes = new Array<Thermostat.SystemMode>();
    }
}
