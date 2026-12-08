import { ValueType } from '../../../lib/devices/DeviceStateObject';
import { StateAccessType } from '../../../lib/devices/GenericDevice';
import type { CustomStateDefinition } from './types';

/**
 * Custom state definitions for Eve sensors that report additional values
 * in the Eve vendor-specific cluster (0x130AFC01), e.g. Eve Weather.
 */
export const EveWeatherCustomStates = {
    /**
     * Air pressure in hPa
     * Eve vendor cluster 0x130AFC01, attribute 0x130A0014 (float32)
     */
    pressure: {
        name: 'PRESSURE',
        valueType: ValueType.Number,
        accessType: StateAccessType.Read,
        common: {
            type: 'number',
            role: 'value.pressure',
            unit: 'hPa',
        },
    },
} as const satisfies Record<string, CustomStateDefinition>;

/** Type for Eve Weather custom states */
export type EveWeatherCustomStatesType = typeof EveWeatherCustomStates;
