import type { DetectorState, StateType } from '@iobroker/type-detector';
import { SubscribeManager } from '../SubscribeManager';
import { EventEmitter } from 'node:events';
import { isFiniteNumber } from '../utils';

export enum ValueType {
    String = 'string',
    Number = 'number',
    NumberMinMax = 'numberMM',
    NumberPercent = 'numberPercent',
    Boolean = 'boolean',
    Button = 'button',
    Enum = 'enum',
}

export enum PropertyType {
    Accuracy = 'accuracy',
    AirflowDirection = 'airflowDirection',
    Album = 'album',
    Aqi = 'aqi',
    Artist = 'artist',
    AutoFocus = 'autoFocus',
    AutoWhiteBalance = 'autoWhiteBalance',
    Battery = 'battery',
    Blue = 'blue',
    Boost = 'boost',
    Brightness = 'brightness',
    Brush = 'brush',
    Ch2o = 'ch2o',
    Ch2oLevel = 'ch2oLevel',
    Cie = 'cie', // CIE color
    Close = 'close',
    Closed = 'closed',
    Co = 'co',
    CoLevel = 'coLevel',
    Co2 = 'co2',
    Co2Level = 'co2Level',
    Connected = 'connected',
    Consumption = 'consumption',
    Contact = 'contact',
    Cover = 'cover',
    Current = 'current',
    Date = 'date',
    DayOfWeek = 'dayOfWeek',
    Description = 'description',
    Dimmer = 'dimmer',
    Direction = 'direction',
    DirectionEnum = 'directionEnum',
    DoorState = 'doorState',
    Duration = 'duration',
    Effect = 'effect',
    Elapsed = 'elapsed',
    ElectricPower = 'electricPower',
    Elevation = 'elevation',
    EndTime = 'endTime',
    Episode = 'episode',
    Error = 'error',
    FeelsLike = 'feelsLike',
    File = 'file',
    FillLevel = 'fillLevel',
    Filter = 'filter',
    FilterChange = 'filterChange',
    FilterCondition = 'filterCondition',
    FilterConditionCarbon = 'filterConditionCarbon',
    Flow = 'flow',
    ForecastChart = 'forecastChart',
    Frequency = 'frequency',
    GPS = 'gps',
    Green = 'green',
    HistoryChart = 'historyChart',
    Home = 'home',
    Hue = 'hue',
    Humidity = 'humidity',
    Icon = 'icon',
    Info = 'info',
    Latitude = 'latitude',
    Level = 'level', // read/write
    LevelActual = 'levelActual', // read/write
    LevelCooling = 'levelCooling', // cooling setpoint of a device that holds both setpoints at once
    LevelHeating = 'levelHeating', // heating setpoint of a device that holds both setpoints at once
    Location = 'location',
    Longitude = 'longitude',
    LowBattery = 'lowBattery',
    LockDirection = 'lockDirection',
    LockState = 'lockState',
    LockStateActual = 'lockStateActual',
    Maintenance = 'maintenance',
    MapBase64 = 'mapBase64',
    MapUrl = 'mapUrl',
    Mode = 'mode',
    Motion = 'motion',
    Mute = 'mute',
    Muted = 'muted',
    Next = 'next',
    NightMode = 'nightMode',
    No2 = 'no2',
    No2Level = 'no2Level',
    O3 = 'o3',
    O3Level = 'o3Level',
    OnTime = 'onTime',
    Open = 'open',
    Opened = 'opened',
    PTZ = 'ptz',
    Party = 'party',
    Pause = 'pause',
    Phase = 'phase',
    Play = 'play',
    PlayerName = 'playerName',
    PlayerType = 'playerType',
    Pm1 = 'pm1',
    Pm1Level = 'pm1Level',
    Pm10 = 'pm10',
    Pm10Level = 'pm10Level',
    Pm25 = 'pm25',
    Pm25Level = 'pm25Level',
    Power = 'power',
    PowerActual = 'powerActual',
    Precipitation = 'precipitation',
    PrecipitationChance = 'precipitationChance',
    PrecipitationType = 'precipitationType',
    Press = 'press',
    PressLong = 'pressLong',
    Pressure = 'pressure',
    PressureTendency = 'pressureTendency',
    Previous = 'previous',
    Progress = 'progress',
    Radius = 'radius',
    RealFeelTemperature = 'realFeelTemperature',
    Red = 'red',
    Repeat = 'repeat',
    Rgb = 'rgb',
    Rgbw = 'rgbw',
    Rn = 'rn',
    RnLevel = 'rnLevel',
    Rssi = 'rssi',
    RunMode = 'runMode',
    Saturation = 'saturation',
    Season = 'season',
    Seek = 'seek',
    Sensors = 'sensors',
    Severity = 'severity',
    Shuffle = 'shuffle',
    SideBrush = 'sideBrush',
    So2 = 'so2',
    So2Level = 'so2Level',
    Speed = 'speed',
    SpeedLevel = 'speedLevel',
    StartTime = 'startTime',
    State = 'state',
    Stop = 'stop',
    Swing = 'swing',
    TemperatureMax = 'temperatureMax',
    TemperatureMin = 'temperatureMin',
    Temperature = 'temperature',
    Test = 'test',
    TiltClose = 'tiltClose',
    TiltLevel = 'tiltLevel',
    TiltLevelActual = 'tiltLevelActual',
    TiltOpen = 'tiltOpen',
    TiltStop = 'tiltStop',
    TimeSunrise = 'timeSunrise',
    TimeSunset = 'timeSunset',
    Title = 'title',
    Track = 'track',
    TransitionTime = 'transitionTime',
    Tvoc = 'tvoc',
    TvocLevel = 'tvocLevel',
    Uv = 'uv',
    Unreachable = 'unreachable',
    Url = 'url',
    Value = 'value', // read only
    Valve = 'valve',
    Voltage = 'voltage',
    Volume = 'volume',
    Warning = 'warning',
    Waste = 'waste',
    WasteAlarm = 'wasteAlarm',
    Water = 'water',
    WaterAlarm = 'waterAlarm',
    Weather = 'weather',
    WindChill = 'windChill',
    WindDirectionNumber = 'windDirectionNumber',
    WindDirectionString = 'windDirectionString',
    WindGust = 'windGust',
    WindIcon = 'windIcon',
    WindSpeed = 'windSpeed',
    Window = 'window',
    White = 'white',
    WorkMode = 'workMode',
    Working = 'working',
    WorkingMode = 'workingMode',

