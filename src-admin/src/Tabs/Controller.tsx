import React, { Component } from 'react';

import { Add, Bluetooth, BluetoothDisabled, Close, Hub, Save, Search, Warning } from '@mui/icons-material';

import {
    Backdrop,
    Button,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    IconButton,
    Switch,
    TextField,
    Tooltip,
    Typography,
} from '@mui/material';

import {
    type AdminConnection,
    type IobTheme,
    type ThemeName,
    type ThemeType,
    I18n,
    DialogMessage,
    InfoBox,
    IconExpert,
} from '@iobroker/gui-components';
import DeviceManager from '@iobroker/dm-gui-components';

import type { CommissionableDevice, GUIMessage, IcdMode, MatterConfig } from '../types';
import { clone } from '../Utils';
import QrCodeDialog from '../components/QrCodeDialog';
import DiscoveredDevicesDialog from '../components/DiscoveredDevicesDialog';
import BleSourceEditor from '../components/BleSourceEditor';
import CredentialsEditor from '../components/CredentialsEditor';
import {
    NetworkGraphDialog,
    type NetworkGraphData,
    type BorderRouterEntry,
    type ThreadDiagnosticsBatch,
} from '../components/network';
import { MAX_TIMEOUT_MS, monotonicNow, ThreadDiagnosticsExpiry } from '../components/network/ThreadDiagnosticsExpiry';

/**
 * Validates that an object conforms to the NetworkGraphData structure
 */
function isNetworkGraphData(data: unknown): data is NetworkGraphData {
    if (!data || typeof data !== 'object') {
        return false;
    }
    const obj = data as Record<string, unknown>;
    return Array.isArray(obj.nodes) && typeof obj.timestamp === 'number';
}

function isThreadDiagnosticsBatch(value: unknown): value is ThreadDiagnosticsBatch {
    return (
        !!value &&
        typeof value === 'object' &&
        'extPanIdHex' in value &&
        typeof value.extPanIdHex === 'string' &&
        value.extPanIdHex !== '' &&
        'nodes' in value &&
        Array.isArray(value.nodes)
    );
}

function isIcdMode(value: unknown): value is IcdMode {
    return value === '' || value === 'sit' || value === 'lit' || value === 'litOffline' || value === 'pending';
}

const styles: Record<string, React.CSSProperties> = {
    panel: {
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
    },
    qrScanner: {
        width: 400,
        height: 250,
    },
    deviceName: {
        fontWeight: 'bold',
    },
    nodeId: {
        opacity: 0.5,
        fontStyle: 'italic',
        fontSize: 'smaller',
    },
    device: {
        position: 'relative',
        display: 'flex',
        gap: 4,
        alignItems: 'end',
        height: 32,
    },
    cluster: {
        display: 'flex',
        position: 'relative',
        paddingLeft: 50,
        gap: 4,
        alignItems: 'end',
        height: 32,
    },
    state: {
        display: 'flex',
        paddingLeft: 100,
        fontSize: 'smaller',
        gap: 4,
        alignItems: 'end',
        height: 32,
    },
    number: {
        position: 'absolute',
        top: 3,
        right: 3,
        opacity: 0.5,
        fontSize: 10,
    },
    header: {
        fontSize: 20,
        fontWeight: 'bold',
        marginTop: 1,
    },
    inputField: {
        maxWidth: 600,
        marginBottom: 1,
    },
};

interface ComponentProps {
    /** The current saved config */
    savedConfig: MatterConfig;
    instance: number;
    matter: MatterConfig;
    updateConfig: (config: MatterConfig) => void;
    alive: boolean;
    registerMessageHandler: (handler: null | ((message: GUIMessage | null) => void)) => void;
    adapterName: string;
    socket: AdminConnection;
    isFloatComma: boolean;
    dateFormat: string;
    themeName: ThemeName;
    themeType: ThemeType;
    theme: IobTheme;
    expertMode: boolean;
    setExpertMode: (expertMode: boolean) => void;
}

