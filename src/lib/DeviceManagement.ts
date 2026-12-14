import type { MatterAdapter } from '../main';
import type {
    ActionContext,
    ConfigItemAny,
    DeviceDetails,
    DeviceInfo,
    DeviceRefresh,
    DeviceStatus,
    InstanceDetails,
    JsonFormSchema,
    JsonFormData,
    ConfigConnectionType,
    ControlRole,
    ControlState,
    DeviceLoadContext,
    ErrorResponse,
    StatusIndicator,
} from '@iobroker/dm-utils';
import { DeviceManagement, ACTIONS } from '@iobroker/dm-utils';
import { ErrorCodes } from '@iobroker/dm-utils/build/types/errorCodes';
import { GeneralMatterNode, type NodeDetails } from '../matter/GeneralMatterNode';
import { GenericDeviceToIoBroker } from '../matter/to-iobroker/GenericDeviceToIoBroker';
import { CameraToIoBroker } from '../matter/to-iobroker/CameraToIoBroker';
import { SpeakerToIoBroker } from '../matter/to-iobroker/SpeakerToIoBroker';
import type { DeviceAction, DeviceControl } from '@iobroker/dm-utils/build/types/base';
import { inspect } from 'node:util';
import { convertDataToJsonConfig } from './JsonConfigUtils';
import { logControllerEndpoint } from '../matter/ControllerEndpointStructureInspector';
import { SpecificationVersion } from '@matter/main/types';
import { ClientNodePhysicalProperties, CommissioningClient, isObject } from '@matter/main';
import { BasicInformationClient } from '@matter/main/behaviors';
import { PeerAddress } from '@matter/main/protocol';
import {
    CAMERA_ICON,
    ICD_LIT_ICON,
    PAN_LEFT_ICON,
    PAN_RIGHT_ICON,
    TILT_DOWN_ICON,
    TILT_UP_ICON,
    VOLUME_ICON,
    VOLUME_OFF_ICON,
    ZOOM_IN_ICON,
    ZOOM_OUT_ICON,
} from './icons';
import { formatDuration, formatDurationPerLanguage, icdWaitingLabel, icdWakeInstructionText } from '../matter/icdUtils';
import { IcdMultiAdminConflictError, type IcdForeignAdmin, type NodeIcdManager } from '../matter/NodeIcdManager';
import { VendorIds } from './vendorIDs';
import { toUpperCaseHex } from './utils';
import { ProgressHeartbeat } from './ProgressHeartbeat';

/**
 * dm-gui-components' GUI re-arms a 5 s "backend not responding" timer on every progress round-trip
 * (falling back to that default once the action's own `timeout` has covered the first one), so an ICD
 * wait - which can run for a full idle interval - needs a steady stream of updates well inside that
 * window to keep the dialog, and the card, from flagging the backend as gone.
 */
const ICD_PROGRESS_HEARTBEAT_MS = 2_500;

type MatterDeviceControl = DeviceControl<'adapter', string>;

/** The arrow and zoom buttons of a camera that moves mechanically, by the axis they move. */
const PTZ_BUTTONS: readonly {
    id: string;
    field: 'pan' | 'tilt' | 'zoom';
    direction: 1 | -1;
    role: ControlRole;
    icon: string;
    description: string;
}[] = [
    {
        id: 'ptzLeft',
        field: 'pan',
        direction: -1,
        role: 'button.camera.left',
        icon: PAN_LEFT_ICON,
        description: 'Pan left',
    },
    {
        id: 'ptzRight',
        field: 'pan',
        direction: 1,
        role: 'button.camera.right',
        icon: PAN_RIGHT_ICON,
        description: 'Pan right',
    },
    { id: 'ptzUp', field: 'tilt', direction: 1, role: 'button.camera.up', icon: TILT_UP_ICON, description: 'Tilt up' },
    {
        id: 'ptzDown',
        field: 'tilt',
        direction: -1,
        role: 'button.camera.down',
        icon: TILT_DOWN_ICON,
        description: 'Tilt down',
    },
    {
        id: 'ptzZoomIn',
        field: 'zoom',
        direction: 1,
        role: 'button.camera.zoomin',
        icon: ZOOM_IN_ICON,
        description: 'Zoom in',
    },
    {
        id: 'ptzZoomOut',
        field: 'zoom',
        direction: -1,
        role: 'button.camera.zoomout',
        icon: ZOOM_OUT_ICON,
        description: 'Zoom out',
    },
];

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function strToBool(str: string): boolean | null {
    if (str === 'true') {
        return true;
    }
    if (str === 'false') {
        return false;
    }
    return null;
}

class MatterAdapterDeviceManagement extends DeviceManagement<MatterAdapter> {
    #adapter: MatterAdapter;

    constructor(adapter: MatterAdapter) {
        super(adapter);
        this.#adapter = adapter;
    }

    async getInstanceInfo(): Promise<InstanceDetails> {
        const actions = [];
        if (this.#adapter.controllerNode?.nodes.size) {
            actions.push({
                id: 'checkNodeUpdates',
                icon: 'update',
                title: this.#adapter.getText('Check Updates'),
                description: this.#adapter.getText('Check for Node updates'),
                handler: this.checkNodeUpdates.bind(this),
                timeout: 120_000,
            });
        }
        return {
            ...(await super.getInstanceInfo()),
            apiVersion: 'v3',
            actions,
        };
    }

    // contents see in the next chapters
    listDevices(): DeviceInfo<string>[] {
        if (!this.#adapter.controllerNode) {
            return []; // TODO How to return that no controller is started?
        }

        const nodes = this.#adapter.controllerNode.nodes;

        const arrDevices: DeviceInfo<string>[] = [];
        let colorCounter = 0;
        for (const ioNode of nodes.values()) {
            const devices = this.#getNodeEntry(ioNode, colorCounter++ % 2 === 0 ? 'primary' : 'secondary');
            arrDevices.push(...devices);
        }

        /*arrDevices.push({
            id: demoDevice.id,
            name: demoDevice.name,
            // icon: devices[i].common.icon ? devices[i].common.icon : null,
            manufacturer: 'ioBroker',
            model: 'Model Demo',
            status: 'connected',
            hasDetails: true,
            actions: [
                {
                    id: 'delete',
                    icon: '',
                    description: this.#adapter.t('Delete this device'),
                    handler: this.handleDeleteDevice.bind(this),
                },
                {
                    id: 'rename',
                    icon: '',
                    description: this.#adapter.t('Rename this device'),
                    handler: this.#handleRenameDevice.bind(this),
                },
            ],
            controls: [
                {
                    type: 'icon',
                    state: this.#demoState || undefined,
                    stateId: 'javascript.0.RGB.on',
                    id: 'light',
                    handler: this.handleControlDevice.bind(this),
                    getStateHandler: this.handleGetControlState.bind(this),
                    colorOn: '#cbbc0e',
                },
            ],
        });*/

        return arrDevices;
    }

