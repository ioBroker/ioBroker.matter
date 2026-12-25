// Import types and dependencies
import { Types } from '@iobroker/type-detector';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import { StateAccessType } from '../src/lib/devices/GenericDevice';
import { ValueType } from '../src/lib/devices/DeviceStateObject';

const excludedTypes: string[] = ['unknown', 'instance', 'tv', 'modeSelect'];

// Interface for the state structure used in tests
interface TestState {
    name: string;
    id: string;
    type?: string;
    val?: any;
}

// Interface for the device detection structure  
interface TestDetectedDevice {
    states: TestState[];
    type: Types;
    isIoBrokerDevice: boolean;
}

// Interface for the mock adapter log object
interface MockLog {
    debug: (...args: any[]) => void;
    info: (...args: any[]) => void;
    warn: (...args: any[]) => void;
    error: (...args: any[]) => void;
}

// Interface for the ioBroker state object
interface MockState {
    ts: number;
    val: any;
    ack: boolean;
}

// Interface for the ioBroker object
interface MockObject {
    _id: string;
    common: {
        type?: string;
        min?: number;
        max?: number;
        unit?: string;
        states?: { [key: string]: string };
    };
    type: string;
}

// create a maximal set of states
const detectedDevices: TestDetectedDevice = {
    states: [
        { name: 'SET', id: '0_userdata.0.set', type: 'mixed' },
        { name: 'ACTUAL', id: '0_userdata.0.actual', type: 'mixed' },
        { name: 'POWER', id: '0_userdata.0.power', type: 'boolean' },
        { name: 'HUMIDITY', id: '0_userdata.0.humidity', type: 'number' },
        { name: 'SPEED', id: '0_userdata.0.speed', type: 'enum' },
        { name: 'BOOST', id: '0_userdata.0.boost', type: 'boolean' },
        { name: 'MODE', id: '0_userdata.0.mode', type: 'enum' },

        { name: 'SWING', id: '0_userdata.0.swing', type: 'enum' },
        { name: 'STOP', id: '0_userdata.0.stop', type: 'boolean' },
        { name: 'OPEN', id: '0_userdata.0.open', type: 'boolean' },
        { name: 'CLOSE', id: '0_userdata.0.close', type: 'boolean' },
        { name: 'TILT_SET', id: '0_userdata.0.tilt_set', type: 'number' },
        { name: 'TILT_ACTUAL', id: '0_userdata.0.tilt_actual', type: 'number' },
        { name: 'TILT_STOP', id: '0_userdata.0.tilt_stop', type: 'boolean' },
        { name: 'TILT_OPEN', id: '0_userdata.0.tilt_open', type: 'boolean' },
        { name: 'TILT_CLOSE', id: '0_userdata.0.tilt_close', type: 'boolean' },
        { name: 'DOOR_STATE', id: '0_userdata.0.door_state', type: 'boolean' },

        { name: 'PRESS', id: '0_userdata.0.press', type: 'boolean' },
        { name: 'PRESS_LONG', id: '0_userdata.0.press_long', type: 'boolean' },

        { name: 'FILE', id: '0_userdata.0.file', type: 'string' },
        { name: 'AUTOFOCUS', id: '0_userdata.0.autofocus', type: 'boolean' },
        { name: 'AUTOWHITEBALANCE', id: '0_userdata.0.autowhiteballance', type: 'boolean' },
        { name: 'BRIGHTNESS', id: '0_userdata.0.brightness', type: 'number' },
        { name: 'NIGHTMODE', id: '0_userdata.0.nightmode', type: 'boolean' },
        { name: 'PTZ', id: '0_userdata.0.ptz', type: 'boolean' },

        { name: 'URL', id: '0_userdata.0.url', type: 'string' },

        { name: 'ON_SET', id: '0_userdata.0.on_set', type: 'boolean' },
        { name: 'ON', id: '0_userdata.0.on', type: 'boolean' },
        { name: 'ON_ACTUAL', id: '0_userdata.0.on_actual', type: 'boolean' },

        { name: 'ELECTRIC_POWER', id: '0_userdata.0.electric_power', type: 'number' },
        { name: 'CURRENT', id: '0_userdata.0.current', type: 'number' },
        { name: 'VOLTAGE', id: '0_userdata.0.voltage', type: 'number' },
        { name: 'CONSUMPTION', id: '0_userdata.0.consumption', type: 'number' },
        { name: 'FREQUENCY', id: '0_userdata.0.frequency', type: 'number' },

        { name: 'GPS', id: '0_userdata.0.GPS', type: 'string' },
        { name: 'LONGITUDE', id: '0_userdata.0.LONGITUDE', type: 'number' },
        { name: 'LATITUDE', id: '0_userdata.0.LATITUDE', type: 'number' },
        { name: 'ELEVATION', id: '0_userdata.0.ELEVATION', type: 'number' },
        { name: 'RADIUS', id: '0_userdata.0.RADIUS', type: 'number' },
        { name: 'ACCURACY', id: '0_userdata.0.ACCURACY', type: 'number' },

        { name: 'STATE', id: '0_userdata.0.STATE.state', type: 'enum' },
        { name: 'PLAY', id: '0_userdata.0.PLAY.play', type: 'boolean' },
        { name: 'PAUSE', id: '0_userdata.0.PAUSE', type: 'boolean' },
        { name: 'STOP', id: '0_userdata.0.STOP', type: 'boolean' },
        { name: 'NEXT', id: '0_userdata.0.NEXT', type: 'boolean' },
        { name: 'PREV', id: '0_userdata.0.PREV', type: 'boolean' },
        { name: 'SHUFFLE', id: '0_userdata.0.SHUFFLE', type: 'boolean' },
        { name: 'REPEAT', id: '0_userdata.0.REPEAT', type: 'number' },
        { name: 'ARTIST', id: '0_userdata.0.ARTIST', type: 'string' },
        { name: 'ALBUM', id: '0_userdata.0.ALBUM' },
        { name: 'TITLE', id: '0_userdata.0.TITLE' },
        { name: 'COVER', id: '0_userdata.0.COVER' },
        { name: 'DURATION', id: '0_userdata.0.DURATION', type: 'number' },
        { name: 'ELAPSED', id: '0_userdata.0.ELAPSED' },
        { name: 'SEEK', id: '0_userdata.0.SEEK' },
        { name: 'TRACK', id: '0_userdata.0.TRACK' },
        { name: 'EPISODE', id: '0_userdata.0.EPISODE' },
        { name: 'SEASON', id: '0_userdata.0.SEASON' },
        { name: 'VOLUME', id: '0_userdata.0.VOLUME', type: 'number' },
        { name: 'VOLUME_ACTUAL', id: '0_userdata.0.VOLUME_ACTUAL', type: 'number' },
        { name: 'MUTE', id: '0_userdata.0.MUTE' },
        { name: 'CONNECTED', id: '0_userdata.0.CONNECTED' },
        { name: 'PLAYER_NAME', id: '0_userdata.0.PLAYER_NAME', type: 'string' },
        { name: 'PLAYER_TYPE', id: '0_userdata.0.PLAYER_TYPE', type: 'string' },

        { name: 'MAP_BASE64', id: '0_userdata.0.MAP_BASE64' },
        { name: 'MAP_URL', id: '0_userdata.0.MAP_URL' },
        { name: 'WORK_MODE', id: '0_userdata.0.WORK_MODE', type: 'enum' },
        { name: 'WATER', id: '0_userdata.0.WATER' },
        { name: 'WASTE', id: '0_userdata.0.WASTE' },
        { name: 'BATTERY', id: '0_userdata.0.BATTERY', type:'number' },
        { name: 'STATE', id: '0_userdata.0.STATE' },
        { name: 'PAUSE', id: '0_userdata.0.PAUSE' },
        { name: 'WASTE_ALARM', id: '0_userdata.0.WASTE_ALARM' },
        { name: 'WATER_ALARM', id: '0_userdata.0.WATER_ALARM' },
        { name: 'FILTER', id: '0_userdata.0.FILTER' },
        { name: 'BRUSH', id: '0_userdata.0.BRUSH' },
        { name: 'SENSORS', id: '0_userdata.0.SENSORS' },
        { name: 'SIDE_BRUSH', id: '0_userdata.0.SIDE_BRUSH' },

        { name: 'TITLE', id: '0_userdata.0.TITLE' },
        { name: 'INFO', id: '0_userdata.0.INFO' },
        { name: 'START', id: '0_userdata.0.START' },
        { name: 'END', id: '0_userdata.0.END' },
        { name: 'ICON', id: '0_userdata.0.ICON' },
        { name: 'DESC', id: '0_userdata.0.DESC' },

        { name: 'ICON', id: '0_userdata.0.ICON' },
        { name: 'PRECIPITATION_CHANCE', id: '0_userdata.0.PRECIPITATION_CHANCE', type: 'number' },
        { name: 'PRECIPITATION_TYPE', id: '0_userdata.0.PRECIPITATION_TYPE' },
        { name: 'PRESSURE', id: '0_userdata.0.PRESSURE', type: 'number' },
        { name: 'PRESSURE_TENDENCY', id: '0_userdata.0.PRESSURE_TENDENCY', type: 'number' },
        { name: 'REAL_FEEL_TEMPERATURE', id: '0_userdata.0.REAL_FEEL_TEMPERATURE', type: 'number' },
        { name: 'HUMIDITY', id: '0_userdata.0.HUMIDITY', type: 'number' },
        { name: 'UV', id: '0_userdata.0.UV', type: 'number' },
        { name: 'WEATHER', id: '0_userdata.0.WEATHER' },
        { name: 'WIND_DIRECTION', id: '0_userdata.0.WIND_DIRECTION', type: 'number' },
        { name: 'WIND_GUST', id: '0_userdata.0.WIND_GUST', type: 'number' },
        { name: 'WIND_SPEED', id: '0_userdata.0.WIND_SPEED', type: 'number' },

        { name: 'TEMP_MIN', id: '0_userdata.0.TEMP_MIN', type: 'number' },
        { name: 'TEMP_MAX', id: '0_userdata.0.TEMP_MAX', type: 'number' },
        { name: 'DATE', id: '0_userdata.0.DATE' },
        { name: 'DOW', id: '0_userdata.0.DOW', type: 'number' },
        { name: 'TEMP', id: '0_userdata.0.TEMP', type: 'number' },
        { name: 'PRESSURE', id: '0_userdata.0.PRESSURE', type: 'number' },
        { name: 'HUMIDITY', id: '0_userdata.0.HUMIDITY', type: 'number' },
        { name: 'TIME_SUNRISE', id: '0_userdata.0.TIME_SUNRISE' },
        { name: 'TIME_SUNSET', id: '0_userdata.0.TIME_SUNSET' },
        { name: 'WIND_CHILL', id: '0_userdata.0.WIND_CHILL', type: 'number' },
        { name: 'FEELS_LIKE', id: '0_userdata.0.FEELS_LIKE', type: 'number' },
        { name: 'WIND_SPEED', id: '0_userdata.0.WIND_SPEED', type: 'number' },
        { name: 'WIND_DIRECTION', id: '0_userdata.0.WIND_DIRECTION', type: 'number' },
        { name: 'WIND_DIRECTION_STR', id: '0_userdata.0.WIND_DIRECTION_STR', type: 'string' },
        { name: 'WIND_ICON', id: '0_userdata.0.WIND_ICON', type: 'string' },
        { name: 'HISTORY_CHART', id: '0_userdata.0.HISTORY_CHART' },
        { name: 'FORECAST_CHART', id: '0_userdata.0.FORECAST_CHART' },
        { name: 'PRECIPITATION', id: '0_userdata.0.PRECIPITATION' },
        { name: 'LOCATION', id: '0_userdata.0.LOCATION', type: 'string' },

        { name: 'SECOND', id: '0_userdata.0.secondary' },

        { name: 'PARTY', id: '0_userdata.0.party' },

        { name: 'RED', id: '0_userdata.0.RED', type: 'number' },
        { name: 'GREEN', id: '0_userdata.0.GREEN', type: 'number' },
        { name: 'BLUE', id: '0_userdata.0.BLUE', type: 'number' },
        { name: 'WHITE', id: '0_userdata.0.WHITE', type: 'number' },
        { name: 'RGB', id: '0_userdata.0.RGB', type: 'string' },
        { name: 'RGBW', id: '0_userdata.0.RGBW', type: 'string' },
        { name: 'HUE', id: '0_userdata.0.HUE', type: 'number' },
        { name: 'CIE', id: '0_userdata.0.CIE', type: 'string' },

        { name: 'DIMMER', id: '0_userdata.0.dimmer', type: 'number' },
        { name: 'BRIGHTNESS', id: '0_userdata.0.brightness', type: 'number' },
        { name: 'SATURATION', id: '0_userdata.0.saturation', type: 'number' },
        { name: 'TEMPERATURE', id: '0_userdata.0.temperature', type: 'number' },
        { name: 'TRANSITION_TIME', id: '0_userdata.0.TRANSITIONTIME', type: 'number' },
        { name: 'EFFECT', id: '0_userdata.0.EFFECT', type: 'enum' },

        { name: 'LEVEL', id: '0_userdata.0.level', type: 'number' },

        { name: 'ON_TIME', id: '0_userdata.0.on_time', type: 'number' },

        { name: 'SET_HEATING', id: '0_userdata.0.set_heating', type: 'number' },
        { name: 'SET_COOLING', id: '0_userdata.0.set_cooling', type: 'number' },
        { name: 'WORKING_MODE', id: '0_userdata.0.working_mode', type: 'enum' },
        { name: 'VALVE', id: '0_userdata.0.valve', type: 'number' },
        { name: 'WINDOW', id: '0_userdata.0.window', type: 'boolean' },
        { name: 'SPEED_LEVEL', id: '0_userdata.0.speed_level', type: 'number' },
        { name: 'AIRFLOW_DIRECTION', id: '0_userdata.0.airflow_direction', type: 'enum' },
        { name: 'FILTER_CONDITION', id: '0_userdata.0.filter_condition', type: 'number' },
        { name: 'FILTER_CONDITION_CARBON', id: '0_userdata.0.filter_condition_carbon', type: 'number' },
        { name: 'FILTER_CHANGE', id: '0_userdata.0.filter_change', type: 'boolean' },

        { name: 'HOME', id: '0_userdata.0.home', type: 'boolean' },
        { name: 'RUN_MODE', id: '0_userdata.0.run_mode', type: 'enum' },
        { name: 'PROGRESS', id: '0_userdata.0.progress', type: 'number' },
        { name: 'PHASE', id: '0_userdata.0.phase', type: 'string' },

        { name: 'OPENED', id: '0_userdata.0.opened', type: 'boolean' },
        { name: 'CLOSED', id: '0_userdata.0.closed', type: 'boolean' },

        { name: 'SEVERITY', id: '0_userdata.0.severity', type: 'enum' },
        { name: 'MUTED', id: '0_userdata.0.muted', type: 'boolean' },
        { name: 'TEST', id: '0_userdata.0.test', type: 'boolean' },

        { name: 'FLOW', id: '0_userdata.0.flow', type: 'number' },

        { name: 'AQI', id: '0_userdata.0.aqi', type: 'enum' },
        { name: 'CO2', id: '0_userdata.0.co2', type: 'number' },
        { name: 'CO2_LEVEL', id: '0_userdata.0.co2_level', type: 'enum' },
        { name: 'TVOC', id: '0_userdata.0.tvoc', type: 'number' },
        { name: 'TVOC_LEVEL', id: '0_userdata.0.tvoc_level', type: 'enum' },
        { name: 'PM1', id: '0_userdata.0.pm1', type: 'number' },
        { name: 'PM1_LEVEL', id: '0_userdata.0.pm1_level', type: 'enum' },
        { name: 'PM25', id: '0_userdata.0.pm25', type: 'number' },
        { name: 'PM25_LEVEL', id: '0_userdata.0.pm25_level', type: 'enum' },
        { name: 'PM10', id: '0_userdata.0.pm10', type: 'number' },
        { name: 'PM10_LEVEL', id: '0_userdata.0.pm10_level', type: 'enum' },
        { name: 'CO', id: '0_userdata.0.co', type: 'boolean' },
        { name: 'CO_LEVEL', id: '0_userdata.0.co_level', type: 'enum' },
        { name: 'NO2', id: '0_userdata.0.no2', type: 'number' },
        { name: 'NO2_LEVEL', id: '0_userdata.0.no2_level', type: 'enum' },
        { name: 'O3', id: '0_userdata.0.o3', type: 'number' },
        { name: 'O3_LEVEL', id: '0_userdata.0.o3_level', type: 'enum' },
        { name: 'CH2O', id: '0_userdata.0.ch2o', type: 'number' },
        { name: 'CH2O_LEVEL', id: '0_userdata.0.ch2o_level', type: 'enum' },
        { name: 'RN', id: '0_userdata.0.rn', type: 'number' },
        { name: 'RN_LEVEL', id: '0_userdata.0.rn_level', type: 'enum' },
        { name: 'SO2', id: '0_userdata.0.so2', type: 'number' },
        { name: 'SO2_LEVEL', id: '0_userdata.0.so2_level', type: 'enum' },

        { name: 'ERROR', id: '0_userdata.0.error', type: 'boolean' },
        { name: 'MAINTAIN', id: '0_userdata.0.maintain', type: 'boolean' },
        { name: 'UNREACH', id: '0_userdata.0.unreach', type: 'boolean' },
        { name: 'LOWBAT', id: '0_userdata.0.lowbat', type: 'boolean' },
        { name: 'WORKING', id: '0_userdata.0.working', type: 'boolean' },
        { name: 'DIRECTION', id: '0_userdata.0.direction', type: 'boolean' },
        { name: 'DIRECTION_ENUM', id: '0_userdata.0.direction_enum', type: 'enum' },
        { name: 'RSSI', id: '0_userdata.0.rssi', type: 'number' },
    ],
    type: 'abstract' as any,
    isIoBrokerDevice: true,
};

