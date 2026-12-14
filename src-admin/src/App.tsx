import { StyledEngineProvider, ThemeProvider } from '@mui/material/styles';
import React from 'react';

import {
    AppBar,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
    Fab,
    LinearProgress,
    Tab,
    Tabs,
    Tooltip,
    Snackbar,
    IconButton,
} from '@mui/material';

import { Help as IconHelp, SignalCellularOff as IconNotAlive, Close } from '@mui/icons-material';

import {
    AdminConnection,
    GenericApp,
    I18n,
    Loader,
    type GenericAppProps,
    type GenericAppState,
    type IobTheme,
    extendDeviceTypeTranslation,
} from '@iobroker/gui-components';
import { clone, getText } from './Utils';
import IconButton76 from './components/IconButton';
import ConfigHandler from './components/ConfigHandler';
import BridgesTab from './Tabs/Bridges';
import ControllerTab from './Tabs/Controller';
import DevicesTab from './Tabs/Devices';
import OptionsTab from './Tabs/Options';
import WelcomeDialog from './components/WelcomeDialog';
import CameraDialog, { type CameraViewRequest } from './components/camera/CameraDialog';
import { CameraClient, newCameraOwner } from './components/camera/CameraClient';

import type {
    CommissioningInfo,
    DetectedRoom,
    GUIMessage,
    MatterAdapterConfig,
    MatterConfig,
    NodeStateResponse,
    Processing,
} from './types';

import enLang from './i18n/en.json';
import deLang from './i18n/de.json';
import ruLang from './i18n/ru.json';
import ptLang from './i18n/pt.json';
import nlLang from './i18n/nl.json';
import frLang from './i18n/fr.json';
import itLang from './i18n/it.json';
import esLang from './i18n/es.json';
import plLang from './i18n/pl.json';
import ukLang from './i18n/uk.json';
import zhCnLang from './i18n/zh-cn.json';

declare global {
    interface Window {
        sentryDSN: string;
    }
}

const SOCKET_CALLBACK_TIMEOUT_MS = 120_000;

const productIDs: string[] = [];
for (let i = 0x8000; i <= 0x801f; i++) {
    productIDs.push(`0x${i.toString(16)}`);
}

function isModernTheme(theme: IobTheme): boolean {
    return theme.name === 'modernLight' || theme.name === 'modernDark';
}

const styles = {
    tabContent: {
        padding: 10,
        overflow: 'auto',
        height: 'calc(100% - 64px - 48px - 20px)',
    },
    tabContentNoSave: {
        padding: 10,
        height: 'calc(100% - 48px - 20px)',
        overflow: 'auto',
    },
    // The modern themes have a white (paper) AppBar and color the active tab themselves.
    selected: (theme: IobTheme): React.CSSProperties =>
        isModernTheme(theme) ? {} : { color: theme.palette.mode === 'dark' ? undefined : '#FFF !important' },
    indicator: (theme: IobTheme): React.CSSProperties =>
        isModernTheme(theme)
            ? {}
            : { backgroundColor: theme.palette.mode === 'dark' ? theme.palette.secondary.main : '#FFF' },
} as const satisfies Record<string, React.CSSProperties | ((_theme: IobTheme) => React.CSSProperties)>;

interface AppState extends GenericAppState {
    alive: boolean;
    backendRunning: boolean;
    matter: MatterConfig;
    commissioning: CommissioningInfo | null;
    nodeStates: { [uuid: string]: NodeStateResponse };
    /** Information about nodes being processed */
    inProcessing: Processing;
    /** Undefined if no detection ran yet */
    detectedDevices?: DetectedRoom[];
    ready: boolean;
    showWelcomeDialog: boolean;
    progress: {
        title?: ioBroker.StringOrTranslated;
        text?: ioBroker.StringOrTranslated;
        /** Secondary text shown below progress (e.g., patience notice) */
        subText?: ioBroker.StringOrTranslated;
        indeterminate?: boolean;
        value?: number;
        /** Whether the progress dialog can be cancelled */
        cancelable?: boolean;
        /** Node ID for cancel action (for OTA updates) */
        cancelNodeId?: string;
    } | null;
    welcomeDialogShowed: boolean;
    updatePassTrigger: number;
    identifyUuids: { uuid: string; ts: number }[];
    localExpertMode: boolean;
    cancelUpdateInfo: boolean;
    updateSuccessInfo: boolean;
    updateFailedInfo: boolean;
    /** The camera whose view is open */
    cameraView: CameraViewRequest | null;
}

class App extends GenericApp<GenericAppProps, AppState> {
    private configHandler: ConfigHandler | null = null;

    /** Names this page's camera sessions; the backend ends them when the page's subscription goes away */
    private readonly cameraOwner = newCameraOwner();

    private cameraClient: CameraClient | null = null;

    private cameraStreamActive = false;

    private intervalSubscribe: ReturnType<typeof setInterval> | null = null;

    private refreshTimer: ReturnType<typeof setTimeout> | null = null;

    private readonly identifyTimers: Record<string, ReturnType<typeof setTimeout>> = {};

