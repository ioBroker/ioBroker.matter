import { FanControl as MatterFanControl } from '@matter/main/clusters';
import { FanControlClient } from '@matter/main/behaviors';
import type { Endpoint } from '@matter/main';
import { PropertyType } from '../../lib/devices/DeviceStateObject';
import {
    FanAirflowDirection,
    FanAirflowDirectionNumbers,
    FanSpeed,
    FanSpeedNumbers,
    FanSwing,
    FanSwingNumbers,
} from '../../lib/devices/Fan';
import { mapFanModeToSpeed, mapSpeedToFanMode, rockSettingForSwing, swingOfRock } from '../FanControlUtils';
import type { AttributeStateSource } from './GenericDeviceToIoBroker';

/**
 * The steps a controller may offer follow fanModeSequence, which is what the device renders its own UI from.
 * Matter knows no Quiet or Turbo step, so those two ioBroker speeds can never be reported.
 */
function speedModes(endpoint: Endpoint): { [key: number]: FanSpeed } {
    const sequence = endpoint.maybeStateOf(FanControlClient)?.fanModeSequence;
    const modes: { [key: number]: FanSpeed } = { [FanSpeedNumbers.HIGH]: FanSpeed.High };
    if (
        sequence === undefined ||
        sequence === MatterFanControl.FanModeSequence.OffLowHigh ||
        sequence === MatterFanControl.FanModeSequence.OffLowHighAuto ||
        sequence === MatterFanControl.FanModeSequence.OffLowMedHigh ||
        sequence === MatterFanControl.FanModeSequence.OffLowMedHighAuto
    ) {
        modes[FanSpeedNumbers.LOW] = FanSpeed.Low;
    }
    if (
        sequence === undefined ||
        sequence === MatterFanControl.FanModeSequence.OffLowMedHigh ||
        sequence === MatterFanControl.FanModeSequence.OffLowMedHighAuto
    ) {
        modes[FanSpeedNumbers.MEDIUM] = FanSpeed.Medium;
    }
    if (
        sequence === undefined ||
        sequence === MatterFanControl.FanModeSequence.OffHighAuto ||
        sequence === MatterFanControl.FanModeSequence.OffLowHighAuto ||
        sequence === MatterFanControl.FanModeSequence.OffLowMedHighAuto
    ) {
        modes[FanSpeedNumbers.AUTO] = FanSpeed.Auto;
    }
    return modes;
}

/**
 * Enables the SPEED, SPEED_LEVEL, SWING and AIRFLOW_DIRECTION states of a paired device from its Fan Control cluster,
 * for every device type that embeds a fan. POWER is left to the caller, because only a stand-alone fan is off when
 * its fanMode is Off.
 *
 * `enableState` is the converter's `enableDeviceTypeStateForAttribute`. `logDebug` receives the note that a Quiet or
 * Turbo SPEED was written as the nearest Matter step.
 */
export function enableFanControlStates(
    endpoint: Endpoint,
    enableState: (type: PropertyType, source: AttributeStateSource) => void,
    logDebug: (message: string) => void,
): void {
    const endpointId = endpoint.number;

    enableState(PropertyType.Speed, {
        endpointId,
        clusterId: MatterFanControl.id,
        attributeName: 'fanMode',
        modes: speedModes(endpoint),
        convertValue: (value: MatterFanControl.FanMode) => mapFanModeToSpeed(value),
        changeHandler: async (value: FanSpeed) => {
            const fanMode = mapSpeedToFanMode(value, (speed, reportedAs) =>
                logDebug(`Matter has no ${speed} fan speed, controlling as ${reportedAs}`),
            );
            if (fanMode === undefined) {
                return;
            }
            await endpoint.setStateOf(FanControlClient, { fanMode });
        },
    });

    enableState(PropertyType.SpeedLevel, {
        endpointId,
        clusterId: MatterFanControl.id,
        attributeName: 'percentCurrent',
        changeHandler: async (value: number) => {
            const percentSetting = Math.max(0, Math.min(100, Math.round(value)));
            await endpoint.setStateOf(FanControlClient, { percentSetting });
        },
    });

    enableState(PropertyType.Swing, {
        endpointId,
        clusterId: MatterFanControl.id,
        attributeName: 'rockSetting',
        // Matter has no Auto rocking, so the ioBroker Auto swing has no counterpart
        modes: {
            [FanSwingNumbers.HORIZONTAL]: FanSwing.Horizontal,
            [FanSwingNumbers.VERTICAL]: FanSwing.Vertical,
            [FanSwingNumbers.STATIONARY]: FanSwing.Stationary,
        },
        convertValue: (value: MatterFanControl.Rock) => swingOfRock(value),
        changeHandler: async (value: FanSwing) => {
            const rockSupport = endpoint.maybeStateOf(FanControlClient)?.rockSupport;
            await endpoint.setStateOf(FanControlClient, {
                rockSetting: rockSettingForSwing(value, rockSupport),
            });
        },
    });

    enableState(PropertyType.AirflowDirection, {
        endpointId,
        clusterId: MatterFanControl.id,
        attributeName: 'airflowDirection',
        modes: {
            [FanAirflowDirectionNumbers.FORWARD]: FanAirflowDirection.Forward,
            [FanAirflowDirectionNumbers.REVERSE]: FanAirflowDirection.Reverse,
        },
        convertValue: (value: MatterFanControl.AirflowDirection) =>
            value === MatterFanControl.AirflowDirection.Reverse
                ? FanAirflowDirection.Reverse
                : FanAirflowDirection.Forward,
        changeHandler: async (value: FanAirflowDirection) => {
            await endpoint.setStateOf(FanControlClient, {
                airflowDirection:
                    value === FanAirflowDirection.Reverse
                        ? MatterFanControl.AirflowDirection.Reverse
                        : MatterFanControl.AirflowDirection.Forward,
            });
        },
    });
}