// The flat fixture above pins one ioBroker object type per state id, but some ids are reused by
// device classes that need a different type for the same name (e.g. CO is a boolean alarm flag for
// FireAlarm/CoAlarm but a numeric ppm concentration for AirQuality). Override per Types member here
// instead of forking the fixture.
const stateTypeOverridesByType: Partial<Record<Types, Record<string, TestState['type']>>> = {
    [Types.airQuality]: { '0_userdata.0.co': 'number' },
};

function resolveStateType(id: string, entry: TestState | undefined): TestState['type'] {
    return stateTypeOverridesByType[detectedDevices.type]?.[id] ?? entry?.type;
}

class Adapter {
    public log: MockLog;
    public subscribed: string[];
    public states: { [id: string]: MockState };
    public namespace: string;
    public subscribeManager?: typeof SubscribeManager;

    constructor() {
        this.log = {
            debug: console.log,
            info: console.log,
            warn: console.log,
            error: console.log,
        };
        this.subscribed = [];
        this.states = {};
        this.namespace = 'matter.0';
    }

    setSubscribeManager(subscribeManager: typeof SubscribeManager): void {
        this.subscribeManager = subscribeManager;
    }

    async getForeignObjectAsync(id: string): Promise<MockObject | null> {
        const entry = detectedDevices.states.find(state => state.id === id);
        const entryType = resolveStateType(id, entry);
        if (entryType === 'boolean' || entryType === 'string') {
            return {
                _id: id,
                common: {
                    type: entryType,
                },
                type: 'state',
            };
        }
        return {
            _id: id,
            common: {
                min: -100,
                max: 200,
                unit: '°C',
                type: 'number',
                states: entryType === 'enum' ? { 0: 'Dummy', 1: 'Dummy2' } : entryType === 'mixed' ? { null: 'Dummy' } : undefined,
            },
            type: 'state',
        };
    }

