// Extends standard cluster models, which freeze on first use, so it must load before anything uses a cluster
import './matter/custom-clusters/register';
import axios from 'axios';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Environment, LogLevel, LogFormat, Logger, StorageService, Semaphore, type WorkSlot } from '@matter/main';
import { FileStorageDriver } from '@matter/nodejs';
import { inspect } from 'node:util';

import { type AdapterOptions, Adapter, getAbsoluteInstanceDataDir, I18n } from '@iobroker/adapter-core';
import type { JsonFormSchema, BackEndCommandJsonFormOptions } from '@iobroker/dm-utils';

import type {
    BridgeDescription,
    BridgeDeviceDescription,
    DeviceDescription,
    MatterAdapterConfig,
    MatterControllerConfig,
} from './ioBrokerTypes';
import { DeviceFactory, type GenericDevice, SubscribeManager } from './lib';
import MatterAdapterDeviceManagement from './lib/DeviceManagement';
import type { NodeStateResponse } from './matter/BaseServerNode';
import BridgedDevice, { type BridgeCreateOptions } from './matter/BridgedDevicesNode';
import MatterController from './matter/ControllerNode';
import { localBleOutdated } from './matter/ble-proxy/bleSettings';
import { isCameraMessageCommand } from './matter/camera/CameraService';
import { cameraOwnerOfSubscription, GuiSubscriptions, type GuiUnsubscribeReason } from './lib/GuiSubscriptions';
import MatterDevice, { type DeviceCreateOptions } from './matter/DeviceNode';
import type { PairedNodeConfig } from './matter/GeneralMatterNode';
import type { MessageResponse } from './matter/GeneralNode';
import { IoBrokerObjectStorage } from './matter/IoBrokerObjectStorage';
import { StorageLayout } from './matter/storageLayout';
import { type StructuredJsonFormData, convertDataToJsonConfig } from './lib/JsonConfigUtils';
import { determineIoBrokerDevice } from './lib/deviceDetection';
import { subscriptionValidAt, verifyLicenseOnline } from './lib/license';
import { collectStateUsages, readStateUsagesRequest, type StateUsagesAnswer } from './lib/stateUsages';
import { matterSoftwareVersion } from './lib/utils';
import { matterName } from './matter/matterLabels';

// Prepare BLE
import '@matter/nodejs-ble';

const IOBROKER_USER_API = 'https://iobroker.pro';
/** First and longest wait before asking iobroker.pro again after it could not be reached */
const LICENSE_RECHECK_MIN_DELAY = 60_000;
const LICENSE_RECHECK_MAX_DELAY = 60 * 60_000;

interface NodeStatesOptions {
    devices?: boolean;
    bridges?: boolean;
    controller?: boolean;
}

export class MatterAdapter extends Adapter {
    readonly #devices = new Map<string, { device?: MatterDevice; error?: string }>();
    readonly #bridges = new Map<string, { bridge?: BridgedDevice; error?: string }>();
    /** The stored bridge and device objects, the disabled ones too: the configuration `getStateUsages` reports */
    readonly #configObjects = new Map<string, ioBroker.ChannelObject>();
    #controller?: MatterController;
    /** Configuration of the controller created last, for the Bluetooth settings it installed in the environment. */
    #lastControllerConfig?: MatterControllerConfig;
    #bleRestartScheduled = false;
    #sendControllerUpdateTimeout?: ioBroker.Timeout;
    /** `null` until the initial sync is done: pages subscribing before that are refused. */
    #_guiSubscribes: GuiSubscriptions | null = null;
    readonly #matterEnvironment: Environment;
    #stateTimeout?: ioBroker.Timeout;
    #license: { [key: string]: boolean | undefined } = {};
    #licenseRecheckTimeout?: ioBroker.Timeout;
    #licenseRecheckDelay = 0;
    /** Bridges started with fewer devices because the license could not be verified, added once it is */
    readonly #bridgesCutByLicense = new Set<string>();
    sysLanguage: ioBroker.Languages = 'en';
    readonly #deviceManagement: MatterAdapterDeviceManagement;
    #nextPortNumber: number = 5541;
    #instanceDataDir?: string;
    /** Get the instance data directory path */
    get instanceDataDir(): string {
        return this.#instanceDataDir ?? '';
    }

    /**
     * Root for the downloaded and re-fetchable files: OTA images, BDX transfers, DCL caches. Kept beside the
     * instance data directory rather than inside it, so that directory holds nothing but the controller node
     * store, whose storage driver would otherwise index these as entries of its own.
     */
    get cacheDir(): string {
        return getAbsoluteInstanceDataDir(`${this.namespace}.cache`);
    }

    /** Default location for OTA images the user imports by hand — theirs to manage, so it stands on its own. */
    get defaultCustomOtaPath(): string {
        return getAbsoluteInstanceDataDir(`${this.namespace}.custom-ota`);
    }