    private connectToBackEndInterval: ReturnType<typeof setInterval> | null = null;

    private connectToBackEndCounter = 0;

    private alert: null | ((_message?: string) => void);

    private controllerMessageHandler: ((_message: GUIMessage | null) => void) | null = null;

    private readonly isTab: boolean =
        window.location.pathname.includes('tab_m.html') || window.location.search.includes('tab=');

    constructor(props: GenericAppProps) {
        const extendedProps: GenericAppProps = { ...props };
        // @ts-expect-error no idea how to fix it
        extendedProps.Connection = AdminConnection;
        extendedProps.translations = {
            en: enLang,
            de: deLang,
            ru: ruLang,
            pt: ptLang,
            nl: nlLang,
            fr: frLang,
            it: itLang,
            es: esLang,
            pl: plLang,
            uk: ukLang,
            'zh-cn': zhCnLang,
        };

        extendedProps.sentryDSN = window.sentryDSN;
        // A camera command waits for the device, which can take longer than the ws client's default of 30 s.
        const socketProps = { ...extendedProps.socket, callbackTimeout: SOCKET_CALLBACK_TIMEOUT_MS };
        extendedProps.socket = socketProps;
        // extendedProps.socket = {
        //     protocol: 'http:',
        //     host: '192.168.178.45',
        //     port: 8081,
        // };

        super(props, extendedProps);

        let selectedTab =
            window.localStorage.getItem(`${this.adapterName}.${this.instance}.selectedTab`) || 'controller';
        if (this.isTab && selectedTab === 'options') {
            selectedTab = 'controller';
        }

        extendDeviceTypeTranslation();

        Object.assign(this.state, {
            selectedTab,
            alive: false,
            backendRunning: false,
            nodeStates: {},
            commissioning: {
                bridges: {},
                devices: {},
            },
            ready: false,
            progress: null,
            showWelcomeDialog: false,
            welcomeDialogShowed: false,
            inProcessing: null,
            updatePassTrigger: 1,
            identifyUuids: [],
            cameraView: null,
            localExpertMode: window.localStorage.getItem(`${this.adapterName}.${this.instance}.expertMode`) === 'true',
            cancelUpdateInfo: false,
            updateSuccessInfo: false,
            updateFailedInfo: false,
        } as Partial<AppState>);

        this.alert = window.alert;
        window.alert = text => this.showToast(text);
    }

    onSubscribeToBackEndSubmitted = (
        result: {
            error?: string;
            accepted?: boolean;
            heartbeat?: number;
        } | null,
    ): void => {
        // backend is alive, so stop a connection interval
        if (this.connectToBackEndInterval) {
            console.log(`Connected after ${this.connectToBackEndCounter} attempts`);
            this.connectToBackEndCounter = 0;
            clearInterval(this.connectToBackEndInterval);
            this.connectToBackEndInterval = null;
        }

        if (result && typeof result === 'object' && result.accepted === false) {
            console.error('Subscribe is not accepted');
            this.setState({ backendRunning: false });
        } else if (!this.state.backendRunning) {
            this.setState({ backendRunning: true }, () => {
                if (this.controllerMessageHandler) {
                    this.controllerMessageHandler({ command: 'reconnect' });
                }
            });
        }
    };

    // eslint-disable-next-line class-methods-use-this
    onSubscribeToBackEndFailed = (e: unknown): void => {
        console.warn(`Cannot connect to backend: ${e as Error}`);
    };