    async setForeignStateAsync(id: string, value: any): Promise<void> {
        console.log("SET", id, value);
        this.states[id] = this.states[id] || {} as MockState;
        this.states[id].ts = Date.now();
        this.states[id].val = value;
        this.states[id].ack = true; // Just simulate as if the state was acked directly
        if (this.subscribed.includes(id) && this.subscribeManager) {
            setTimeout(() => {
                this.subscribeManager!.observer(id, { ...this.states[id] } as any);
            }, 0);
        }
    }

    async getForeignStateAsync(id: string): Promise<MockState> {
        console.log("GET", id);
        if (!this.states[id]) {
            const entry = detectedDevices.states.find(state => state.id === id);
            const entryType = resolveStateType(id, entry);
            if (entry && entry.val !== undefined) {
                this.states[id] = { ts: Date.now(), val: entry.val, ack: true };
            } else if (entryType === 'enum') {
                this.states[id] = { ts: Date.now(), val: 0, ack: true };
            } else if (entryType === 'number') {
                this.states[id] = { ts: Date.now(), val: 1, ack: true };
            } else if (entryType === 'boolean') {
                this.states[id] = { ts: Date.now(), val: true, ack: true };
            } else if (entryType === 'string') {
                this.states[id] = { ts: Date.now(), val: 'test', ack: true };
            } else {
                this.states[id] = { ts: Date.now(), val: null, ack: true };
            }
        }
        return this.states[id];
    }