interface ComponentState {
    /** If the BLE dialog should be shown */
    bleDialogOpen: boolean;
    /** False while the BLE dialog holds an invalid entry, which is not in the config. */
    bleSourceValid: boolean;
    /** If we are currently waiting for backend processing */
    backendProcessingActive: boolean;
    showDiscoveryDialog: boolean;
    nodes: Record<string, ioBroker.Object>;
    states: Record<string, ioBroker.State>;
    /** If qr code dialog should be shown (optional a device can be provided) */
    showQrCodeDialog: boolean;
    /* increase this number to reload the devices */
    triggerControllerLoad: number;
    discoveryRunning: boolean;
    errorText: string;
    /** Which network graph dialog is shown (null = none) */
    networkGraphDialogType: 'thread' | 'wifi' | null;
    /** Network graph data */
    networkGraphData: NetworkGraphData | null;
    /** Network graph loading error */
    networkGraphError: string | null;
    /** mDNS-discovered Thread Border Routers */
    networkBorderRouters: BorderRouterEntry[];
    /** Thread BR netdiag batches, keyed by uppercase extPanId hex */
    networkThreadDiagnostics: Map<string, ThreadDiagnosticsBatch>;
}

class Controller extends Component<ComponentProps, ComponentState> {
    /** Reference object to call methods on DM */
    private readonly refDeviceManager: React.RefObject<DeviceManager | null> = React.createRef();

    private onDiscoveryMessageHandler: ((device: CommissionableDevice) => void) | null = null;

    private readonly diagnosticsExpiry = new ThreadDiagnosticsExpiry();

    private diagnosticsExpiryTimer: ReturnType<typeof setTimeout> | undefined;

    private unmounted = false;

    constructor(props: ComponentProps) {
        super(props);

        this.state = {
            nodes: {},
            states: {},
            showQrCodeDialog: false,
            showDiscoveryDialog: false,
            backendProcessingActive: false,
            bleDialogOpen: false,
            bleSourceValid: true,
            triggerControllerLoad: 0,
            discoveryRunning: false,
            errorText: '',
            networkGraphDialogType: null,
            networkGraphData: null,
            networkGraphError: null,
            networkBorderRouters: [],
            networkThreadDiagnostics: new Map(),
        };
    }

    async readStructure(): Promise<void> {
        let nodes: Record<string, ioBroker.Object>;
        try {
            nodes = await this.props.socket.getObjectViewSystem(
                'channel',
                `matter.${this.props.instance}.controller.`,
                `matter.${this.props.instance}.controller.\u9999`,
            );
        } catch {
            nodes = {};
        }
        // ignore 'matter.0.controller.info' channel
        delete nodes[`matter.${this.props.instance}.controller.info`];

        try {
            const _states = await this.props.socket.getObjectViewSystem(
                'state',
                `matter.${this.props.instance}.controller.`,
                `matter.${this.props.instance}.controller.\u9999`,
            );
            Object.keys(_states).forEach(id => (nodes[id] = _states[id]));
        } catch {
            // ignore
        }
        try {
            const devices = await this.props.socket.getObjectViewSystem(
                'device',
                `matter.${this.props.instance}.controller.`,
                `matter.${this.props.instance}.controller.\u9999`,
            );
            Object.keys(devices).forEach(id => (nodes[id] = devices[id]));
        } catch {
            // ignore
        }
        try {
            const bridges = await this.props.socket.getObjectViewSystem(
                'folder',
                `matter.${this.props.instance}.controller.`,
                `matter.${this.props.instance}.controller.\u9999`,
            );
            Object.keys(bridges).forEach(id => (nodes[id] = bridges[id]));
        } catch {
            // ignore
        }

        const states: Record<string, ioBroker.State> = await this.props.socket.getStates(
            `matter.${this.props.instance}.controller.*`,
        );

        this.setState({
            nodes,
            states,
            discoveryRunning: !!states[`matter.${this.props.instance}.controller.info.discovering`]?.val,
        });
    }

    async componentDidMount(): Promise<void> {
        this.props.registerMessageHandler(this.onMessage);
        return this.readStructure()
            .catch(e => window.alert(I18n.t('Cannot read structure: %s', String(e))))
            .then(() =>
                this.props.socket
                    .subscribeObject(`matter.${this.props.instance}.controller.*`, this.onObjectChange)
                    .catch(e => window.alert(I18n.t('Cannot subscribe to objects: %s', String(e)))),
            )
            .then(() =>
                this.props.socket
                    .subscribeState(`matter.${this.props.instance}.controller.*`, this.onStateChange)
                    .catch(e => window.alert(I18n.t('Cannot subscribe to states: %s', String(e)))),
            );
    }