    /** Generic type for custom Matter-specific state mappings */
    Custom = 'custom',
}

interface StateDefinition extends DetectorState {
    isIoBrokerState: boolean;
    /**
     * Unit the device model works in for this property. All values exchanged with the device class
     * (getters, setters, min/max) are expressed in it, and the ioBroker object value is converted
     * into and out of it. Takes precedence over the unit the type detector suggests.
     */
    deviceUnit?: string;
    /** Default minimum value for numeric states */
    defaultMin?: number;
    /** Default maximum value for numeric states */
    defaultMax?: number;
    /** Default step size for numeric states */
    defaultStep?: number;
    /** Default description for the state */
    defaultDesc?: string;
}

/** Convert a StateType into an ioBroker common type value */
function asCommonType(type: StateType | undefined): ioBroker.CommonType {
    if (type === 'number' || type === 'string' || type === 'boolean') {
        return type;
    }
    return 'mixed';
}

export class DeviceStateObject<T> extends EventEmitter {
    value?: T;
    updateHandler?: (object: DeviceStateObject<T>) => Promise<void>;
    isEnum = false;
    object?: ioBroker.Object;
    modes?: { [key: string]: T };

    protected min?: number;
    protected max?: number;
    protected step?: number;
    protected realMin?: number;
    protected realMax?: number;
    protected unit?: string;
    /** The underlying ioBroker object's own unit for a percent-mapped state; {@link unit} is always '%' there. */
    protected rawUnit?: string;

    #isIoBrokerState: boolean;
    #id: string;
    #valid: boolean = true;
    #enabled = true;
    #dirty = false;

