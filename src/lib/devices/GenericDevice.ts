// @iobroker/device-types

import type { DetectorState, Types, StateType } from '@iobroker/type-detector';
import type { BridgeDeviceDescription } from '../../ioBrokerTypes';
import type { CustomStateCommon, CustomStatesRecord } from '../../matter/to-iobroker/custom-states';
import { DeviceStateObject, PropertyType, ValueType } from './DeviceStateObject';
import { TeardownRegistry } from '../TeardownRegistry';
import { TranslatableText } from '../JsonConfigUtils';
import { EventEmitter } from 'node:events';

export interface DeviceOptions extends BridgeDeviceDescription {
    /** Per property: overrides of the detected state, and the description of the state object. */
    additionalStateData?: { [key: string]: Partial<DetectorState> & { defaultDesc?: string } };
    dimmerOnLevel?: number;
    dimmerUseLastLevelForOn?: boolean;
    actionAllowedByIdentify?: boolean;
}

export interface DetectedDevice {
    type: Types;
    states: DetectorState[];
    isIoBrokerDevice: boolean;
}

export interface DeviceStateDescription {
    name: string;
    type: PropertyType;
    valueType: ValueType;
    /**
     * Unit the device model works in for this property. All values exchanged with this class are expressed
     * in it, and values of an ioBroker object using another unit are converted via `unitConversionMap`.
     */
    unit?: string;
    callback: (state: DeviceStateObject<any> | undefined) => void;
    accessType: StateAccessType;
    unitConversionMap?: { [key: string]: (value: number, toDefaultUnit: boolean) => number };
    /**
     * The enum labels the device class compares with. A label of the state that differs from one of them only in
     * case is read as that one, so `{"0": "auto"}` gives `AUTO`; the write still sends the state's own key.
     */
    knownModes?: readonly string[];
}

export enum StateAccessType {
    Read = 0,
    Write = 1,
    ReadWrite = 2,
}

/** The IDs of the ioBroker states a device took from its configured object */
export interface DeviceStateIds {
    /** Read for a property */
    read: string[];
    /** Written for a property */
    write: string[];
    /** Followed: their changes are handed on, to Matter for an ioBroker device */
    subscribed: string[];
}

interface StateDescription {
    name: string;
    accessType: StateAccessType;
    valueType: ValueType;
    read?: string; // Object ID to read value
    write?: string; // Object ID to write value
    min?: number;
    max?: number;
    unit?: string;
    role?: string;
}

export abstract class GenericDevice extends EventEmitter {
    #properties: { [id: string]: StateDescription } = {};
    #possibleProperties: { [id: string]: StateDescription } = {};
    #adapter: ioBroker.Adapter;
    #subscribeObjects = new Array<DeviceStateObject<any>>();
    #registeredStates = new Array<DeviceStateObject<any>>();
    #deviceType: Types;
    #detectedDevice: DetectedDevice;
    #isIoBrokerDevice: boolean;
    #valid = true;
    #handlers = new Array<(event: { property: PropertyType; value: any; device: GenericDevice }) => Promise<void>>();
    protected _construction = new Array<() => Promise<void>>();
    readonly #teardown: TeardownRegistry;

    #errorState?: DeviceStateObject<boolean | string>;
    #maintenanceState?: DeviceStateObject<boolean>;
    #unreachState?: DeviceStateObject<boolean>;
    #lowbatState?: DeviceStateObject<boolean>;
    #workingState?: DeviceStateObject<boolean>;
    #directionState?: DeviceStateObject<boolean>;
    #batteryState?: DeviceStateObject<number>;
    #rssiState?: DeviceStateObject<number>;

    /** Custom states storage - keyed by custom property name */
    #customStates = new Map<string, DeviceStateObject<any>>();
    /** Custom state definitions passed from ToIoBroker converter */
    #customStateDefinitions?: CustomStatesRecord;
    /** Custom state metadata - keyed by custom property name */
    #customProperties: { [name: string]: StateDescription } = {};
    /** Handlers for custom state changes */
    #customHandlers = new Array<
        (event: { customPropertyName: string; value: any; device: GenericDevice }) => Promise<void>
    >();

