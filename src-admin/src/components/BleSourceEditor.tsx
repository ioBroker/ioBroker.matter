import React, { Component } from 'react';
import { MenuItem, TextField } from '@mui/material';
import { type AdminConnection, I18n } from '@iobroker/gui-components';

import type { BleSource, MatterControllerConfig } from '../types';

const DEFAULT_GATEWAY = 'ble-gateway.0';
const DEFAULT_PROXY_PORT = 5580;
const DEFAULT_PROXY_HOST = '127.0.0.1';

const SOURCES: { value: BleSource; label: string; help: string }[] = [
    { value: 'local', label: 'Bluetooth adapter of this host', help: '' },
    { value: 'gateway', label: 'ble-gateway adapter', help: 'BLE source gateway help' },
    { value: 'proxy', label: 'BLE proxy (WebSocket)', help: 'BLE source proxy help' },
];

function isBleSource(value: string): value is BleSource {
    return SOURCES.some(source => source.value === value);
}

/** An empty value is valid: the default is used. */
function isValidPort(text: string): boolean {
    return text === '' || (/^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= 65535);
}

/** An empty value is valid: the default is used. */
function isValidHost(text: string): boolean {
    return text === '' || /^\S+$/.test(text);
}

interface BleSourceEditorProps {
    config: MatterControllerConfig;
    socket: AdminConnection;
    style: React.CSSProperties;
    /** Gets only valid values. A typed port or address arrives when its field loses the focus. */
    onChange: (config: MatterControllerConfig) => void;
    /** Called on mount and whenever the entered values become valid or invalid. */
    onValidityChange: (valid: boolean) => void;
}

interface BleSourceEditorState {
    gateways: string[];
    /** The port and address as entered, which reach the config only when they are valid. */
    portText: string;
    hostText: string;
    /** The field being typed in, which does not follow the config until it loses the focus. */
    editing?: 'port' | 'host';
}

/**
 * Which Bluetooth radio the controller uses, and the settings of that one. An invalid entry stays in this
 * component until it is fixed and is lost when the component goes.
 */
export default class BleSourceEditor extends Component<BleSourceEditorProps, BleSourceEditorState> {
    private reportedValid?: boolean;

    constructor(props: BleSourceEditorProps) {
        super(props);
        this.state = { gateways: [], ...BleSourceEditor.draftOf(props.config) };
    }

    private static draftOf(config: MatterControllerConfig): Pick<BleSourceEditorState, 'portText' | 'hostText'> {
        return {
            portText: config.bleProxyPort ? String(config.bleProxyPort) : '',
            hostText: config.bleProxyHost || '',
        };
    }

    private isValid(): boolean {
        return (
            this.props.config.bleSource !== 'proxy' ||
            (isValidPort(this.state.portText) && isValidHost(this.state.hostText))
        );
    }

    private reportValidity(): void {
        const valid = this.isValid();
        if (valid !== this.reportedValid) {
            this.reportedValid = valid;
            this.props.onValidityChange(valid);
        }
    }

    componentDidUpdate(prevProps: BleSourceEditorProps): void {
        const { bleProxyPort, bleProxyHost } = this.props.config;
        const draft = BleSourceEditor.draftOf(this.props.config);
        if (bleProxyPort !== prevProps.config.bleProxyPort && this.state.editing !== 'port') {
            this.setState({ portText: draft.portText });
        }
        if (bleProxyHost !== prevProps.config.bleProxyHost && this.state.editing !== 'host') {
            this.setState({ hostText: draft.hostText });
        }
        this.reportValidity();
    }

    async componentDidMount(): Promise<void> {
        this.reportValidity();
        try {
            const instances = await this.props.socket.getAdapterInstances('ble-gateway');
            this.setState({ gateways: instances.map(({ _id }) => _id.replace('system.adapter.', '')) });
        } catch (e) {
            console.warn(`Cannot read the instances of ble-gateway: ${e}`);
        }
    }

    private update(patch: Partial<MatterControllerConfig>): void {
        this.props.onChange({ ...this.props.config, ...patch });
    }