    static async create<T>(
        adapter: ioBroker.Adapter,
        state: StateDefinition,
        propertyType: PropertyType,
        valueType: ValueType,
        isEnabled: boolean,
        unitConversionMap: { [key: string]: (value: number, toDefaultUnit: boolean) => number } = {},
        knownModes?: readonly T[],
    ): Promise<DeviceStateObject<T>> {
        const obj = new DeviceStateObject<T>(
            adapter,
            state,
            propertyType,
            valueType,
            isEnabled,
            unitConversionMap,
            knownModes,
        );
        await obj.init();
        return obj;
    }

    constructor(
        protected readonly adapter: ioBroker.Adapter,
        public readonly state: StateDefinition,
        public readonly propertyType: PropertyType,
        protected readonly valueType: ValueType,
        isEnabled: boolean,
        protected readonly unitConversionMap: { [key: string]: (value: number, toDefaultUnit: boolean) => number } = {},
        /** See `DeviceStateDescription.knownModes`. */
        private readonly knownModes?: readonly T[],
    ) {
        super();
        this.isEnum = valueType === ValueType.Enum;
        this.#isIoBrokerState = state.isIoBrokerState;
        this.#id = state.id;
        this.#enabled = isEnabled;
    }

    async setEnabled(value: boolean): Promise<void> {
        this.#enabled = value;
        if (this.#dirty && this.#enabled && this.updateHandler) {
            this.#dirty = false;
            await this.updateHandler(this);
        }
    }

    async init(): Promise<void> {
        const object = await this.adapter.getForeignObjectAsync(this.#id);
        if (!object) {
            if (this.#isIoBrokerState) {
                throw new Error(`State ${this.#id} not found`);
            }
            this.object = await this.createOrUpdateIoBrokerState();
        } else {
            this.object = this.#isIoBrokerState ? object : await this.createOrUpdateIoBrokerState(object);
        }
        if (this.isEnum) {
            this.parseMode();
        }
        this.parseMinMax(this.valueType === ValueType.NumberPercent);
    }

    async createOrUpdateIoBrokerState(currentObject?: ioBroker.Object): Promise<ioBroker.Object> {
        const type = Array.isArray(this.state.type) ? this.state.type[0] : this.state.type;
        const obj: ioBroker.Object = {
            _id: this.#id,
            type: 'state',
            common: {
                name: this.state.name,
                type: asCommonType(type ?? this.state.defaultType),
                write: this.state.write ?? false,
                read: this.state.read ?? true,
                role: this.state.defaultRole ?? 'state',
                unit: this.state.deviceUnit ?? this.state.defaultUnit,
                states: this.state.defaultStates,
            },
            native: {},
        };

        // Handle min/max/step from state definition or valueType
        if (this.valueType === ValueType.NumberPercent) {
            // NumberPercent always uses 0-100 range
            if (currentObject?.common?.min === undefined) {
                obj.common.min = 0;
            }
            if (currentObject?.common?.max === undefined) {
                obj.common.max = 100;
            }
        } else {
            // Apply min/max/step from state definition if provided
            if (this.state.defaultMin !== undefined) {
                obj.common.min = this.state.defaultMin;
            }
            if (this.state.defaultMax !== undefined) {
                obj.common.max = this.state.defaultMax;
            }
            if (this.state.defaultStep !== undefined) {
                obj.common.step = this.state.defaultStep;
            }
        }

        // Apply description if provided
        if (this.state.defaultDesc) {
            obj.common.desc = this.state.defaultDesc;
        }

        if (currentObject !== undefined) {
            // When common matches the important fields then consider same object
            if (
                currentObject._id === obj._id &&
                currentObject.common.type === obj.common.type &&
                currentObject.common.write === obj.common.write &&
                currentObject.common.read === obj.common.read &&
                currentObject.common.role === obj.common.role &&
                currentObject.common.unit === obj.common.unit &&
                JSON.stringify(currentObject.common.states) === JSON.stringify(obj.common.states) &&
                currentObject.common.min === obj.common.min &&
                currentObject.common.max === obj.common.max &&
                currentObject.common.step === obj.common.step &&
                currentObject.common.desc === obj.common.desc
            ) {
                return currentObject;
            }
        }

        await this.adapter.extendObjectAsync(this.#id, {
            ...obj,
            common: { ...obj.common, name: undefined } as Partial<ioBroker.StateCommon>,
        });
        if (
            currentObject !== undefined &&
            obj.common.states !== undefined &&
            JSON.stringify(currentObject.common.states) !== JSON.stringify(obj.common.states)
        ) {
            await this.#replaceStoredStates(obj.common.states);
        }
        return obj;
    }