    constructor(
        detectedDevice: DetectedDevice,
        adapter: ioBroker.Adapter,
        protected options?: DeviceOptions,
        customStateDefinitions?: CustomStatesRecord,
    ) {
        super();
        this.#adapter = adapter;
        this.#teardown = new TeardownRegistry(error =>
            adapter.log.warn(`Error while tearing down device ${detectedDevice.type}: ${error.message}`),
        );
        this.#deviceType = detectedDevice.type;
        this.#detectedDevice = detectedDevice;
        this.#isIoBrokerDevice = detectedDevice.isIoBrokerDevice;
        this.#customStateDefinitions = customStateDefinitions;

        this._construction.push(
            this.addDeviceStates([
                {
                    name: 'ERROR',
                    valueType: ValueType.String,
                    accessType: StateAccessType.Read,
                    type: PropertyType.Error,
                    callback: state => (this.#errorState = state),
                },
                {
                    name: 'MAINTAIN',
                    valueType: ValueType.Boolean,
                    accessType: StateAccessType.Read,
                    type: PropertyType.Maintenance,
                    callback: state => (this.#maintenanceState = state),
                },
                {
                    name: 'UNREACH',
                    valueType: ValueType.Boolean,
                    accessType: StateAccessType.Read,
                    type: PropertyType.Unreachable,
                    callback: state => {
                        if (state !== undefined && !this.enabled) {
                            state.value = true;
                        }
                        this.#unreachState = state;
                    },
                },
                {
                    name: 'LOWBAT',
                    valueType: ValueType.Boolean,
                    accessType: StateAccessType.Read,
                    type: PropertyType.LowBattery,
                    callback: state => (this.#lowbatState = state),
                },
                {
                    name: 'WORKING',
                    valueType: ValueType.Boolean,
                    accessType: StateAccessType.Read,
                    type: PropertyType.Working,
                    callback: state => (this.#workingState = state),
                },
                {
                    name: 'DIRECTION',
                    valueType: ValueType.Boolean,
                    accessType: StateAccessType.Read,
                    type: PropertyType.Direction,
                    callback: state => (this.#directionState = state),
                },
                {
                    name: 'BATTERY',
                    valueType: ValueType.NumberPercent,
                    accessType: StateAccessType.Read,
                    type: PropertyType.Battery,
                    callback: state => (this.#batteryState = state),
                },
                {
                    name: 'RSSI',
                    valueType: ValueType.Number,
                    accessType: StateAccessType.Read,
                    type: PropertyType.Rssi,
                    callback: state => (this.#rssiState = state),
                },
            ]),
        );
    }

    get uuid(): string | undefined {
        return this.options?.uuid;
    }

    get enabled(): boolean {
        return !!this.options?.enabled;
    }

    get isValid(): boolean {
        return !this.#subscribeObjects.some(obj => !obj.isValid);
    }

    #handleValidChange(): void {
        const isValid = this.isValid;
        if (this.#valid !== isValid) {
            this.#valid = isValid;
            this.emit('validChanged');
        }
    }

    get isActionAllowedByIdentify(): boolean {
        return !!this.options?.actionAllowedByIdentify;
    }

    async init(): Promise<void> {
        for (const func of this._construction) {
            await func();
        }
    }

    get adapter(): ioBroker.Adapter {
        return this.#adapter;
    }

    async addDeviceState<T>(
        name: string,
        type: PropertyType,
        callback: (state: DeviceStateObject<T> | undefined) => void,
        accessType: StateAccessType,
        valueType: ValueType,
        unitConversionMap: { [key: string]: (value: number, toDefaultUnit: boolean) => number } = {},
        unit?: string,
        knownModes?: readonly T[],
    ): Promise<void> {
        let state = this.getDeviceState(name);
        if (state) {
            if (this.options?.additionalStateData?.[type]) {
                state = { ...state, ...this.options.additionalStateData[type] };
            }
            if (!state.id) {
                state = undefined;
            } else if (!this.#isIoBrokerDevice && state.id.endsWith('.')) {
                // We need to extend the state ID with the name
                state.id = state.id + name;
            }
        }

        if (state) {
            let object: DeviceStateObject<T>;
            try {
                object = await DeviceStateObject.create(
                    this.#adapter,
                    {
                        ...state,
                        isIoBrokerState: this.#isIoBrokerDevice,
                        deviceUnit: unit,
                    },
                    type,
                    valueType,
                    this.enabled,
                    unitConversionMap,
                    knownModes,
                );
            } catch (error) {
                this.#adapter.log.error(`Cannot create state ${name}: ${error}`);
                return;
            }
            const data = object.ioBrokerState;
            if (!this.#properties[type]) {
                this.#properties[type] = {
                    name,
                    accessType,
                    valueType,
                    role: object.role,
                    unit: object.deviceUnit,
                };
                if (accessType === StateAccessType.ReadWrite) {
                    this.#properties[type].read = data.id;
                    this.#properties[type].write = data.id;
                } else if (accessType === StateAccessType.Read) {
                    this.#properties[type].read = data.id;
                } else if (accessType === StateAccessType.Write) {
                    this.#properties[type].write = data.id;
                }
            } else {
                if (this.#properties[type].valueType !== valueType) {
                    throw new Error(
                        `Property ${type} has already a different value type: ${this.#properties[type].valueType} !== ${valueType}`,
                    );
                }

                if (accessType === StateAccessType.ReadWrite) {
                    this.#properties[type].accessType = accessType;
                } else if (
                    accessType === StateAccessType.Write &&
                    this.#properties[type].accessType === StateAccessType.Read
                ) {
                    this.#properties[type].accessType = StateAccessType.ReadWrite;
                } else if (
                    accessType === StateAccessType.Read &&
                    this.#properties[type].accessType === StateAccessType.Write
                ) {
                    this.#properties[type].accessType = StateAccessType.ReadWrite;
                }
                if (accessType === StateAccessType.Read) {
                    this.#properties[type].read = data.id;
                } else if (accessType === StateAccessType.Write) {
                    this.#properties[type].write = data.id;
                } else if (accessType === StateAccessType.ReadWrite) {
                    this.#properties[type].read = this.#properties[type].read || data.id;
                    this.#properties[type].write = data.id;
                }
            }
            if (this.#possibleProperties[type]) {
                delete this.#possibleProperties[type];
            }
            if (
                this.#properties[type].accessType === StateAccessType.ReadWrite ||
                (this.#isIoBrokerDevice && this.#properties[type].accessType === StateAccessType.Read) ||
                (!this.#isIoBrokerDevice && this.#properties[type].accessType === StateAccessType.Write)
            ) {
                const stateId = object?.ioBrokerState.id;
                // subscribe and read only if not already subscribed
                if (stateId && !this.#subscribeObjects.find(obj => obj.state.id === stateId)) {
                    await object.subscribe(
                        this.#handleIoBrokerStateChange,
                        this.#isIoBrokerDevice || this.#properties[type].accessType !== StateAccessType.Write,
                    );
                    this.#subscribeObjects.push(object);
                    this.#teardown.add(() => object.unsubscribe());
                    this.#registerValidChangeHandler(object);
                }
            }
            this.#registeredStates.push(object);
            callback(object);
        } else {
            // for tests
            if (!this.#possibleProperties[type]) {
                this.#possibleProperties[type] = { name, accessType, valueType };
            } else {
                if (accessType === StateAccessType.ReadWrite) {
                    this.#possibleProperties[type].accessType = accessType;
                } else if (
                    accessType === StateAccessType.Write &&
                    this.#possibleProperties[type].accessType === StateAccessType.Read
                ) {
                    this.#possibleProperties[type].accessType = StateAccessType.ReadWrite;
                } else if (
                    accessType === StateAccessType.Read &&
                    this.#possibleProperties[type].accessType === StateAccessType.Write
                ) {
                    this.#possibleProperties[type].accessType = StateAccessType.ReadWrite;
                }
            }
        }
    }

    getDeviceState(name: string): DetectorState | undefined {
        return this.#detectedDevice.states.find(state => state.name === name);
    }

    addDeviceStates(states: DeviceStateDescription[]): () => Promise<void> {
        return async (): Promise<void> => {
            for (const state of states) {
                // we cannot give the whole object as it must be cast to T
                await this.addDeviceState(
                    state.name,
                    state.type,
                    state.callback,
                    state.accessType,
                    state.valueType,
                    state.unitConversionMap,
                    state.unit,
                    state.knownModes,
                );
            }
        };
    }

    getPropertyValue(property: PropertyType): boolean | number | string | null | undefined {
        if (this.#properties[property] === undefined) {
            throw new Error(`Property ${property} not found`);
        } else if (this.#isIoBrokerDevice && this.#properties[property].accessType === StateAccessType.Write) {
            throw new Error(`Property ${property} is write only`);
        }
        const method = `get${property[0].toUpperCase()}${property.substring(1)}`;
        if (method in this) {
            // @ts-expect-error How to fix it?
            return this[method]();
        }
        throw new Error(`Method ${method} for ${property} is not implemented in ${this.constructor.name}`);
    }

    async setPropertyValue(property: PropertyType, value: boolean | number | string): Promise<void> {
        if (this.#properties[property] === undefined) {
            throw new Error(`Property ${property} not found`);
        } else if (this.#properties[property].accessType === StateAccessType.Read) {
            throw new Error(`Property ${property} is read only`);
        }
        const method = `set${property[0].toUpperCase()}${property.substring(1)}`;
        if (method in this) {
            // @ts-expect-error How to fix it?
            await this[method](value);
        } else {
            throw new Error(
                `Method ${method} for ${property} and ${value} is not implemented in ${this.constructor.name}`,
            );
        }
    }

    async updatePropertyValue(property: PropertyType, value: boolean | number | string): Promise<void> {
        if (this.#properties[property] === undefined) {
            throw new Error(`Property ${property} not found`);
        } else if (this.#isIoBrokerDevice) {
            throw new Error(`Updating ${property} only allowed for Matter devices`);
        }
        const method = `update${property[0].toUpperCase()}${property.substring(1)}`;
        if (method in this) {
            // @ts-expect-error How to fix it?
            await this[method](value);
        } else {
            throw new Error(
                `Method ${method} for ${property} and ${value} is not implemented in ${this.constructor.name}`,
            );
        }
    }

    get deviceType(): Types | undefined {
        return this.#deviceType;
    }

    /**
     * Named apart from the `update<Property>` methods, which {@link updatePropertyValue} resolves by name - an
     * `updateState` here would shadow the one a device type declares for its STATE property.
     */
    #handleIoBrokerStateChange = async <T>(object: DeviceStateObject<T>): Promise<void> => {
        if (!this.enabled && object.propertyType !== PropertyType.Unreachable) {
            // When disabled, only report unreachable ioBroker changes to Matter
            return;
        }
        if (!this.#isIoBrokerDevice && this.#properties[object.propertyType].accessType === StateAccessType.Read) {
            this.#adapter.log.info(
                `State change not allowed for type ${object.propertyType} and value ${object.value as string}`,
            );
            return;
        }
        for (const handler of this.#handlers) {
            await handler({
                property: object.propertyType,
                value: object.value,
                device: this,
            });
        }
    };

    #registerValidChangeHandler(object: DeviceStateObject<any>): void {
        const handler = (): void => this.#handleValidChange();
        object.on('validChanged', handler);
        this.#teardown.add(() => object.off('validChanged', handler));
    }

    async destroy(): Promise<void> {
        await this.#teardown.close();
        this.#subscribeObjects.length = 0;
        this.#registeredStates.length = 0;
        this.#customStates.clear();
        this.#customProperties = {};
        this.offChange();
        this.offCustomChange();
        // Outside listeners (e.g. GenericDeviceToMatter's 'validChanged') must not outlive the device
        this.removeAllListeners();
    }

    getProperties(): { [key: string]: any } {
        return this.#properties;
    }

    /** The states that read and write a property, if the device has it. */
    getPropertyStateIds(type: PropertyType): { read?: string; write?: string } | undefined {
        const property = this.#properties[type];
        return property === undefined ? undefined : { read: property.read, write: property.write };
    }

    /** The states the device reads, writes and follows, for the message `getStateUsages` */
    get stateIds(): DeviceStateIds {
        const read = new Set<string>();
        const write = new Set<string>();
        for (const property of Object.values(this.#properties)) {
            if (property.read) {
                read.add(property.read);
            }
            if (property.write) {
                write.add(property.write);
            }
        }
        return {
            read: [...read],
            write: [...write],
            subscribed: this.#subscribeObjects.map(object => object.id),
        };
    }

    getPossibleProperties(): { [key: string]: any } {
        return this.#possibleProperties;
    }

    get propertyNames(): PropertyType[] {
        const properties: PropertyType[] = [];
        const keys = Object.keys(this.#properties);
        for (let i = 0; i < keys.length; i++) {
            properties.push(keys[i] as PropertyType);
        }
        return properties;
    }

    getPropertyReadWriteTypes(): { [key: string]: StateAccessType } {
        const result: { [key: string]: StateAccessType } = {};
        const keys = Object.keys(this.#properties);
        for (let i = 0; i < keys.length; i++) {
            result[keys[i]] = this.#properties[keys[i]].accessType;
        }
        return result;
    }

    getError(): boolean | number | string | undefined {
        if (!this.#errorState) {
            throw new Error('Error state not found');
        }
        return this.#errorState.value;
    }

    updateError(value: boolean | string): Promise<void> {
        if (!this.#errorState) {
            throw new Error('Error state not found');
        }
        return this.#errorState.updateValue(value);
    }

    hasError(): boolean {
        return this.propertyNames.includes(PropertyType.Error);
    }

    getMaintenance(): boolean | number | undefined {
        if (!this.#maintenanceState) {
            throw new Error('Maintenance state not found');
        }
        return this.#maintenanceState.value;
    }

    updateMaintenance(value: boolean): Promise<void> {
        if (!this.#maintenanceState) {
            throw new Error('Maintenance state not found');
        }
        return this.#maintenanceState.updateValue(value);
    }

    hasMaintenance(): boolean {
        return this.propertyNames.includes(PropertyType.Maintenance);
    }

    getUnreachable(): boolean | number | undefined {
        if (!this.#unreachState) {
            throw new Error('Unreachable state not found');
        }
        if (!this.enabled) {
            return false;
        }
        return this.#unreachState.value;
    }

    updateUnreachable(value: boolean): Promise<void> {
        if (!this.#unreachState) {
            throw new Error('Unreachable state not found');
        }
        return this.#unreachState.updateValue(value);
    }

    hasUnreachable(): boolean {
        return this.propertyNames.includes(PropertyType.Unreachable);
    }

    getLowBattery(): boolean | undefined {
        if (!this.#lowbatState) {
            throw new Error('Low battery state not found');
        }
        return this.#lowbatState.value;
    }

    updateLowBattery(value: boolean): Promise<void> {
        if (!this.#lowbatState) {
            throw new Error('Low battery state not found');
        }
        return this.#lowbatState.updateValue(value);
    }

    hasLowBattery(): boolean {
        return this.propertyNames.includes(PropertyType.LowBattery);
    }

    getWorking(): boolean | undefined {
        if (!this.#workingState) {
            throw new Error('Working state not found');
        }
        return this.#workingState.value;
    }

    updateWorking(value: boolean): Promise<void> {
        if (!this.#workingState) {
            throw new Error('Working state not found');
        }
        return this.#workingState.updateValue(value);
    }

    hasWorking(): boolean {
        return this.propertyNames.includes(PropertyType.Working);
    }

    getDirection(): boolean | undefined {
        if (!this.#directionState) {
            throw new Error('Direction state not found');
        }
        return this.#directionState.value;
    }

    updateDirection(value: boolean): Promise<void> {
        if (!this.#directionState) {
            throw new Error('Direction state not found');
        }
        return this.#directionState.updateValue(value);
    }

    hasDirection(): boolean {
        return this.propertyNames.includes(PropertyType.Direction);
    }

    getBattery(): number | undefined {
        if (!this.#batteryState) {
            throw new Error('Battery state not found');
        }
        return this.#batteryState.value;
    }

    updateBattery(value: number): Promise<void> {
        if (!this.#batteryState) {
            throw new Error('Battery state not found');
        }
        return this.#batteryState.updateValue(value);
    }

    hasBattery(): boolean {
        return this.propertyNames.includes(PropertyType.Battery);
    }

    getRssi(): number | undefined {
        if (!this.#rssiState) {
            throw new Error('RSSI state not found');
        }
        return this.#rssiState.value;
    }

    updateRssi(value: number): Promise<void> {
        if (!this.#rssiState) {
            throw new Error('RSSI state not found');
        }
        return this.#rssiState.updateValue(value);
    }

    hasRssi(): boolean {
        return this.propertyNames.includes(PropertyType.Rssi);
    }

    // ==================== Custom State Methods ====================

    /**
     * Initialize a custom state from its definition.
     * Called by ToIoBroker converters after enabling custom state mappings.
     *
     * @param customPropertyName - The custom property name (must exist in customStateDefinitions)
     * @param stateIdPrefix - Prefix for the ioBroker state ID (typically baseId + '.')
     */
    async initCustomState(
        customPropertyName: string,
        stateIdPrefix: string,
        commonOverride?: CustomStateCommon,
    ): Promise<DeviceStateObject<any> | undefined> {
        const definition = this.#customStateDefinitions?.[customPropertyName];
        if (!definition) {
            this.#adapter.log.warn(`Custom state definition not found for: ${customPropertyName}`);
            return undefined;
        }

        if (this.#customStates.has(customPropertyName)) {
            this.#adapter.log.debug(`Custom state ${customPropertyName} already initialized`);
            return this.#customStates.get(customPropertyName);
        }

        const stateId = `${stateIdPrefix}${definition.name}`;
        const { valueType, accessType, common } = definition;

        const mergedCommon = { ...(common ?? {}), ...(commonOverride ?? {}) };

        // Derive defaultType from common.type or valueType
        let defaultType: 'number' | 'string' | 'boolean' | undefined = mergedCommon.type as
            | 'number'
            | 'string'
            | 'boolean'
            | undefined;
        if (!defaultType) {
            // Derive from valueType
            switch (valueType) {
                case ValueType.Number:
                case ValueType.NumberMinMax:
                case ValueType.NumberPercent:
                    defaultType = 'number';
                    break;
                case ValueType.Boolean:
                case ValueType.Button:
                    defaultType = 'boolean';
                    break;
                case ValueType.String:
                    defaultType = 'string';
                    break;
                case ValueType.Enum:
                    // Enum can be number or string based on keys, default to string
                    defaultType = 'number';
                    break;
            }
        }

        try {
            const object = await DeviceStateObject.create<any>(
                this.#adapter,
                {
                    id: stateId,
                    name: definition.name,
                    isIoBrokerState: false, // Custom states are always Matter-side states
                    write: accessType === StateAccessType.Write || accessType === StateAccessType.ReadWrite,
                    read: accessType === StateAccessType.Read || accessType === StateAccessType.ReadWrite,
                    defaultRole: mergedCommon.role ?? 'state',
                    defaultUnit: mergedCommon.unit,
                    defaultStates: mergedCommon.states,
                    defaultType: defaultType as StateType | undefined,
                    defaultMin: mergedCommon.min,
                    defaultMax: mergedCommon.max,
                    defaultStep: mergedCommon.step,
                    // Handle desc - convert to string if it's not already
                    defaultDesc: typeof mergedCommon.desc === 'string' ? mergedCommon.desc : undefined,
                },
                PropertyType.Custom,
                valueType,
                this.enabled,
            );

            // Store metadata
            this.#customProperties[customPropertyName] = {
                name: definition.name,
                accessType,
                valueType,
                read: accessType !== StateAccessType.Write ? stateId : undefined,
                write: accessType !== StateAccessType.Read ? stateId : undefined,
                role: object.role,
            };

            // Subscribe if needed (for write access from ioBroker side)
            if (accessType === StateAccessType.ReadWrite || accessType === StateAccessType.Write) {
                await object.subscribe(async (obj: DeviceStateObject<any>) => {
                    await this.#updateCustomState(customPropertyName, obj);
                }, accessType !== StateAccessType.Write);
                this.#subscribeObjects.push(object);
                this.#teardown.add(() => object.unsubscribe());
                this.#registerValidChangeHandler(object);
            }

            this.#customStates.set(customPropertyName, object);
            this.#registeredStates.push(object);

            this.#adapter.log.debug(`Initialized custom state: ${customPropertyName} -> ${stateId}`);
            return object;
        } catch (error) {
            this.#adapter.log.error(`Cannot create custom state ${customPropertyName}: ${error}`);
            return undefined;
        }
    }

    /** Handler for custom state changes from ioBroker side */
    async #updateCustomState(customPropertyName: string, object: DeviceStateObject<any>): Promise<void> {
        if (!this.enabled) {
            return;
        }
        const props = this.#customProperties[customPropertyName];
        if (!props || props.accessType === StateAccessType.Read) {
            this.#adapter.log.info(
                `updateCustomState not allowed for ${customPropertyName} and value ${object.value as string}`,
            );
            return;
        }
        const value = object.getRawEnumValue(object.value);
        for (const handler of this.#customHandlers) {
            await handler({
                customPropertyName,
                value,
                device: this,
            });
        }
    }

    /** Check if a custom state exists */
    hasCustomState(customPropertyName: string): boolean {
        return this.#customStates.has(customPropertyName);
    }

    /** The full ID of a custom state, if it exists */
    getCustomStateId(customPropertyName: string): string | undefined {
        return this.#customStates.get(customPropertyName)?.id;
    }

    /** Replaces the values an enum custom state lists, both in its object and for reading labels written to it. */
    async updateCustomModes(customPropertyName: string, modes: { [key: string]: string }): Promise<void> {
        const state = this.#customStates.get(customPropertyName);
        if (!state) {
            throw new Error(`Custom state ${customPropertyName} not found`);
        }
        await state.updateModes(modes);
    }

    /** Get the value of a custom state */
    getCustomValue<T = any>(customPropertyName: string): T | undefined {
        const state = this.#customStates.get(customPropertyName);
        if (!state) {
            return undefined;
        }
        return state.value as T;
    }

    /** Set a custom state value (from ioBroker side, triggers Matter update) */
    async setCustomValue(customPropertyName: string, value: any): Promise<void> {
        const state = this.#customStates.get(customPropertyName);
        if (!state) {
            throw new Error(`Custom state ${customPropertyName} not found`);
        }
        const props = this.#customProperties[customPropertyName];
        if (props?.accessType === StateAccessType.Read) {
            throw new Error(`Custom state ${customPropertyName} is read-only`);
        }
        await state.setValue(value);
    }

    /** Update a custom state value (from Matter side, updates ioBroker state) */
    async updateCustomValue(customPropertyName: string, value: any): Promise<void> {
        const state = this.#customStates.get(customPropertyName);
        if (!state) {
            throw new Error(`Custom state ${customPropertyName} not found`);
        }
        await state.updateValue(value);
    }

    /** Get all custom property names */
    get customPropertyNames(): string[] {
        return Array.from(this.#customStates.keys());
    }

    /** Get custom state definitions */
    get customStateDefinitions(): CustomStatesRecord | undefined {
        return this.#customStateDefinitions;
    }

    /** Register a handler for custom state changes */
    onCustomChange(
        handler: (event: { customPropertyName: string; value: any; device: GenericDevice }) => Promise<void>,
    ): void {
        this.#customHandlers.push(handler);
    }

    /** Unregister a handler for custom state changes */
    offCustomChange(
        handler?: (event: { customPropertyName: string; value: any; device: GenericDevice }) => Promise<void>,
    ): void {
        if (!handler) {
            this.#customHandlers = [];
        } else {
            const index = this.#customHandlers.indexOf(handler);
            if (index !== -1) {
                this.#customHandlers.splice(index, 1);
            }
        }
    }

    // ==================== End Custom State Methods ====================

    onChange<T>(handler: (event: { property: PropertyType; value: T }) => Promise<void>): void {
        this.#handlers.push(handler);
    }

    offChange<T>(handler?: (event: { property: PropertyType; value: T }) => Promise<void>): void {
        if (!handler) {
            this.#handlers = [];
        } else {
            const index = this.#handlers.indexOf(handler);
            if (index !== -1) {
                this.#handlers.splice(index, 1);
            } else {
                throw new Error('Handler not found');
            }
        }
    }

    clearChangeHandlers(): void {
        this.#handlers = [];
    }

    async applyConfiguration(options?: DeviceOptions): Promise<void> {
        if (!this.#isIoBrokerDevice) {
            return;
        }
        this.#adapter.log.debug(
            `Applying configuration to device ${this.constructor.name}: ${JSON.stringify(options)}`,
        );
        const newEnabled = !!options?.enabled;
        if (newEnabled !== this.enabled) {
            // Simulate we would have got an unreach update to inform Matter about the change
            this.#adapter.log.info(`${newEnabled ? 'Enabling' : 'Disabling'} device ${this.constructor.name}`);
            const now = Date.now();
            for (const state of this.#registeredStates) {
                await state.setEnabled(newEnabled);
            }
            await this.#unreachState?.updateState(
                {
                    val: !newEnabled,
                    ack: true,
                    from: 'simulated',
                    lc: now,
                    ts: now,
                },
                true,
            );
        }
        this.options = options;
    }

    #determineControlType(property: string, hasMinMax: boolean): string {
        const { valueType, write, read, role } = this.#properties[property];
        if (valueType === ValueType.Button) {
            return 'button';
        }
        if (valueType === ValueType.Boolean) {
            if (role) {
                if (role.startsWith('switch')) {
                    return 'switch';
                }
                if (role.startsWith('button')) {
                    // not sure if this can happen? Leave in for security
                    return 'button';
                }
            }
            if (write && !read) {
                return 'button';
            }
            return 'switch';
        }
        if (
            valueType === ValueType.Number ||
            valueType === ValueType.NumberPercent ||
            valueType === ValueType.NumberMinMax
        ) {
            if (hasMinMax) {
                return 'slider';
            }
            return 'number';
        }
        if (valueType === ValueType.Enum) {
            return 'select';
        }
        if (valueType === ValueType.String && property === PropertyType.Rgb) {
            return 'color'; // Add again once works in DM
        }
        return 'input';
    }

    getStates(includeObjectIds = false, reverseOrder = false): Record<string, unknown> {
        const states: Record<string, unknown> = {};
        const keys = Object.keys(this.#properties);
        if (reverseOrder) {
            keys.reverse();
        }
        keys.forEach(property => {
            const stateObject = this.#registeredStates.find(obj => obj.propertyType === property);
            const { valueType, name, write, read } = this.#properties[property];
            // Field binds the foreign oid directly, so unit/min/max must be the object's own.
            const { min, max, step } = stateObject?.getRawMinMax() ?? {};
            states[`__iobstate__${name}`] = {
                oid: write ?? read,
                unit: stateObject?.getRawUnit(),
                min,
                max,
                step,
                readOnly: !write,
                control: this.#determineControlType(property, min !== undefined && max !== undefined),
            };
            // Workaround until "control: select" is supported in JSONConfig
            if (valueType === ValueType.Enum) {
                const modes = stateObject?.modes;
                if (modes) {
                    states.__smalltext__AllowedValues = new TranslatableText(
                        'Allowed values: %s',
                        Object.entries(modes)
                            .map(([key, value]) => `${key} (${value})`)
                            .join(', '),
                    );
                }
            }
            if (includeObjectIds) {
                if (write !== read && write && read) {
                    states[`__smalltext__${name}_write`] = new TranslatableText('Write: %s', write);
                    states[`__smalltext__${name}_read`] = new TranslatableText('Read: %s', read);
                } else {
                    states[`__smalltext__${name}`] = write ?? read;
                }
            }
        });

        return states;
    }

    cropValue(value: number, min: number, max: number, logMinMaxInfo = true): number {
        if (isNaN(value)) {
            this.#adapter.log.info(`${this.#deviceType}: Value ${value} is not a number. Adjusting to ${min}`);
            return min;
        }
        if (value < min) {
            if (logMinMaxInfo) {
                this.#adapter.log.info(
                    `${this.#deviceType}: Value ${value} is below minimum ${min}. Adjusting to ${min}`,
                );
            }
            return min;
        }
        if (value > max) {
            if (logMinMaxInfo) {
                this.#adapter.log.info(
                    `${this.#deviceType}: Value ${value} is above maximum ${max}. Adjusting to ${max}`,
                );
            }
            return max;
        }
        return value;
    }
}