    refreshBackendSubscription(afterAlive?: boolean): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = null;
            void this.refreshBackendSubscription();
        }, 60_000);

        if (afterAlive && !this.connectToBackEndInterval) {
            this.connectToBackEndCounter = 0;
            console.log('Start faster connection attempts');
            // try to connect in smaller intervals 20 seconds long
            this.connectToBackEndInterval = setInterval(() => {
                this.connectToBackEndCounter++;
                if (this.connectToBackEndCounter > 6) {
                    console.log('Stopped faster connection attempts. Seems the backend is dead');
                    // back-end is still dead, so reduce attempts
                    if (this.connectToBackEndInterval) {
                        clearInterval(this.connectToBackEndInterval);
                        this.connectToBackEndInterval = null;
                    }
                } else {
                    this.refreshBackendSubscription();
                }
            }, 3_000);
        }

        void this.socket
            .subscribeOnInstance(
                `matter.${this.instance}`,
                'gui',
                { cameraOwner: this.cameraOwner },
                this.onBackendUpdates,
            )
            .then(this.onSubscribeToBackEndSubmitted)
            .catch(this.onSubscribeToBackEndFailed);
    }

    async onConnectionReady(): Promise<void> {
        this.releasePreviousCameraOwner();
        this.configHandler && this.configHandler.destroy();
        this.configHandler = new ConfigHandler(this.instance, this.socket, this.onChanged, this.onCommissioningChanged);
        const matter = await this.configHandler.loadConfig();

        const commissioning = this.configHandler.getCommissioning();
        matter.controller = matter.controller || { enabled: false };
        matter.devices = matter.devices || [];
        // @ts-expect-error list should not exist as it should be an array.. fix types
        if (matter.devices.list) {
            // @ts-expect-error list should not exist as it should be an array.. fix types
            matter.devices = matter.devices.list;
        }
        matter.bridges = matter.bridges || [];
        // @ts-expect-error list should not exist as it should be an array.. fix types
        if (matter.bridges.list) {
            // @ts-expect-error list should not exist as it should be an array.. fix types
            matter.bridges = matter.bridges.list;
        }

        this.socket
            .subscribeState(`system.adapter.matter.${this.instance}.alive`, this.onAlive)
            .catch(e =>
                this.showError(
                    I18n.t('Cannot subscribe on %s: %s', `system.adapter.matter.${this.instance}.alive`, String(e)),
                ),
            );

        const alive = await this.socket.getState(`system.adapter.matter.${this.instance}.alive`);

        const welcomeDialog = this.isTab
            ? null
            : await this.socket.getState(`matter.${this.instance}.info.welcomeDialog`);

        if (alive?.val) {
            this.refreshBackendSubscription(true);
        }

        this.setState({
            matter,
            commissioning,
            ready: true,
            alive: !!alive?.val,
            showWelcomeDialog: this.isTab ? false : !welcomeDialog?.val,
            welcomeDialogShowed: !!welcomeDialog?.val,
        });
    }

    onAlive = (_id: string, state: ioBroker.State | null | undefined): void => {
        if (state?.val && !this.state.alive) {
            this.setState({ alive: true });
            this.refreshBackendSubscription(true);
        } else if (!state?.val && this.state.alive) {
            if (this.refreshTimer) {
                clearTimeout(this.refreshTimer);
                this.refreshTimer = null;
            }
            this.setState({ alive: false, progress: null });
        }
    };

    renderWelcomeDialog(): React.JSX.Element | null {
        if (!this.state.showWelcomeDialog) {
            return null;
        }

        const adapterSettings: MatterAdapterConfig = this.state.native as MatterAdapterConfig;

        return (
            <WelcomeDialog
                instance={this.instance}
                socket={this.socket}
                themeType={this.state.themeType}
                onClose={async (navigateTo?: 'controller' | 'bridges', updateRepeat?: boolean): Promise<void> => {
                    if (updateRepeat) {
                        this.setState({ updatePassTrigger: this.state.updatePassTrigger + 1 });
                    }

                    if (!this.state.welcomeDialogShowed) {
                        await this.socket.setState(`matter.${this.instance}.info.welcomeDialog`, true, true);
                    }
                    this.setState({ showWelcomeDialog: false, welcomeDialogShowed: true }, () => {
                        if (navigateTo) {
                            this.setState({ selectedTab: navigateTo });
                        }
                    });
                }}
                host={this.common?.host || ''}
                native={adapterSettings}
                changed={this.state.changed}
                onChange={(id: string, value: string): Promise<void> => {
                    return new Promise<void>(resolve => {
                        this.updateNativeValue(id, value, resolve);
                    });
                }}
            />
        );
    }

    onBackendUpdates = (update: GUIMessage | null): void => {
        if (!update) {
            return;
        }

        if (update.command === 'processing') {
            this.setState({ inProcessing: update.processing || null });
        } else if (update.command === 'progress') {
            if (update.progress) {
                if (update.progress.close) {
                    if (this.state.progress) {
                        this.setState({ progress: null });
                    }
                } else {
                    const progress = { ...this.state.progress };
                    if (update.progress.title !== undefined) {
                        progress.title = update.progress.title;
                    }
                    if (update.progress.value !== undefined) {
                        progress.value = update.progress.value;
                    }
                    if (update.progress.text !== undefined) {
                        progress.text = update.progress.text;
                    }
                    if (update.progress.indeterminate !== undefined) {
                        progress.indeterminate = update.progress.indeterminate;
                    }
                    if (update.progress.cancelable !== undefined) {
                        progress.cancelable = update.progress.cancelable;
                    }
                    if (update.progress.cancelNodeId !== undefined) {
                        progress.cancelNodeId = update.progress.cancelNodeId;
                    }
                    if (update.progress.subText !== undefined) {
                        progress.subText = update.progress.subText;
                    }
                    this.setState({ progress });
                }
            } else if (this.state.progress) {
                this.setState({ progress: null });
            }
        } else if (update.command === 'bridgeStates') {
            // all states at once
            const nodeStates: { [uuid: string]: NodeStateResponse } = {};
            if (update.states) {
                const uuids = update.states ? Object.keys(update.states) : [];
                for (const uuid of uuids) {
                    const nodeId = uuid.split('.').pop();

                    if (nodeId) {
                        nodeStates[nodeId] = update.states[uuid];
                    }
                }
            }
            this.setState({ nodeStates });
        } else if (update.command === 'updateStates') {
            // normally only the state of one device
            const nodeStates = clone(this.state.nodeStates);
            if (update.states) {
                const uuids = update.states ? Object.keys(update.states) : [];
                for (const uuid of uuids) {
                    nodeStates[uuid] = update.states[uuid];
                }
            }
            this.setState({ nodeStates });
        } else if (update.command === 'stopped') {
            // indication, that backend stopped
            this.cameraStreamActive = false;
            this.setState({ cameraView: null });
            if (this.refreshTimer) {
                clearTimeout(this.refreshTimer);
            }
            this.refreshTimer = setTimeout(() => {
                this.refreshTimer = null;
                this.refreshBackendSubscription();
            }, 5_000);
        } else if (update.command === 'identifyPopup') {
            // Some device in ioBroker should be identified
            if (update.identifyUuid) {
                if (this.identifyTimers[update.identifyUuid]) {
                    clearTimeout(this.identifyTimers[update.identifyUuid]);
                }
                const identifyUuids = [...this.state.identifyUuids];
                if (!identifyUuids.find(it => it.uuid === update.identifyUuid)) {
                    identifyUuids.push({
                        uuid: update.identifyUuid,
                        ts: Date.now() + (update.identifySeconds || 15) * 1000,
                    });
                }

                this.setState({ identifyUuids });

                this.identifyTimers[update.identifyUuid || ''] = setTimeout(
                    () => {
                        const now = Date.now();
                        const identifyUuids = [...this.state.identifyUuids];
                        // Delete all outdated identifies
                        for (let i = identifyUuids.length - 1; i >= 0; i--) {
                            if (identifyUuids[i].ts <= now) {
                                identifyUuids.splice(i, 1);
                            }
                        }
                        this.setState({ identifyUuids });
                    },
                    (update.identifySeconds || 15) * 1000,
                );
            } else {
                console.warn('No identifyUuid');
            }
        } else if (update.command === 'cameraView') {
            // Every open admin page gets the request
            const open = this.state.cameraView;
            const other =
                open !== null &&
                update.camera !== undefined &&
                (open.nodeId !== update.camera.nodeId || open.endpointId !== update.camera.endpointId);
            if (update.camera && other && this.cameraStreamActive) {
                // Only the page the user acted on says why nothing opens
                if (document.hasFocus()) {
                    this.showToast(I18n.t('Close the current live view first'));
                }
            } else if (update.camera) {
                this.setState({ cameraView: update.camera });
            }
        } else if (update.command === 'cameraEvent') {
            if (update.cameraEvent) {
                this.cameraClient?.dispatch(update.cameraEvent);
            }
        } else if (update.command === 'updateSuccess') {
            this.setState({ updateSuccessInfo: true });
        } else if (update.command === 'updateFailed') {
            this.setState({ updateFailedInfo: true });
        } else {
            this.controllerMessageHandler && this.controllerMessageHandler(update);
        }
    };

    onChanged = (newConfig: MatterConfig): Promise<void> => {
        if (!this.state.ready) {
            return Promise.resolve();
        }

        return new Promise<void>(resolve => {
            this.setState(
                {
                    matter: newConfig,
                },
                resolve,
            );
        });
    };

    onCommissioningChanged = (newCommissioning: CommissioningInfo): void => {
        if (this.state.ready) {
            this.setState({ commissioning: newCommissioning });
        }
    };

    private get cameraOwnerKey(): string {
        return `matter.${this.instance}.cameraOwner`;
    }

    /**
     * A reloaded page gets a new owner id. The old page's `pagehide` release may not have reached the backend, and
     * otherwise its sessions end only after its socket closed and the backend's grace period passed. The old id is
     * stored only by `pagehide`, so a duplicated live tab copies nothing.
     */
    private releasePreviousCameraOwner(): void {
        try {
            const previous = window.sessionStorage.getItem(this.cameraOwnerKey);
            window.sessionStorage.removeItem(this.cameraOwnerKey);
            if (previous && previous !== this.cameraOwner) {
                new CameraClient(this.socket, this.instance, previous).releaseAll();
            }
        } catch (error) {
            console.warn('[camera] session storage is not available', error);
        }
    }

    componentDidMount(): void {
        super.componentDidMount();
        window.addEventListener('pagehide', this.onPageHide);
        window.addEventListener('pageshow', this.onPageShow);
        this.socket.registerConnectionHandler(this.onSocketConnection);
    }

    /** The socket client does not renew instance subscriptions; the backend keeps camera sessions only briefly. */
    onSocketConnection = (connected: boolean): void => {
        if (connected && this.state.ready && this.state.alive) {
            this.refreshBackendSubscription();
        }
    };

    /** A closed or reloaded page runs no unmount; its subscription ending also ends the sessions, later. */
    onPageHide = (): void => {
        this.cameraClient?.releaseAll();
        try {
            window.sessionStorage.setItem(this.cameraOwnerKey, this.cameraOwner);
        } catch {
            // the next load then relies on the backend's release
        }
    };

    /**
     * A page restored from the back-forward cache is live again, and its id must not be copied to a new tab. A normal
     * load also fires `pageshow`, usually before the socket connects, and must leave the id to
     * {@link releasePreviousCameraOwner}.
     */
    onPageShow = (event: PageTransitionEvent): void => {
        if (!event.persisted) {
            return;
        }
        try {
            // Another page of this tab may have stored its own id since, which the next load still has to release
            if (window.sessionStorage.getItem(this.cameraOwnerKey) === this.cameraOwner) {
                window.sessionStorage.removeItem(this.cameraOwnerKey);
            }
        } catch {
            // nothing stored
        }
    };

    async componentWillUnmount(): Promise<void> {
        window.removeEventListener('pagehide', this.onPageHide);
        window.removeEventListener('pageshow', this.onPageShow);
        this.socket.unregisterConnectionHandler(this.onSocketConnection);
        window.alert = this.alert as (_message?: any) => void;
        this.alert = null;
        if (this.intervalSubscribe) {
            clearInterval(this.intervalSubscribe);
            this.intervalSubscribe = null;
        }

        if (this.connectToBackEndInterval) {
            clearInterval(this.connectToBackEndInterval);
            this.connectToBackEndInterval = null;
        }

        if (this.refreshTimer) {
            clearInterval(this.refreshTimer);
            this.refreshTimer = null;
        }

        Object.values(this.identifyTimers).forEach(timer => clearTimeout(timer));

        try {
            this.socket.unsubscribeState(`system.adapter.matter.${this.instance}.alive`, this.onAlive);
            await this.socket.unsubscribeFromInstance(`matter.${this.instance}`, 'gui', this.onBackendUpdates);
        } catch {
            // ignore
        }

        super.componentWillUnmount();
        if (this.configHandler) {
            this.configHandler.destroy();
            this.configHandler = null;
        }
    }

    setLocalExpertMode(enabled: boolean): void {
        this.setState({ localExpertMode: enabled });
        window.localStorage.setItem(`${this.adapterName}.${this.instance}.expertMode`, enabled ? 'true' : 'false');
    }

    renderController(): React.ReactNode {
        if (!this.configHandler || !this.socket.systemConfig) {
            return null;
        }

        return (
            <ControllerTab
                registerMessageHandler={(handler: null | ((_message: GUIMessage | null) => void)) =>
                    (this.controllerMessageHandler = handler)
                }
                alive={this.state.alive}
                socket={this.socket}
                instance={this.instance}
                matter={this.state.matter}
                updateConfig={async config => {
                    await this.onChanged(config);
                }}
                savedConfig={this.configHandler.getSavedConfig()}
                adapterName={this.adapterName}
                themeName={this.state.themeName}
                themeType={this.state.themeType}
                theme={this.state.theme}
                isFloatComma={this.socket.systemConfig.common.isFloatComma}
                dateFormat={this.socket.systemConfig.common.dateFormat}
                expertMode={this.state.localExpertMode}
                setExpertMode={localExpertMode => this.setLocalExpertMode(localExpertMode)}
            />
        );
    }

    renderOptions(): React.ReactNode {
        if (!this.common) {
            return null;
        }

        return (
            <OptionsTab
                alive={this.state.alive}
                onChange={(id: string, value: any) => {
                    return new Promise<void>(resolve => {
                        this.updateNativeValue(id, value, resolve);
                    });
                }}
                onShowWelcomeDialog={() => this.setState({ showWelcomeDialog: true })}
                onLoad={(native: MatterAdapterConfig) => this.onLoadConfig(native)}
                socket={this.socket}
                common={this.common}
                native={this.state.native as MatterAdapterConfig}
                instance={this.instance}
                matter={this.state.matter}
                showToast={(text: string) => this.showToast(text)}
                onError={(errorText: string): void => {
                    this.setConfigurationError(errorText);
                }}
                updatePassTrigger={this.state.updatePassTrigger}
                expertMode={this.state.localExpertMode}
                setExpertMode={localExpertMode => this.setLocalExpertMode(localExpertMode)}
            />
        );
    }

    renderBridges(): React.ReactNode {
        return (
            <BridgesTab
                alive={this.state.alive}
                socket={this.socket}
                instance={this.instance}
                commissioning={this.state.commissioning?.bridges || {}}
                updateNodeStates={(nodeStates: { [uuid: string]: NodeStateResponse }) => {
                    const _nodeStates = clone(this.state.nodeStates);
                    Object.assign(_nodeStates, nodeStates);
                    this.setState({ nodeStates: _nodeStates });
                }}
                nodeStates={this.state.nodeStates}
                inProcessing={this.state.inProcessing}
                themeName={this.state.themeName}
                themeType={this.state.themeType}
                theme={this.state.theme}
                detectedDevices={this.state.detectedDevices}
                setDetectedDevices={detectedDevices => this.setState({ detectedDevices })}
                productIDs={productIDs}
                matter={this.state.matter}
                updateConfig={async config => {
                    if (!this.configHandler) {
                        return;
                    }

                    await this.configHandler.saveBridgesConfig(config);
                    await this.onChanged(config);
                }}
                showToast={(text: string) => this.showToast(text)}
                checkLicenseOnAdd={(type: 'addBridge' | 'addDevice' | 'addDeviceToBridge', matter?: MatterConfig) =>
                    this.checkLicenseOnAdd(type, matter)
                }
                identifyUuids={this.state.identifyUuids}
                expertMode={this.state.localExpertMode}
                setExpertMode={localExpertMode => this.setLocalExpertMode(localExpertMode)}
            />
        );
    }

    renderDevices(): React.JSX.Element {
        return (
            <DevicesTab
                alive={this.state.alive}
                updateNodeStates={(nodeStates: { [uuid: string]: NodeStateResponse }) => {
                    const _nodeStates = clone(this.state.nodeStates);
                    Object.assign(_nodeStates, nodeStates);
                    this.setState({ nodeStates: _nodeStates });
                }}
                nodeStates={this.state.nodeStates}
                inProcessing={this.state.inProcessing}
                commissioning={this.state.commissioning?.devices || {}}
                socket={this.socket}
                themeName={this.state.themeName}
                themeType={this.state.themeType}
                theme={this.state.theme}
                detectedDevices={this.state.detectedDevices}
                setDetectedDevices={detectedDevices => this.setState({ detectedDevices })}
                productIDs={productIDs}
                instance={this.instance}
                matter={this.state.matter}
                updateConfig={async config => {
                    if (!this.configHandler) {
                        return;
                    }

                    await this.configHandler.saveDevicesConfig(config);
                    await this.onChanged(config);
                }}
                showToast={(text: string) => this.showToast(text)}
                checkLicenseOnAdd={(matter?: MatterConfig) => this.checkLicenseOnAdd('addDevice', matter)}
                identifyUuids={this.state.identifyUuids}
                expertMode={this.state.localExpertMode}
                setExpertMode={localExpertMode => this.setLocalExpertMode(localExpertMode)}
            />
        );
    }

    async getLicense(): Promise<string | false> {
        const adapterSettings: MatterAdapterConfig = this.state.native as MatterAdapterConfig;

        if (adapterSettings.login && adapterSettings.pass) {
            if (this.state.alive) {
                // ask the instance
                const result = await this.socket.sendTo(`matter.${this.instance}`, 'getLicense', {
                    login: adapterSettings.login,
                    pass: adapterSettings.pass,
                });
                if (result.error) {
                    this.showToast(I18n.t(result.error));
                    return false;
                }
                return result.result;
            }
            this.showToast(
                I18n.t('You need a running matter instance to add more than one bridge or more than 2 devices'),
            );
            return false;
        }
        return false;
    }

    async checkLicenseOnAdd(
        type: 'addBridge' | 'addDevice' | 'addDeviceToBridge',
        matter?: MatterConfig,
    ): Promise<boolean> {
        let result: boolean | string = true;
        matter = matter || this.state.matter;
        if (matter) {
            if (type === 'addBridge') {
                if (matter.bridges.filter(bridge => bridge.enabled).length >= 1) {
                    result = await this.getLicense();
                }
            } else if (type === 'addDevice') {
                if (matter.devices.filter(device => device.enabled).length >= 2) {
                    result = await this.getLicense();
                }
            } else if (type === 'addDeviceToBridge') {
                if (
                    matter.bridges.find(bridge => bridge.enabled && bridge.list.filter(dev => dev.enabled).length >= 5)
                ) {
                    result = await this.getLicense();
                }
            } else {
                return false;
            }
        } else {
            return false;
        }

        return !!result; // User may add one bridge or one device
    }

    async onSave(isClose?: boolean): Promise<void> {
        super.onSave && super.onSave(isClose);

        try {
            await this.configHandler?.saveConfig(this.state.matter);
            this.setState({ changed: false });
            isClose && GenericApp.onClose();
        } catch (e) {
            window.alert(I18n.t('Cannot save configuration: %s', e.message));
        }
    }

    handleProgressCancel = (): void => {
        if (this.state.progress?.cancelNodeId) {
            this.socket
                .sendTo(`matter.${this.instance}`, 'controllerCancelUpdate', {
                    nodeId: this.state.progress.cancelNodeId,
                })
                .then(() => {
                    this.setState({ progress: null, cancelUpdateInfo: true });
                })
                .catch(e => {
                    console.error(`Cannot cancel update: ${e}`);
                });
        }
    };

    renderProgressDialog(): React.JSX.Element | null {
        if (!this.state.progress) {
            return null;
        }

        return (
            <Dialog
                open={!0}
                onClose={() => {}}
                maxWidth="md"
            >
                {this.state.progress.title ? <DialogTitle>{getText(this.state.progress.title)}</DialogTitle> : null}
                <DialogContent>
                    <LinearProgress
                        sx={{ marginBottom: 2, minWidth: 300 }}
                        variant={this.state.progress.indeterminate ? 'indeterminate' : 'determinate'}
                        value={this.state.progress.value}
                    />
                    {this.state.progress.text ? (
                        <DialogContentText>{getText(this.state.progress.text)}</DialogContentText>
                    ) : null}
                    {this.state.progress.subText ? (
                        <DialogContentText sx={{ marginTop: 2, fontStyle: 'italic', fontSize: '0.9em' }}>
                            {getText(this.state.progress.subText)}
                        </DialogContentText>
                    ) : null}
                </DialogContent>
                {this.state.progress.cancelable ? (
                    <DialogActions>
                        <Button
                            onClick={this.handleProgressCancel}
                            color="primary"
                        >
                            {I18n.t('Cancel')}
                        </Button>
                    </DialogActions>
                ) : null}
            </Dialog>
        );
    }

    renderCancelUpdateInfoDialog(): React.JSX.Element | null {
        if (!this.state.cancelUpdateInfo) {
            return null;
        }

        return (
            <Dialog
                open={!0}
                onClose={() => this.setState({ cancelUpdateInfo: false })}
                maxWidth="sm"
            >
                <DialogTitle>{I18n.t('Update cancelled')}</DialogTitle>
                <DialogContent>
                    <DialogContentText>
                        {I18n.t(
                            'Update cancelled. The device might be blocked for another update try for the next 5-15 minutes.',
                        )}
                    </DialogContentText>
                </DialogContent>
                <DialogActions>
                    <Button
                        onClick={() => this.setState({ cancelUpdateInfo: false })}
                        color="primary"
                        autoFocus
                    >
                        {I18n.t('Close')}
                    </Button>
                </DialogActions>
            </Dialog>
        );
    }

    renderUpdateSuccessDialog(): React.JSX.Element | null {
        if (!this.state.updateSuccessInfo) {
            return null;
        }

        return (
            <Dialog
                open={!0}
                onClose={() => this.setState({ updateSuccessInfo: false })}
                maxWidth="sm"
            >
                <DialogTitle>{I18n.t('Update successful')}</DialogTitle>
                <DialogContent>
                    <DialogContentText>
                        {I18n.t(
                            'The software update has been successfully applied. The device will restart to complete the update. This can take up to several minutes.',
                        )}
                    </DialogContentText>
                </DialogContent>
                <DialogActions>
                    <Button
                        onClick={() => this.setState({ updateSuccessInfo: false })}
                        color="primary"
                        autoFocus
                    >
                        {I18n.t('okButtonText')}
                    </Button>
                </DialogActions>
            </Dialog>
        );
    }

    renderUpdateFailedDialog(): React.JSX.Element | null {
        if (!this.state.updateFailedInfo) {
            return null;
        }

        return (
            <Dialog
                open={!0}
                onClose={() => this.setState({ updateFailedInfo: false })}
                maxWidth="sm"
            >
                <DialogTitle>{I18n.t('Update failed')}</DialogTitle>
                <DialogContent>
                    <DialogContentText>
                        {I18n.t(
                            'The software update has failed or was cancelled. The device might need some time before a new update attempt can be started.',
                        )}
                    </DialogContentText>
                </DialogContent>
                <DialogActions>
                    <Button
                        onClick={() => this.setState({ updateFailedInfo: false })}
                        color="primary"
                        autoFocus
                    >
                        {I18n.t('Close')}
                    </Button>
                </DialogActions>
            </Dialog>
        );
    }

    renderCameraDialog(): React.JSX.Element | null {
        const camera = this.state.cameraView;
        if (!camera) {
            return null;
        }
        this.cameraClient ||= new CameraClient(this.socket, this.instance, this.cameraOwner);
        return (
            <CameraDialog
                // A new camera gets a new dialog, with a stream of its own
                key={`${camera.nodeId}-${camera.endpointId}`}
                client={this.cameraClient}
                camera={camera}
                onClose={() => {
                    this.cameraStreamActive = false;
                    this.setState({ cameraView: null });
                }}
                onStreamActiveChange={active => {
                    this.cameraStreamActive = active;
                }}
            />
        );
    }

    renderIdentifyToast(): React.JSX.Element[] | null {
        if (!this.state.identifyUuids.length) {
            return null;
        }

        return this.state.identifyUuids.map(it => {
            // Try to find information about this device
            let name;
            if (this.state.matter?.bridges?.length) {
                for (const bridge of this.state.matter.bridges) {
                    if (bridge.uuid === it.uuid) {
                        name = bridge.name;
                        break;
                    } else if (bridge.list?.length) {
                        for (const device of bridge.list) {
                            if (device.uuid === it.uuid) {
                                name =
                                    typeof device.name === 'object'
                                        ? device.name[I18n.getLanguage()] || device.name.en
                                        : device.name;
                                break;
                            }
                        }
                    }
                }
            }

            if (!name && this.state.matter?.devices?.length) {
                for (const device of this.state.matter.devices) {
                    if (device.uuid === it.uuid) {
                        name =
                            typeof device.name === 'object'
                                ? device.name[I18n.getLanguage()] || device.name.en
                                : device.name;
                        break;
                    }
                }
            }

            name = name || it.uuid;

            return (
                <Snackbar
                    key={it.uuid}
                    anchorOrigin={{
                        vertical: 'bottom',
                        horizontal: 'left',
                    }}
                    open={!0}
                    onClose={() => {
                        const identifyUuids = [...this.state.identifyUuids];
                        const i = identifyUuids.findIndex(id => id.uuid === it.uuid);
                        if (i !== -1) {
                            identifyUuids.splice(i, 1);
                            this.setState({ identifyUuids });
                        }
                    }}
                    message={<span>{I18n.t(`Identifying device %s`, name)}</span>}
                    action={[
                        <IconButton
                            key="close"
                            aria-label={I18n.t('Close')}
                            color="inherit"
                            className={this.props.classes?.close}
                            onClick={() => {
                                const identifyUuids = [...this.state.identifyUuids];
                                const i = identifyUuids.findIndex(id => id.uuid === it.uuid);
                                if (i !== -1) {
                                    identifyUuids.splice(i, 1);
                                    this.setState({ identifyUuids });
                                }
                            }}
                            size="large"
                        >
                            <Close />
                        </IconButton>,
                    ]}
                />
            );
        });
    }

    render(): React.JSX.Element {
        if (!this.state.ready) {
            return (
                <StyledEngineProvider injectFirst>
                    <ThemeProvider theme={this.state.theme}>
                        <Loader themeType={this.state.themeType} />
                    </ThemeProvider>
                </StyledEngineProvider>
            );
        }

        return (
            <StyledEngineProvider injectFirst>
                <ThemeProvider theme={this.state.theme}>
                    {this.renderToast()}
                    {this.renderIdentifyToast()}
                    {this.renderCameraDialog()}
                    {this.renderProgressDialog()}
                    {this.renderCancelUpdateInfoDialog()}
                    {this.renderUpdateSuccessDialog()}
                    {this.renderUpdateFailedDialog()}
                    {this.renderWelcomeDialog()}
                    <div
                        className="App"
                        style={{
                            background: this.state.theme.palette.background.default,
                            color: this.state.theme.palette.text.primary,
                        }}
                    >
                        <AppBar position="static">
                            <Tabs
                                value={this.state.selectedTab || 'options'}
                                onChange={(_e, value) => {
                                    this.setState({ selectedTab: value });
                                    window.localStorage.setItem(
                                        `${this.adapterName}.${this.instance}.selectedTab`,
                                        value,
                                    );
                                }}
                                scrollButtons="auto"
                                sx={{ '& .MuiTabs-indicator': styles.indicator(this.state.theme) }}
                            >
                                {this.isTab ? null : (
                                    <Tab
                                        sx={{ '&.Mui-selected': styles.selected(this.state.theme) }}
                                        label={I18n.t('General')}
                                        value="options"
                                    />
                                )}
                                <Tab
                                    sx={{ '&.Mui-selected': styles.selected(this.state.theme) }}
                                    label={I18n.t('Controller')}
                                    value="controller"
                                />
                                <Tab
                                    sx={{ '&.Mui-selected': styles.selected(this.state.theme) }}
                                    label={I18n.t('Bridges')}
                                    value="bridges"
                                />
                                <Tab
                                    sx={{ '&.Mui-selected': styles.selected(this.state.theme) }}
                                    label={I18n.t('Devices')}
                                    value="devices"
                                />
                                <div style={{ flexGrow: 1 }} />
                                {this.state.alive ? null : (
                                    <Tooltip
                                        title={I18n.t('Instance is not alive')}
                                        slotProps={{ popper: { sx: { pointerEvents: 'none' } } }}
                                    >
                                        <IconNotAlive style={{ color: 'orange', padding: 12 }} />
                                    </Tooltip>
                                )}
                                {this.state.backendRunning ? null : (
                                    <Tooltip
                                        title={I18n.t('Reconnect to backend')}
                                        slotProps={{ popper: { sx: { pointerEvents: 'none' } } }}
                                    >
                                        <div
                                            style={{
                                                width: 48,
                                                height: 48,
                                                display: 'flex',
                                                alignItems: 'center',
                                                justifyContent: 'center',
                                            }}
                                        >
                                            <IconButton76
                                                iconColor="warning"
                                                noBackground
                                                icon="noConnection"
                                                onClick={() => this.refreshBackendSubscription()}
                                            />
                                        </div>
                                    </Tooltip>
                                )}
                                {this.common && this.state.selectedTab !== 'options' ? (
                                    <Tooltip
                                        title={I18n.t('Show readme page')}
                                        slotProps={{ popper: { sx: { pointerEvents: 'none' } } }}
                                    >
                                        <Fab
                                            size="small"
                                            color="primary"
                                            style={{
                                                marginRight: 5,
                                                marginTop: 5,
                                                float: 'right',
                                            }}
                                            onClick={() => {
                                                const win = window.open(this.common?.readme, '_blank');
                                                win?.focus();
                                            }}
                                        >
                                            <IconHelp />
                                        </Fab>
                                    </Tooltip>
                                ) : null}
                            </Tabs>
                        </AppBar>

                        <div style={this.state.selectedTab === 'options' ? styles.tabContent : styles.tabContentNoSave}>
                            {this.state.selectedTab === 'options' && this.renderOptions()}
                            {this.state.selectedTab === 'controller' && this.renderController()}
                            {this.state.selectedTab === 'bridges' && this.renderBridges()}
                            {this.state.selectedTab === 'devices' && this.renderDevices()}
                        </div>
                        {this.renderError()}
                        {this.state.selectedTab === 'options' ? this.renderSaveCloseButtons() : null}
                    </div>
                </ThemeProvider>
            </StyledEngineProvider>
        );
    }
}

export default App;