    getMinMax(): { min: number; max: number; step?: number } | null {
        if (this.min === undefined || this.max === undefined) {
            return null;
        }

        const min = this.convertValue(this.min, true);
        const max = this.convertValue(this.max, true);

        return { min: Math.min(min, max), max: Math.max(min, max), step: this.step };
    }

    /**
     * Min/max/step as expressed by the underlying ioBroker object, in {@link getRawUnit}'s unit — unlike
     * {@link getMinMax}, not converted to the device unit. For a percent-mapped state (`realMin`/`realMax` set)
     * this returns the object's native range rather than the 0-100 percent range.
     */
    getRawMinMax(): { min: number; max: number; step?: number } | null {
        const min = this.realMin ?? this.min;
        const max = this.realMax ?? this.max;
        if (min === undefined || max === undefined) {
            return null;
        }

        return { min: Math.min(min, max), max: Math.max(min, max), step: this.step };
    }

    async updateMinMax(minMax: { min?: number; max?: number; step?: number }): Promise<void> {
        if (!this.object) {
            throw new Error(`Object not initialized`);
        }

        const changes: Partial<ioBroker.StateCommon> = {};
        const min = this.#sanitizeLimit(minMax.min, 'min');
        if (min !== undefined && min !== this.min) {
            this.min = min;
            this.object.common.min = min;
            changes.min = min;
        }
        const max = this.#sanitizeLimit(minMax.max, 'max');
        if (max !== undefined && max !== this.max) {
            this.max = max;
            this.object.common.max = max;
            changes.max = max;
        }
        const step = this.#sanitizeLimit(minMax.step, 'step');
        if (step !== undefined && step !== this.step) {
            this.step = step;
            this.object.common.step = step;
            changes.step = step;
        }
        if (Object.keys(changes).length > 0) {
            await this.adapter.extendObjectAsync(this.#id, { common: changes });
        }
    }

    /** Unit of the underlying ioBroker object. */
    getUnit(): string | undefined {
        return this.unit;
    }

    /**
     * Unit the underlying ioBroker object's own value is in — unlike {@link getUnit}, which is always '%' for a
     * percent-mapped state, this is the object's real unit (or `undefined` if it has none). Pairs with
     * {@link getRawMinMax}.
     */
    getRawUnit(): string | undefined {
        return this.valueType === ValueType.NumberPercent ? this.rawUnit : this.unit;
    }

    /** Unit that `value`, the setters and {@link getMinMax} are expressed in. */
    get deviceUnit(): string | undefined {
        if (this.valueType === ValueType.NumberPercent) {
            return '%';
        }
        return this.state.deviceUnit ?? this.state.defaultUnit ?? this.unit;
    }

    get id(): string {
        return this.#id;
    }

    get role(): string {
        return this.object?.common.role ?? 'state';
    }

    get isValid(): boolean {
        return this.#valid;
    }

    #sanitizeLimit(value: unknown, name: 'min' | 'max' | 'step'): number | undefined {
        if (value === undefined || value === null) {
            return undefined;
        }
        if (isFiniteNumber(value)) {
            return value;
        }
        this.adapter.log.warn(
            `Ignoring invalid ${name} value ${JSON.stringify(value)} for state ${this.#id} of object`,
        );
        return undefined;
    }