    onObjectChange = (id: string, obj: ioBroker.Object | null | undefined): void => {
        if (!this.state.nodes) {
            return;
        }
        const nodes = clone(this.state.nodes);
        if (obj) {
            nodes[id] = obj;
        } else {
            delete nodes[id];
        }
        this.setState({ nodes });
    };

    onStateChange = (id: string, state: ioBroker.State | null | undefined): void => {
        if (id === `matter.${this.props.instance}.controller.info.discovering`) {
            if (!!state?.val !== this.state.discoveryRunning) {
                this.setState({ discoveryRunning: !!state?.val });
            }
            return;
        }

        if (!this.state.states) {
            return;
        }
        const states = clone(this.state.states);
        if (state) {
            states[id] = state;
        } else {
            delete states[id];
        }
        this.setState({ states });
    };

    async componentWillUnmount(): Promise<void> {
        this.unmounted = true;
        this.clearDiagnosticsExpiryTimer();
        this.props.registerMessageHandler(null);
        await this.props.socket.unsubscribeObject(`matter.${this.props.instance}.controller.*`, this.onObjectChange);
        this.props.socket.unsubscribeState(`matter.${this.props.instance}.controller.*`, this.onStateChange);
    }

    onMessage = (message: GUIMessage | null): void => {
        if (message?.command === 'reconnect' || message?.command === 'updateController') {
            // refresh the list of devices
            setTimeout(() => {
                this.setState({
                    triggerControllerLoad:
                        this.state.triggerControllerLoad > 5000 ? 1 : this.state.triggerControllerLoad + 1,
                });
            }, 50);
        } else if (message?.command === 'discoveredDevice') {
            if (message.device && this.onDiscoveryMessageHandler) {
                this.onDiscoveryMessageHandler(message.device);
            } else {
                console.log(`Invalid message with no device: ${JSON.stringify(message)}`);
            }
        } else if (message?.command === 'networkGraphUpdate') {
            // Update network graph data if dialog is open
            if (
                message.networkGraphData &&
                this.state.networkGraphDialogType !== null &&
                isNetworkGraphData(message.networkGraphData)
            ) {
                this.setState({ networkGraphData: message.networkGraphData });
            }
        } else if (message?.command === 'threadDiagnosticsUpdate') {
            const batch = message.threadDiagnostics;
            if (isThreadDiagnosticsBatch(batch)) {
                this.upsertThreadDiagnostics([batch]);
            }
        } else {
            console.log(`Unknown update: ${JSON.stringify(message)}`);
        }
    };

    /**
     * Render the loading spinner if backend processing is active
     */
    renderLoadingSpinner(): React.JSX.Element | null {
        if (!this.state.backendProcessingActive) {
            return null;
        }

        return (
            <Backdrop
                sx={{ zIndex: theme => theme.zIndex.drawer + 1 }}
                open
            >
                <CircularProgress />
            </Backdrop>
        );
    }

