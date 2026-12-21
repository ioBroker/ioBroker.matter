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

interface BleSourceEditorProps {
    config: MatterControllerConfig;
    socket: AdminConnection;
    style: React.CSSProperties;
    onChange: (config: MatterControllerConfig) => void;
}

interface BleSourceEditorState {
    gateways: string[];
}

/** Which Bluetooth radio the controller uses, and the settings of that one. */
export default class BleSourceEditor extends Component<BleSourceEditorProps, BleSourceEditorState> {
    constructor(props: BleSourceEditorProps) {
        super(props);
        this.state = { gateways: [] };
    }

    async componentDidMount(): Promise<void> {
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
        const { bleProxyPort, bleProxyHost } = this.props.config;
        return (
            <>
                <TextField
                    fullWidth
                    variant="standard"
                    sx={this.props.style}
                    label={I18n.t('Listen on IP address')}
                    placeholder={DEFAULT_PROXY_HOST}
                    slotProps={{ inputLabel: { shrink: true } }}
                    helperText={I18n.t('BLE proxy address help')}
                    value={bleProxyHost || ''}
                    onChange={e => this.update({ bleProxyHost: e.target.value })}
                />
                <TextField
                    fullWidth
                    variant="standard"
                    sx={this.props.style}
                    type="number"
                    label={I18n.t('Port')}
                    placeholder={DEFAULT_PROXY_PORT.toString()}
                    slotProps={{ htmlInput: { min: 1, max: 65535 }, inputLabel: { shrink: true } }}
                    error={!!bleProxyPort && (bleProxyPort < 1 || bleProxyPort > 65535)}
                    value={bleProxyPort || ''}
                    // 0 and not undefined, which would leave the stored value as it is
                    onChange={e => this.update({ bleProxyPort: Number(e.target.value) || 0 })}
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
                    onChange={e => this.update({ bleSource: e.target.value as BleSource })}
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