    protected parseMinMax(percent = false): void {
        if (!this.object) {
            throw new Error(`Object not initialized`);
        }
        const obj = this.object;
        if (percent) {
            this.min = 0;
            this.max = 100;
            this.realMin = this.#sanitizeLimit(obj?.common?.min, 'min') ?? 0;
            this.realMax = this.#sanitizeLimit(obj?.common?.max, 'max') ?? 100;
            this.rawUnit = obj?.common?.unit;
            this.unit = '%';
            if (obj.common.type !== 'number') {
                throw new Error(`State ${this.#id} is not a number`);
            }
        } else {
            // Use min/max from object common (which may have been set from state definition)
            this.min = this.#sanitizeLimit(obj?.common?.min, 'min') ?? this.state.defaultMin;
            this.max = this.#sanitizeLimit(obj?.common?.max, 'max') ?? this.state.defaultMax;
            if (this.min !== undefined && this.max === undefined) {
                this.max = 100;
            } else if (this.min === undefined && this.max !== undefined) {
                this.min = 0;
            }
            this.unit = obj?.common?.unit ?? this.state.deviceUnit ?? this.state.defaultUnit;
        }
        this.step = this.#sanitizeLimit(obj?.common?.step, 'step') ?? this.state.defaultStep;
    }

    protected parseMode(): void {
        if (!this.object) {
            throw new Error(`Object not initialized`);
        }
        // {'MODE_VALUE': 'MODE_TEXT'}
        let modes: { [key: string]: T } | undefined = this.object?.common?.states;
        if (modes) {
            // convert ['Auto'] => {'Auto': 'AUTO'}
            if (Array.isArray(modes)) {
                const _m: { [key: string]: T } = {};
                modes.forEach((mode: T) => (_m[mode as string] = (mode as string).toUpperCase() as T));
                modes = _m;
            }
            this.modes = this.#withKnownModes(modes);
            this.adapter.log.debug(
                `Initialize modes: ${Object.entries(modes)
                    .map(([key, value]) => `(${key}) ${String(value)}`)
                    .join(',')} for ${this.#id}`,
            );
        } else {
            this.modes = {};
            this.adapter.log.debug(`No modes found for ${this.#id}`);
        }
    }