    /** The folder custom OTA images are imported from, see {@link StorageLayout.customOtaPath}. */
    get customOtaPath(): string {
        const legacyDir = path.join(getAbsoluteInstanceDataDir(this), 'custom-ota');
        return StorageLayout.customOtaPath(
            (this.config as MatterAdapterConfig).customUpdatesPath,
            legacyDir,
            this.defaultCustomOtaPath,
            existsSync(legacyDir),
        );
    }
    t: (word: string, ...args: (string | number | boolean | null)[]) => string;
    getText: (word: string, ...args: (string | number | boolean | null)[]) => ioBroker.Translated;
    #closing = false;
    #version: string = '0.0.0';
    #objectProcessQueue = new Array<{
        id: string;
        func: () => Promise<void>;
        earliest: number;
        inProgress?: boolean;
    }>();
    #objectProcessQueueTimeout?: ioBroker.Timeout;
    #currentObjectProcessPromise?: Promise<void>;
    /** Object changes queued while the initial sync runs are processed once it is done. */
    #initialSyncDone = false;
    #controllerActionQueue = new Semaphore('controller-action');
    #blockGuiUpdates = false;

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({
            ...options,
            name: 'matter',
            uiClientSubscribe: data =>
                this.onClientSubscribe(data.clientId, cameraOwnerOfSubscription(data.message.message)),
            uiClientUnsubscribe: data => {
                const { clientId, reason } = data;
                if (reason === 'client') {
                    this.log.debug(`GUI Client "${clientId} disconnected`);
                } else {
                    this.log.debug(`Client "${clientId}: ${reason}`);
                }
                this.onClientUnsubscribe(clientId, reason);
            },
        });
        this.on('ready', () => this.#onReady());
        this.on('stateChange', (id, state) => this.#onStateChange(id, state));
        this.on('objectChange', (id, object) => this.#onObjectChange(id, object));
        this.on('unload', callback => this.#onUnload(callback));
        this.on('message', this.#onMessage.bind(this));
        this.#deviceManagement = new MatterAdapterDeviceManagement(this);
        this.#matterEnvironment = Environment.default;

        this.t = (word: string, ..._args: (string | number | boolean | null)[]): string => word;
        this.getText = (_word: string, ..._args: (string | number | boolean | null)[]): ioBroker.Translated =>
            ({}) as ioBroker.Translated;
    }

    /** Get string from StringOrTranslated */
    public getString(text: ioBroker.StringOrTranslated): string {
        if (typeof text === 'object') {
            return text[this.sysLanguage] || text.en;
        }
        return text.toString();
    }

    get controllerNode(): MatterController | undefined {
        return this.#controller;
    }

    get controllerUpdateQueue(): Semaphore {
        return this.#controllerActionQueue;
    }

    get versions(): { versionStr: string; versionNum: number } {
        return {
            versionStr: this.#version,
            versionNum: matterSoftwareVersion(this.#version),
        };
    }

    get closing(): boolean {
        return this.#closing;
    }

    get matterEnvironment(): Environment {
        return this.#matterEnvironment;
    }

    async shutDownMatterNodes(): Promise<void> {
        // The controller first: it marks its nodes disconnected right away, before the slower bridges and devices
        if (this.#controllerActionQueue.count > 0) {
            this.#controllerActionQueue.clear();
        }
        try {
            await this.#controller?.stop();
        } catch (error) {
            this.log.warn(`Error while stopping controller: ${error.stack}`);
        }
        this.#controller = undefined;
        for (const { device } of this.#devices.values()) {
            try {
                await device?.destroy();
            } catch (error) {
                this.log.warn(`Error while destroying device ${device?.uuid}: ${error.stack}`);
            }
        }
        this.#devices.clear();
        for (const { bridge } of this.#bridges.values()) {
            try {
                await bridge?.destroy();
            } catch (error) {
                this.log.warn(`Error while destroying bridge ${bridge?.uuid}: ${error.stack}`);
            }
        }
        this.#bridges.clear();
    }

    async startUpMatterNodes(): Promise<void> {
        for (const { bridge } of this.#bridges.values()) {
            await bridge?.start();
        }

        for (const { device } of this.#devices.values()) {
            await device?.start();
        }

        // Disabling the controller during the start clears #controller and stops this instance
        const controller = this.#controller;
        if (controller) {
            await controller.start();

            await controller.importCustomOtaUpdates();
        }
    }

    async onTotalReset(): Promise<void> {
        this.log.warn('Resetting complete matter state as requested by UI');
        await this.shutDownMatterNodes();
        // clear all matter storage data of the device nodes
        await this.delObjectAsync('storage', { recursive: true });
        // clear all nodes in the controller
        await this.delObjectAsync('controller', { recursive: true });
        // restart adapter
        this.restart();
    }

    async handleControllerCommand(obj: ioBroker.Message): Promise<void> {
        let slot: WorkSlot;
        try {
            slot = await this.#controllerActionQueue.obtainSlot();
        } catch (error) {
            // obtainSlot() rejects (e.g. AbortedError) when the queue is cleared (adapter unload,
            // controller disabled, node shutdown) while this command is still waiting for a slot; the
            // 'message' emitter has no rejection handler.
            this.log.debug(`Controller command "${obj.command}" dropped while waiting for a slot: ${error}`);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { error: error.message }, obj.callback);
            }
            return;
        }
        try {
            if (this.#controller) {
                try {
                    const result = await this.#controller?.handleCommand(obj);
                    if (result !== undefined && obj.callback) {
                        this.sendTo(obj.from, obj.command, result, obj.callback);
                    }
                } catch (error) {
                    this.log.warn(`Error while handling command "${obj.command}" for controller: ${error.stack}`);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { error: error.message }, obj.callback);
                    }
                }
            } else if (obj.callback) {
                this.sendTo(obj.from, obj.command, { error: 'Controller not enabled' }, obj.callback);
            }
        } finally {
            slot.close();
        }
    }

    async handleDeviceCommand(obj: ioBroker.Message): Promise<void> {
        for (const [oid, { bridge, error }] of this.#bridges.entries()) {
            const uuid = oid.split('.').pop() || '';
            if (uuid === obj.message.uuid) {
                if (bridge) {
                    try {
                        const result = await bridge.handleCommand(obj);
                        if (result !== undefined && obj.callback) {
                            this.sendTo(obj.from, obj.command, result, obj.callback);
                        }
                    } catch (error) {
                        this.log.warn(
                            `Error while handling command "${obj.command}" for device ${bridge.uuid}: ${error.stack}`,
                        );
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, { error: error.message }, obj.callback);
                        }
                    }
                } else if (error) {
                    if (obj.command === 'deviceExtendedInfo') {
                        const result = this.getGenericErrorDetails('bridge', uuid, error);
                        if (result !== undefined && obj.callback) {
                            this.sendTo(obj.from, obj.command, { result }, obj.callback);
                        }
                    }
                }
                return;
            }
        }
        for (const [oid, { device, error }] of this.#devices.entries()) {
            const uuid = oid.split('.').pop() || '';
            if (uuid === obj.message.uuid) {
                if (device) {
                    try {
                        const result = await device.handleCommand(obj);
                        if (result !== undefined && obj.callback) {
                            this.sendTo(obj.from, obj.command, result, obj.callback);
                        }
                    } catch (error) {
                        this.log.warn(
                            `Error while handling command "${obj.command}" for device ${device.uuid}: ${error.stack}`,
                        );
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, { error: error.message }, obj.callback);
                        }
                    }
                } else if (error) {
                    if (obj.command === 'deviceExtendedInfo') {
                        const result = this.getGenericErrorDetails('device', uuid, error);
                        if (result !== undefined && obj.callback) {
                            this.sendTo(obj.from, obj.command, { result }, obj.callback);
                        }
                    }
                }

                return;
            }
        }
        if (obj.callback) {
            this.sendTo(
                obj.from,
                obj.command,
                { error: `Device or Bridge ${obj.message.uuid} not found` },
                obj.callback,
            );
        }
    }

    async #onMessage(obj: ioBroker.Message): Promise<void> {
        if (obj.command?.startsWith('dm:')) {
            // Handled by Device Manager class itself, so ignored here
            return;
        }

        // Before the log below: a BLE scan delivers many packets
        if (this.#controller?.handleBleMessage(obj)) {
            return;
        }

        this.log.debug(`Handle message ${obj.command} ${obj.command !== 'getLicense' ? JSON.stringify(obj) : ''}`);

        // A live view sends its ICE candidates while its start is still running, so these skip the action queue
        if (obj.command && isCameraMessageCommand(obj.command)) {
            const response = this.#controller
                ? await this.#controller.handleCameraMessage(obj.command, obj.message)
                : { error: 'Controller not enabled' };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, response, obj.callback);
            }
            return;
        }

        if (obj.command?.startsWith('controller')) {
            await this.handleControllerCommand(obj);
            return;
        }
        if (obj.command?.startsWith('device')) {
            await this.handleDeviceCommand(obj);
            return;
        }

        switch (obj.command) {
            case 'reset':
                await this.onTotalReset();
                break;
            case 'nodeStates': {
                const states = await this.requestNodeStates(obj.message as NodeStatesOptions);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { states }, obj.callback);
                }
                break;
            }
            case 'getLicense': {
                const license = await this.checkLicense(obj.message.login, obj.message.pass);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { result: license }, obj.callback);
                }
                break;
            }
            case 'updateControllerSettings': {
                const newControllerConfig: MatterControllerConfig = JSON.parse(obj.message);
                this.log.debug(`Applying updated controller configuration: ${JSON.stringify(newControllerConfig)}`);
                const result = await this.applyControllerConfiguration(newControllerConfig);
                if (result && 'result' in result) {
                    // was successful
                    await this.extendObjectAsync(`${this.namespace}.controller`, { native: newControllerConfig });
                }
                this.sendTo(obj.from, obj.command, result, obj.callback);
                break;
            }
            case 'getStateUsages': {
                // admin asks where the bridges and devices use states (common.supportedMessages.stateUsages): without
                // ids for all of them whenever its object browser opens, so the answer comes from memory
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, this.#getStateUsages(obj.message), obj.callback);
                }
                break;
            }
            case 'getDefaultCustomOtaPath': {
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { path: this.defaultCustomOtaPath }, obj.callback);
                }
                break;
            }
            case 'importCustomOtaUpdates': {
                if (!this.#controller) {
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { error: 'Controller is not active' }, obj.callback);
                    }
                    break;
                }
                try {
                    const imported = await this.#controller.importCustomOtaUpdates();

                    if (imported > 0) {
                        await this.#controller.queryUpdates();
                    }

                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { imported }, obj.callback);
                    }
                } catch (error) {
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { error: `${error}` }, obj.callback);
                    }
                }
                break;
            }
            default:
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { error: `Unknown command "${obj.command}"` }, obj.callback);
                }
        }
    }

    /**
     * Where the bridges and devices use states and objects: the configured objects, and the states the running
     * devices took from them
     *
     * @param message `{ ids?, lang? }` of admin
     */
    #getStateUsages(message: unknown): StateUsagesAnswer {
        if (!this.#initialSyncDone) {
            return { version: 1, usages: [], error: 'The instance is still starting' };
        }
        const { ids, lang } = readStateUsagesRequest(message);
        const usages = collectStateUsages({
            objects: this.#configObjects.values(),
            stateIdsOf: (objectId, uuid) =>
                (uuid === undefined
                    ? this.#devices.get(objectId)?.device?.ioBrokerDevice
                    : this.#bridges.get(objectId)?.bridge?.getIoBrokerDevice(uuid)
                )?.stateIds,
            ids,
            lang: lang || this.sysLanguage,
            getText: this.getText,
            tab: `tab-matter-${this.instance}`,
        });
        return { version: 1, usages };
    }

    onClientSubscribe(
        clientId: string,
        cameraOwner?: string,
    ): { error?: string; accepted: boolean; heartbeat?: number } {
        this.log.debug(`Subscribe from ${clientId}`);
        if (!this.#_guiSubscribes) {
            return { error: `Adapter is still initializing`, accepted: false };
        }

        this.#_guiSubscribes.subscribe(clientId, cameraOwner);
        if (this.#stateTimeout) {
            this.clearTimeout(this.#stateTimeout);
        }
        this.#stateTimeout = this.setTimeout(async () => {
            this.#stateTimeout = undefined;
            const states = await this.requestNodeStates();
            await this.sendToGui({ command: 'bridgeStates', states });
            this.refreshControllerDevices();
        }, 100);

        return { accepted: true, heartbeat: 120000 };
    }

    onClientUnsubscribe(clientId: string, reason: GuiUnsubscribeReason): void {
        this.log.debug(`Unsubscribe from ${clientId}`);
        this.#_guiSubscribes?.unsubscribe(clientId, reason);
    }

    #releaseCameraSessions(owner: string): void {
        this.#controller
            ?.releaseCameraSessions(owner)
            .catch(error => this.log.debug(`Error ending the camera sessions of ${owner}: ${error}`));
    }

    /** True while an admin client is listening and the adapter is not unloading, so callers can skip building a payload nobody reads. */
    get shouldSendToGui(): boolean {
        return !this.#blockGuiUpdates && !!this.#_guiSubscribes?.size;
    }

    sendToGui = async (data: any): Promise<void> => {
        if (!this.shouldSendToGui) {
            return;
        }
        if (this.log.level === 'debug' || this.log.level === 'silly') {
            this.log.debug(`Send to GUI: ${JSON.stringify(data)}`);
        }

        for (const clientId of this.#_guiSubscribes?.clientIds ?? []) {
            try {
                await this.sendToUI({ clientId, data });
            } catch (error) {
                // sendToClient throws for a client that unregistered mid-loop; the remaining ones must still get it
                this.log.debug(`Error sending to GUI client ${clientId}: ${error}`);
            }
        }
    };

    /** This command will be sent to GUI to update the controller devices */
    refreshControllerDevices(): void {
        if (this.#closing) {
            return;
        }
        this.#sendControllerUpdateTimeout =
            this.#sendControllerUpdateTimeout ??
            this.setTimeout(() => {
                this.#sendControllerUpdateTimeout = undefined;
                this.sendToGui({
                    command: 'updateController',
                }).catch(error => this.log.debug(`Error while sending updateController to GUI: ${error.message}`));
            }, 300);
    }

    async prepareMatterEnvironment(): Promise<void> {
        const config: MatterAdapterConfig = this.config as MatterAdapterConfig;
        Logger.defaultLogLevel = LogLevel.DEBUG;
        Logger.format = LogFormat.PLAIN;
        Logger.log = (level: LogLevel, formattedLog: string) => {
            switch (level) {
                case LogLevel.DEBUG:
                    config.debug ? this.log.debug(formattedLog) : this.log.silly(formattedLog);
                    break;

                case LogLevel.INFO:
                    this.log.debug(formattedLog);
                    break;
                case LogLevel.NOTICE:
                case LogLevel.WARN:
                    this.log.info(formattedLog);
                    break;
                case LogLevel.ERROR:
                    this.log.warn(formattedLog);
                    break;
                case LogLevel.FATAL:
                    this.log.error(formattedLog);
                    break;
            }
        };

        /**
         * Initialize the storage system.
         *
         * The Matter server then also uses the storage manager, so this code block in general is required,
         * but you can choose a different storage backend as long as it implements the required API.
         */
        await this.extendObjectAsync('storage', {
            type: 'folder',
            common: {
                expert: true,
                name: 'Matter storage',
            },
            native: {},
        });

        const adapter = this;
        const instanceDataDir = this.#instanceDataDir;
        const cacheDir = this.cacheDir;
        if (instanceDataDir !== undefined) {
            this.#matterEnvironment.vars.set('storage.path', cacheDir);
        }
        const storageService = this.#matterEnvironment.get(StorageService);
        storageService.registerDriver({
            id: 'iobroker',
            create: async ns => {
                const namespace = ns.namespace;
                // Caches that are re-fetched anyway; they live in the filesystem rather than in objects
                if (instanceDataDir !== undefined && (namespace === 'certificates' || namespace === 'vendors')) {
                    const namespacePath = path.join(cacheDir, `ns-${namespace}`);
                    const store = new FileStorageDriver(namespacePath);
                    await store.initialize();
                    return store;
                }
                const store = new IoBrokerObjectStorage(
                    adapter,
                    namespace,
                    namespace === 'controller' ? instanceDataDir : undefined,
                    namespace === 'controller'
                        ? (contexts: string[]): boolean =>
                              // Legacy node data
                              contexts[0]?.startsWith('node-') ||
                              // Or new node data for endpoints (not internal clusters)
                              (contexts[0] === 'nodes' &&
                                  contexts[2] === 'endpoints' &&
                                  contexts[1]?.startsWith('peer') &&
                                  !Number.isNaN(contexts[4]))
                        : undefined,
                );
                await store.initialize();
                return store;
            },
        });
        storageService.configuredDriver = 'iobroker';

        if (config.interface) {
            this.#matterEnvironment.vars.set('mdns.networkInterface', config.interface);
        }
    }

    async #onReady(): Promise<void> {
        const dataDir = getAbsoluteInstanceDataDir(this);
        try {
            await fs.mkdir(dataDir);
            this.#instanceDataDir = dataDir;
        } catch (err) {
            if (err.code === 'EEXIST') {
                this.#instanceDataDir = dataDir;
            } else {
                this.log.info(
                    `Can not create pairing data storage directory ${dataDir}. Pairing data can not be persisted!`,
                );
            }
        }

        if (this.#instanceDataDir !== undefined) {
            await StorageLayout.relocate(
                this.#instanceDataDir,
                { cacheDir: this.cacheDir, customOtaDir: this.defaultCustomOtaPath },
                this.log,
            );
            await StorageLayout.removeLeftoverLocks([this.#instanceDataDir, this.cacheDir], this.log);
        }

        try {
            this.#version = require('../package.json').version;
        } catch (error) {
            this.log.error(`Can not read version from package.json: ${error}`);
        }

        // init i18n
        await I18n.init(__dirname, this);
        this.t = I18n.translate;
        this.getText = I18n.getTranslatedObject;

        SubscribeManager.setAdapter(this);
        await this.prepareMatterEnvironment();

        const systemConfig: ioBroker.SystemConfigObject = (await this.getForeignObjectAsync(
            'system.config',
        )) as ioBroker.SystemConfigObject;
        this.sysLanguage = systemConfig?.common?.language || 'en';

        // Subscribed before the initial sync reads the objects, so a change made in the meantime is queued
        await this.subscribeObjectsAsync('bridges.*');
        await this.subscribeObjectsAsync('devices.*');
        await this.subscribeObjectsAsync('controller.*');

        this.log.debug('Sync devices');

        await this.syncDevices();

        this.log.debug('Devices synced');

        /**
         * Start the nodes. This also announces them in the network
         */
        await this.startUpMatterNodes();

        this.#initialSyncDone = true;
        this.log.debug('Initialization done, processing object changes');
        this.#processObjectChangeQueue();

        // this allows to GUI to read the devices. So make it after all devices are loaded
        this.#_guiSubscribes ||= new GuiSubscriptions({
            releaseCameraSessions: owner => this.#releaseCameraSessions(owner),
            schedule: (work, ms) => {
                const timer = this.setTimeout(work, ms);
                return () => this.clearTimeout(timer);
            },
        });
    }

    async requestNodeStates(options?: NodeStatesOptions): Promise<{ [uuid: string]: NodeStateResponse }> {
        const states: { [uuid: string]: NodeStateResponse } = {};
        if (!options || !Object.keys(options).length || options.bridges) {
            for (const [oid, { bridge, error }] of this.#bridges.entries()) {
                const uuid = oid.split('.').pop() || '';
                if (bridge) {
                    const state = await bridge.getState();
                    this.log.debug(`State of bridge ${oid} is ${JSON.stringify(state)}`);
                    states[uuid] = state;
                } else if (error) {
                    states[uuid] = {
                        error: !!error,
                    };
                }
            }
        }
        if (!options || !Object.keys(options).length || options.devices) {
            for (const [oid, { device, error }] of this.#devices.entries()) {
                const uuid = oid.split('.').pop() || '';
                if (device) {
                    const state = await device.getState();
                    this.log.debug(`State of device ${oid} is ${JSON.stringify(state)}`);
                    states[uuid] = state;
                } else if (error) {
                    states[uuid] = {
                        error: !!error,
                    };
                }
            }
        }

        return states;
    }

    async #onUnload(callback: () => void): Promise<void> {
        this.#closing = true;
        this.#_guiSubscribes?.close();
        if (this.#stateTimeout) {
            this.clearTimeout(this.#stateTimeout);
            this.#stateTimeout = undefined;
        }
        if (this.#sendControllerUpdateTimeout) {
            this.clearTimeout(this.#sendControllerUpdateTimeout);
            this.#sendControllerUpdateTimeout = undefined;
        }
        if (this.#objectProcessQueueTimeout) {
            this.clearTimeout(this.#objectProcessQueueTimeout);
            this.#objectProcessQueueTimeout = undefined;
        }
        if (this.#licenseRecheckTimeout) {
            this.clearTimeout(this.#licenseRecheckTimeout);
            this.#licenseRecheckTimeout = undefined;
        }
        // Unload must abort queue waiters, independently of the object-change queue
        this.#controllerActionQueue.clear();
        if (this.#objectProcessQueue.length && this.#objectProcessQueue[0].inProgress) {
            const promise = this.#currentObjectProcessPromise;
            this.#objectProcessQueue.length = 1;
            try {
                await promise;
            } catch {
                // ignore
            }
        }
        this.#objectProcessQueue.length = 0;

        try {
            // inform GUI about stop
            await this.sendToGui({ command: 'stopped' });
        } catch {
            // ignore
        }
        this.#blockGuiUpdates = true;

        if (this.#deviceManagement) {
            await this.#deviceManagement.close();
        }

        try {
            await this.shutDownMatterNodes();
        } catch {
            // ignore
        }

        callback();
    }

    async #processObjectChange(id: string): Promise<void> {
        if (this.#closing) {
            return;
        }
        let obj = await this.getObjectAsync(id);
        const objParts = id.split('.').slice(2); // remove namespace and instance
        const objPartsLength = objParts.length;
        this.log.debug(`Process changed object ${id}, type = ${obj?.type}, length=${objPartsLength}`);

        if (
            ((objParts[0] === 'devices' && objPartsLength === 2) ||
                (objParts[0] === 'bridges' && objPartsLength === 2)) &&
            !obj
        ) {
            this.log.debug(`Object ${id} deleted ... trying to also remove it from matter`);
            // We try to restore a minimum object that we can handle the deletion
            obj = {
                _id: id,
                type: 'channel',
                common: {
                    name: id,
                },
                native: {
                    deleted: true,
                    uuid: objParts[1],
                },
            };
        }
        // matter.0.bridges.a6e61de9-e450-47bb-8f27-ee360350bdd8
        if (
            ((objParts[0] === 'devices' && objPartsLength === 2) ||
                (objParts[0] === 'bridges' && objPartsLength === 2)) &&
            obj?.type === 'channel'
        ) {
            await this.syncDevices(obj);
        } else if (objParts[0] === 'controller' && objPartsLength === 2 && obj?.type === 'folder') {
            // controller sub node changed
            const nodeId = objParts[1];
            await this.syncControllerNode(nodeId, obj);
        } else if (objParts[0] === 'controller' && objPartsLength > 2 && obj?.type === 'device') {
            // controller node device sub node changed
            const nodeId = objParts[1];
            const nodeObj = await this.getObjectAsync(`controller.${nodeId}`);
            if (!nodeObj) {
                this.log.warn('Controller node not found');
                return;
            }
            await this.syncControllerNode(nodeId, nodeObj as ioBroker.FolderObject, true);
        }
    }

    #processObjectChangeQueue(): void {
        if (!this.#initialSyncDone) {
            return;
        }
        // inform GUI about whats in progress
        this.sendToGui({
            command: 'processing',
            processing: this.#objectProcessQueue.map(item => ({ id: item.id, inProgress: true })),
        }).catch((error): void => this.log.error(`Cannot send to GUI: ${error}`));

        if (this.#objectProcessQueue.length === 0 || this.#objectProcessQueue.some(e => e.inProgress)) {
            // Already something is in progress, we catch up later
            return;
        }

        if (this.#objectProcessQueueTimeout) {
            this.clearTimeout(this.#objectProcessQueueTimeout);
            this.#objectProcessQueueTimeout = undefined;
        }

        const now = Date.now();
        const diffToFirstEntry = this.#objectProcessQueue[0].earliest - now;

        // When next is in 100ms then we do it directly ... no need to start another timer for that :-)
        // That also prevents issues with too short timers and such
        if (diffToFirstEntry > 100) {
            this.#objectProcessQueueTimeout = this.setTimeout(() => {
                this.#objectProcessQueueTimeout = undefined;
                this.#processObjectChangeQueue();
            }, diffToFirstEntry);
            return;
        }

        const entry = this.#objectProcessQueue[0];
        entry.inProgress = true;

        this.#currentObjectProcessPromise = entry.func();
        this.#currentObjectProcessPromise
            .catch(error => this.log.error(`Error while processing object change ${entry.id}: ${error}`))
            .finally(() => {
                this.#objectProcessQueue.shift();
                this.#processObjectChangeQueue();
            });
    }

    #onObjectChange(id: string, obj: ioBroker.Object | null | undefined): void {
        if (!this.#initialSyncDone && obj?.from === `system.adapter.${this.namespace}`) {
            // The initial sync writes these objects itself and already acts on what it writes
            return;
        }
        const mainObjectId = id.split('.').slice(0, 4).join('.'); // get the device or controller object
        const queuedId = this.#objectProcessQueue[0]?.id;
        if (
            queuedId !== undefined &&
            (queuedId === mainObjectId || queuedId.startsWith(`${mainObjectId}.`)) &&
            id !== mainObjectId
        ) {
            this.log.debug(
                `Sub object changed ${id}, type = ${obj?.type} - Already in queue via ${mainObjectId}, ignore ...`,
            );
            return;
        }

        if (obj && obj.type !== 'device' && obj.type !== 'channel' && obj.type !== 'folder') {
            this.log.debug(`${obj?.type} Object changed ${id}, type = ${obj?.type} - Ignore ...`);
            return;
        }

        this.log.debug(`Object changed ${id}, type = ${obj?.type} - Register to process delayed ...`);
        this.#queueObjectChange(id);
    }

    #queueObjectChange(id: string): void {
        if (this.#objectProcessQueue.some(entry => entry.id === id && !entry.inProgress)) {
            // The waiting entry reads the object when it runs, so it already covers this change
            return;
        }
        this.#objectProcessQueue.push({
            id,
            func: async () => this.#processObjectChange(id),
            earliest: Date.now() + 5000,
        });
        this.#processObjectChangeQueue();
    }

    /**
     * Write a change to one of the adapter's own configuration objects on behalf of the user, such as a node configured
     * in the Device Manager, and make sure it is applied. While the initial sync runs, the adapter's own writes are not
     * taken from the object subscription, so a write that starts then is queued here once it is done; afterwards the
     * subscription delivers it.
     *
     * @param id the id of the object, relative such as `controller.<nodeId>`
     * @param objPart the part of the object to write, as for `extendObjectAsync`
     */
    async extendOwnConfigObject(id: string, objPart: ioBroker.PartialObject): Promise<void> {
        // Decided before the write: the start can end while it runs, after the subscription already dropped the change
        const queue = !this.#initialSyncDone;
        await this.extendObjectAsync(id, objPart);
        if (queue) {
            this.#queueObjectChange(`${this.namespace}.${id}`);
        }
    }

    #onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        this.#controller?.handleBleStateChange(id, state);
        SubscribeManager.observer(id, state).catch(e =>
            this.log.error(`Error while observing state ${id}: ${e.stack}`),
        );
    }

    async checkLicense(login?: string, pass?: string): Promise<boolean> {
        const config = this.config as MatterAdapterConfig;
        login ||= config.login;
        pass ||= config.pass;
        const key = `${login}/////${pass}`;
        // If already checked before, return the result
        if (this.#license[key] !== undefined) {
            return !!this.#license[key];
        }
        if (!login || !pass) {
            this.log.error('You need to specify login and password for ioBroker.pro subscription');
            return false;
        }
        // The GUI also checks credentials that are not saved yet; only the configured ones are kept and rechecked
        const configured = login === config.login && pass === config.pass;
        const authorization = `Basic ${Buffer.from(`${login}:${pass}`).toString('base64')}`;
        const cert = await fs.readFile(`${__dirname}/../data/cloudCert.crt`, 'utf8');
        const verdict = await verifyLicenseOnline(
            async path =>
                (
                    await axios(`${IOBROKER_USER_API}${path}`, {
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: authorization,
                        },
                        timeout: 10000,
                    })
                ).data,
            cert,
            new Date(),
            message => this.log.warn(message),
        );

        if (verdict.status === 'valid') {
            if (configured && verdict.token) {
                await this.#storeSubscription(verdict.token);
            }
            this.#licenseRecheckDelay = 0;
            this.#license[key] = true;
            return true;
        }
        if (verdict.status === 'invalid') {
            this.log.warn(
                `${verdict.reason}. Without it only one bridge with 5 devices and 2 standalone devices are allowed.`,
            );
            if (configured) {
                await this.#storeSubscription(null);
            }
            this.#license[key] = false;
            return false;
        }

        // Not reachable says nothing about the subscription: the last verified one still counts, else ask again later
        if (configured && (await this.#storedSubscriptionValid(login, cert))) {
            this.log.warn(
                `Cannot verify license: ${verdict.error}. Using the ioBroker.pro subscription verified last time.`,
            );
            this.#license[key] = true;
            return true;
        }
        this.log.error(`Cannot verify license: ${verdict.error}`);
        if (configured) {
            this.#scheduleLicenseRecheck();
        }
        return false;
    }

    async #storeSubscription(token: string | null): Promise<void> {
        try {
            await this.setStateAsync('info.license', token, true);
        } catch (error) {
            this.log.warn(`Cannot store the verified ioBroker.pro subscription: ${error}`);
        }
    }

    /** Whether the subscription verified online last time belongs to `login` and is still valid, checked offline */
    async #storedSubscriptionValid(login: string, cert: string): Promise<boolean> {
        try {
            const state = await this.getStateAsync('info.license');
            if (typeof state?.val !== 'string' || !state.val) {
                return false;
            }
            return subscriptionValidAt(state.val, cert, new Date(), login);
        } catch (error) {
            this.log.warn(`Cannot verify the stored ioBroker.pro subscription: ${error}`);
            return false;
        }
    }

    /** Ask iobroker.pro again later, as it could not be reached and the license check left something out */
    #scheduleLicenseRecheck(): void {
        if (this.#closing || this.#licenseRecheckTimeout) {
            return;
        }
        this.#licenseRecheckDelay = this.#licenseRecheckDelay
            ? Math.min(this.#licenseRecheckDelay * 2, LICENSE_RECHECK_MAX_DELAY)
            : LICENSE_RECHECK_MIN_DELAY;
        this.log.info(`Checking the ioBroker.pro license again in ${Math.round(this.#licenseRecheckDelay / 1000)}s`);
        this.#licenseRecheckTimeout = this.setTimeout(() => {
            this.#licenseRecheckTimeout = undefined;
            this.#recheckLicense().catch(error => this.log.error(`Cannot recheck the license: ${error}`));
        }, this.#licenseRecheckDelay);
    }

    /** Once the license is verified, add the bridges and devices the failed check left out */
    async #recheckLicense(): Promise<void> {
        // A check that cannot reach iobroker.pro again schedules the next attempt itself
        if (this.#closing || !(await this.checkLicense())) {
            return;
        }
        if (this.#closing) {
            return;
        }
        this.log.info('ioBroker.pro subscription verified, adding the bridges and devices left out at start');
        const ids = new Set(this.#bridgesCutByLicense);
        this.#bridgesCutByLicense.clear();
        for (const [folder, running] of [
            ['bridges', this.#bridges],
            ['devices', this.#devices],
        ] as const) {
            const objects = await this.getObjectViewAsync('system', 'channel', {
                startkey: `${this.namespace}.${folder}.`,
                endkey: `${this.namespace}.${folder}.香`,
            });
            for (const { id } of objects.rows) {
                if (id.split('.').length === 4 && !running.has(id)) {
                    ids.add(id);
                }
            }
        }
        for (const id of ids) {
            this.#queueObjectChange(id);
        }
    }

    async prepareMatterBridgeConfiguration(
        deviceName: string,
        options: BridgeDescription,
        assignedPort?: number,
    ): Promise<BridgeCreateOptions | null> {
        if (options.enabled === false) {
            return null; // Not startup
        }
        options.list = options.list ?? [];
        const devices = new Map<string, { device?: GenericDevice; error?: string; options: BridgeDeviceDescription }>();
        let addedDevices = 0;
        for (const deviceOptions of options.list) {
            this.log.debug(
                `Prepare bridged device ${deviceOptions.uuid} "${deviceOptions.name}" (auto=${deviceOptions.auto})`,
            );
            const detectedDevice = await determineIoBrokerDevice(
                this,
                deviceOptions.oid,
                deviceOptions.type,
                deviceOptions.auto,
            );
            if (detectedDevice === null) {
                this.log.error(
                    `Cannot initialize device ${deviceOptions.uuid} "${deviceOptions.name}" because ${deviceOptions.oid} does not exist! Check configuration.`,
                );
                continue;
            }
            try {
                const deviceObject = await DeviceFactory(detectedDevice, this, deviceOptions, false);
                if (addedDevices >= 5) {
                    if (!(await this.checkLicense())) {
                        this.log.error(
                            'You cannot use more than 5 devices without ioBroker.pro subscription. Only first 5 devices will be created.',
                        );
                        this.#bridgesCutByLicense.add(`${this.namespace}.bridges.${options.uuid}`);
                        await deviceObject.destroy();
                        break;
                    }
                }
                devices.set(deviceOptions.uuid, {
                    device: deviceObject,
                    options: deviceOptions,
                });
                addedDevices++;
            } catch (e) {
                devices.set(deviceOptions.uuid, {
                    error: e.message,
                    options: deviceOptions,
                });
                this.log.error(`Cannot create bridged device for ${deviceOptions.oid}: ${e.message}`);
            }
        }

        if (addedDevices > 0) {
            const port =
                assignedPort ??
                ((this.config as MatterAdapterConfig).defaultBridge === options.uuid ? 5540 : this.#nextPortNumber++);
            return {
                parameters: {
                    port,
                    uuid: options.uuid,
                    vendorId: parseInt(options.vendorID) || 0xfff1,
                    productId: parseInt(options.productID) || 0x8000,
                    deviceName: deviceName,
                    productName: `Bridge ${deviceName}`,
                },
                devices,
            };
        }
        return null;
    }

    async createMatterBridge(deviceName: string, options: BridgeDescription): Promise<BridgedDevice | null> {
        const config = await this.prepareMatterBridgeConfiguration(deviceName, options);

        if (config) {
            const bridge = new BridgedDevice(this, config);

            try {
                await bridge.init(); // add bridge to server
            } catch (error) {
                const errorText = inspect(error, { depth: 10 });
                this.log.error(`Error creating bridge ${config.parameters.uuid}: ${errorText}`);
            }
            return bridge;
        }

        return null;
    }

    async prepareMatterDeviceConfiguration(
        deviceName: string,
        options: DeviceDescription,
        assignedPort?: number,
    ): Promise<DeviceCreateOptions | null> {
        if (options.enabled === false) {
            return null; // Not startup
        }

        this.log.debug(`Prepare device ${options.uuid} "${options.name}" (auto=${options.auto})`);
        const detectedDevice = await determineIoBrokerDevice(this, options.oid, options.type, options.auto);
        if (detectedDevice === null) {
            this.log.error(
                `Cannot initialize device ${options.uuid} "${options.name}" because ${options.oid} does not exist! Check configuration.`,
            );
            return null;
        }
        try {
            const device = await DeviceFactory(detectedDevice, this, options, false);
            return {
                parameters: {
                    port: assignedPort ?? this.#nextPortNumber++,
                    uuid: options.uuid,
                    vendorId: parseInt(options.vendorID) || 0xfff1,
                    productId: parseInt(options.productID) || 0x8000,
                    deviceName: deviceName,
                    productName: `ioBroker ${options.type}`,
                },
                device,
                deviceOptions: options,
            };
        } catch (e) {
            this.log.error(`Cannot create device for ${options.oid}: ${e.message}`);
        }
        return null;
    }

    async createMatterDevice(deviceName: string, options: DeviceDescription): Promise<MatterDevice | null> {
        const config = await this.prepareMatterDeviceConfiguration(deviceName, options);
        if (config) {
            const matterDevice = new MatterDevice(this, config);
            try {
                await matterDevice.init(); // add bridge to server

                return matterDevice;
            } catch (error) {
                const errorText = inspect(error, { depth: 10 });
                this.log.error(`Error creating device ${config.parameters.uuid}: ${errorText}`);
            }
        }

        return null;
    }

    createMatterController(controllerOptions: MatterControllerConfig, fabricLabel: string): MatterController {
        this.log.info(`Creating controller with Fabric Label: ${fabricLabel}`);
        const matterController = new MatterController({
            adapter: this,
            controllerOptions,
            updateCallback: () => this.refreshControllerDevices(),
            fabricLabel: matterName(fabricLabel),
        });
        matterController.init(); // add bridge to server

        return matterController;
    }

    /**
     * Synchronize Devices, Bridges and the controller with the configuration
     *
     * @param obj Hand over one object to just handle updates for this and no complete re-sync.
     */
    async syncDevices(obj?: ioBroker.ChannelObject | null): Promise<void> {
        const devices: ioBroker.Object[] = [];
        const bridges: ioBroker.Object[] = [];

        const objects: ioBroker.ChannelObject[] = [];
        if (obj) {
            objects.push(obj);
        } else {
            const devicesObjects = await this.getObjectViewAsync('system', 'channel', {
                startkey: `${this.namespace}.devices.`,
                endkey: `${this.namespace}.devices.\u9999`,
            });
            devicesObjects.rows.forEach(row => objects.push(row.value));
            const bridgesObjects = await this.getObjectViewAsync('system', 'channel', {
                startkey: `${this.namespace}.bridges.`,
                endkey: `${this.namespace}.bridges.\u9999`,
            });
            bridgesObjects.rows.forEach(row => objects.push(row.value));
        }

        if (!obj) {
            this.#configObjects.clear();
        }
        for (const object of objects) {
            // No valid object or a sub-channel
            if (!object?.native || object._id.split('.').length !== 4) {
                continue;
            }
            if (object.native.deleted) {
                this.#configObjects.delete(object._id);
            } else {
                this.#configObjects.set(object._id, object);
            }

            if (object._id.startsWith(`${this.namespace}.devices.`)) {
                if (object.native.deleted) {
                    // delete device
                    this.log.info(`Delete Device "${object.native.uuid}" because deleted in the frontend.`);
                    await this.deleteBridgeOrDevice('device', object._id, object.native.uuid);
                    await this.delObjectAsync(object._id, { recursive: true });
                } else if (object.native.enabled !== false) {
                    devices.push(object);
                }
            } else if (object._id.startsWith(`${this.namespace}.bridges.`)) {
                if (object.native.deleted) {
                    // delete bridge
                    this.log.info(`Delete bridge "${object.native.uuid}" because deleted in the frontend.`);
                    await this.deleteBridgeOrDevice('bridge', object._id, object.native.uuid);
                    await this.delObjectAsync(object._id);
                } else if (
                    object.native.enabled !== false &&
                    object.native.list?.length &&
                    object.native.list.some((item: BridgeDeviceDescription) => item.enabled)
                ) {
                    bridges.push(object);
                }
            }
        }

        // When we just handle one object we do not need to sync with running devices and bridges
        if (!obj) {
            // Objects existing, not deleted, so disable not enabled bridges or devices
            for (const bridgeId of this.#bridges.keys()) {
                if (!bridges.find(obj => obj._id === bridgeId)) {
                    this.log.info(`Bridge "${bridgeId}" is not enabled anymore, so stop it.`);
                    await this.stopBridgeOrDevice('bridge', bridgeId);
                }
            }
            for (const deviceId of this.#devices.keys()) {
                if (!devices.find(obj => obj._id === deviceId)) {
                    this.log.info(`Device "${deviceId}" is not enabled anymore, so stop it.`);
                    await this.stopBridgeOrDevice('device', deviceId);
                }
            }
        } else {
            // We just handle one object, so we do not need to check for disabled objects
            if (obj._id.startsWith(`${this.namespace}.devices.`)) {
                const existingDevice = this.#devices.get(obj._id);
                if (existingDevice) {
                    if (obj.native.enabled === false) {
                        this.log.info(`Device "${obj._id}" is not enabled anymore, so stop it.`);
                        await this.stopBridgeOrDevice('device', obj._id);
                    }
                }
            } else if (obj._id.startsWith(`${this.namespace}.bridges.`)) {
                const existingBridge = this.#bridges.get(obj._id);
                if (existingBridge) {
                    if (obj.native.enabled === false) {
                        this.log.info(`Bridge "${obj._id}" is not enabled anymore, so stop it.`);
                        await this.stopBridgeOrDevice('bridge', obj._id);
                    }
                }
            }
        }

        this.log.debug(`Process ${bridges.length} bridges ...`);

        // Objects exist and enabled: Sync bridges
        for (const bridge of bridges) {
            const existingBridge = this.#bridges.get(bridge._id)?.bridge;
            const deviceName =
                typeof bridge.common.name === 'object'
                    ? bridge.common.name[this.sysLanguage]
                        ? (bridge.common.name[this.sysLanguage] as string)
                        : bridge.common.name.en
                    : bridge.common.name;
            if (existingBridge === undefined) {
                // if one bridge already exists, check the license
                const matterBridge = await this.createMatterBridge(deviceName, bridge.native as BridgeDescription);
                if (matterBridge) {
                    if (this.#bridges.size) {
                        // check license
                        if (!(await this.checkLicense())) {
                            this.log.error(
                                `You cannot use more than one bridge without ioBroker.pro subscription. Bridge "${bridge._id}" will be ignored.}`,
                            );
                            await matterBridge.destroy();
                            break;
                        }
                    }

                    this.#bridges.set(bridge._id, { bridge: matterBridge });
                    if (obj !== undefined) {
                        await matterBridge.start();
                    }
                } else {
                    this.log.error(`Cannot create bridge "${deviceName}" (${bridge._id})`);
                    const error = 'Cannot create bridge because of an error. Please check the logs.';
                    this.#bridges.set(bridge._id, {
                        error,
                    });
                    await this.sendToGui({
                        command: 'updateStates',
                        states: { [bridge.native.uuid]: { error } },
                    });
                }
            } else {
                const config = await this.prepareMatterBridgeConfiguration(
                    deviceName,
                    bridge.native as BridgeDescription,
                    existingBridge.port,
                );
                if (config) {
                    this.log.info(`Apply configuration update for bridge "${deviceName}" (${bridge._id}).`);
                    await existingBridge.applyConfiguration(config);
                } else {
                    this.log.info(
                        `Configuration for bridge "${bridge._id}" is no longer valid or bridge disabled. Stopping it now.`,
                    );
                    await existingBridge.destroy();
                    this.#bridges.delete(bridge._id);
                }
            }
        }

        this.log.debug(`Process ${devices.length} devices ...`);
        // Objects exist and enabled: Sync devices
        for (const device of devices) {
            const deviceName =
                typeof device.common.name === 'object'
                    ? device.common.name[this.sysLanguage]
                        ? (device.common.name[this.sysLanguage] as string)
                        : device.common.name.en
                    : device.common.name;
            const existingDevice = this.#devices.get(device._id)?.device;
            if (existingDevice === undefined) {
                const matterDevice = await this.createMatterDevice(deviceName, device.native as DeviceDescription);
                if (matterDevice) {
                    if (this.#devices.size >= 2) {
                        if (!(await this.checkLicense())) {
                            this.log.error(
                                'You cannot use more than 2 devices without ioBroker.pro subscription. Only first 2 devices will be created.}',
                            );
                            await matterDevice.destroy();
                            break;
                        }
                    }
                    this.#devices.set(device._id, { device: matterDevice });
                    if (obj !== undefined) {
                        await matterDevice.start();
                    }
                } else {
                    this.log.error(`Cannot create device for ${device._id}`);
                    const error = 'Cannot create device because of an error. Please check logs.';
                    this.#devices.set(device._id, {
                        error,
                    });
                    await this.sendToGui({
                        command: 'updateStates',
                        states: { [device.native.uuid]: { error } },
                    });
                }
            } else {
                const config = await this.prepareMatterDeviceConfiguration(
                    deviceName,
                    device.native as DeviceDescription,
                    existingDevice.port,
                );
                if (config) {
                    this.log.info(`Apply configuration update for device "${device._id}".`);
                    await existingDevice.applyConfiguration(config);
                } else {
                    this.log.info(
                        `Configuration for device "${device._id}" is no longer valid or bridge disabled. Stopping it now.`,
                    );
                    await existingDevice.destroy();
                    this.#devices.delete(device._id);
                }
            }
        }

        if (!obj) {
            this.log.debug('Sync controller');
            // Sync controller
            const controllerObj = await this.getObjectAsync('controller');
            const controllerConfig = (controllerObj?.native ?? { enabled: false }) as MatterControllerConfig;
            await this.applyControllerConfiguration(controllerConfig, false);
        }

        // TODO Anything to do for controller sub object changes?
        this.log.debug('Sync done');
    }

    async syncControllerNode(nodeId: string, obj: ioBroker.FolderObject, forcedUpdate = false): Promise<void> {
        const slot = await this.#controllerActionQueue.obtainSlot();
        try {
            if (!this.#controller) {
                return;
            } // not active
            await this.#controller.applyPairedNodeConfiguration(nodeId, obj.native as PairedNodeConfig, forcedUpdate);
        } finally {
            slot.close();
        }
    }

    async applyControllerConfiguration(config: MatterControllerConfig, handleStart = true): Promise<MessageResponse> {
        // Make sure to not overlap controller config updates
        const slot = await this.#controllerActionQueue.obtainSlot();
        try {
            if (config.enabled) {
                if (this.#controller) {
                    this.#controller.applyConfiguration(config);
                    return { result: true };
                }

                if (
                    localBleOutdated(
                        this.#lastControllerConfig,
                        this.#matterEnvironment.vars.boolean('ble.enable') === true,
                        config,
                    )
                ) {
                    if (!this.#bleRestartScheduled) {
                        this.#bleRestartScheduled = true;
                        this.log.info('Bluetooth settings changed. The adapter will restart in 5 seconds.');
                        this.setTimeout(() => this.restart(), 5000);
                    }
                    return { result: true };
                }
                this.#lastControllerConfig = config;
                this.#controller = this.createMatterController(
                    config,
                    (this.config as MatterAdapterConfig).controllerFabricLabel || `ioBroker ${this.namespace}`,
                );

                if (handleStart) {
                    await this.#controller.start();
                    this.#controller.importCustomOtaUpdates().catch(error => {
                        this.log.warn(`Failed to import custom OTA updates: ${error}`);
                    });
                }
            } else if (this.#controller) {
                // Controller should be disabled but is not
                const controller = this.#controller;
                this.#controller = undefined;
                this.#controllerActionQueue.clear();
                await controller.stop();
            }

            return { result: true };
        } finally {
            slot.close();
        }
    }

    async stopBridgeOrDevice(type: 'bridge' | 'device', id: string): Promise<void> {
        if (type === 'bridge') {
            const bridge = this.#bridges.get(id)?.bridge;
            await bridge?.destroy();
            this.#bridges.delete(id);
        } else {
            const device = this.#devices.get(id)?.device;
            await device?.destroy();
            this.#devices.delete(id);
        }
    }

    async deleteBridgeOrDevice(type: 'bridge' | 'device', id: string, uuid: string): Promise<void> {
        await this.stopBridgeOrDevice(type, id);
        const storage = new IoBrokerObjectStorage(this, uuid);
        await storage.clearAll([]);
    }

    getGenericErrorDetails(
        type: 'bridge' | 'device',
        uuid: string,
        error: string,
    ): { schema: JsonFormSchema; options: BackEndCommandJsonFormOptions } {
        const details: StructuredJsonFormData = {
            panel: {
                __header__error: 'Error information',
                __text__info:
                    type === 'bridge'
                        ? 'Bridge is in error state. Fix the error before enabling it again'
                        : 'Device is in error state. Fix the error before enabling it again',
                __text__error: error,
                uuid: uuid,
            },
        };

        return {
            schema: convertDataToJsonConfig(details, this.getText),
            options: {
                maxWidth: 'md',
                data: {},
                title: this.getText(type === 'bridge' ? 'Bridge Error information' : 'Device Error information'),
                buttons: ['close'],
            },
        };
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<AdapterOptions> | undefined) => new MatterAdapter(options);
} else {
    // otherwise start the instance directly
    (() => new MatterAdapter())();
}