    /**
     * Render the BLE dialog
     */
    renderBleDialog(): React.JSX.Element | null {
        if (!this.state.bleDialogOpen) {
            return null;
        }

        return (
            <Dialog
                open={!0}
                maxWidth="md"
                fullWidth
            >
                <DialogTitle>{I18n.t('BLE Commissioning information')}</DialogTitle>
                <DialogContent>
                    <InfoBox
                        type="info"
                        iconPosition="top"
                        closeable
                        storeId="matter.ble"
                    >
                        {I18n.t('Matter Controller BLE Dialog Infotext')}
                    </InfoBox>

                    <Typography sx={styles.header}>{I18n.t('Bluetooth configuration')}</Typography>
                    <BleSourceEditor
                        config={this.props.matter.controller}
                        socket={this.props.socket}
                        style={styles.inputField}
                        onChange={controller => {
                            const matter = clone(this.props.matter);
                            matter.controller = controller;
                            this.props.updateConfig(matter);
                        }}
                        onValidityChange={bleSourceValid => this.setState({ bleSourceValid })}
                    />

                    <Typography sx={styles.header}>{I18n.t('Default WiFi credentials')}</Typography>
                    <TextField
                        fullWidth
                        variant="standard"
                        sx={styles.inputField}
                        label={I18n.t('WiFi SSID')}
                        error={!this.props.matter.controller.wifiSSID && !this.isRequiredBleInformationProvided()}
                        helperText={
                            !this.props.matter.controller.wifiSSID && !this.isRequiredBleInformationProvided()
                                ? I18n.t('Provide your Thread or WiFi information or both!')
                                : ''
                        }
                        value={this.props.matter.controller.wifiSSID || ''}
                        onChange={e => {
                            const matter = clone(this.props.matter);
                            matter.controller.wifiSSID = e.target.value;
                            this.props.updateConfig(matter);
                        }}
                    />

                    <TextField
                        fullWidth
                        variant="standard"
                        sx={styles.inputField}
                        label={I18n.t('WiFi password')}
                        error={!this.props.matter.controller.wifiPassword && !this.isRequiredBleInformationProvided()}
                        helperText={
                            !this.props.matter.controller.wifiPassword && !this.isRequiredBleInformationProvided()
                                ? I18n.t('Provide your Thread or WiFi information or both!')
                                : ''
                        }
                        value={this.props.matter.controller.wifiPassword || ''}
                        onChange={e => {
                            const matter = clone(this.props.matter);
                            matter.controller.wifiPassword = e.target.value;
                            this.props.updateConfig(matter);
                        }}
                    />

                    <Typography sx={styles.header}>{I18n.t('Default Thread credentials')}</Typography>
                    <TextField
                        fullWidth
                        sx={styles.inputField}
                        variant="standard"
                        label={I18n.t('Thread network name')}
                        error={
                            !this.props.matter.controller.threadNetworkName && !this.isRequiredBleInformationProvided()
                        }
                        helperText={
                            !this.props.matter.controller.threadNetworkName && !this.isRequiredBleInformationProvided()
                                ? I18n.t('Provide your Thread or WiFi information or both!')
                                : ''
                        }
                        value={this.props.matter.controller.threadNetworkName || ''}
                        onChange={e => {
                            const matter = clone(this.props.matter);
                            matter.controller.threadNetworkName = e.target.value;
                            this.props.updateConfig(matter);
                        }}
                    />

                    <TextField
                        fullWidth
                        sx={styles.inputField}
                        variant="standard"
                        label={I18n.t('Thread operational dataset')}
                        error={
                            !this.props.matter.controller.threadOperationalDataSet &&
                            !this.isRequiredBleInformationProvided()
                        }
                        helperText={
                            !this.props.matter.controller.threadOperationalDataSet &&
                            !this.isRequiredBleInformationProvided()
                                ? I18n.t('Provide your Thread or WiFi information or both!')
                                : ''
                        }
                        value={this.props.matter.controller.threadOperationalDataSet || ''}
                        onChange={e => {
                            const matter = clone(this.props.matter);
                            matter.controller.threadOperationalDataSet = e.target.value;
                            this.props.updateConfig(matter);
                        }}
                    />

                    <CredentialsEditor
                        config={this.props.matter.controller}
                        onChange={controller => {
                            const matter = clone(this.props.matter);
                            matter.controller = controller;
                            this.props.updateConfig(matter);
                        }}
                    />

                    <DialogActions>
                        <Button
                            variant="contained"
                            color="primary"
                            disabled={
                                !this.state.bleSourceValid ||
                                JSON.stringify(this.props.savedConfig.controller) ===
                                    JSON.stringify(this.props.matter.controller)
                            }
                            onClick={async () => {
                                this.setState({ backendProcessingActive: true, bleDialogOpen: false });
                                const res = await this.props.socket.sendTo(
                                    `matter.${this.props.instance}`,
                                    'updateControllerSettings',
                                    JSON.stringify(this.props.matter.controller),
                                );
                                console.log(res);
                                this.setState({ backendProcessingActive: false });
                            }}
                            startIcon={<Save />}
                        >
                            {I18n.t('Save')}
                        </Button>
                    </DialogActions>

                    <Typography sx={styles.header}>{I18n.t('Bluetooth configuration')}</Typography>
                    <InfoBox type={!this.isRequiredBleInformationProvided() ? 'error' : 'info'}>
                        {I18n.t(
                            this.isRequiredBleInformationProvided()
                                ? 'Activate BLE to pair devices nearby. You can also use the "ioBroker Visu" App to pair other devices.'
                                : 'You need to configure WLAN or Thread credentials above to activate BLE',
                        )}
                    </InfoBox>
                    <DialogActions>
                        <Button
                            variant="contained"
                            color="primary"
                            disabled={
                                !this.state.bleSourceValid ||
                                !this.isRequiredBleInformationProvided() ||
                                (this.props.matter.controller.ble &&
                                    JSON.stringify(this.props.savedConfig) === JSON.stringify(this.props.matter))
                            }
                            onClick={async () => {
                                await this.setBleEnabled(true);
                            }}
                            startIcon={<Bluetooth />}
                        >
                            {I18n.t('Enable')}
                        </Button>
                        <Button
                            variant="contained"
                            color="primary"
                            onClick={async () => {
                                await this.setBleEnabled(false);
                            }}
                            startIcon={<BluetoothDisabled />}
                            disabled={!this.props.matter.controller.ble}
                        >
                            {I18n.t('Disable')}
                        </Button>
                    </DialogActions>
                </DialogContent>
                <DialogActions>
                    <Button
                        variant="contained"
                        color="primary"
                        onClick={() => this.setState({ bleDialogOpen: false })}
                        startIcon={<Close />}
                    >
                        {I18n.t('Close')}
                    </Button>
                </DialogActions>
            </Dialog>
        );
    }