    /** Replaces each label that matches a known mode apart from case by the known mode. */
    #withKnownModes(modes: { [key: string]: T }): { [key: string]: T } {
        const known = this.knownModes;
        if (known === undefined) {
            return modes;
        }
        const result: { [key: string]: T } = {};
        for (const [key, label] of Object.entries(modes)) {
            const match = known.find(
                mode =>
                    typeof mode === 'string' && typeof label === 'string' && mode.toUpperCase() === label.toUpperCase(),
            );
            result[key] = match ?? label;
        }
        return result;
    }

    getModes(): T[] {
        if (!this.object) {
            throw new Error(`Object not initialized`);
        }
        const modes = this.modes;
        if (!modes) {
            return [];
        }
        return Object.keys(modes).map(key => modes[key]);
    }

    /**
     * Convert a display value (enum label) back to its raw state key.
     * No-op for non-enum states or when the value does not match a mode label.
     */
    getRawEnumValue(value: T): T {
        if (this.valueType !== ValueType.Enum || !this.modes) {
            return value;
        }
        const isNumberType = this.object?.common?.type === 'number';
        for (const [key, label] of Object.entries(this.modes)) {
            if (label === value) {
                return isNumberType && /^[0-9]+$/.test(key) ? (parseInt(key, 10) as T) : (key as T);
            }
        }
        // Not a label: coerce a numeric string back to a number when the state should be numeric
        if (isNumberType && typeof value === 'string' && /^[0-9]+$/.test(value)) {
            return parseInt(value, 10) as T;
        }
        return value;
    }

    async updateModes(modes: { [key: string]: T }): Promise<void> {
        if (!this.object) {
            throw new Error(`Object not initialized`);
        }
        this.modes = modes;
        this.object.common.states = modes;
        await this.#replaceStoredStates(modes);
        this.adapter.log.debug(
            `Updated modes: ${Object.entries(modes)
                .map(([key, value]) => `(${key}) ${String(value)}`)
                .join(',')} for ${this.#id}`,
        );
    }

    /** Replaces `common.states` whole, so removed values disappear; extendObject would merge them deeply. */
    async #replaceStoredStates(states: ioBroker.Object['common']['states']): Promise<void> {
        const stored = await this.adapter.getForeignObjectAsync(this.#id);
        if (stored) {
            stored.common.states = states;
            await this.adapter.setForeignObjectAsync(this.#id, stored);
        }
    }

    /** Convert the value from the unit of the state to the device unit ("toDefaultUnit"===true) or from the device unit */
    convertValue(value: number, toDefaultUnit = false): number {
        const deviceUnit = this.deviceUnit;
        if (this.unit && deviceUnit && this.unit !== deviceUnit) {
            if (this.unitConversionMap[this.unit]) {
                const convertedValue = this.unitConversionMap[this.unit](value, toDefaultUnit);
                this.adapter.log.debug(
                    `Converted value ${value} with ${this.unit} (to default: ${toDefaultUnit}): ${convertedValue} ${deviceUnit}`,
                );
                return convertedValue;
            }
        }
        return value;
    }

    /** Used for Matter devices to update the value */
    updateValue(value: T): Promise<void> {
        return this.setValue((value === undefined ? null : value) as T, true);
    }

    /** Used for ioBroker states to update the value */
    async setValue(value: T, isUpdate = false): Promise<void> {
        if (value === undefined) {
            throw new Error(`Value ${JSON.stringify(value)} is not valid`);
        }
        if (!this.object) {
            throw new Error(`Object not initialized`);
        }
        if (isUpdate && this.#isIoBrokerState) {
            throw new Error(`Cannot set value for ioBroker state ${this.#id}`);
        }
        if (!this.#enabled) {
            return;
        }

        const object = this.object;
        const valueType = this.valueType === ValueType.Enum ? 'enum' : object?.common?.type;

        // A nullable Matter attribute that carries no value means unknown, which an ioBroker state expresses
        // as null; parsing or mapping it would invent a number or an enum label the device never reported
        if (value === null) {
            this.value = value;
            this.adapter.log.debug(`Set ${this.#id} to null (ack = ${!this.#isIoBrokerState})`);
            await this.adapter.setForeignStateAsync(this.#id, null, !this.#isIoBrokerState);
            return;
        }

        // `value` gets converted below into the ioBroker object's unit for writing; getters and their
        // documentation promise the device unit, so `this.value` is cached from this instead.
        const deviceValue = value;
        if (this.valueType !== ValueType.Enum && typeof value === 'number') {
            // Convert the value from Default unit to the unit of the state
            value = this.convertValue(value, false) as T;
        }

        if (this.realMin !== undefined && this.realMax !== undefined) {
            // convert values
            let realValue: number = typeof value === 'boolean' ? (value ? 100 : 0) : parseFloat(value as string);
            realValue = (realValue / 100) * (this.realMax - this.realMin) + this.realMin;

            if (!Number.isFinite(realValue)) {
                throw new Error(`Value ${JSON.stringify(value)} is not a number`);
            }
            if (isFiniteNumber(object.common.min) && realValue < object.common.min) {
                throw new Error(`Value ${realValue} is less than min ${object.common.min}`);
            }
            if (isFiniteNumber(object.common.max) && realValue > object.common.max) {
                throw new Error(`Value ${realValue} is greater than max ${object.common.max}`);
            }

            this.value = deviceValue;
            this.adapter.log.debug(
                `Set ${this.#id} to "${realValue}" after min/max-correction (ack = ${!this.#isIoBrokerState})`,
            );
            await this.adapter.setForeignStateAsync(this.#id, realValue, !this.#isIoBrokerState);
        } else {
            // convert value
            if (typeof value !== valueType) {
                if (valueType === 'boolean') {
                    const realValue: boolean =
                        value === 'true' ||
                        value === '1' ||
                        value === 1 ||
                        value === true ||
                        value === 'on' ||
                        value === 'ON';
                    this.value = deviceValue;
                    this.adapter.log.debug(
                        `Set ${this.#id} to (boolean) "${realValue}" (ack = ${!this.#isIoBrokerState})`,
                    );
                    await this.adapter.setForeignStateAsync(this.#id, realValue, !this.#isIoBrokerState);
                } else if (valueType === 'number') {
                    // A state the detector types as `boolean | number` can be backed by a numeric object,
                    // and the boolean branch above accepts 1/0 for the mirrored case
                    const realValue: number =
                        typeof value === 'boolean' ? (value ? 1 : 0) : parseFloat(value as string);

                    if (!Number.isFinite(realValue)) {
                        throw new Error(`Value ${JSON.stringify(value)} is not a number`);
                    }
                    if (isFiniteNumber(object.common.min) && realValue < object.common.min) {
                        throw new Error(`Value ${JSON.stringify(value)} is less than min ${object.common.min}`);
                    }
                    if (isFiniteNumber(object.common.max) && realValue > object.common.max) {
                        throw new Error(`Value ${JSON.stringify(value)} is greater than max ${object.common.max}`);
                    }

                    this.value = deviceValue;
                    this.adapter.log.debug(
                        `Set ${this.#id} to (number) "${realValue}" (ack = ${!this.#isIoBrokerState})`,
                    );
                    await this.adapter.setForeignStateAsync(this.#id, realValue, !this.#isIoBrokerState);
                } else if (valueType === 'string') {
                    const realValue = String(value);
                    this.value = deviceValue;
                    this.adapter.log.debug(
                        `Set ${this.#id} to (string) "${realValue}" (ack = ${!this.#isIoBrokerState})`,
                    );
                    await this.adapter.setForeignStateAsync(this.#id, realValue, !this.#isIoBrokerState);
                } else if (valueType === 'json') {
                    const realValue: string = JSON.stringify(value);
                    this.value = deviceValue;
                    this.adapter.log.debug(
                        `Set ${this.#id} to (json) "${realValue}" (ack = ${!this.#isIoBrokerState})`,
                    );
                    await this.adapter.setForeignStateAsync(this.#id, realValue, !this.#isIoBrokerState);
                } else if (valueType === 'mixed') {
                    this.value = deviceValue;
                    this.adapter.log.debug(
                        `Set ${this.#id} to (mixed) ${JSON.stringify(value)} (ack = ${!this.#isIoBrokerState})`,
                    );
                    await this.adapter.setForeignStateAsync(
                        this.#id,
                        value as ioBroker.StateValue,
                        !this.#isIoBrokerState,
                    );
                } else if (valueType === 'enum') {
                    let realValue: number | string | T = value;
                    if (this.modes) {
                        for (const [key, value] of Object.entries(this.modes)) {
                            if (realValue === value) {
                                realValue = key;
                                break;
                            }
                        }
                        this.adapter.log.debug(
                            `Mapped enum value for ${this.#id}: ${String(value)} --> ${String(realValue)}`,
                        );
                        if (
                            this.object.common.type === 'number' &&
                            typeof realValue === 'string' &&
                            realValue.match(/^[0-9]+$/)
                        ) {
                            realValue = parseInt(realValue, 10);
                            this.adapter.log.debug(`Converted enum value to number: ${realValue}`);
                        } else if (this.object.common.type === 'number' && typeof realValue === 'boolean') {
                            // A number enum state that gets a boolean is a 0 / 1 switch, e.g. SWING without listed values
                            realValue = realValue ? 1 : 0;
                        }
                    } else {
                        this.adapter.log.info(`Cannot map enum value for ${this.#id} without modes`);
                    }
                    this.value = deviceValue;
                    this.adapter.log.debug(
                        `Set ${this.#id} to (enum) ${JSON.stringify(realValue)} (ack = ${!this.#isIoBrokerState})`,
                    );
                    await this.adapter.setForeignStateAsync(this.#id, realValue as string, !this.#isIoBrokerState);
                }
                return;
            }

            if (valueType === 'number') {
                if (isFiniteNumber(object.common.min) && Number(value) < object.common.min) {
                    throw new Error(`Value ${JSON.stringify(value)} is less than min ${object.common.min}`);
                }
                if (isFiniteNumber(object.common.max) && Number(value) > object.common.max) {
                    throw new Error(`Value ${JSON.stringify(value)} is greater than max ${object.common.max}`);
                }

                if (typeof value === 'number') {
                    const valueStr = (value as number).toString();
                    const numberOfDigits = valueStr.includes('.') ? valueStr.split('.')[1].length : 0;
                    if (numberOfDigits > 4) {
                        value = parseFloat(value.toFixed(4)) as T;
                    }
                }
            }

            this.value = deviceValue;
            this.adapter.log.debug(`Set ${this.#id} to ${JSON.stringify(value)} (ack = ${!this.#isIoBrokerState})`);
            await this.adapter.setForeignStateAsync(this.#id, value as ioBroker.StateValue, !this.#isIoBrokerState);
        }
    }

    updateState = async (
        state: ioBroker.State | null | undefined,
        ignoreEnabledStatus = false,
        isInitialState = false,
    ): Promise<void> => {
        if (!state) {
            if (this.#isIoBrokerState) {
                // State expired or object got deleted, verify if the object still exists
                const obj = await this.adapter.getForeignObjectAsync(this.#id);
                if (!obj) {
                    this.#valid = false;
                    this.emit('validChanged');
                }
            }
            return;
        } else if (!this.#valid) {
            this.#valid = true;
            this.emit('validChanged');
        }

        if (!isInitialState && state.ack !== this.#isIoBrokerState) {
            // For Device implementation only acked values are considered to be forwarded to the controllers
            return;
        }

        let value = state.val;
        if (this.valueType === ValueType.Enum && this.modes) {
            const mapped = this.modes[value as string] as ioBroker.StateValue | undefined;
            value = mapped !== undefined ? mapped : (value ?? null);
        } else if (typeof value === 'number') {
            // Convert the value from the unit of the state to the Default unit
            value = this.convertValue(value, true);
        }

        if (this.realMin !== undefined && this.realMax !== undefined) {
            const real = typeof value === 'number' ? value : typeof value === 'string' ? parseFloat(value) : NaN;
            // A null or non-numeric state is an unknown value, not a percent
            this.value = (
                Number.isFinite(real) ? ((real - this.realMin) / (this.realMax - this.realMin)) * 100 : null
            ) as T;
        } else {
            this.value = value as T;
        }
        if (isInitialState && !this.#isIoBrokerState) {
            // The stored value of a Matter-side state is what the device last reported, not a command for it
            this.adapter.log.debug(`Read initial value for ${this.#id}: ${JSON.stringify(this.value)}`);
            return;
        }
        const callUpdateHandler = this.#enabled || ignoreEnabledStatus;
        this.adapter.log.debug(
            `Received state change for ${this.#id}: ${JSON.stringify(state.val)} (ack=${state.ack}) --> ${JSON.stringify(this.value)} (triggerUpdate=${callUpdateHandler})`,
        );
        if (this.updateHandler && callUpdateHandler) {
            await this.updateHandler(this);
        } else if (this.updateHandler) {
            this.#dirty = true;
        }
    };

    /**
     * Calls `handler` for every change that is a command for the other side.
     *
     * @param handler called for an acked change of an ioBroker state and for an unacked change of a Matter-side state
     * @param updateState read the current value once. For an ioBroker state that value is passed to `handler`; for a
     *   Matter-side state it is only taken as the current value, so a value the device reported is never written
     *   back to it.
     */
    async subscribe(handler: (object: DeviceStateObject<T>) => Promise<void>, updateState = true): Promise<void> {
        this.updateHandler = handler;
        await SubscribeManager.subscribe(this.#id, this.updateState);
        if (updateState) {
            // read first time the state
            try {
                const state = await this.adapter.getForeignStateAsync(this.#id);
                if (state) {
                    await this.updateState(state, false, true);
                }
            } catch (e) {
                this.adapter.log.warn(`Cannot get state ${this.#id}: ${e}`);
            }
        } else {
            this.adapter.log.debug(`Subscribed to ${this.#id}`);
        }
    }

    async unsubscribe(): Promise<void> {
        await SubscribeManager.unsubscribe(this.#id, this.updateState);
        this.updateHandler = undefined;
    }

    get ioBrokerState(): DetectorState {
        return this.state;
    }
}