    async unsubscribeForeignStatesAsync(id: string): Promise<void> {
        // console.log('Unsubscribe', id);
        const pos = this.subscribed.indexOf(id);
        if (pos !== -1) {
            this.subscribed.splice(pos, 1);
        }
    }

    async subscribeForeignStatesAsync(id: string): Promise<void> {
        console.log('Subscribe', id);
        this.subscribed.push(id);
    }

    getSubscribed(): string[] {
        return this.subscribed;
    }

    extendObject(): void {
        // Nothing to do
    }
}

describe('Test Devices', function () {
    // const devices = fs.readdirSync(`${__dirname}/build/lib/devices`).filter(file => file.endsWith('.js') && file !== 'GenericDevice.js');
    // for (const device of devices) {
    //     it(`Test ${device.replace('.js', '')}`, function () {
    //          const Device = require(`../build/lib/devices/${device}`);
    //          const adapter = new Adapter();
    //          const deviceObj = new Device(adapter);
    //     });
    // }
    it('Test that all devices are existing', async function () {
        const types = Object.keys(Types).filter(type => !excludedTypes.includes(type));
        for (const type of types) {
            // detect that only read values are subscribed
            console.log(`------------------------\nCreated device for ${type}`);
            const className = type[0].toUpperCase() + type.substring(1);
            const Device = require(`../src/lib/devices/${className}`)[className];
            const adapter = new Adapter();
            SubscribeManager.setAdapter(adapter as any);
            adapter.setSubscribeManager(SubscribeManager);
            detectedDevices.type = type as Types;
            detectedDevices.isIoBrokerDevice = true;

            const deviceObj = new Device(detectedDevices, adapter, { enabled: true });
            await deviceObj.init();

            const properties = deviceObj.getProperties();
            const possibleProperties = deviceObj.getPossibleProperties();
            const subscribed = adapter.getSubscribed();
            const props = Object.keys(properties);
            for (const prop of props) {
                if (
                    properties[prop].accessType === StateAccessType.Read ||
                    properties[prop].accessType === StateAccessType.ReadWrite
                ) {
                    // check that read properties are subscribed
                    if (!subscribed.includes(properties[prop].read)) {
                        throw new Error(`Property "${prop}" of "${type}" was not subscribed, but it is readable`);
                    }
                } else if (properties[prop].accessType === StateAccessType.Write) {
                    // check that write-only properties are not subscribed
                    if (subscribed.includes(properties[prop].read)) {
                        throw new Error(`Property "${prop}" of "${type}" was subscribed, but it is only writable`);
                    }
                }

                if (
                    properties[prop].accessType === StateAccessType.Write ||
                    properties[prop].accessType === StateAccessType.ReadWrite
                ) {
                    // check setter
                    if (!deviceObj[`set${prop[0].toUpperCase()}${prop.substring(1)}`]) {
                        throw new Error(`Property "${prop}" of "${type}" has no setter`);
                    }
                    if (properties[prop].accessType === StateAccessType.Write) {
                        if (deviceObj[`get${prop[0].toUpperCase()}${prop.substring(1)}`]) {
                            throw new Error(`Property "${prop}" of "${type}" has getter`);
                        }
                    }
                } else if (properties[prop].accessType === StateAccessType.Write) {
                    // check getter
                    if (!deviceObj[`set${prop[0].toUpperCase()}${prop.substring(1)}`]) {
                        throw new Error(`Property "${prop}" of "${type}" has no setter`);
                    }
                    if (deviceObj[`get${prop[0].toUpperCase()}${prop.substring(1)}`]) {
                        throw new Error(`Property "${prop}" of "${type}" has getter`);
                    }
                }
                if (
                    properties[prop].accessType === StateAccessType.Read ||
                    properties[prop].accessType === StateAccessType.ReadWrite
                ) {
                    // Try to read value
                    if (deviceObj.getPropertyValue(prop) === undefined) {
                        if (prop !== 'directionEnum') { // This enum is special because overlaps name wise with  direction
                            throw new Error(`Property "${prop}" (${properties[prop].valueType}) of "${type}" has no value`);
                        }
                    } else if (properties[prop].valueType === ValueType.Enum) {
                        if (deviceObj.getPropertyValue(prop) !== 'Dummy') {
                            throw new Error(`Property "${prop}" (Enum) of "${type}" has wrong value`);
                        }
                    } else if (type === Types.airQuality && prop === 'co') {
                        if (typeof deviceObj.getPropertyValue(prop) !== 'number') {
                            throw new Error(
                                `Property "${prop}" of "${type}" should be a number, got ${typeof deviceObj.getPropertyValue(prop)}`,
                            );
                        }
                    }
                }
                if (properties[prop].accessType === StateAccessType.Write) {
                    let value: any;
                    if (
                        properties[prop].valueType === ValueType.Boolean ||
                        properties[prop].valueType === ValueType.Button
                    ) {
                        value = true;
                    } else if (properties[prop].valueType === ValueType.Enum) {
                        value = 1;
                    } else if (properties[prop].valueType === ValueType.String) {
                        value = prop;
                    } else {
                        value = 50;
                    }
                    // Try to write value
                    console.log(`Write ${prop} with ${value}`);
                    await deviceObj.setPropertyValue(prop, value);
                } else if (properties[prop].accessType === StateAccessType.ReadWrite) {
                    // subscribe on changes and try to read value
                    setTimeout(async () => {
                        let value: any;
                        if (
                            properties[prop].valueType === ValueType.Boolean ||
                            properties[prop].valueType === ValueType.Button
                        ) {
                            value = true;
                        } else if (properties[prop].valueType === ValueType.Enum) {
                            value = 1;
                        } else if (properties[prop].valueType === ValueType.String) {
                            value = prop;
                        } else {
                            value = 50;
                        }
                        console.log(`Write ${prop} with ${value}`);
                        await deviceObj.setPropertyValue(prop, value);
                        if (properties[prop].read !== properties[prop].write) {
                            console.log(`Write read value of ${prop} with ${value}`);
                            await adapter.setForeignStateAsync(properties[prop].read, value);
                        }
                    }, 0);

                    await new Promise<void>(resolve => {
                        const handler = (event: any) => {
                            console.log(`Detected change of ${event.property} to ${event.value}`);
                            deviceObj.offChange(handler);
                            resolve();
                        };
                        deviceObj.onChange(handler);
                    });
                }
            }
            if (Object.keys(possibleProperties).length) {
                throw new Error(
                    `Device "${type}" has not all properties detected: ${Object.keys(possibleProperties).join(', ')}`,
                );
            }

            await deviceObj.destroy();
            if (adapter.getSubscribed().length) {
                throw new Error(`Device "${type}" was not unsubscribed`);
            }
        }
    }).timeout(50000);

    it('Writes a boolean power state backed by a numeric object as 1/0', async function () {
        const Device = require(`../src/lib/devices/Pump`).Pump;
        const adapter = new Adapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);
        // An id absent from the shared fixture, so the mock reports it as a numeric object
        const _detectedDevices: TestDetectedDevice = {
            states: [{ name: 'POWER', id: '0_userdata.0.numeric_power' }],
            type: Types.pump,
            isIoBrokerDevice: true,
        };

        const deviceObj = new Device(_detectedDevices, adapter, { enabled: true });
        await deviceObj.init();

        await deviceObj.setPower(true);
        const on = await adapter.getForeignStateAsync('0_userdata.0.numeric_power');
        if (on.val !== 1) {
            throw new Error(`Expected 1 for a numeric power state set to true, got ${JSON.stringify(on.val)}`);
        }

        await deviceObj.setPower(false);
        const off = await adapter.getForeignStateAsync('0_userdata.0.numeric_power');
        if (off.val !== 0) {
            throw new Error(`Expected 0 for a numeric power state set to false, got ${JSON.stringify(off.val)}`);
        }

        await deviceObj.destroy();
    }).timeout(2000);

    it('Test min/max - negative', async function () {
        const Device = require(`../src/lib/devices/Thermostat`).Thermostat;
        const adapter = new Adapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);
        detectedDevices.type = Types.thermostat;

        const deviceObj = new Device(detectedDevices, adapter, { enabled: true });
        await deviceObj.init();

        const properties = deviceObj.getProperties();

        // subscribe on changes and try to read value
        await deviceObj.setPropertyValue('level', 30);
        const ioBrokerValue = await adapter.getForeignStateAsync(properties.level.read);
        await new Promise<void>(resolve =>
            setTimeout(() => {
                const deviceValue = deviceObj.getPropertyValue('level');
                if (ioBrokerValue.val !== deviceValue) {
                    throw new Error(
                        `Value of ${properties.level.read} is ${ioBrokerValue.val}, but should be ${deviceValue}`,
                    );
                }
                resolve();
            }, 100),
        );
        await deviceObj.destroy();
    }).timeout(2000);

    it('Test min/max - positive, readId=writeId', async function () {
        const Device = require(`../src/lib/devices/Slider`).Slider;
        const adapter = new Adapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);
        const _detectedDevices: TestDetectedDevice = {
            states: [{ name: 'SET', id: '0_userdata.0.set' }],
            type: Types.slider,
            isIoBrokerDevice: true,
        };

        const deviceObj = new Device(_detectedDevices, adapter, { enabled: true });
        await deviceObj.init();

        const properties = deviceObj.getProperties();

        // subscribe on changes and try to read value
        await deviceObj.setPropertyValue('level', 30);
        const ioBrokerValue = await adapter.getForeignStateAsync(properties.level.read);
        await new Promise<void>(resolve =>
            setTimeout(() => {
                const deviceValue = deviceObj.getPropertyValue('level');
                if (deviceValue !== 30) {
                    throw new Error(`Value of ${properties.level.read} is ${ioBrokerValue.val}, but should be 30`);
                }
                if (ioBrokerValue.val !== -10) {
                    throw new Error(`Value of ${properties.level.read} is ${ioBrokerValue.val}, but should be -10`);
                }
                resolve();
            }, 100),
        );

        await deviceObj.destroy();
    }).timeout(2000);

    it('Test min/max - positive, readId!=writeId', async function () {
        const Device = require(`../src/lib/devices/Slider`).Slider;
        const adapter = new Adapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);
        const _detectedDevices: TestDetectedDevice = {
            states: [
                { name: 'SET', id: '0_userdata.0.set' },
                { name: 'ACTUAL', id: '0_userdata.0.actual' },
            ],
            type: Types.slider,
            isIoBrokerDevice: true,
        };

        const deviceObj = new Device(_detectedDevices, adapter, { enabled: true });
        await deviceObj.init();

        const properties = deviceObj.getProperties();

        // subscribe on changes and try to read value
        await deviceObj.setPropertyValue('level', 75);

        // write value to ACTUAL
        const ioBrokerValue = await adapter.getForeignStateAsync(properties.level.write);
        await adapter.setForeignStateAsync(properties.level.read, ioBrokerValue.val);

        await new Promise<void>(resolve =>
            setTimeout(() => {
                const deviceValue = deviceObj.getPropertyValue('level');
                if (deviceValue !== 75) {
                    throw new Error(`Value of ${properties.level.read} is ${ioBrokerValue.val}, but should be 75`);
                }
                if (ioBrokerValue.val !== 125) {
                    throw new Error(`Value of ${properties.level.read} is ${ioBrokerValue.val}, but should be 125`);
                }
                resolve();
            }, 100),
        );

        await deviceObj.destroy();
    }).timeout(20000);

    it('Slider.hasPower()/hasPowerActual() reflect a read-only-only power state', async function () {
        const Device = require(`../src/lib/devices/Slider`).Slider;
        const adapter = new Adapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);
        // The mock resolves object types by id from the shared fixture, not from this array
        const _detectedDevices: TestDetectedDevice = {
            states: [
                { name: 'SET', id: '0_userdata.0.set' },
                { name: 'ON_ACTUAL', id: '0_userdata.0.on_actual', type: 'boolean' },
            ],
            type: Types.slider,
            isIoBrokerDevice: true,
        };

        const deviceObj = new Device(_detectedDevices, adapter, { enabled: true });
        await deviceObj.init();

        if (deviceObj.hasPower()) {
            throw new Error('hasPower() should be false when only the read-only power state exists');
        }
        if (!deviceObj.hasPowerActual()) {
            throw new Error('hasPowerActual() should be true when the read-only power state exists');
        }
        if (deviceObj.getPower() !== true) {
            throw new Error(`Expected getPower() to return true, got ${deviceObj.getPower()}`);
        }

        await deviceObj.destroy();
    }).timeout(2000);

    it('Dimmer.hasPower()/hasPowerActual() reflect a read-only-only power state', async function () {
        const Device = require(`../src/lib/devices/Dimmer`).Dimmer;
        const adapter = new Adapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);
        // The mock resolves object types by id from the shared fixture, not from this array
        const _detectedDevices: TestDetectedDevice = {
            states: [
                { name: 'SET', id: '0_userdata.0.set' },
                { name: 'ON_ACTUAL', id: '0_userdata.0.on_actual', type: 'boolean' },
            ],
            type: Types.dimmer,
            isIoBrokerDevice: true,
        };

        const deviceObj = new Device(_detectedDevices, adapter, { enabled: true });
        await deviceObj.init();

        if (deviceObj.hasPower()) {
            throw new Error('hasPower() should be false when only the read-only power state exists');
        }
        if (!deviceObj.hasPowerActual()) {
            throw new Error('hasPowerActual() should be true when the read-only power state exists');
        }
        if (deviceObj.getPower() !== true) {
            throw new Error(`Expected getPower() to return true, got ${deviceObj.getPower()}`);
        }

        await deviceObj.destroy();
    }).timeout(2000);
});