    /**
     * Tell backend to enable/disable BLE
     *
     * @param enabled if enabled or disabled
     */
    async setBleEnabled(enabled: boolean): Promise<void> {
        const matter = clone(this.props.matter);
        matter.controller.ble = enabled;
        this.setState({ backendProcessingActive: true, bleDialogOpen: false });
        const res = await this.props.socket.sendTo(
            `matter.${this.props.instance}`,
            'updateControllerSettings',
            JSON.stringify(matter.controller),
        );
        console.log(res);
        this.setState({ backendProcessingActive: false });
    }

    /**
     * Load network graph data from backend
     */
    loadNetworkGraphData = async (): Promise<void> => {
        // Batches can run out while the dialog is closed and no timer watches them
        this.pruneExpiredThreadDiagnostics();
        try {
            this.setState({ networkGraphError: null });
            const result = await this.props.socket.sendTo(
                `matter.${this.props.instance}`,
                'controllerNetworkGraphData',
                {},
            );
            if (result?.result && isNetworkGraphData(result.result)) {
                this.setState({ networkGraphData: result.result });
            } else if (result?.error) {
                this.setState({ networkGraphError: result.error });
            } else if (result?.result) {
                console.error('Invalid network graph data received:', result.result);
                this.setState({ networkGraphError: I18n.t('Invalid network graph data format') });
            }
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('Failed to load network graph data:', error);
            this.setState({ networkGraphError: errorMessage });
        }

        // Thread Border Routers are discovered independently via mDNS; failure here must not
        // block the graph (it stays usable without BR enrichment).
        try {
            const brResult = await this.props.socket.sendTo(
                `matter.${this.props.instance}`,
                'controllerThreadBorderRouters',
                {},
            );
            if (brResult?.result && Array.isArray(brResult.result)) {
                this.setState({ networkBorderRouters: brResult.result as BorderRouterEntry[] });
            }
        } catch (error) {
            console.error('Failed to load Thread border routers:', error);
        }

        await this.loadThreadDiagnostics();
    };

    /**
     * Seed the whole diagnostics map (no extPanId filter). Thread BR netdiag is a best-effort
     * feature; a failure (older backend, transient error) must never block the graph.
     */
    loadThreadDiagnostics = async (): Promise<void> => {
        // Drop and reschedule before asking: spent evidence must not keep vouching, and the other
        // batches must keep expiring, while a stalled command never settles.
        this.pruneExpiredThreadDiagnostics();
        this.scheduleDiagnosticsExpiry();
        try {
            const diagResult = await this.props.socket.sendTo(
                `matter.${this.props.instance}`,
                'controllerThreadDiagnostics',
                {},
            );
            if (Array.isArray(diagResult?.result)) {
                // Merged onto the held map, not replacing it: a live threadDiagnosticsUpdate push may land during the await.
                this.upsertThreadDiagnostics(diagResult.result.filter(isThreadDiagnosticsBatch));
            }
        } catch (error) {
            console.error('Failed to load Thread diagnostics:', error);
        }
        this.scheduleDiagnosticsExpiry();
    };

    /**
     * Store batches keyed by uppercase extPanId hex and record their lifetimes. The map is replaced,
     * not mutated, so the new reference reaches the dialog/graph as a prop identity change.
     */
    upsertThreadDiagnostics(batches: ThreadDiagnosticsBatch[]): void {
        if (batches.length === 0) {
            return;
        }
        const now = monotonicNow();
        for (const batch of batches) {
            this.diagnosticsExpiry.track(batch, now);
        }
        this.setState(prev => {
            const next = new Map(prev.networkThreadDiagnostics);
            for (const batch of batches) {
                next.set(batch.extPanIdHex.toUpperCase(), batch);
            }
            return { networkThreadDiagnostics: next };
        });
        this.scheduleDiagnosticsExpiry();
    }