    loadDevices(context: DeviceLoadContext<string>): void {
        if (!this.#adapter.controllerNode) {
            context.setTotalDevices(0);
            return;
        }
        const nodes = this.#adapter.controllerNode.nodes;

        let colorCounter = 0;
        const allDevices: DeviceInfo<string>[] = [];
        for (const ioNode of nodes.values()) {
            const devices = this.#getNodeEntry(ioNode, colorCounter++ % 2 === 0 ? 'primary' : 'secondary');
            allDevices.push(...devices);
        }

        // Report the actual number of entries (node entry + its endpoint devices per node),
        // not nodes.size, otherwise totalDevices would be smaller than the number added.
        context.setTotalDevices(allDevices.length);
        for (const device of allDevices) {
            context.addDevice(device);
        }
    }

    /** `getText(key, duration)`, with the duration's unit symbols in the language of each translation. */
    #getTextWithDuration(key: string, seconds: number): ioBroker.Translated {
        // '%s' as the argument keeps the placeholder; without an argument getText returns {} for a key with %s
        return formatDurationPerLanguage(this.#adapter.getText(key, '%s'), key, seconds, {
            hours: this.#adapter.getText('Duration unit hours'),
            minutes: this.#adapter.getText('Duration unit minutes'),
            seconds: this.#adapter.getText('Duration unit seconds'),
        });
    }

    #getIcdIndicator(ioNode: GeneralMatterNode): StatusIndicator | undefined {
        const icd = ioNode.icd;
        if (icd === undefined || !icd.litCapable) {
            return undefined;
        }
        const idleDuration = icd.info?.idleModeDuration;

        return {
            id: 'icd',
            value: { stateId: `${this.#adapter.namespace}.${ioNode.icdModeStateId}` },
            icon: ICD_LIT_ICON,
            hideIfEmpty: true,
            actionId: 'icdManagement',
            order: 50,
            label: this.#adapter.getText('Battery Saver Mode'),
            levels: [
                {
                    value: 'lit',
                    color: 'ok',
                    tooltip:
                        idleDuration !== undefined
                            ? this.#getTextWithDuration('ICD tooltip battery saver active with interval', idleDuration)
                            : this.#adapter.getText('ICD tooltip battery saver active'),
                },
                {
                    value: 'litOffline',
                    color: 'error',
                    tooltip:
                        idleDuration !== undefined
                            ? this.#getTextWithDuration('ICD tooltip battery saver offline with interval', idleDuration)
                            : this.#adapter.getText('ICD tooltip battery saver offline'),
                },
                {
                    value: 'pending',
                    color: 'info',
                    tooltip: this.#adapter.getText('ICD tooltip changing'),
                },
                {
                    value: 'sit',
                    color: 'inactive',
                    tooltip: this.#adapter.getText('ICD tooltip standard mode'),
                },
            ],
        };
    }

    /**
     * A sleeping LIT device may need a full idle interval to receive the command, plus delivery margin.
     * Floored at 5 minutes: a `dynamicSitLitSupport` device currently in SIT reports a short idle interval
     * even though this action is offered, but the budget still has to cover the form and its confirmations.
     */
    #icdActionTimeout(ioNode: GeneralMatterNode): number {
        return Math.max(((ioNode.icd?.info?.idleModeDuration ?? 60) + 30) * 1000, 300_000);
    }

    /**
     * Create the "Node" device entry and also add all Endpoint-"Devices" for Device-Manager
     */
    #getNodeEntry(ioNode: GeneralMatterNode, backgroundColor: 'primary' | 'secondary'): DeviceInfo<string>[] {
        const status: DeviceStatus = ioNode.getStatus();
        const isEnabled = ioNode.isEnabled;
        const isConnected = ioNode.isConnected;
        const id = ioNode.nodeId;
        const details = ioNode.details;

        let updateAvailableMessage: string | undefined = undefined;
        let version: string | undefined = undefined;
        let newVersion: string | undefined = undefined;
        const basicInformation = ioNode.node.maybeStateOf(BasicInformationClient);
        if (basicInformation) {
            version = `${basicInformation.softwareVersionString} (${basicInformation.softwareVersion})`;
        }
        if (ioNode.softwareUpdateAvailable !== undefined) {
            const info = ioNode.softwareUpdateAvailable;
            newVersion = `${info.softwareVersionString} (${info.softwareVersion})`;
            updateAvailableMessage = `${version} → ${newVersion})`;
        }

        let actions: (DeviceAction<'adapter'> | null)[] = [
            {
                // This is a special action when the user clicks on the status icon
                id: ACTIONS.STATUS,
                handler: (_id, context) => this.#handleOnStatusNode(ioNode, context),
                timeout: 20_000,
            },
            {
                // This is a special action when the user clicks on the enabled icon
                id: ACTIONS.ENABLE_DISABLE,
                handler: (_id, context) => this.#handleEnableOrDisableNode(ioNode, context),
            },
            {
                id: 'deleteNode',
                icon: 'delete',
                description: this.#adapter.getText('Unpair this node'),
                handler: (_id, context) => this.#handleDeleteNode(ioNode, context),
                timeout: 30_000,
            },
            {
                id: 'renameNode',
                icon: 'edit',
                description: this.#adapter.getText('Rename this node'),
                handler: (_id, context) => this.#handleRenameNode(ioNode, context),
            },
            // this command is not available if a device is offline
            isConnected
                ? {
                      id: 'pairingCodeNode',
                      icon: 'qrcode',
                      description: this.#adapter.getText('Generate new pairing code'),
                      handler: (_id, context) => this.#handlePairingCode(ioNode, context),
                      timeout: 20_000,
                  }
                : null,
            isConnected
                ? {
                      id: 'configureNode',
                      icon: 'settings',
                      description: this.#adapter.getText('Configure this node'),
                      handler: (_id, context) => this.#handleConfigureNode(ioNode, context),
                  }
                : null,
            {
                id: 'logNodeDebug',
                icon: 'lines',
                description: this.#adapter.getText('Output Debug details this node'),
                handler: (_id, context) => this.#handleLogDebugNode(ioNode, context),
            },
            // Show software update action if an update is available
            updateAvailableMessage
                ? {
                      id: ACTIONS.UPDATE,
                      icon: 'update',
                      description: updateAvailableMessage,
                      handler: (_id, context) => this.#handleSoftwareUpdateNode(ioNode, context),
                  }
                : null,
            ioNode.icd?.litCapable
                ? {
                      id: 'icdManagement',
                      icon: ICD_LIT_ICON,
                      description: this.#adapter.getText('Manage Battery Saver Mode'),
                      handler: (_id, context) => this.#handleIcdManagement(ioNode, context),
                      timeout: this.#icdActionTimeout(ioNode),
                  }
                : null,
        ];

        // remove null actions
        actions = actions?.filter(it => it) || [];

        const connectionType = ioNode.connectionType;
        const icdIndicator = this.#getIcdIndicator(ioNode);
        const res = new Array<DeviceInfo<string>>();
        const node: DeviceInfo<string> = {
            id,
            name: `Node ${ioNode.name}`,
            icon: undefined,
            ...details,
            status,
            enabled: isEnabled,
            connectionType,
            hasDetails: true,
            actions: actions.length ? (actions as DeviceAction<'adapter', string>[]) : undefined,
            indicators: icdIndicator ? [icdIndicator] : undefined,
            backgroundColor,
            color: '#FFFFFF',
            group: {
                key: 'node',
                name: this.#adapter.getText('Node'),
                icon: 'node',
            },
            update: {
                available: { stateId: `${this.#adapter.namespace}.${ioNode.updateAvailableStateId}` },
                version,
                newVersion,
            },
        };

        res.push(node);

        if (isEnabled) {
            let deviceCount = 0;
            for (const device of ioNode.devices.values()) {
                const deviceInfo = this.#getNodeDeviceEntries(
                    device,
                    id,
                    details,
                    isConnected,
                    connectionType,
                    backgroundColor,
                    ioNode.icd !== undefined,
                );
                res.push(deviceInfo);
                deviceCount++;
            }
            // define the icon depends on the number of sub-devices
            node.icon = ioNode.hasAggregatorEndpoint ? 'hub5' : deviceCount > 1 ? 'hub3' : 'node';
        } else {
            node.icon = 'node';
        }

        return res;
    }

    /**
     * Create one Endpoint-"Device" for Device-Manager
     */
    #getNodeDeviceEntries(
        device: GenericDeviceToIoBroker,
        nodeId: string,
        nodeDetails: NodeDetails,
        nodeConnected: boolean,
        nodeConnectionType: ConfigConnectionType,
        backgroundColor: 'primary' | 'secondary',
        sleepy: boolean,
    ): DeviceInfo<string> {
        const icon = device.iconDeviceType;
        const data: DeviceInfo<string> = {
            id: `${nodeId}-${device.number}`,
            name: device.name,
            icon,
            ...nodeDetails,
            backgroundColor,
            status: device.getStatus({
                connection: nodeConnected ? 'connected' : 'disconnected',
            }),
            connectionType: nodeConnectionType,
            hasDetails: true,
            actions: [
                {
                    id: 'renameDevice',
                    icon: 'rename',
                    description: this.#adapter.getText('Rename this device'),
                    handler: (id, context) => this.#handleRenameDevice(device, context),
                },
                {
                    id: 'configureDevice',
                    icon: 'settings',
                    description: this.#adapter.getText('Configure this device'),
                    handler: (id, context) => this.#handleConfigureDevice(device, context),
                },
            ],
            group: {
                key: `device/${device.deviceType}`,
                name: this.#adapter.getText(device.deviceType),
                icon,
            },
        };

        if (device.hasIdentify() && nodeConnected) {
            data.actions!.push({
                id: 'identify',
                icon: 'identify',
                description: this.#adapter.getText('Identify this device'),
                handler: (id, context) => this.#handleIdentifyDevice(device, context),
                timeout: 10_000,
            });
        }

        const camera = device.cameraSupport;
        if (camera !== undefined && nodeConnected) {
            data.actions!.push({
                id: 'cameraView',
                icon: CAMERA_ICON,
                description: this.#adapter.getText(camera.liveView ? 'Show the live view' : 'Take a snapshot'),
                handler: (id, context) => this.#handleCameraView(device, nodeId, camera, context),
            });
        }

        const controls = this.#getDeviceControls(device, sleepy);
        if (controls.length) {
            data.controls = controls;
        }

        return data;
    }

    /**
     * The controls of an endpoint device. dm-gui-components 10.2+ shows those with a camera role as the camera of the
     * card (picture, pan-tilt-zoom, presets and motion) and those with a media role as a player; older versions show
     * them as ordinary controls. They need the connection: a GUI that knows `needsConnection` disables them while the
     * node is offline.
     */
    #getDeviceControls(device: GenericDeviceToIoBroker, sleepy: boolean): MatterDeviceControl[] {
        if (device instanceof CameraToIoBroker) {
            return this.#getCameraControls(device, sleepy);
        }
        if (device instanceof SpeakerToIoBroker) {
            return this.#getSpeakerControls(device);
        }
        return [];
    }

    #getCameraControls(camera: CameraToIoBroker, sleepy: boolean): MatterDeviceControl[] {
        const controls: MatterDeviceControl[] = [];
        // Only JPEG: few browsers show HEIC. Older GUIs show this control as an empty line and never ask for it.
        if (camera.hasJpegSnapshots) {
            controls.push({
                id: 'picture',
                type: 'info',
                role: 'link.camera',
                needsConnection: true,
                // A sleeping camera answers late or not at all: a picture only after a click
                refreshInterval: sleepy ? 0 : undefined,
                getStateHandler: () => this.#getCameraPicture(camera),
            });
        }

        const axes = camera.ptzAxes;
        for (const { id, field, direction, role, icon, description } of PTZ_BUTTONS) {
            if (axes.includes(field)) {
                controls.push({
                    id,
                    type: 'button',
                    role,
                    icon,
                    description: this.#adapter.getText(description),
                    needsConnection: true,
                    handler: async (_deviceId, _controlId, value) => {
                        // `false`: the button was let go. Each step ends by itself, so there is nothing to stop.
                        if (value !== false) {
                            await camera.movePtzStep(field, direction);
                        }
                        return this.#controlState(value);
                    },
                });
            }
        }

        const presets = camera.ptzPresets;
        if (presets?.length) {
            controls.push({
                id: 'ptzPreset',
                type: 'select',
                role: 'level.camera.ptz',
                label: this.#adapter.getText('Preset'),
                options: presets,
                noTranslation: true,
                needsConnection: true,
                handler: async (_deviceId, _controlId, value) => {
                    await camera.moveToPreset(value);
                    return this.#controlState(value);
                },
            });
        }

        const motionStateId = camera.motionStateId;
        if (motionStateId) {
            // dm-utils reads the state itself, as the control has a `stateId` and no `getStateHandler`
            controls.push({
                id: 'motion',
                type: 'info',
                role: 'sensor.motion',
                stateId: motionStateId,
                textTrue: this.#adapter.getText('Motion detected'),
                textFalse: this.#adapter.getText('No motion'),
            });
        }
        return controls;
    }

    #getSpeakerControls(speaker: SpeakerToIoBroker): MatterDeviceControl[] {
        const { volume, mute } = speaker.playerStateIds;
        const controls: MatterDeviceControl[] = [];
        if (volume) {
            controls.push({
                id: 'volume',
                type: 'slider',
                role: 'level.volume',
                stateId: volume,
                min: 0,
                max: 100,
                unit: '%',
                icon: VOLUME_ICON,
                label: this.#adapter.getText('Volume'),
                needsConnection: true,
                handler: (_deviceId, _controlId, value) => this.#writeControlState(volume, value),
            });
        }
        if (mute) {
            controls.push({
                id: 'mute',
                type: 'icon',
                role: 'media.mute',
                stateId: mute,
                icon: VOLUME_ICON,
                iconOn: VOLUME_OFF_ICON,
                description: this.#adapter.getText('Mute'),
                needsConnection: true,
                handler: (_deviceId, _controlId, value) => this.#writeControlState(mute, !!value),
            });
        }
        return controls;
    }

    async #getCameraPicture(camera: CameraToIoBroker): Promise<ErrorResponse | ioBroker.State> {
        try {
            const picture = await camera.takePicture();
            const ts = Date.now();
            return { val: picture, ack: true, ts, lc: ts, from: `system.adapter.${this.#adapter.namespace}` };
        } catch (error) {
            // The card asks again and again: one failure is no warning
            this.#adapter.log.debug(`Cannot take a picture of ${camera.name}: ${errorText(error)}`);
            return {
                error: {
                    code: ErrorCodes.E_DEVICE_GET_STATE_UNKNOWN,
                    message: `Cannot take a picture of ${camera.name}: ${errorText(error)}`,
                },
            };
        }
    }

    /**
     * Writes a control to its state as a user would: without ack, so the device sends it to the node and confirms it
     * with ack once the node reports it.
     */
    async #writeControlState(stateId: string, value: ControlState): Promise<ErrorResponse | ioBroker.State> {
        try {
            await this.#adapter.setForeignStateAsync(stateId, value, false);
        } catch (error) {
            return {
                error: {
                    code: ErrorCodes.E_DEVICE_CONTROL_UNKNOWN,
                    message: `Cannot write ${stateId}: ${errorText(error)}`,
                },
            };
        }
        return this.#controlState(value);
    }

    /** What the GUI shows after a control was sent: the sent value, until the state reports the node's one. */
    #controlState(value: ControlState): ioBroker.State {
        const ts = Date.now();
        return { val: value, ack: false, ts, lc: ts, from: `system.adapter.${this.#adapter.namespace}` };
    }

    async #handleEnableOrDisableNode(
        node: GeneralMatterNode,
        context: ActionContext,
    ): Promise<{ refresh: DeviceRefresh }> {
        if (node.isEnabled) {
            if (
                !(await context.showConfirmation(
                    this.#adapter.t('Are you sure you want to disable and disconnect the node?'),
                ))
            ) {
                return { refresh: 'none' };
            }
        }
        await node.setEnabled(!node.isEnabled);

        if (node.isEnabled) {
            await context.showMessage(
                this.#adapter.t(
                    'Node got enabled and will be connected now. It might take a moment until the devices of this node are shown.',
                ),
            );
        }

        return { refresh: 'devices' };
    }

    async #handleOnStatusNode(node: GeneralMatterNode, context: ActionContext): Promise<{ refresh: DeviceRefresh }> {
        const schema = convertDataToJsonConfig(await node.getConnectionStatus(), this.#adapter.getText);

        await context.showForm(schema, {
            data: {},
            maxWidth: 'md',
            title: this.#adapter.getText('Connection Status'),
            buttons: [
                {
                    type: 'cancel',
                    label: this.#adapter.getText('Close'),
                },
            ],
        });

        return { refresh: 'none' };
    }

    async #handleDeleteNode(node: GeneralMatterNode, context: ActionContext): Promise<{ refresh: DeviceRefresh }> {
        this.adapter.log.info(`Delete node ${node.logLabel}`);
        if (!(await context.showConfirmation(this.#adapter.t('Are you sure?')))) {
            return { refresh: 'none' };
        }

        const wasConnected = node.node.lifecycle.isConnected;
        if (!wasConnected) {
            if (
                !(await context.showConfirmation(
                    this.#adapter.t(
                        'The node is currently not connected. When you unpair it now you need to factory reset the node to commission again. Are you sure?',
                    ),
                ))
            ) {
                return { refresh: 'none' };
            }
        }

        await this.#adapter.sendToGui({
            command: 'progress',
            progress: {
                title: this.#adapter.getText('Unpairing node...'),
                indeterminate: true,
                value: 0,
            },
        });

        // Start an interval that normally covers 30 seconds, and with each update the number gets slower increased for the percentage
        let errorHappened = false;
        let deviceNotified = true;
        try {
            ({ deviceNotified } = await node.remove());
        } catch (error) {
            const errorText = inspect(error, { depth: 10 });
            this.adapter.log.error(`Error during unpairing for node ${node.logLabel}: ${errorText}`);
            errorHappened = true;
        }

        await this.#adapter.sendToGui({
            command: 'progress',
            progress: {
                close: true,
            },
        });

        if (errorHappened) {
            await context.showMessage(this.#adapter.t('Error happened during unpairing. Please check the log.'));
        } else if (wasConnected && !deviceNotified) {
            await context.showMessage(
                this.#adapter.t(
                    'The node was removed, but the device could not be told to leave. It may still be paired with this controller and needs a factory reset before it can be paired again.',
                ),
            );
        }
        return { refresh: 'devices' };
    }

    async #handleRenameNode(node: GeneralMatterNode, context: ActionContext): Promise<{ refresh: DeviceRefresh }> {
        const result = await context.showForm(
            {
                type: 'panel',
                items: {
                    name: {
                        type: 'text',
                        label: this.#adapter.getText('Name'),
                        allowEmpty: false,
                        sm: 12,
                    },
                },
                style: {
                    minWidth: 200,
                },
            },
            {
                data: {
                    name: node.name,
                },
                title: this.#adapter.getText('Rename node'),
            },
        );

        if (result?.name !== undefined && result.name !== node.name) {
            this.adapter.log.info(`Rename node ${node.logLabel} to "${result.name}"`);
            await node.rename(result.name);
            return { refresh: 'devices' };
        }
        return { refresh: 'none' };
    }

    /**
     * Handle new pairing code request
     */
    async #handlePairingCode(node: GeneralMatterNode, context: ActionContext): Promise<{ refresh: DeviceRefresh }> {
        const result = await this.adapter.controllerNode?.showNewCommissioningCode(node.peerAddress.nodeId);

        this.adapter.log.info(`New pairing code for node ${node.logLabel}: ${JSON.stringify(result)}`);

        if (result?.manualPairingCode || result?.qrPairingCode) {
            const schema: JsonFormSchema = {
                type: 'panel',
                label: this.#adapter.getText('Pairing Code'),
                noTranslation: true,
                items: {},
            };
            if (result.manualPairingCode) {
                schema.items._text = {
                    type: 'text',
                    sm: 12,
                    readOnly: true,
                    copyToClipboard: true,
                    label: this.#adapter.getText('Use the following pairing code to commission the device'),
                    default: result.manualPairingCode,
                };
            }
            if (result.qrPairingCode) {
                schema.items._qrCode = {
                    type: 'qrCode',
                    newLine: true,
                    sm: 12,
                    size: 80,
                    data: result.qrPairingCode,
                };
            }

            await context.showForm(schema, {
                title: this.#adapter.getText('Pair with Device'),
                buttons: ['cancel'],
                maxWidth: 'md',
            });
        } else {
            await context.showMessage(this.#adapter.t('No paring code received'));
        }

        return { refresh: 'none' };
    }

    async #handleLogDebugNode(node: GeneralMatterNode, context: ActionContext): Promise<{ refresh: DeviceRefresh }> {
        const rootEndpoint = node.node;
        const peerAddress = PeerAddress(rootEndpoint.maybeStateOf(CommissioningClient)?.peerAddress);

        const endpointInfos = rootEndpoint ? logControllerEndpoint(rootEndpoint) : 'No root endpoint found';

        // eslint-disable-next-line @typescript-eslint/no-base-to-string
        const debugInfos = `Node ID: ${node.nodeId}${peerAddress ? ` / ${peerAddress.toString()}` : ''}\n${endpointInfos}`;

        await context.showForm(
            {
                type: 'panel',
                items: {
                    _instructions: {
                        type: 'staticText',
                        text: this.#adapter.getText(
                            'In case of issues with this node please copy and post these details together with Debug logs to the issue.',
                        ),
                    },
                    debugInfos: {
                        type: 'text',
                        label: this.#adapter.getText('Debug Infos'),
                        minRows: 30,
                        sm: 12,
                        readOnly: true,
                        copyToClipboard: true,
                        trim: false,
                        noClearButton: true,
                    },
                },
            },
            {
                data: { debugInfos },
                maxWidth: 'md',
                title: this.#adapter.getText('Debug Infos'),
                buttons: [
                    {
                        type: 'copyToClipboard',
                        label: this.#adapter.getText('Copy to clipboard'),
                        copyToClipboardAttr: 'debugInfos',
                    },
                    {
                        type: 'cancel',
                        label: this.#adapter.getText('Close'),
                    },
                ],
            },
        );

        return { refresh: 'none' };
    }

    async #handleSoftwareUpdateNode(
        node: GeneralMatterNode,
        context: ActionContext,
    ): Promise<{ refresh: DeviceRefresh }> {
        const info = node.softwareUpdateAvailable;
        const basicInformation = node.node.maybeStateOf(BasicInformationClient);
        if (!info || !basicInformation) {
            await context.showMessage(this.#adapter.t('No software update information available'));
            return { refresh: 'none' };
        }

        const currentVersion = basicInformation.softwareVersionString;
        const currentVersionNum = basicInformation.softwareVersion;

        const sourceLabels: Record<string, string> = {
            'dcl-prod': 'OTA Update Source dcl-prod',
            'dcl-test': 'OTA Update Source dcl-test',
            local: 'OTA Update Source local',
        };
        const sourceLabel = this.#adapter.getText(sourceLabels[info.source] ?? info.source);

        const items: Record<string, ConfigItemAny> = {
            _header: {
                type: 'staticText',
                text: this.#adapter.getText('A software update is available for this device.'),
                style: { marginBottom: 16 },
            },
            _divider1: {
                type: 'divider',
            },
            _currentVersionHeader: {
                type: 'header',
                text: this.#adapter.getText('Current Version'),
                size: 5,
            },
            currentVersion: {
                type: 'staticInfo',
                label: this.#adapter.getText('Version'),
                data: `${currentVersion} (${currentVersionNum})`,
            },
            _newVersionHeader: {
                type: 'header',
                text: this.#adapter.getText('New Version'),
                size: 5,
                newLine: true,
            },
            newVersion: {
                type: 'staticInfo',
                label: this.#adapter.getText('New Version'),
                data: `${info.softwareVersionString} (${info.softwareVersion})`,
            },
            updateSource: {
                type: 'staticInfo',
                label: this.#adapter.getText('Update Source'),
                data: sourceLabel,
            },
            ...(info.source !== 'dcl-prod'
                ? {
                      _untrustedWarning: {
                          type: 'staticText',
                          text: this.#adapter.getText('Unverified OTA Update Source Warning'),
                          icon: 'warning',
                          style: {
                              marginTop: 12,
                              padding: '8px 12px',
                              backgroundColor: '#fff3cd',
                              color: '#856404',
                              border: '1px solid #ffc107',
                              borderRadius: 4,
                          },
                      },
                  }
                : {}),
            ...(info.releaseNotesUrl
                ? {
                      releaseNotes: {
                          type: 'staticText',
                          label: this.#adapter.getText('Release Notes'),
                          text: this.#adapter.getText('Release Notes'),
                          href: info.releaseNotesUrl,
                          target: '_blank',
                          button: true,
                          variant: 'outlined',
                          newLine: true,
                          style: { marginTop: 16 },
                      },
                  }
                : {}),
            _divider2: {
                type: 'divider',
                style: { marginTop: 16 },
            },
            _patienceNotice: {
                type: 'staticText',
                text: this.#adapter.getText(
                    'Software updates can take several minutes depending on the device and connection type (Thread, WiFi). The update may appear stuck at times - please be patient and do not interrupt the process.',
                ),
                style: { marginTop: 8, fontStyle: 'italic', fontSize: '0.9em' },
            },
        };

        const result = await context.showForm(
            {
                type: 'panel',
                items,
                style: {
                    minWidth: 350,
                },
            },
            {
                data: { confirmUpdate: true },
                title: this.#adapter.getText('Software Update Available'),
                buttons: [
                    {
                        type: 'cancel',
                        label: this.#adapter.getText('Close'),
                    },
                    {
                        type: 'apply',
                        label: this.#adapter.getText('Update now'),
                        color: 'primary',
                    },
                ],
                ignoreApplyDisabled: true,
            },
        );

        if (isObject(result)) {
            // User clicked "Update now" - start the update process
            this.adapter.log.info(`User requested software update for node ${node.logLabel}`);

            // Start the update process directly on the node
            // Progress will be shown via sendToGui with cancel support
            try {
                await node.startSoftwareUpdate();
            } catch (error) {
                await context.showMessage(`${this.#adapter.t('Failed to start software update')}: ${error}`);
            }
        }

        return { refresh: 'none' };
    }

    async #handleIcdManagement(ioNode: GeneralMatterNode, context: ActionContext): Promise<{ refresh: DeviceRefresh }> {
        const icd = ioNode.icd;
        if (icd === undefined) {
            await context.showMessage(this.#adapter.t('Battery Saver Mode is not supported by this device.'));
            return { refresh: 'none' };
        }
        if (icd.pending) {
            await context.showMessage(this.#adapter.t('ICD operation already running'));
            return { refresh: 'none' };
        }

        const info = icd.info;
        const idleDuration = info?.idleModeDuration;
        // `showingBatterySaver` (from the peer's operatingMode) is what the card indicator shows and must
        // drive the form's display; `registered` is our own registration attempt and can disagree with it
        // (e.g. right after a failed resync leaves us unregistered but the peer still reports LIT) - it is
        // re-read fresh below to drive the enable/disable decision instead.
        const mode = icd.mode;
        const showingBatterySaver = mode === 'lit' || mode === 'litOffline';
        const registered = icd.registered;
        const canResync = mode === 'litOffline' || (registered && !icd.available);

        const items: Record<string, ConfigItemAny> = {
            _currentMode: {
                type: 'staticText',
                text: showingBatterySaver
                    ? idleDuration !== undefined
                        ? this.#getTextWithDuration('ICD form current battery saver with interval', idleDuration)
                        : this.#adapter.getText('ICD form current battery saver')
                    : this.#adapter.getText('ICD form current standard'),
            },
        };

        if (canResync) {
            items._offline = {
                type: 'staticText',
                newLine: true,
                text:
                    idleDuration !== undefined
                        ? this.#getTextWithDuration('ICD form offline with interval', idleDuration)
                        : this.#adapter.getText('ICD form offline'),
                style: { color: '#d32f2f', fontWeight: 'bold' },
            };
        }

        if (info?.features.userActiveModeTrigger) {
            const wakeText = icdWakeInstructionText(
                (key, ...args) => this.#adapter.t(key, ...args),
                info.userActiveModeTriggerHint,
                info.userActiveModeTriggerInstruction,
            );
            items._wake = {
                type: 'staticText',
                newLine: true,
                // ConfigStaticText renders "<a "/"<br"/"<b>"/"<i>" as HTML; a `custom` instruction is the
                // peer device's own unsanitized string, so strip "<" before display here specifically.
                text: wakeText.replace(/</g, ''),
            };
        }

        items._modeDivider = { type: 'divider', newLine: true };
        items.mode = {
            type: 'select',
            label: this.#adapter.getText('Response speed vs. battery life'),
            noTranslation: true,
            options: [
                { label: this.#adapter.t('Standard Mode'), value: 'standard' },
                { label: this.#adapter.t('Battery Saver Mode (Long Idle)'), value: 'batterySaver' },
            ],
            sm: 12,
        };
        items._standardInfo = {
            type: 'staticText',
            newLine: true,
            text: this.#adapter.getText('ICD form standard explanation'),
        };
        items._batterySaverInfo = {
            type: 'staticText',
            newLine: true,
            text:
                idleDuration !== undefined
                    ? this.#getTextWithDuration('ICD form battery saver explanation with interval', idleDuration)
                    : this.#adapter.getText('ICD form battery saver explanation'),
        };
        items._ecosystemWarning = {
            type: 'infoBox',
            boxType: 'warning',
            newLine: true,
            text: this.#adapter.getText('ICD form ecosystem warning'),
        };
        items._restartWarning = {
            type: 'infoBox',
            boxType: 'error',
            newLine: true,
            text: this.#adapter.getText('ICD form iobroker restart warning'),
        };

        if (canResync) {
            items._resyncDivider = { type: 'divider', newLine: true };
            items.resync = {
                type: 'checkbox',
                label: this.#adapter.getText('Resync Battery Saver state'),
                newLine: true,
                sm: 12,
            };
            items._resyncInfo = {
                type: 'staticText',
                newLine: true,
                text: this.#adapter.getText('ICD form resync explanation'),
            };
        }

        const result = await context.showForm(
            { type: 'panel', items, style: { minWidth: 400 } },
            {
                data: { mode: showingBatterySaver ? 'batterySaver' : 'standard', resync: false },
                maxWidth: 'md',
                title: this.#adapter.getText('Battery Saver Mode'),
                buttons: [
                    { type: 'cancel', label: this.#adapter.getText('Close') },
                    { type: 'apply', label: this.#adapter.getText('Apply'), color: 'primary' },
                ],
                ignoreApplyDisabled: true,
            },
        );

        if (!isObject(result)) {
            return { refresh: 'none' };
        }

        if (result.resync === true) {
            return this.#runIcdResync(ioNode, icd, context);
        }
        const target = result.mode === 'batterySaver';
        // The form's select defaulted to `showingBatterySaver`, so comparing against it (not `registered`)
        // is what tells us the user left the selection untouched.
        if (target === showingBatterySaver) {
            return { refresh: 'none' };
        }
        // The form can stay open for minutes; matter.js can auto-register a LIT peer in that window (on
        // operatingMode$Changed or on subscription-established), so re-read rather than act on the
        // pre-form snapshot. If our own registration already matches what the user picked, there is
        // nothing left to do on our side.
        const registeredNow = icd.registered;
        if (target === registeredNow) {
            return { refresh: 'none' };
        }
        // idleModeDuration can also have changed while the form was open.
        return target
            ? this.#runIcdEnable(ioNode, icd, context, icd.info?.idleModeDuration)
            : this.#runIcdDisable(ioNode, icd, context);
    }

    /**
     * Runs a dm-utils dialog call, logging (not propagating) a throw instead of returning `fallback`. A
     * dialog call can throw synchronously when an earlier failed `close()`/`openProgress()` left dm-utils'
     * `hasOpenProgressDialog` flag set - an unguarded call would then escape its action handler, skipping
     * dm-utils' own result delivery and leaking its `MessageContext`.
     */
    async #guardedDialogCall<T>(
        ioNode: GeneralMatterNode,
        description: string,
        call: () => Promise<T>,
        fallback: T,
    ): Promise<T> {
        try {
            return await call();
        } catch (error) {
            this.adapter.log.warn(`${description} for node ${ioNode.logLabel}: ${inspect(error, { depth: 5 })}`);
            return fallback;
        }
    }

    /**
     * Keeps the card in `pending` and an indeterminate progress dialog open while the peer is contacted.
     * `openProgress` can hang indefinitely with nothing left to ever settle it (closed tab, dropped GUI
     * socket), so `pending` is only set once that dialog is actually open, leaving the card unaffected by
     * such a hang instead of pinning it on "changing" forever. The same kind of hang can also strike later,
     * in `ProgressHeartbeat.stop()` or `progress.close()`: `pending` is already cleared by `onSettle` before
     * either runs, but the action handler itself still never returns.
     */
    async #runIcdOperation(
        ioNode: GeneralMatterNode,
        icd: NodeIcdManager,
        context: ActionContext,
        title: string,
        action: () => Promise<void>,
    ): Promise<{ refresh: DeviceRefresh }> {
        let failed = false;
        let error: unknown;
        // Re-read on every call rather than snapshotting once: `icd.info` can still be undefined on the
        // very first read (subscription not yet established) or change while a wait spans a full idle
        // interval, and each dialog update should reflect what is currently known.
        const currentLabel = (): string => {
            const info = icd.info;
            return icdWaitingLabel(
                (key, ...args) => this.#adapter.t(key, ...args),
                info?.features.userActiveModeTrigger === true,
                info?.userActiveModeTriggerHint,
                info?.userActiveModeTriggerInstruction,
            );
        };
        try {
            const openDialog = await context.openProgress(title, { indeterminate: true, label: currentLabel() });
            const heartbeat = new ProgressHeartbeat(this.adapter, ICD_PROGRESS_HEARTBEAT_MS, () =>
                this.#guardedDialogCall(
                    ioNode,
                    'Failed to send ICD progress heartbeat',
                    () => openDialog.update({ indeterminate: true, label: currentLabel() }),
                    undefined,
                ),
            );
            icd.pending = true;
            const outcome = await heartbeat.run(
                action,
                () => {
                    icd.pending = false;
                },
                () =>
                    this.#guardedDialogCall(
                        ioNode,
                        'Failed to close ICD progress dialog',
                        () => openDialog.close(),
                        undefined,
                    ),
            );
            failed = outcome.failed;
            error = outcome.error;
        } catch (caught) {
            failed = true;
            error = caught;
        }
        if (failed) {
            this.adapter.log.warn(`ICD operation failed for node ${ioNode.logLabel}: ${inspect(error, { depth: 5 })}`);
            await this.#guardedDialogCall(
                ioNode,
                'Failed to show ICD failure message',
                () =>
                    context.showMessage(
                        `${this.#adapter.t('Battery Saver Mode operation failed')}: ${error instanceof Error ? error.message : inspect(error)}`,
                    ),
                undefined,
            );
        }
        return { refresh: 'devices' };
    }

    /**
     * Names one of the peer's other administrators as recognisably as the peer allows: vendor name when the
     * id is known, always the hex id, and the fabric's own label when it set one - a user with two identical
     * vendor ids can still tell which ecosystem is which.
     */
    #describeForeignAdmin(admin: IcdForeignAdmin): string {
        const vendor = VendorIds[admin.vendorId]
            ? `${VendorIds[admin.vendorId]} (${toUpperCaseHex(admin.vendorId)})`
            : `${this.#adapter.t('Vendor')} ${toUpperCaseHex(admin.vendorId)}`;
        return admin.label ? `${vendor} "${admin.label}"` : vendor;
    }

    async #runIcdEnable(
        ioNode: GeneralMatterNode,
        icd: NodeIcdManager,
        context: ActionContext,
        idleDuration: number | undefined,
    ): Promise<{ refresh: DeviceRefresh }> {
        const confirmation = [
            idleDuration !== undefined
                ? this.#adapter.t(
                      'ICD confirm enable with interval',
                      formatDuration(idleDuration, {
                          hours: this.#adapter.t('Duration unit hours'),
                          minutes: this.#adapter.t('Duration unit minutes'),
                          seconds: this.#adapter.t('Duration unit seconds'),
                      }),
                  )
                : this.#adapter.t('ICD confirm enable'),
            this.#adapter.t('ICD form ecosystem warning'),
            this.#adapter.t('ICD form iobroker restart warning'),
        ].join('\n\n');
        if (!(await context.showConfirmation(confirmation))) {
            return { refresh: 'none' };
        }

        let conflict: IcdMultiAdminConflictError | undefined;
        const outcome = await this.#runIcdOperation(
            ioNode,
            icd,
            context,
            this.#adapter.t('Enabling Battery Saver Mode - waiting for the device to wake up...'),
            async () => {
                try {
                    await icd.register(false);
                } catch (error) {
                    if (!(error instanceof IcdMultiAdminConflictError)) {
                        throw error;
                    }
                    conflict = error;
                }
            },
        );
        if (conflict === undefined) {
            return outcome;
        }

        const names = conflict.admins.length
            ? conflict.admins.map(admin => this.#describeForeignAdmin(admin)).join(', ')
            : this.#adapter.t('unknown ecosystems');
        // Guarded like #runIcdOperation's own dialog calls: a failed close() there can leave dm-utils'
        // dialog flag set, which would make this confirmation throw synchronously otherwise.
        const confirmedMultiAdmin = await this.#guardedDialogCall(
            ioNode,
            'Failed to show ICD multi-admin confirmation',
            () => context.showConfirmation(this.#adapter.t('ICD confirm multi admin', names)),
            false,
        );
        if (!confirmedMultiAdmin) {
            return { refresh: 'none' };
        }
        return this.#runIcdOperation(
            ioNode,
            icd,
            context,
            this.#adapter.t('Enabling Battery Saver Mode - waiting for the device to wake up...'),
            () => icd.register(true),
        );
    }

    async #runIcdDisable(
        ioNode: GeneralMatterNode,
        icd: NodeIcdManager,
        context: ActionContext,
    ): Promise<{ refresh: DeviceRefresh }> {
        // The guard read below can park for a full idle interval, so confirm before paying for it.
        if (!(await context.showConfirmation(this.#adapter.t('ICD confirm disable')))) {
            return { refresh: 'none' };
        }
        let blockedBy = 0;
        const outcome = await this.#runIcdOperation(
            ioNode,
            icd,
            context,
            this.#adapter.t('Switching to Standard Mode - waiting for the device to wake up...'),
            async () => {
                blockedBy = await icd.otherFabricClientCount();
                if (blockedBy > 0) {
                    return;
                }
                await icd.unregister(false);
            },
        );
        if (blockedBy > 0) {
            await this.#guardedDialogCall(
                ioNode,
                'Failed to show ICD blocked-by-other-controllers message',
                () => context.showMessage(this.#adapter.t('ICD cannot disable other controllers', blockedBy)),
                undefined,
            );
        }
        return outcome;
    }

    async #runIcdResync(
        ioNode: GeneralMatterNode,
        icd: NodeIcdManager,
        context: ActionContext,
    ): Promise<{ refresh: DeviceRefresh }> {
        if (!(await context.showConfirmation(this.#adapter.t('ICD confirm resync')))) {
            return { refresh: 'none' };
        }
        return this.#runIcdOperation(ioNode, icd, context, this.#adapter.t('Resyncing...'), () => icd.resync());
    }

    async #handleConfigureNodeOrDevice(
        title: string,
        baseId: string,
        context: ActionContext,
        nodeOrDevice: GeneralMatterNode | GenericDeviceToIoBroker,
    ): Promise<{ refresh: DeviceRefresh }> {
        const obj = await this.adapter.getObjectAsync(baseId);

        const node = nodeOrDevice instanceof GeneralMatterNode ? nodeOrDevice : undefined;
        const device = nodeOrDevice instanceof GenericDeviceToIoBroker ? nodeOrDevice : undefined;

        let addBatteryPoweredInfo = false;
        const items: Record<string, ConfigItemAny> = {
            exposeMatterApplicationClusterData: {
                type: 'select',
                label: this.#adapter.t('Expose Matter Application Cluster Data'),
                options: [
                    { label: this.#adapter.t('Yes'), value: 'true' },
                    { label: this.#adapter.t('No'), value: 'false' },
                    { label: this.#adapter.t('Default'), value: '' },
                ],
                noTranslation: true,
                sm: 12,
            },
            exposeMatterSystemClusterData: {
                type: 'select',
                label: this.#adapter.t('Expose Matter System Cluster Data'),
                noTranslation: true,
                options: [
                    { label: this.#adapter.t('Yes'), value: 'true' },
                    { label: this.#adapter.t('No'), value: 'false' },
                    { label: this.#adapter.t('Default'), value: '' },
                ],
                sm: 12,
            },
        };
        const data: JsonFormData = {
            exposeMatterApplicationClusterData:
                typeof obj?.native.exposeMatterApplicationClusterData !== 'boolean'
                    ? ''
                    : obj?.native.exposeMatterApplicationClusterData
                      ? 'true'
                      : 'false',
            exposeMatterSystemClusterData:
                typeof obj?.native.exposeMatterSystemClusterData !== 'boolean'
                    ? ''
                    : obj?.native.exposeMatterSystemClusterData
                      ? 'true'
                      : 'false',
        };

        if (device !== undefined) {
            const deviceConfig = device.deviceConfiguration;
            if (deviceConfig.pollInterval !== undefined) {
                items.pollInterval_devider = {
                    type: 'divider',
                };
                items.pollInterval = {
                    type: 'number',
                    label: this.#adapter.getText('Attribute Polling Interval (s)'),
                    min: 30,
                    max: 2147482,
                    sm: 12,
                };
                data.pollInterval = deviceConfig.pollInterval;

                if (ClientNodePhysicalProperties(device.node).isBatteryPowered) {
                    addBatteryPoweredInfo = true;
                }
            }
        } else if (node !== undefined) {
            const nodeConfig = node.nodeConfiguration;

            // Because of a Matter SDK Bug setting the subscriptionMaxIntervalS only makes sense
            // for Matter versions >= 1.3
            const specVersion = node.node.maybeStateOf(BasicInformationClient)?.specificationVersion;
            if (typeof specVersion === 'number' && specVersion !== 0) {
                const { major, minor } = SpecificationVersion.decode(specVersion);
                const matterVersion = parseFloat((major + minor / 100).toFixed(1));
                if (matterVersion >= 1.3) {
                    items.subscriptionMaxIntervalS_devider = {
                        type: 'divider',
                    };
                    items.subscriptionMaxIntervalS = {
                        type: 'number',
                        label: this.#adapter.getText('Subscription Maximum Interval (s, 0=Default)'),
                        min: 0,
                        max: 2147482,
                        sm: 12,
                    };
                    data.subscriptionMaxIntervalS = nodeConfig.subscriptionMaxIntervalS ?? 0;
                    items.subscriptionMaxIntervalS_info = {
                        type: 'staticText',
                        newLine: true,
                        text: this.#adapter.getText(
                            'This value is just a proposal for the device. The device may decide for another maximum interval.',
                        ),
                    };
                    if (ClientNodePhysicalProperties(node.node).isBatteryPowered) {
                        addBatteryPoweredInfo = true;
                    }
                }
            }

            if (addBatteryPoweredInfo) {
                items.pollInterval_batteryInfo = {
                    type: 'staticText',
                    newLine: true,
                    text: this.#adapter.getText(
                        'This device is battery powered. Be careful to not drain the battery too fast.',
                    ),
                };
            }
        }

        const result = await context.showForm(
            {
                type: 'panel',
                items,
                style: {
                    minWidth: 300,
                },
            },
            {
                data,
                title: this.#adapter.getText(title),
            },
        );

        if (device !== undefined && result?.pollInterval !== undefined) {
            device.setDeviceConfiguration({ pollInterval: result.pollInterval });
        } else if (
            node !== undefined &&
            result?.subscriptionMaxIntervalS !== undefined &&
            result?.subscriptionMaxIntervalS !== 0
        ) {
            node.setNodeConfiguration({ subscriptionMaxIntervalS: result.subscriptionMaxIntervalS });
        }

        if (
            result?.exposeMatterApplicationClusterData !== undefined &&
            result?.exposeMatterSystemClusterData !== undefined
        ) {
            await this.adapter.extendOwnConfigObject(baseId, {
                native: {
                    exposeMatterApplicationClusterData: strToBool(result.exposeMatterApplicationClusterData),
                    exposeMatterSystemClusterData: strToBool(result.exposeMatterSystemClusterData),
                    ...(device !== undefined ? device.deviceConfiguration : {}),
                    ...(node !== undefined ? node.nodeConfiguration : {}),
                },
            });
        }
        return { refresh: 'none' };
    }

    async #handleConfigureNode(node: GeneralMatterNode, context: ActionContext): Promise<{ refresh: DeviceRefresh }> {
        this.adapter.log.info(`Configure node ${node.logLabel}`);

        return await this.#handleConfigureNodeOrDevice('Configure node', node.nodeBaseId, context, node);
    }

    async #handleConfigureDevice(
        device: GenericDeviceToIoBroker,
        context: ActionContext,
    ): Promise<{ refresh: DeviceRefresh }> {
        this.adapter.log.info(`Configure device ${device.name}`);

        return await this.#handleConfigureNodeOrDevice('Configure device', device.baseId, context, device);
    }

    /**
     * The live view runs in the admin page: the browser is the WebRTC peer of the camera. The action only asks the
     * page to open its camera dialog.
     */
    async #handleCameraView(
        device: GenericDeviceToIoBroker,
        nodeId: string,
        camera: { liveView: boolean; snapshot: boolean },
        context: ActionContext,
    ): Promise<{ refresh: DeviceRefresh }> {
        if (!this.#adapter.shouldSendToGui) {
            await context.showMessage(this.#adapter.t('Open the Matter adapter settings to see the camera.'));
            return { refresh: 'none' };
        }
        await this.#adapter.sendToGui({
            command: 'cameraView',
            camera: {
                nodeId,
                endpointId: device.number,
                name: device.name,
                liveView: camera.liveView,
                snapshot: camera.snapshot,
            },
        });
        return { refresh: 'none' };
    }

    async #handleIdentifyDevice(
        device: GenericDeviceToIoBroker,
        context: ActionContext,
    ): Promise<{ refresh: DeviceRefresh }> {
        await device.identify();

        await context.showMessage(this.#adapter.t(`The device should now identify itself for 10 seconds.`));

        return { refresh: 'none' };
    }

    /*async handleControlDevice(
        _deviceId: string,
        _actionId: string,
        state: ControlState,
        _context: ActionContext,
    ): Promise<ErrorResponse | ioBroker.State> {
        if (this.#demoState) {
            this.#demoState.val = state as boolean;
            this.#demoState.ts = Date.now();
            await this.adapter.setForeignStateAsync('javascript.0.RGB.on', this.#demoState);

            return this.#demoState;
        }
        return { error: { code: 404, message: 'State not found' } };
    }

    async handleGetControlState(
        _deviceId: string,
        _actionId: string,
        _context: ActionContext,
    ): Promise<ErrorResponse | ioBroker.State> {
        if (this.#demoState) {
            return this.#demoState;
        }
        return { error: { code: 404, message: 'State not found' } };
    }*/

    async #handleRenameDevice(
        device: GenericDeviceToIoBroker,
        context: ActionContext,
    ): Promise<{ refresh: DeviceRefresh }> {
        const result = await context.showForm(
            {
                type: 'panel',
                items: {
                    name: {
                        type: 'text',
                        label: this.#adapter.getText('Name'),
                        allowEmpty: false,
                        sm: 12,
                    },
                },
                style: {
                    minWidth: 200,
                },
            },
            {
                data: {
                    name: device.name,
                },
                title: this.#adapter.getText('Rename device'),
            },
        );

        if (result?.name !== undefined && result.name !== device.name) {
            this.adapter.log.info(`Rename device ${device.name} to "${result.name}"`);
            await device.rename(result.name);
            return { refresh: 'devices' };
        }
        return { refresh: 'none' };
    }

    getDeviceDetails(id: string): DeviceDetails<string> | null | { error: string } {
        this.adapter.log.debug(`Get details ${id}`);

        const idParts = id.split('-');
        const nodeId = idParts[0];
        const endpointId = idParts[1] !== undefined ? parseInt(idParts[1], 10) : undefined;

        const node = this.#adapter.controllerNode?.nodes.get(nodeId);

        if (!node) {
            return { error: this.#adapter.t('Node not found') };
        }

        if (endpointId === undefined) {
            // Get Node details
            const schema = convertDataToJsonConfig(node.getNodeDetails(), this.#adapter.getText);
            return { id, schema, data: {} };
        }

        // Get Endpoint details
        const device = node.devices.get(endpointId);
        if (!device) {
            return { error: this.#adapter.t('Device not found') };
        }

        const schema = convertDataToJsonConfig(device.getDeviceDetails(node.isConnected), this.#adapter.getText);

        return { id, schema, data: {} };
    }

    async checkNodeUpdates(context: ActionContext): Promise<{ refresh: boolean }> {
        const updates = (await this.#adapter?.controllerNode?.queryUpdates()) ?? [];

        const message =
            this.#adapter?.t('%s updates available', updates.length) ?? `${updates.length} updates available`;
        await context.showMessage(message);

        return { refresh: !!updates.length };
    }

    async close(): Promise<void> {
        // do nothing
    }
}

export default MatterAdapterDeviceManagement;