describe('Test Custom States', function () {
    // Reset SubscribeManager state before each test to prevent cross-test interference
    beforeEach(function () {
        // Clear the subscribes Map
        (SubscribeManager as any).subscribes = new Map();
        // Reset locallySubscribed flag
        (SubscribeManager as any).locallySubscribed = false;
    });

    // Custom state definitions for testing
    const TestCustomStates = {
        testReadOnly: {
            name: 'testReadOnly',
            valueType: ValueType.Number,
            accessType: StateAccessType.Read,
            common: {
                role: 'value',
                unit: 's',
                min: 0,
            },
        },
        testReadWrite: {
            name: 'testReadWrite',
            valueType: ValueType.Number,
            accessType: StateAccessType.ReadWrite,
            common: {
                role: 'level',
                unit: '%',
                min: 0,
                max: 100,
            },
        },
        testWriteOnly: {
            name: 'testWriteOnly',
            valueType: ValueType.Boolean,
            accessType: StateAccessType.Write,
            common: {
                role: 'button',
            },
        },
    } as const;

    // Extended mock adapter for custom states tests (Matter devices writing to ioBroker)
    class CustomStateAdapter extends Adapter {
        public createdObjects: { [id: string]: any } = {};

        async extendObjectAsync(id: string, obj: any): Promise<void> {
            if (this.createdObjects[id]) {
                this.createdObjects[id] = {
                    ...this.createdObjects[id],
                    ...obj,
                    common: { ...this.createdObjects[id].common, ...obj.common },
                };
            } else {
                this.createdObjects[id] = { _id: id, type: 'state', ...obj };
            }
        }

        async getForeignObjectAsync(id: string): Promise<MockObject | null> {
            if (id.startsWith('matter.') && !this.createdObjects[id]) {
                return null;
            }
            if (this.createdObjects[id]) {
                return this.createdObjects[id];
            }
            return super.getForeignObjectAsync(id);
        }

        subscribeStates(pattern: string): void {
            if (!this.subscribed.includes(pattern)) {
                this.subscribed.push(pattern);
            }
        }

        unsubscribeStates(pattern: string): void {
            const idx = this.subscribed.indexOf(pattern);
            if (idx !== -1) {
                this.subscribed.splice(idx, 1);
            }
        }
    }

    it('Test custom state initialization and basic operations', async function () {
        const { Lock } = require('../src/lib/devices/Lock');
        const adapter = new CustomStateAdapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);

        const _detectedDevices: TestDetectedDevice = {
            states: [{ name: 'SET', id: '0_userdata.0.lock_set', type: 'boolean' }],
            type: Types.lock,
            isIoBrokerDevice: false,
        };

        const deviceObj = new Lock(_detectedDevices, adapter, { enabled: true }, TestCustomStates);
        await deviceObj.init();

        // Test: hasCustomState returns false before initialization
        if (deviceObj.hasCustomState('testReadOnly')) {
            throw new Error('hasCustomState should return false before initialization');
        }

        // Test: getCustomValue returns undefined before initialization
        if (deviceObj.getCustomValue('testReadOnly') !== undefined) {
            throw new Error('getCustomValue should return undefined before initialization');
        }

        // Test: initCustomState creates state with valid definition
        const state = await deviceObj.initCustomState('testReadOnly', 'matter.0.device.custom.');
        if (!state) {
            throw new Error('Custom state testReadOnly was not created');
        }
        if (!deviceObj.hasCustomState('testReadOnly')) {
            throw new Error('hasCustomState returned false for testReadOnly');
        }

        // Test: initCustomState returns undefined for unknown definition
        const unknownState = await deviceObj.initCustomState('unknownState', 'matter.0.device.custom.');
        if (unknownState !== undefined) {
            throw new Error('initCustomState should return undefined for unknown definition');
        }

        // Test: updateCustomValue updates state from Matter side
        await deviceObj.updateCustomValue('testReadOnly', 42);
        if (deviceObj.getCustomValue('testReadOnly') !== 42) {
            throw new Error('Expected custom value to be 42');
        }

        // Test: initCustomState does not reinitialize existing state
        const state2 = await deviceObj.initCustomState('testReadOnly', 'matter.0.device.custom.');
        if (state !== state2) {
            throw new Error('initCustomState should return existing state on re-initialization');
        }
        if (deviceObj.getCustomValue('testReadOnly') !== 42) {
            throw new Error('Value should be preserved after re-initialization');
        }

        // Test: customStateDefinitions returns passed definitions
        const definitions = deviceObj.customStateDefinitions;
        if (!definitions?.testReadOnly || definitions.testReadOnly.valueType !== ValueType.Number) {
            throw new Error('customStateDefinitions should contain testReadOnly with correct valueType');
        }

        await deviceObj.destroy();
    }).timeout(5000);

    it('Test custom state read-write operations', async function () {
        const { Lock } = require('../src/lib/devices/Lock');
        const adapter = new CustomStateAdapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);

        const _detectedDevices: TestDetectedDevice = {
            states: [{ name: 'SET', id: '0_userdata.0.lock_set', type: 'boolean' }],
            type: Types.lock,
            isIoBrokerDevice: false,
        };

        const deviceObj = new Lock(_detectedDevices, adapter, { enabled: true }, TestCustomStates);
        await deviceObj.init();

        // Initialize read-write custom state
        await deviceObj.initCustomState('testReadWrite', 'matter.0.device.custom.');

        // Test: setCustomValue on read-write state
        await deviceObj.setCustomValue('testReadWrite', 75);
        if (deviceObj.getCustomValue('testReadWrite') !== 75) {
            throw new Error('Expected custom value to be 75');
        }

        // Initialize read-only custom state
        await deviceObj.initCustomState('testReadOnly', 'matter.0.device.custom.');

        // Test: setCustomValue throws error on read-only state
        let errorThrown = false;
        try {
            await deviceObj.setCustomValue('testReadOnly', 100);
        } catch (e: any) {
            errorThrown = true;
            if (!e.message.includes('read-only')) {
                throw new Error(`Expected error message to contain 'read-only', got: ${e.message}`);
            }
        }
        if (!errorThrown) {
            throw new Error('setCustomValue on read-only state should throw an error');
        }

        // Test: customPropertyNames returns initialized property names
        const names = deviceObj.customPropertyNames;
        if (names.length !== 2 || !names.includes('testReadOnly') || !names.includes('testReadWrite')) {
            throw new Error(`Expected customPropertyNames to include testReadOnly and testReadWrite, got ${names.join(', ')}`);
        }

        await deviceObj.destroy();
    }).timeout(5000);

    it('Test custom state change handlers', async function () {
        const { Lock } = require('../src/lib/devices/Lock');
        const adapter = new CustomStateAdapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);

        const _detectedDevices: TestDetectedDevice = {
            states: [{ name: 'SET', id: '0_userdata.0.lock_set', type: 'boolean' }],
            type: Types.lock,
            isIoBrokerDevice: false,
        };

        const deviceObj = new Lock(_detectedDevices, adapter, { enabled: true }, TestCustomStates);
        await deviceObj.init();
        await deviceObj.initCustomState('testReadWrite', 'matter.0.device.custom.');

        // Test: offCustomChange without argument removes all handlers
        let anyHandlerCalled = false;
        const handler1 = async () => { anyHandlerCalled = true; };
        const handler2 = async () => { anyHandlerCalled = true; };

        deviceObj.onCustomChange(handler1);
        deviceObj.onCustomChange(handler2);
        deviceObj.offCustomChange();

        // Manually trigger the update callback to test handler removal
        await deviceObj.setCustomValue('testReadWrite', 30);

        if (anyHandlerCalled) {
            throw new Error('No handlers should have been called after offCustomChange()');
        }

        await deviceObj.destroy();
    }).timeout(5000);

    it('Test custom state subscriptions cleanup on destroy', async function () {
        const { Lock } = require('../src/lib/devices/Lock');
        const adapter = new CustomStateAdapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);

        const _detectedDevices: TestDetectedDevice = {
            states: [{ name: 'SET', id: '0_userdata.0.lock_set', type: 'boolean' }],
            type: Types.lock,
            isIoBrokerDevice: false,
        };

        const deviceObj = new Lock(_detectedDevices, adapter, { enabled: true }, TestCustomStates);
        await deviceObj.init();
        await deviceObj.initCustomState('testReadWrite', 'matter.0.device.custom.');

        // Verify subscription was created (via SubscribeManager static map)
        const subscribedBefore = (SubscribeManager as any).subscribes.size;
        if (subscribedBefore === 0) {
            throw new Error('Expected at least one subscription in SubscribeManager');
        }

        await deviceObj.destroy();

        // After destroy, subscriptions should be cleaned up from SubscribeManager
        const subscribedAfter = (SubscribeManager as any).subscribes.size;
        if (subscribedAfter !== 0) {
            throw new Error(`Expected SubscribeManager.subscribes.size to be 0 after destroy, but got ${subscribedAfter}`);
        }
    }).timeout(5000);

    it('Test destroy releases custom state bookkeeping and outside listeners', async function () {
        const { Lock } = require('../src/lib/devices/Lock');
        const adapter = new CustomStateAdapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);

        const _detectedDevices: TestDetectedDevice = {
            states: [{ name: 'SET', id: '0_userdata.0.lock_set', type: 'boolean' }],
            type: Types.lock,
            isIoBrokerDevice: false,
        };

        const deviceObj = new Lock(_detectedDevices, adapter, { enabled: true }, TestCustomStates);
        await deviceObj.init();
        await deviceObj.initCustomState('testReadOnly', 'matter.0.device.custom.');
        const customState = await deviceObj.initCustomState('testReadWrite', 'matter.0.device.custom.');
        if (!customState) {
            throw new Error('Custom state testReadWrite was not created');
        }
        const customStateId = (customState as any).state.id;

        // An outside consumer (GenericDeviceToMatter does exactly this) must not outlive the device
        deviceObj.on('validChanged', () => {});
        if (deviceObj.listenerCount('validChanged') === 0) {
            throw new Error('Expected the validChanged listener to be registered');
        }

        let customHandlerCalls = 0;
        deviceObj.onCustomChange(async () => {
            customHandlerCalls++;
        });

        // The per-state undo is separate from removeAllListeners(): this listener sits on the state object
        if ((customState as any).listenerCount('validChanged') !== 1) {
            throw new Error(
                `Expected one validChanged listener on the state object, got ${(customState as any).listenerCount('validChanged')}`,
            );
        }

        // Drive a real change first, so the post-destroy assertions are about something that worked
        await SubscribeManager.observer(customStateId, { val: 20, ack: false } as any);
        if (customHandlerCalls === 0) {
            throw new Error('Expected the custom change handler to be reachable before destroy');
        }

        await deviceObj.destroy();

        if (deviceObj.customPropertyNames.length !== 0) {
            throw new Error(
                `Expected no custom properties after destroy, got ${deviceObj.customPropertyNames.join(', ')}`,
            );
        }
        if (deviceObj.hasCustomState('testReadWrite') || deviceObj.hasCustomState('testReadOnly')) {
            throw new Error('Expected hasCustomState to be false for every custom state after destroy');
        }
        if (deviceObj.listenerCount('validChanged') !== 0) {
            throw new Error(
                `Expected no validChanged listeners after destroy, got ${deviceObj.listenerCount('validChanged')}`,
            );
        }
        if ((SubscribeManager as any).subscribes.has(customStateId)) {
            throw new Error('Expected the custom state subscription to be released after destroy');
        }
        if ((customState as any).listenerCount('validChanged') !== 0) {
            throw new Error(
                `Expected the state object's validChanged listener to be removed, got ${(customState as any).listenerCount('validChanged')}`,
            );
        }
    }).timeout(5000);

    it('Test one failing unsubscribe does not strand the other subscriptions', async function () {
        const { Lock } = require('../src/lib/devices/Lock');
        const { DeviceStateObject } = require('../src/lib/devices/DeviceStateObject');
        const adapter = new CustomStateAdapter();
        SubscribeManager.setAdapter(adapter as any);
        adapter.setSubscribeManager(SubscribeManager);

        const _detectedDevices: TestDetectedDevice = {
            states: [{ name: 'SET', id: '0_userdata.0.lock_set', type: 'boolean' }],
            type: Types.lock,
            isIoBrokerDevice: false,
        };

        const deviceObj = new Lock(_detectedDevices, adapter, { enabled: true }, TestCustomStates);
        await deviceObj.init();
        const customState = await deviceObj.initCustomState('testReadWrite', 'matter.0.device.custom.');
        if (!customState) {
            throw new Error('Custom state testReadWrite was not created');
        }
        const customStateId = (customState as any).state.id;

        const subscribedIds: string[] = Array.from((SubscribeManager as any).subscribes.keys());
        if (!subscribedIds.includes('0_userdata.0.lock_set') || !subscribedIds.includes(customStateId)) {
            throw new Error(`Expected both states to be subscribed, got ${subscribedIds.join(', ')}`);
        }

        // Poison the FIRST-registered state. Teardown runs newest-first, so this one is released last and
        // the custom state's release becomes the assertion that discriminates; poisoning the newest instead
        // would leave a post-condition that holds even without isolation.
        const originalUnsubscribe = DeviceStateObject.prototype.unsubscribe;
        DeviceStateObject.prototype.unsubscribe = async function (this: any): Promise<void> {
            if (this.state.id === '0_userdata.0.lock_set') {
                throw new Error('simulated unsubscribe failure');
            }
            return originalUnsubscribe.call(this);
        };

        let destroyRejection: unknown;
        try {
            await deviceObj.destroy();
        } catch (error) {
            // Captured rather than propagated, so the stranding assertion below is what discriminates
            destroyRejection = error;
        } finally {
            DeviceStateObject.prototype.unsubscribe = originalUnsubscribe;
        }

        if ((SubscribeManager as any).subscribes.has(customStateId)) {
            const remaining = Array.from((SubscribeManager as any).subscribes.keys());
            throw new Error(
                `Expected the custom state to be released despite the failing unsubscribe, still have ${remaining.join(', ')}`,
            );
        }
        if (destroyRejection !== undefined) {
            throw new Error(`destroy() must isolate a failing unsubscribe, but rejected with ${destroyRejection}`);
        }

        // The poisoned state is still registered by design - drop it so the static map does not leak
        (SubscribeManager as any).subscribes.delete('0_userdata.0.lock_set');
    }).timeout(5000);
});