    /** Drop every held batch whose stated lifetime has run out. */
    pruneExpiredThreadDiagnostics(): void {
        const expired = this.diagnosticsExpiry.takeExpired();
        if (expired.length === 0) {
            return;
        }
        this.setState(prev => {
            const next = new Map(prev.networkThreadDiagnostics);
            for (const key of expired) {
                next.delete(key);
            }
            return { networkThreadDiagnostics: next };
        });
    }

    clearDiagnosticsExpiryTimer(): void {
        if (this.diagnosticsExpiryTimer !== undefined) {
            clearTimeout(this.diagnosticsExpiryTimer);
            this.diagnosticsExpiryTimer = undefined;
        }
    }

    /**
     * Drop and refetch when the next held batch runs out of lifetime.
     *
     * A batch that stops being current produces no event, so nothing else would notice. The drop
     * stops spent evidence vouching for anything; the refetch starts a new collection, whose batches
     * arrive as `threadDiagnosticsUpdate` pushes for a network that still reports. Dropping alone
     * would empty a graph left open past the TTL with nothing to refill it.
     *
     * Runs only while the Thread graph is open: pushes keep arriving while the dialog is closed or
     * shows WiFi, and nothing there needs a current batch.
     */
    scheduleDiagnosticsExpiry(): void {
        this.clearDiagnosticsExpiryTimer();
        if (this.unmounted || this.state.networkGraphDialogType !== 'thread') {
            return;
        }
        const nextAt = this.diagnosticsExpiry.nextExpiryAt;
        if (nextAt === undefined) {
            return;
        }
        const delay = Math.min(Math.max(0, nextAt - monotonicNow()), MAX_TIMEOUT_MS);
        this.diagnosticsExpiryTimer = setTimeout(() => {
            this.diagnosticsExpiryTimer = undefined;
            if (this.state.networkGraphDialogType !== 'thread') {
                return;
            }
            void this.loadThreadDiagnostics();
        }, delay);
    }

    /**
     * Looks up a paired node's ICD operating mode from the live-synced controller states, for the
     * network graph's "refresh connections" dialog to tell Long Idle Time peers apart.
     */
    getIcdMode = (nodeId: string): IcdMode | undefined => {
        const val = this.state.states[`matter.${this.props.instance}.controller.${nodeId}.info.icdMode`]?.val;
        return isIcdMode(val) ? val : undefined;
    };

    /**
     * Force-refresh Thread diagnostics for a single network and upsert the result.
     */
    refreshThreadDiagnostics = async (extPanId: string): Promise<void> => {
        try {
            const result = await this.props.socket.sendTo(
                `matter.${this.props.instance}`,
                'controllerThreadDiagnostics',
                { extPanId, force: true },
            );
            const batch: unknown = result?.result;
            if (isThreadDiagnosticsBatch(batch)) {
                this.upsertThreadDiagnostics([batch]);
            }
        } catch (error) {
            console.error('Failed to refresh Thread diagnostics:', error);
        }
    };

    /**
     * Update network connections for specified nodes
     */
    updateNetworkConnections = async (nodeIds: string[]): Promise<void> => {
        try {
            await this.props.socket.sendTo(`matter.${this.props.instance}`, 'controllerRefreshNodeNetworkData', {
                nodeIds,
            });
        } catch (error) {
            console.error('Failed to refresh node network data:', error);
            throw error;
        }
    };

    /**
     * Render the network graph dialog
     */
    renderNetworkGraphDialog(): React.JSX.Element | null {
        if (this.state.networkGraphDialogType === null) {
            return null;
        }

        return (
            <NetworkGraphDialog
                open={this.state.networkGraphDialogType !== null}
                data={this.state.networkGraphData}
                error={this.state.networkGraphError}
                onClose={() => {
                    this.clearDiagnosticsExpiryTimer();
                    this.setState({ networkGraphDialogType: null, networkGraphError: null });
                }}
                onRefresh={this.loadNetworkGraphData}
                onUpdateConnections={this.updateNetworkConnections}
                darkMode={this.props.themeType === 'dark'}
                networkType={this.state.networkGraphDialogType}
                borderRouters={this.state.networkBorderRouters}
                threadDiagnostics={this.state.networkThreadDiagnostics}
                onRefreshDiagnostics={this.refreshThreadDiagnostics}
                getIcdMode={this.getIcdMode}
            />
        );
    }

