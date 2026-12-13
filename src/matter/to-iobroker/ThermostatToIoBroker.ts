import ChannelDetector from '@iobroker/type-detector';
import { Thermostat as MatterThermostat } from '@matter/main/clusters';
import { ThermostatClient } from '@matter/main/behaviors';
import { AttributeId, ClusterId, type Endpoint, type ClientNode } from '@matter/main';
import { PropertyType } from '../../lib/devices/DeviceStateObject';
import type { DetectedDevice, DeviceOptions } from '../../lib/devices/GenericDevice';
import { Thermostat, ThermostatMode, ThermostatModeNumbers } from '../../lib/devices/Thermostat';
import { GenericElectricityDataDeviceToIoBroker } from './GenericElectricityDataDeviceToIoBroker';
import type { MatterAdapter } from '../../main';
import { MatterConverters } from '../ConversionUtils';

export class ThermostatToIoBroker extends GenericElectricityDataDeviceToIoBroker {
    readonly #ioBrokerDevice: Thermostat;
    #minHeatSetpointLimit: number | undefined = undefined;
    #maxHeatSetpointLimit: number | undefined = undefined;
    #minCoolSetpointLimit: number | undefined = undefined;
    #maxCoolSetpointLimit: number | undefined = undefined;

    constructor(
        node: ClientNode,
        endpoint: Endpoint,
        rootEndpoint: Endpoint,
        adapter: MatterAdapter,
        endpointDeviceBaseId: string,
        deviceTypeName: string,
        defaultConnectionStateId: string,
        defaultName: string,
    ) {
        super(
            adapter,
            node,
            endpoint,
            rootEndpoint,
            endpointDeviceBaseId,
            deviceTypeName,
            defaultConnectionStateId,
            defaultName,
        );

        this.#ioBrokerDevice = new Thermostat(
            { ...ChannelDetector.getPatterns().thermostat, isIoBrokerDevice: false } as DetectedDevice,
            adapter,
            this.enableDeviceTypeStates(),
        );
    }

    async #handleUpdatedMatterTemperature(forMode: ThermostatMode, value: number): Promise<void> {
        const currentMode = this.ioBrokerDevice.getMode();
        if (
            currentMode === ThermostatMode.Auto ||
            (currentMode === ThermostatMode.Heat && forMode === ThermostatMode.Heat) ||
            (currentMode === ThermostatMode.Cool && forMode === ThermostatMode.Cool)
        ) {
            await this.ioBrokerDevice.updateLevel(MatterConverters.fromMatterHundredths(value));
        }
    }

    protected enableDeviceTypeStates(): DeviceOptions {
        this.enableDeviceTypeStateForAttribute(PropertyType.Temperature, {
            endpointId: this.appEndpoint.number,
            clusterId: MatterThermostat.id,
            attributeName: 'localTemperature',
            convertValue: value => MatterConverters.fromMatterHundredths(value),
        });
        this.enableDeviceTypeStateForAttribute(PropertyType.Level, {
            changeHandler: async value => {
                const mode = this.ioBrokerDevice.getMode();
                if (mode === ThermostatMode.Heat || mode === ThermostatMode.Auto) {
                    await this.appEndpoint.setStateOf(ThermostatClient, {
                        occupiedHeatingSetpoint: MatterConverters.toMatterHundredths(value),
                    });
                }
                if (mode === ThermostatMode.Cool || mode === ThermostatMode.Auto) {
                    await this.appEndpoint.setStateOf(ThermostatClient, {
                        occupiedCoolingSetpoint: MatterConverters.toMatterHundredths(value),
                    });
                }
            },
        });

        let modes: { [key: number]: ThermostatMode } | undefined = undefined;

        const features = this.appEndpoint.behaviors.typeFor(ThermostatClient)?.features;
        if (features !== undefined) {
            modes = {};
            // We assume OFF is always supported by Matter Thermostat cluster, no way to determine exactly
            modes[ThermostatModeNumbers[ThermostatMode.Off]] = ThermostatMode.Off;
            if (features.heating) {
                modes[ThermostatModeNumbers[ThermostatMode.Heat]] = ThermostatMode.Heat;
            }
            if (features.cooling) {
                modes[ThermostatModeNumbers[ThermostatMode.Cool]] = ThermostatMode.Cool;
            }
            if (features.autoMode) {
                modes[ThermostatModeNumbers[ThermostatMode.Auto]] = ThermostatMode.Auto;
            }
        }

        this.enableDeviceTypeStateForAttribute(PropertyType.Mode, {
            endpointId: this.appEndpoint.number,
            clusterId: MatterThermostat.id,
            attributeName: 'systemMode',
            modes,
            convertValue: async (value: MatterThermostat.SystemMode) => {
                let ioMode: ThermostatMode | undefined = undefined;
                switch (value) {
                    case MatterThermostat.SystemMode.Off:
                        if (this.ioBrokerDevice.hasPower() && this.ioBrokerDevice.getPower()) {
                            await this.ioBrokerDevice.updatePower(false);
                        }
                        return ThermostatMode.Off;
                    case MatterThermostat.SystemMode.Heat:
                        ioMode = ThermostatMode.Heat;
                        break;
                    case MatterThermostat.SystemMode.Cool:
                        ioMode = ThermostatMode.Cool;
                        break;
                    case MatterThermostat.SystemMode.Auto:
                        ioMode = ThermostatMode.Auto;
                }
                if (ioMode !== undefined) {
                    if (this.ioBrokerDevice.hasPower() && !this.ioBrokerDevice.getPower()) {
                        await this.ioBrokerDevice.updatePower(true);
                    }
                    if (ioMode === ThermostatMode.Heat) {
                        const heatSetpoint = this.appEndpoint.maybeStateOf(ThermostatClient)?.occupiedHeatingSetpoint;
                        if (heatSetpoint !== undefined) {
                            await this.ioBrokerDevice.updateLevel(MatterConverters.fromMatterHundredths(heatSetpoint));
                        }
                    } else if (ioMode === ThermostatMode.Cool) {
                        const coolSetpoint = this.appEndpoint.maybeStateOf(ThermostatClient)?.occupiedCoolingSetpoint;
                        if (coolSetpoint !== undefined) {
                            await this.ioBrokerDevice.updateLevel(MatterConverters.fromMatterHundredths(coolSetpoint));
                        }
                    }
                    return ioMode;
                }
            },
            changeHandler: async value => {
                let mode: MatterThermostat.SystemMode | undefined = undefined;
                switch (value) {
                    case ThermostatMode.Off:
                        mode = MatterThermostat.SystemMode.Off;
                        break;
                    case ThermostatMode.Heat:
                        mode = MatterThermostat.SystemMode.Heat;
                        break;
                    case ThermostatMode.Cool:
                        mode = MatterThermostat.SystemMode.Cool;
                        break;
                    case ThermostatMode.Auto:
                        mode = MatterThermostat.SystemMode.Auto;
                }
                if (mode === undefined) {
                    this.ioBrokerDevice.adapter.log.warn(
                        `Unsupported thermostat mode: ${value} (${ThermostatModeNumbers[value]})`,
                    );
                    return;
                }
                await this.appEndpoint.setStateOf(ThermostatClient, { systemMode: mode });
            },
        });
        this.registerStateChangeHandlerForAttribute({
            endpointId: this.appEndpoint.number,
            clusterId: MatterThermostat.id,
            attributeName: 'occupiedHeatingSetpoint',
            matterValueChanged: (value: number) => this.#handleUpdatedMatterTemperature(ThermostatMode.Heat, value),
        });
        this.registerStateChangeHandlerForAttribute({
            endpointId: this.appEndpoint.number,
            clusterId: MatterThermostat.id,
            attributeName: 'occupiedCoolingSetpoint',
            matterValueChanged: (value: number) => this.#handleUpdatedMatterTemperature(ThermostatMode.Cool, value),
        });

        // TODO Add ControlSequenceOfOperation or such? And/Or Add power

        this.#enableEveValveState();
        return super.enableDeviceTypeStates();
    }

    /** Eve Thermo reports the valve position only in the Eve vendor cluster */
    #enableEveValveState(): void {
        const clusterId = ClusterId(0x130afc01);
        if (!this.hasCluster(this.appEndpoint.number, clusterId)) {
            return;
        }
        this.enableDeviceTypeStateForAttribute(PropertyType.Valve, {
            endpointId: this.appEndpoint.number,
            clusterId,
            vendorSpecificAttributeId: AttributeId(0x130a0018),
            pollAttribute: this.nodeBasicInformation.vendorId === 0x130a, // Only poll real Eve devices
        });
    }

    override async init(): Promise<void> {
        await super.init(true);

        const thermostat = this.appEndpoint.maybeStateOf(ThermostatClient);
        if (thermostat === undefined) {
            return;
        }
        const features = this.appEndpoint.behaviors.typeFor(ThermostatClient)?.features;

        // Determine global Min/Max values from Heat and Cool modes
        let min: number | undefined = undefined;
        let max: number | undefined = undefined;
        if (features?.heating) {
            this.#minHeatSetpointLimit = thermostat.absMinHeatSetpointLimit;
            if (this.#minHeatSetpointLimit !== undefined) {
                min = Math.min(min ?? this.#minHeatSetpointLimit, this.#minHeatSetpointLimit);
            }
            this.#maxHeatSetpointLimit = thermostat.absMaxHeatSetpointLimit;
            if (this.#maxHeatSetpointLimit !== undefined) {
                max = Math.max(max ?? this.#maxHeatSetpointLimit, this.#maxHeatSetpointLimit);
            }
        }

        if (features?.cooling) {
            this.#minCoolSetpointLimit = thermostat.absMinCoolSetpointLimit;
            if (this.#minCoolSetpointLimit !== undefined) {
                min = Math.min(min ?? this.#minCoolSetpointLimit, this.#minCoolSetpointLimit);
            }
            this.#maxCoolSetpointLimit = thermostat.absMaxCoolSetpointLimit;
            if (this.#maxCoolSetpointLimit !== undefined) {
                max = Math.max(max ?? this.#maxCoolSetpointLimit, this.#maxCoolSetpointLimit);
            }
        }
        if (min !== undefined) {
            min = MatterConverters.fromMatterHundredths(min);
        }
        if (max !== undefined) {
            max = MatterConverters.fromMatterHundredths(max);
        }
        await this.ioBrokerDevice.updateLevelMinMax(min, max);

        // Process delayed State init after correcting min/max values
        await this.initializeStates();
    }

    get ioBrokerDevice(): Thermostat {
        return this.#ioBrokerDevice;
    }
}