    private renderLocal(): React.JSX.Element {
        return (
            <TextField
                fullWidth
                variant="standard"
                sx={this.props.style}
                type="number"
                label={I18n.t('Bluetooth HCI ID')}
                value={this.props.config.hciId || ''}
                onChange={e => this.update({ hciId: e.target.value })}
            />
        );
    }

    private renderGateway(): React.JSX.Element {
        const selected = this.props.config.bleGateway || DEFAULT_GATEWAY;
        const missing = !this.state.gateways.includes(selected);
        return (
            <TextField
                select
                fullWidth
                variant="standard"
                sx={this.props.style}
                label={I18n.t('Instance of ble-gateway')}
                error={missing}
                helperText={missing ? I18n.t('This instance is not installed') : ''}
                value={selected}
                onChange={e => this.update({ bleGateway: e.target.value })}
            >
                {(missing ? [selected, ...this.state.gateways] : this.state.gateways).map(id => (
                    <MenuItem
                        key={id}
                        value={id}
                    >
                        {id}
                    </MenuItem>
                ))}
            </TextField>
        );
    }

    private renderProxy(): React.JSX.Element {
        const { portText, hostText } = this.state;
        const hostErrorText = isValidHost(hostText) ? '' : I18n.t('Enter an IP address or a host name');
        const portErrorText = isValidPort(portText) ? '' : I18n.t('Port must be from 1 to 65535');
        return (
            <>
                <TextField
                    fullWidth
                    variant="standard"
                    sx={this.props.style}
                    label={I18n.t('Listen on IP address')}
                    placeholder={DEFAULT_PROXY_HOST}
                    slotProps={{ inputLabel: { shrink: true } }}
                    error={!!hostErrorText}
                    helperText={hostErrorText || I18n.t('BLE proxy address help')}
                    value={hostText}
                    onFocus={() => this.setState({ editing: 'host' })}
                    onChange={e => this.setState({ hostText: e.target.value })}
                    onBlur={() => {
                        this.setState({ editing: undefined });
                        if (isValidHost(hostText) && hostText !== (this.props.config.bleProxyHost || '')) {
                            this.update({ bleProxyHost: hostText });
                        }
                    }}
                />
                <TextField
                    fullWidth
                    variant="standard"
                    sx={this.props.style}
                    label={I18n.t('Port')}
                    placeholder={DEFAULT_PROXY_PORT.toString()}
                    slotProps={{ htmlInput: { inputMode: 'numeric' }, inputLabel: { shrink: true } }}
                    error={!!portErrorText}
                    helperText={portErrorText}
                    value={portText}
                    onFocus={() => this.setState({ editing: 'port' })}
                    onChange={e => this.setState({ portText: e.target.value.trim() })}
                    onBlur={() => {
                        this.setState({ editing: undefined });
                        // 0 and not undefined, which would leave the stored value as it is
                        const port = portText === '' ? 0 : Number(portText);
                        if (isValidPort(portText) && port !== (this.props.config.bleProxyPort || 0)) {
                            this.update({ bleProxyPort: port });
                        }
                    }}
                />
            </>
        );
    }

    render(): React.JSX.Element {
        const source = this.props.config.bleSource || 'local';
        const help = SOURCES.find(({ value }) => value === source)?.help;
        return (
            <>
                <TextField
                    select
                    fullWidth
                    variant="standard"
                    sx={this.props.style}
                    label={I18n.t('Bluetooth radio')}
                    helperText={help ? I18n.t(help) : ''}
                    value={source}
                    onChange={e => {
                        if (isBleSource(e.target.value)) {
                            this.setState(BleSourceEditor.draftOf(this.props.config));
                            this.update({ bleSource: e.target.value });
                        }
                    }}
                >
                    {SOURCES.map(({ value, label }) => (
                        <MenuItem
                            key={value}
                            value={value}
                        >
                            {I18n.t(label)}
                        </MenuItem>
                    ))}
                </TextField>
                {source === 'local' ? this.renderLocal() : null}
                {source === 'gateway' ? this.renderGateway() : null}
                {source === 'proxy' ? this.renderProxy() : null}
            </>
        );
    }
}