    renderQrCodeDialog(): React.JSX.Element | null {
        if (!this.state.showQrCodeDialog) {
            return null;
        }

        return (
            <QrCodeDialog
                ble={this.props.matter.controller.ble}
                controllerConfig={this.props.matter.controller}
                onClose={async (manualCode?, qrCode?, credentialIds?): Promise<void> => {
                    if (manualCode || qrCode) {
                        this.setState({ showQrCodeDialog: false, backendProcessingActive: true });

                        const result = await this.props.socket.sendTo(
                            `matter.${this.props.instance}`,
                            'controllerCommissionDevice',
                            {
                                qrCode,
                                manualCode,
                                ...credentialIds,
                            },
                        );

                        this.setState({ backendProcessingActive: false });

                        if (result.error || !result.result) {
                            this.setState({
                                errorText: `${I18n.t('Cannot pair device')}: ${I18n.t(result.error) || I18n.t('Unknown error')}`,
                            });
                        } else {
                            window.alert(I18n.t('Connected'));
                            void this.refDeviceManager.current?.loadAllData();
                        }
                    } else {
                        this.setState({ showQrCodeDialog: false });
                    }
                }}
                themeType={this.props.themeType}
            />
        );
    }

    renderShowDiscoveredDevices(): React.JSX.Element | null {
        if (!this.state.showDiscoveryDialog) {
            return null;
        }
        return (
            <DiscoveredDevicesDialog
                socket={this.props.socket}
                registerDiscoveryMessageHandler={(handler: null | ((device: CommissionableDevice) => void)): void => {
                    this.onDiscoveryMessageHandler = handler;
                }}
                triggerDeviceManagerLoad={() => this.refDeviceManager.current?.loadAllData()}
                onClose={(): void => this.setState({ showDiscoveryDialog: false })}
                ble={!!this.props.matter.controller.ble}
                controllerConfig={this.props.matter.controller}
                instance={this.props.instance}
                themeType={this.props.themeType}
            />
        );
    }

    /**
     * If BLE can be activated
     */
    isRequiredBleInformationProvided(): boolean {
        const controllerConfig = this.props.matter.controller;

        const defaultSet = !!(
            (controllerConfig.wifiSSID && controllerConfig.wifiPassword) ||
            (controllerConfig.threadNetworkName && controllerConfig.threadOperationalDataSet)
        );
        // A configured additional WiFi/Thread set is enough to commission over BLE even if the default is empty.
        const additionalSet = !!(
            controllerConfig.additionalWifiCredentials?.some(e => e.ssid && e.password) ||
            controllerConfig.additionalThreadCredentials?.some(e => e.operationalDataset)
        );
        return defaultSet || additionalSet;
    }

    renderDeviceManager(): React.JSX.Element | null {
        if (!this.state.nodes) {
            return null;
        }

        if (!this.props.alive) {
            return <div style={{ fontSize: 'larger', color: '#8c5c5c' }}>{I18n.t('Instance is not alive')}</div>;
        }

        return (
            <div style={{ width: '100%' }}>
                <DeviceManager
                    ref={this.refDeviceManager}
                    title={I18n.t('Commissioned Devices')}
                    socket={this.props.socket}
                    selectedInstance={`${this.props.adapterName}.${this.props.instance}`}
                    style={{ justifyContent: 'start' }}
                    themeName={this.props.themeName}
                    themeType={this.props.themeType}
                    theme={this.props.theme}
                    isFloatComma={this.props.isFloatComma}
                    dateFormat={this.props.dateFormat}
                    triggerLoad={this.state.triggerControllerLoad}
                />
            </div>
        );
    }

    renderShowErrorDialog(): React.JSX.Element | null {
        if (!this.state.errorText) {
            return null;
        }
        let errorText = this.state.errorText;
        if (this.state.errorText.includes('Unknown command')) {
            errorText = errorText.replace('Unknown command', I18n.t('Unknown command'));
        } else if (this.state.errorText.includes('Error while executing command')) {
            errorText = errorText.replace('Error while executing command', I18n.t('Error while executing command'));
        }

        return (
            <DialogMessage
                icon={<Warning style={{ color: this.props.themeType === 'dark' ? '#ff3434' : '#b60000' }} />}
                text={errorText}
                title={I18n.t('Error')}
                onClose={() => this.setState({ errorText: '' })}
            />
        );
    }

    render(): React.JSX.Element {
        if (!this.props.alive && this.state.showDiscoveryDialog) {
            setTimeout(() => this.setState({ showDiscoveryDialog: false }), 100);
        }

        return (
            <div style={styles.panel}>
                {this.props.expertMode ? null : (
                    <InfoBox
                        type="info"
                        closeable
                        storeId="matter.controller.info"
                        iconPosition="top"
                    >
                        {I18n.t('Matter Controller Infotext')}
                    </InfoBox>
                )}
                {this.renderLoadingSpinner()}
                {this.renderShowDiscoveredDevices()}
                {this.renderQrCodeDialog()}
                {this.renderBleDialog()}
                {this.renderShowErrorDialog()}
                {this.renderNetworkGraphDialog()}
                <div>
                    <Tooltip
                        title={I18n.t('Toggle expert mode')}
                        slotProps={{ popper: { sx: { pointerEvents: 'none' } } }}
                    >
                        <IconButton
                            style={{ marginRight: 16 }}
                            onClick={() => this.props.setExpertMode(!this.props.expertMode)}
                            color={this.props.expertMode ? 'primary' : 'default'}
                        >
                            <IconExpert />
                        </IconButton>
                    </Tooltip>
                    {I18n.t('Off')}
                    <Switch
                        disabled={this.state.discoveryRunning}
                        checked={this.props.matter.controller.enabled}
                        onChange={async e => {
                            const matter = clone(this.props.matter);
                            matter.controller.enabled = e.target.checked;
                            // this.props.updateConfig(matter);
                            this.setState({ backendProcessingActive: true });
                            const res = await this.props.socket.sendTo(
                                `matter.${this.props.instance}`,
                                'updateControllerSettings',
                                JSON.stringify(matter.controller),
                            );
                            console.log(res);
                            this.setState({ backendProcessingActive: false });
                        }}
                    />
                    {I18n.t('On')}
                </div>
                <div style={{ display: 'flex', width: '100%', flexFlow: 'wrap', gap: 8 }}>
                    {this.props.matter.controller.enabled && this.props.alive ? (
                        <Button
                            variant="contained"
                            disabled={this.state.discoveryRunning}
                            startIcon={this.state.discoveryRunning ? <CircularProgress size={20} /> : <Search />}
                            onClick={() => this.setState({ showDiscoveryDialog: true })}
                        >
                            {I18n.t('Discovery devices')}
                        </Button>
                    ) : null}
                    {this.props.matter.controller.enabled && this.props.alive ? (
                        <Button
                            variant="contained"
                            color="primary"
                            onClick={() => this.setState({ showQrCodeDialog: true })}
                            startIcon={<Add />}
                        >
                            {I18n.t('Add device by pairing code or QR Code')}
                        </Button>
                    ) : null}
                    {this.props.matter.controller.enabled && this.props.alive ? (
                        <Button
                            variant="contained"
                            color="primary"
                            onClick={() => this.setState({ bleDialogOpen: true })}
                            startIcon={this.props.matter.controller.ble ? <Bluetooth /> : <BluetoothDisabled />}
                        >
                            {I18n.t('BLE Commissioning information')}
                        </Button>
                    ) : null}
                    {this.props.matter.controller.enabled && this.props.alive ? (
                        <Button
                            variant="contained"
                            color="primary"
                            onClick={() => {
                                this.setState({ networkGraphDialogType: 'thread' });
                                void this.loadNetworkGraphData();
                            }}
                            startIcon={<Hub />}
                        >
                            {I18n.t('Thread Topology')}
                        </Button>
                    ) : null}
                    {this.props.matter.controller.enabled && this.props.alive ? (
                        <Button
                            variant="contained"
                            color="primary"
                            onClick={() => {
                                this.setState({ networkGraphDialogType: 'wifi' });
                                void this.loadNetworkGraphData();
                            }}
                            startIcon={<Hub />}
                        >
                            {I18n.t('WiFi Topology')}
                        </Button>
                    ) : null}
                </div>
                {this.props.matter.controller.enabled ? this.renderDeviceManager() : null}
            </div>
        );
    }
}

export default Controller;
