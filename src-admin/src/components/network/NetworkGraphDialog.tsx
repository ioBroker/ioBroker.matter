/**
 * NetworkGraphDialog - Dialog for displaying network topology graphs
 * Shows either Thread mesh or WiFi network visualization (one at a time)
 */

import React from 'react';
import {
    Dialog,
    DialogTitle,
    DialogContent,
    DialogActions,
    Button,
    Box,
    IconButton,
    Tooltip,
    Typography,
    CircularProgress,
    Paper,
    Divider,
    Menu,
    MenuItem,
    Checkbox,
    ListItemText,
    TextField,
    InputAdornment,
    Alert,
} from '@mui/material';
import {
    Close as CloseIcon,
    Refresh as RefreshIcon,
    FitScreen as FitScreenIcon,
    Sync as SyncIcon,
    ZoomIn as ZoomInIcon,
    ZoomOut as ZoomOutIcon,
    Pause as PauseIcon,
    PlayArrow as PlayArrowIcon,
    FilterList as FilterListIcon,
    Search as SearchIcon,
} from '@mui/icons-material';

import type {
    NetworkGraphData,
    NetworkNodeData,
    BorderRouterEntry,
    ThreadExternalDevice,
    ThreadDiagnosticsBatch,
    IcdMode,
} from './NetworkTypes';
import {
    SIGNAL_COLORS,
    categorizeNodes,
    decodeMeshcopStateBitmap,
    formatNodeIdHex,
    formatThreadVersion,
    getThreadRoleName,
    stripMdnsHostname,
    getWiFiSecurityTypeName,
    getWiFiVersionName,
    parseExtendedAddressToHex,
    parseBssidToMac,
    buildExtAddrMap,
    buildRloc16Map,
    buildThreadEdgePairs,
    findUnknownDevices,
    getRoutableDestinationsCount,
    getNodeConnections,
    getThreadRoleDescription,
    findDiagnosticNodeByExtMac,
    formatThreadDiagnosticsPartialReason,
    EXTERNAL_ALWAYS_ON_NOTE,
} from './NetworkUtils';
import ThreadGraph from './ThreadGraph';
import WiFiGraph from './WiFiGraph';
import UpdateConnectionsDialog, { type SelectedNodeType } from './UpdateConnectionsDialog';
import { I18n } from '@iobroker/gui-components';

interface NetworkGraphDialogProps {
    open: boolean;
    data: NetworkGraphData | null;
    error: string | null;
    onClose: () => void;
    onRefresh: () => Promise<void>;
    onUpdateConnections?: (nodeIds: string[]) => Promise<void>;
    darkMode: boolean;
    /** Which network type to display */
    networkType: 'thread' | 'wifi';
    /** mDNS-discovered Thread Border Routers (controllerThreadBorderRouters) */
    borderRouters?: BorderRouterEntry[];
    /** Thread BR netdiag batches, keyed by uppercase extPanId hex (controllerThreadDiagnostics) */
    threadDiagnostics?: ReadonlyMap<string, ThreadDiagnosticsBatch>;
    /** Force-refresh diagnostics for a single Thread network (extPanId hex). */
    onRefreshDiagnostics?: (extPanId: string) => Promise<void>;
    /** Looks up a node's ICD operating mode; forwarded to {@link UpdateConnectionsDialog}. */
    getIcdMode?: (nodeId: string) => IcdMode | undefined;
}

interface NetworkGraphDialogState {
    loading: boolean;
    selectedNodeId: string | null;
    updateDialogOpen: boolean;
    /**
     * When set, the open update dialog is a Border-Router refresh for this extPanId hex: confirm
     * also force-refreshes the BR's diagnostics. Null for a normal commissioned-node update.
     */
    brRefreshExtPanId: string | null;
    physicsEnabled: boolean;
    filterAnchorEl: HTMLElement | null;
    hideOfflineNodes: boolean;
    hideWeakSignalEdges: boolean;
    hideMediumSignalEdges: boolean;
    hideStrongSignalEdges: boolean;
    searchQuery: string;
}

class NetworkGraphDialog extends React.Component<NetworkGraphDialogProps, NetworkGraphDialogState> {
    private graphRef = React.createRef<ThreadGraph | WiFiGraph>();

    /** Cached BR map; rebuilt only when the source array reference changes. */
    private brMapSource: BorderRouterEntry[] | undefined;
    private brMap: ReadonlyMap<string, BorderRouterEntry> = new Map();

    constructor(props: NetworkGraphDialogProps) {
        super(props);
        this.state = {
            loading: false,
            selectedNodeId: null,
            updateDialogOpen: false,
            brRefreshExtPanId: null,
            physicsEnabled: true,
            filterAnchorEl: null,
            hideOfflineNodes: false,
            hideWeakSignalEdges: false,
            hideMediumSignalEdges: false,
            hideStrongSignalEdges: false,
            searchQuery: '',
        };
    }

    private getBorderRoutersMap(): ReadonlyMap<string, BorderRouterEntry> {
        if (this.props.borderRouters !== this.brMapSource) {
            this.brMapSource = this.props.borderRouters;
            const map = new Map<string, BorderRouterEntry>();
            for (const br of this.props.borderRouters ?? []) {
                map.set(br.extAddressHex.toUpperCase(), br);
            }
            this.brMap = map;
        }
        return this.brMap;
    }

    handleSearch = (): void => {
        const graph = this.graphRef.current;
        if (graph instanceof ThreadGraph) {
            const matchId = graph.findNodeBySearch(this.state.searchQuery);
            if (matchId) {
                this.setState({ selectedNodeId: matchId });
            }
        }
    };

    componentDidMount(): void {
        // Load data when dialog opens
        if (this.props.open && !this.props.data) {
            void this.handleRefresh();
        }
    }

    componentDidUpdate(prevProps: NetworkGraphDialogProps): void {
        // Load data when dialog opens
        if (this.props.open && !prevProps.open && !this.props.data) {
            void this.handleRefresh();
        }
        // Reset selection when network type changes
        if (this.props.networkType !== prevProps.networkType) {
            this.setState({ selectedNodeId: null });
        }
    }

    handleRefresh = async (): Promise<void> => {
        this.setState({ loading: true });
        try {
            await this.props.onRefresh();
        } finally {
            this.setState({ loading: false });
        }
    };

    handleNodeSelect = (nodeId: string | null): void => {
        this.setState({ selectedNodeId: nodeId });
    };

    handleFitScreen = (): void => {
        this.graphRef.current?.fit();
    };

    handleZoomIn = (): void => {
        this.graphRef.current?.zoomIn();
    };

    handleZoomOut = (): void => {
        this.graphRef.current?.zoomOut();
    };

    handleTogglePhysics = (): void => {
        const newState = !this.state.physicsEnabled;
        this.setState({ physicsEnabled: newState });
        this.graphRef.current?.setPhysicsEnabled(newState);
    };

    handlePhysicsChange = (enabled: boolean): void => {
        // Update UI state when graph auto-freezes
        this.setState({ physicsEnabled: enabled });
    };

    handleOpenUpdateDialog = (): void => {
        this.setState({ updateDialogOpen: true, brRefreshExtPanId: null });
    };

    /**
     * Refresh a Border Router. Mirrors upstream: the connected commissioned nodes (the ones that
     * see this BR in their neighbor table, online) can be re-read alongside the BR's own diagnostics
     * via the update dialog. With no such nodes there is nothing to pick — just refresh diagnostics.
     */
    handleBorderRouterRefresh = (extPanId: string): void => {
        if (this.getOnlineNeighborIds().length === 0) {
            void this.props.onRefreshDiagnostics?.(extPanId);
            return;
        }
        this.setState({ updateDialogOpen: true, brRefreshExtPanId: extPanId });
    };

    handleCloseUpdateDialog = (): void => {
        this.setState({ updateDialogOpen: false, brRefreshExtPanId: null });
    };

    handleUpdateConnections = async (nodeIds: string[]): Promise<void> => {
        const { brRefreshExtPanId } = this.state;
        if (this.props.onUpdateConnections && nodeIds.length > 0) {
            await this.props.onUpdateConnections(nodeIds);
        }
        // A BR refresh always force-refreshes the BR's own diagnostics on confirm.
        if (brRefreshExtPanId && this.props.onRefreshDiagnostics) {
            await this.props.onRefreshDiagnostics(brRefreshExtPanId);
        }
        this.setState({ brRefreshExtPanId: null });
        // Refresh graph data after update
        await this.handleRefresh();
    };

    /**
     * Get the selected node data and type information
     */
    getSelectedNodeInfo(): {
        node: NetworkNodeData | null;
        nodeType: SelectedNodeType;
        isUnknown: boolean;
        unknownExtAddress?: string;
    } {
        const { data } = this.props;
        const { selectedNodeId } = this.state;

        if (!selectedNodeId || !data) {
            return { node: null, nodeType: 'unknown', isUnknown: false };
        }

        // Check if it's an unknown device (starts with 'unknown_')
        if (selectedNodeId.startsWith('unknown_')) {
            return {
                node: null,
                nodeType: 'unknown',
                isUnknown: true,
                unknownExtAddress: selectedNodeId.replace('unknown_', ''),
            };
        }

        // Find the node in data
        const node = data.nodes.find(n => n.nodeId === selectedNodeId);
        if (!node) {
            return { node: null, nodeType: 'unknown', isUnknown: false };
        }

        const nodeType: SelectedNodeType = node.isConnected ? 'online' : 'offline';
        return { node, nodeType, isUnknown: false };
    }

    /**
     * Resolve the selected graph node to an external Thread device (border router or
     * unidentified neighbor) when its id is a `br_`/`unknown_` synthetic id.
     */
    getSelectedExternalDevice(): ThreadExternalDevice | null {
        const { data, networkType } = this.props;
        const { selectedNodeId } = this.state;
        if (
            !selectedNodeId ||
            !data ||
            networkType !== 'thread' ||
            (!selectedNodeId.startsWith('br_') && !selectedNodeId.startsWith('unknown_'))
        ) {
            return null;
        }
        const threadNodes = data.nodes.filter(n => n.networkType === 'thread');
        const extAddrMap = buildExtAddrMap(threadNodes);
        const rloc16Map = buildRloc16Map(threadNodes);
        const externals = findUnknownDevices(threadNodes, extAddrMap, rloc16Map, this.getBorderRoutersMap());
        return externals.find(d => d.id === selectedNodeId) ?? null;
    }

    /**
     * "Also a Border Router" annotation shown on a commissioned Thread node whose own extended
     * address matches a discovered Border Router (it is both a Matter device and a BR, so
     * findUnknownDevices never emits a separate `br_` node for it). Mirrors upstream.
     */
    renderCommissionedNodeBorderRouterAnnotation(node: NetworkNodeData): React.ReactNode {
        if (!node.thread?.extendedAddress) {
            return null;
        }
        const xaHex = parseExtendedAddressToHex(node.thread.extendedAddress);
        const br = this.getBorderRoutersMap().get(xaHex);
        if (br === undefined) {
            return null;
        }

        const rows: { label: string; value: React.ReactNode; mono?: boolean }[] = [];
        if (br.networkName) {
            rows.push({ label: I18n.t('Network'), value: br.networkName });
        }
        if (br.vendorName) {
            rows.push({ label: I18n.t('Vendor'), value: br.vendorName });
        }
        if (br.modelName) {
            rows.push({ label: I18n.t('Model'), value: br.modelName });
        }
        const hostname = stripMdnsHostname(br.hostname);
        if (hostname !== undefined) {
            rows.push({ label: I18n.t('Hostname'), value: hostname });
        }
        if (br.threadVersion) {
            rows.push({ label: I18n.t('Thread Version'), value: `Thread ${br.threadVersion}` });
        }

        return (
            <>
                <Divider />
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                    <Typography
                        variant="subtitle2"
                        sx={{ fontWeight: 'bold' }}
                    >
                        {I18n.t('Also a Border Router')}
                    </Typography>
                    {rows.map(row => (
                        <Typography
                            key={row.label}
                            variant="body2"
                            sx={{ wordBreak: 'break-all' }}
                        >
                            <strong>{row.label}:</strong> {row.value}
                        </Typography>
                    ))}
                    {br.addresses.length > 0 && (
                        <Typography
                            variant="body2"
                            sx={{ wordBreak: 'break-all' }}
                        >
                            <strong>{I18n.t('Addresses')}:</strong>{' '}
                            <span style={{ fontFamily: 'monospace', fontSize: '0.8em' }}>
                                {br.addresses.join(', ')}
                            </span>
                        </Typography>
                    )}
                </Box>
            </>
        );
    }

    /** Body details for an external Thread device (border router or unidentified neighbor). */
    renderExternalDeviceDetails(device: ThreadExternalDevice): React.ReactNode {
        const { data } = this.props;
        const observerNames = device.seenBy.map(id => data?.nodes.find(n => n.nodeId === id)?.name ?? id);
        const rows: { label: string; value: React.ReactNode; mono?: boolean }[] = [];

        if (device.networkName) {
            rows.push({ label: I18n.t('Network'), value: device.networkName });
        }
        if (device.kind === 'br') {
            if (device.vendorName) {
                rows.push({ label: I18n.t('Vendor'), value: device.vendorName });
            }
            if (device.modelName) {
                rows.push({ label: I18n.t('Model'), value: device.modelName });
            }
            if (device.threadVersion) {
                rows.push({ label: I18n.t('Thread Version'), value: `Thread ${device.threadVersion}` });
            }
            const decoded = decodeMeshcopStateBitmap(device.stateBitmapHex);
            if (decoded !== undefined) {
                const roleNames = ['Detached', 'Child', 'Router', 'Leader'];
                const role = I18n.t(roleNames[decoded.threadRoleValue]);
                const bbr = decoded.bbr
                    ? ` · ${I18n.t('Border Agent')} (${I18n.t(decoded.bbrFunction ?? 'secondary')})`
                    : '';
                rows.push({ label: I18n.t('Role'), value: `${role}${bbr}` });
            }
            if (device.partitionIdHex) {
                rows.push({ label: I18n.t('Partition'), value: device.partitionIdHex, mono: true });
            }
        } else if (device.bestRssi !== null) {
            rows.push({ label: I18n.t('RSSI'), value: `${device.bestRssi} dBm` });
        }

        return (
            <>
                <Divider />
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                    <Typography
                        variant="body2"
                        sx={{ wordBreak: 'break-all' }}
                    >
                        <strong>{I18n.t('Extended Address')}:</strong>{' '}
                        <span style={{ fontFamily: 'monospace', fontSize: '0.85em' }}>{device.extAddressHex}</span>
                    </Typography>
                    {rows.map(row => (
                        <Typography
                            key={row.label}
                            variant="body2"
                            sx={{ wordBreak: 'break-all' }}
                        >
                            <strong>{row.label}:</strong>{' '}
                            {row.mono ? (
                                <span style={{ fontFamily: 'monospace', fontSize: '0.85em' }}>{row.value}</span>
                            ) : (
                                row.value
                            )}
                        </Typography>
                    ))}
                    {device.kind === 'br' && device.addresses.length > 0 && (
                        <Typography
                            variant="body2"
                            sx={{ wordBreak: 'break-all' }}
                        >
                            <strong>{I18n.t('Addresses')}:</strong>{' '}
                            <span style={{ fontFamily: 'monospace', fontSize: '0.8em' }}>
                                {device.addresses.join(', ')}
                            </span>
                        </Typography>
                    )}
                    {observerNames.length > 0 && (
                        <Typography variant="body2">
                            <strong>{I18n.t('Seen by')}:</strong> {observerNames.join(', ')}
                        </Typography>
                    )}
                    {device.kind === 'unknown' && device.isRouter && (
                        <Typography
                            variant="caption"
                            sx={{ color: 'text.secondary' }}
                        >
                            {I18n.t(EXTERNAL_ALWAYS_ON_NOTE)}
                        </Typography>
                    )}
                </Box>
                {device.kind === 'br' && this.renderBorderRouterDiagnostics(device)}
            </>
        );
    }

    /**
     * Thread BR netdiag detail section: routers/leader/partition/children + vendor/stack, with a
     * partial-reason warning banner, and a force-refresh button for this network.
     */
    renderBorderRouterDiagnostics(br: BorderRouterEntry): React.ReactNode {
        const { threadDiagnostics, onRefreshDiagnostics } = this.props;
        if (br.extendedPanIdHex === undefined) {
            return null;
        }
        const extPanIdHex = br.extendedPanIdHex.toUpperCase();
        const batch: ThreadDiagnosticsBatch | undefined = threadDiagnostics?.get(extPanIdHex);

        const refreshButton = onRefreshDiagnostics ? (
            <Button
                size="small"
                variant="outlined"
                startIcon={<RefreshIcon />}
                onClick={() => this.handleBorderRouterRefresh(extPanIdHex)}
            >
                {I18n.t('Refresh diagnostics')}
            </Button>
        ) : null;

        if (batch === undefined) {
            return (
                <>
                    <Divider />
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                        <Typography
                            variant="subtitle2"
                            sx={{ fontWeight: 'bold' }}
                        >
                            {I18n.t('Diagnostics')}
                        </Typography>
                        <Typography
                            variant="body2"
                            color="textSecondary"
                        >
                            {I18n.t('No diagnostics available yet')}
                        </Typography>
                        {refreshButton}
                    </Box>
                </>
            );
        }

        const errorMessage =
            batch.partialReason !== undefined ? formatThreadDiagnosticsPartialReason(batch.partialReason) : undefined;
        const brNode = findDiagnosticNodeByExtMac(threadDiagnostics ?? new Map(), br.extAddressHex);
        const routerCount = brNode?.route64?.entries.length ?? 0;
        const childCount = brNode?.childTable?.length ?? 0;
        const collected = new Date(batch.collectedAt).toLocaleTimeString();

        const rows: { label: string; value: React.ReactNode; mono?: boolean }[] = [];
        if (batch.source !== 'none') {
            rows.push({ label: I18n.t('Source'), value: batch.source });
        }
        rows.push({ label: I18n.t('Updated'), value: collected });
        if (routerCount > 0) {
            rows.push({ label: I18n.t('Mesh Extenders'), value: routerCount });
        }
        if (brNode?.leaderData !== undefined) {
            rows.push({ label: I18n.t('Leader router id'), value: brNode.leaderData.leaderRouterId });
            rows.push({
                label: I18n.t('Partition'),
                value: brNode.leaderData.partitionId.toString(16),
                mono: true,
            });
        }
        if (childCount > 0) {
            rows.push({ label: I18n.t('Children'), value: childCount });
        }
        if (brNode?.vendorName !== undefined) {
            rows.push({ label: I18n.t('Diagnostic vendor'), value: brNode.vendorName });
        }
        if (brNode?.vendorModel !== undefined) {
            rows.push({ label: I18n.t('Diagnostic model'), value: brNode.vendorModel });
        }
        if (brNode?.threadStackVersion !== undefined) {
            rows.push({ label: I18n.t('Stack version'), value: brNode.threadStackVersion });
        }

        return (
            <>
                <Divider />
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                    <Typography
                        variant="subtitle2"
                        sx={{ fontWeight: 'bold' }}
                    >
                        {I18n.t('Diagnostics')}
                    </Typography>
                    {errorMessage !== undefined && (
                        <Alert
                            severity="warning"
                            sx={{ py: 0, fontSize: '0.8em' }}
                        >
                            {errorMessage}
                        </Alert>
                    )}
                    {rows.map(row => (
                        <Typography
                            key={row.label}
                            variant="body2"
                            sx={{ wordBreak: 'break-all' }}
                        >
                            <strong>{row.label}:</strong>{' '}
                            {row.mono ? (
                                <span style={{ fontFamily: 'monospace', fontSize: '0.85em' }}>{row.value}</span>
                            ) : (
                                row.value
                            )}
                        </Typography>
                    ))}
                    {refreshButton}
                </Box>
            </>
        );
    }

    /**
     * Get online neighbor IDs for the selected node
     */
    getOnlineNeighborIds(): string[] {
        const { data, networkType } = this.props;
        const { selectedNodeId } = this.state;

        if (!selectedNodeId || !data) {
            return [];
        }

        const connectedIds = new Set<string>();

        if (networkType === 'thread') {
            // Thread: use neighbor table connections
            const threadNodes = data.nodes.filter(n => n.networkType === 'thread');
            const extAddrMap = buildExtAddrMap(threadNodes);
            const rloc16Map = buildRloc16Map(threadNodes);
            // Pass the BR registry so a Border Router is classified as `br_<hex>` — matching a
            // selected BR's node id — rather than `unknown_<hex>` (which would never match).
            const unknownDevices = findUnknownDevices(threadNodes, extAddrMap, rloc16Map, this.getBorderRoutersMap());
            const edgePairs = buildThreadEdgePairs(threadNodes, extAddrMap, unknownDevices, rloc16Map);

            for (const pair of edgePairs.values()) {
                if (pair.nodeA === selectedNodeId) {
                    connectedIds.add(pair.nodeB);
                } else if (pair.nodeB === selectedNodeId) {
                    connectedIds.add(pair.nodeA);
                }
            }
        } else {
            // WiFi: nodes connected to same AP
            const selectedNode = data.nodes.find(n => n.nodeId === selectedNodeId);
            if (selectedNode?.wifi?.bssid) {
                for (const node of data.nodes) {
                    if (node.wifi?.bssid === selectedNode.wifi.bssid && node.nodeId !== selectedNodeId) {
                        connectedIds.add(node.nodeId);
                    }
                }
            }
        }

        // Filter to only online nodes (not unknown devices)
        return Array.from(connectedIds).filter(id => {
            if (id.startsWith('unknown_')) {
                return false;
            }
            const node = data.nodes.find(n => n.nodeId === id);
            return node && node.isConnected;
        });
    }

    /**
     * Render the connections list for a Thread node
     */
    renderConnectionsList(node: NetworkNodeData): React.ReactNode {
        const { data } = this.props;
        if (!data || node.networkType !== 'thread') {
            return null;
        }

        const threadNodes = data.nodes.filter(n => n.networkType === 'thread');
        const extAddrMap = buildExtAddrMap(threadNodes);
        const rloc16Map = buildRloc16Map(threadNodes);
        const connections = getNodeConnections(node.nodeId, threadNodes, extAddrMap, rloc16Map);

        if (connections.length === 0) {
            return null;
        }

        return (
            <>
                <Divider sx={{ my: 1 }} />
                <Typography
                    variant="subtitle2"
                    sx={{ fontWeight: 'bold', mb: 1 }}
                >
                    {I18n.t('Connections')} ({connections.length})
                </Typography>
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, maxHeight: 200, overflowY: 'auto' }}>
                    {connections.map(conn => (
                        <Box
                            key={conn.connectedNodeId}
                            sx={{
                                display: 'flex',
                                alignItems: 'flex-start',
                                gap: 1,
                                p: 1,
                                backgroundColor: 'action.hover',
                                borderRadius: 1,
                                cursor: conn.isUnknown ? 'default' : 'pointer',
                                '&:hover': {
                                    backgroundColor: conn.isUnknown ? 'action.hover' : 'action.selected',
                                },
                            }}
                            onClick={() => {
                                if (!conn.isUnknown) {
                                    this.handleNodeSelect(conn.connectedNodeId);
                                }
                            }}
                        >
                            {/* Signal indicator */}
                            <Box
                                sx={{
                                    width: 8,
                                    height: 8,
                                    borderRadius: '50%',
                                    backgroundColor: conn.signalColor.color,
                                    mt: 0.5,
                                    flexShrink: 0,
                                }}
                            />
                            <Box sx={{ flex: 1, minWidth: 0 }}>
                                {/* Node name or Unknown */}
                                <Typography
                                    variant="body2"
                                    sx={{ wordBreak: 'break-word' }}
                                >
                                    {conn.connectedNode ? conn.connectedNode.name : `${I18n.t('Unknown Device')}`}
                                    {conn.connectedNode && (
                                        <Typography
                                            component="span"
                                            variant="caption"
                                            sx={{ ml: 0.5, fontFamily: 'monospace', color: 'text.secondary' }}
                                        >
                                            {formatNodeIdHex(conn.connectedNodeId)}
                                        </Typography>
                                    )}
                                </Typography>
                                {/* Signal info */}
                                <Typography
                                    variant="caption"
                                    color="text.secondary"
                                >
                                    {conn.rssi !== null && `RSSI: ${conn.rssi} dBm`}
                                    {conn.rssi !== null && conn.lqi !== null && ', '}
                                    {conn.lqi !== null && `LQI: ${conn.lqi}`}
                                    {conn.bidirectionalLqi !== undefined && (
                                        <span style={{ color: '#7d5260' }}>, Bidir: {conn.bidirectionalLqi}</span>
                                    )}
                                    {conn.pathCost !== undefined && (
                                        <span style={{ color: '#7d5260' }}>, Cost: {conn.pathCost}</span>
                                    )}
                                    {!conn.isOutgoing && (
                                        <span style={{ fontStyle: 'italic', opacity: 0.8 }}> (reverse)</span>
                                    )}
                                </Typography>
                            </Box>
                        </Box>
                    ))}
                </Box>
            </>
        );
    }

    renderInfoText(): React.ReactNode {
        const { networkType } = this.props;

        return (
            <Box sx={{ px: 1, mb: 1 }}>
                <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ fontStyle: 'italic' }}
                >
                    {networkType === 'thread' ? I18n.t('Thread network info') : I18n.t('WiFi network info')}
                </Typography>
            </Box>
        );
    }

    renderLegend(): React.ReactNode {
        const { networkType } = this.props;

        return (
            <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', flexWrap: 'wrap', mb: 1, px: 1 }}>
                <Typography
                    variant="caption"
                    sx={{ fontWeight: 'bold' }}
                >
                    {I18n.t('Signal Strength')}:
                </Typography>
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                    <Box
                        sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: SIGNAL_COLORS.strong.color }}
                    />
                    <Typography variant="caption">{I18n.t('Strong')}</Typography>
                </Box>
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                    <Box
                        sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: SIGNAL_COLORS.medium.color }}
                    />
                    <Typography variant="caption">{I18n.t('Medium')}</Typography>
                </Box>
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                    <Box
                        sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: SIGNAL_COLORS.weak.color }}
                    />
                    <Typography variant="caption">{I18n.t('Weak')}</Typography>
                </Box>

                {networkType === 'thread' && (
                    <>
                        <Box sx={{ borderLeft: 1, borderColor: 'divider', pl: 2, ml: 1 }} />
                        <Typography
                            variant="caption"
                            sx={{ fontWeight: 'bold' }}
                        >
                            {I18n.t('Thread Roles')}:
                        </Typography>
                        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                            <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: '#F9A825' }} />
                            <Typography variant="caption">{I18n.t('Leader')}</Typography>
                        </Box>
                        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                            <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: '#1E88E5' }} />
                            <Typography variant="caption">{I18n.t('Mesh Extender')}</Typography>
                        </Box>
                        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                            <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: '#4CAF50' }} />
                            <Typography variant="caption">{I18n.t('End Device')}</Typography>
                        </Box>
                        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                            <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: '#03A9F4' }} />
                            <Typography variant="caption">{I18n.t('Border Router')}</Typography>
                        </Box>
                        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                            <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: '#FF9800' }} />
                            <Typography variant="caption">{I18n.t('Unknown Device')}</Typography>
                        </Box>
                    </>
                )}

                {networkType === 'wifi' && (
                    <>
                        <Box sx={{ borderLeft: 1, borderColor: 'divider', pl: 2, ml: 1 }} />
                        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                            <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: '#FF5722' }} />
                            <Typography variant="caption">{I18n.t('Access Point')}</Typography>
                        </Box>
                    </>
                )}

                {/* Legend for dashed lines */}
                <Box sx={{ borderLeft: 1, borderColor: 'divider', pl: 2, ml: 1 }} />
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                    <Box sx={{ width: 16, height: 0, borderTop: '2px dashed #9E9E9E' }} />
                    <Typography variant="caption">{I18n.t('Offline/Unknown')}</Typography>
                </Box>
            </Box>
        );
    }

    /**
     * Render the selected node details panel (right side)
     */
    renderSelectedNodeDetails(): React.ReactNode {
        const { selectedNodeId } = this.state;
        const { onUpdateConnections, onRefreshDiagnostics } = this.props;

        if (!selectedNodeId) {
            return (
                <Paper
                    elevation={2}
                    sx={{ width: 280, p: 2, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                >
                    <Typography
                        color="textSecondary"
                        variant="body2"
                    >
                        {I18n.t('Click a node to see details')}
                    </Typography>
                </Paper>
            );
        }

        const { node, nodeType } = this.getSelectedNodeInfo();
        const externalDevice = this.getSelectedExternalDevice();
        const onlineNeighborIds = this.getOnlineNeighborIds();

        let externalTitle = '';
        let externalSubtitle: string | undefined;
        if (externalDevice) {
            if (externalDevice.kind === 'br') {
                const hostname = stripMdnsHostname(externalDevice.hostname);
                externalTitle = hostname ?? externalDevice.networkName ?? I18n.t('Border Router');
                externalSubtitle =
                    externalDevice.networkName && externalDevice.networkName !== externalTitle
                        ? externalDevice.networkName
                        : undefined;
            } else {
                externalTitle = externalDevice.isRouter
                    ? I18n.t('External always-on device')
                    : I18n.t('External Device');
            }
        }

        return (
            <Paper
                elevation={2}
                sx={{ width: 280, p: 2, display: 'flex', flexDirection: 'column', gap: 1, overflow: 'auto' }}
            >
                <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                        {externalDevice ? (
                            <>
                                <Typography
                                    variant="subtitle2"
                                    sx={{ fontWeight: 'bold', wordBreak: 'break-word' }}
                                >
                                    {externalTitle}
                                </Typography>
                                {externalSubtitle && (
                                    <Typography
                                        variant="caption"
                                        sx={{ color: 'text.secondary', display: 'block' }}
                                    >
                                        {externalSubtitle}
                                    </Typography>
                                )}
                            </>
                        ) : node ? (
                            <>
                                <Typography
                                    variant="subtitle2"
                                    sx={{ fontWeight: 'bold', wordBreak: 'break-word' }}
                                >
                                    {node.name}
                                </Typography>
                                <Typography
                                    variant="caption"
                                    sx={{ fontFamily: 'monospace', color: 'text.secondary', display: 'block' }}
                                >
                                    {formatNodeIdHex(node.nodeId)}
                                </Typography>
                                <Typography
                                    variant="body2"
                                    color={node.isConnected ? 'success.main' : 'error.main'}
                                >
                                    {node.isConnected ? I18n.t('Connected') : I18n.t('Offline')}
                                </Typography>
                            </>
                        ) : (
                            <Typography variant="subtitle2">{I18n.t('Node not found')}</Typography>
                        )}
                    </Box>
                    <Box sx={{ display: 'flex', gap: 0.5, ml: 1 }}>
                        {(() => {
                            // Route the header reload by node kind: a Border Router refreshes its
                            // network's diagnostics (its id is not a commissioned node, so the
                            // update-connections backend call would fail "not commissioned"); a
                            // commissioned node opens the update-connections dialog. Unknown and
                            // diagnostic-only nodes have nothing to refresh — hide the icon.
                            const brPanId = externalDevice?.kind === 'br' ? externalDevice.extendedPanIdHex : undefined;
                            if (brPanId !== undefined && onRefreshDiagnostics) {
                                return (
                                    <Tooltip title={I18n.t('Refresh diagnostics')}>
                                        <IconButton
                                            onClick={() => this.handleBorderRouterRefresh(brPanId.toUpperCase())}
                                            size="small"
                                        >
                                            <SyncIcon fontSize="small" />
                                        </IconButton>
                                    </Tooltip>
                                );
                            }
                            if (!externalDevice && node && onUpdateConnections) {
                                return (
                                    <Tooltip title={I18n.t('Update Connections')}>
                                        <IconButton
                                            onClick={this.handleOpenUpdateDialog}
                                            size="small"
                                        >
                                            <SyncIcon fontSize="small" />
                                        </IconButton>
                                    </Tooltip>
                                );
                            }
                            return null;
                        })()}
                        <Tooltip title={I18n.t('Close')}>
                            <IconButton
                                onClick={() => this.handleNodeSelect(null)}
                                size="small"
                            >
                                <CloseIcon fontSize="small" />
                            </IconButton>
                        </Tooltip>
                    </Box>
                </Box>

                {node && (
                    <>
                        <Divider />
                        {node.networkType === 'thread' && node.thread && (
                            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                                <Typography variant="body2">
                                    <strong>{I18n.t('Role')}:</strong> {getThreadRoleName(node.thread.routingRole)}
                                </Typography>
                                <Typography
                                    variant="caption"
                                    color="textSecondary"
                                    sx={{ display: 'block' }}
                                >
                                    {I18n.t(getThreadRoleDescription(node.thread.routingRole))}
                                </Typography>
                                {node.thread.channel !== null && (
                                    <Typography variant="body2">
                                        <strong>{I18n.t('Channel')}:</strong> {node.thread.channel}
                                    </Typography>
                                )}
                                {formatThreadVersion(node.thread.threadVersion ?? null) !== null && (
                                    <Typography variant="body2">
                                        <strong>{I18n.t('Thread Version')}:</strong>{' '}
                                        {formatThreadVersion(node.thread.threadVersion ?? null)}
                                    </Typography>
                                )}
                                {node.thread.extendedAddress && (
                                    <Typography
                                        variant="body2"
                                        sx={{ wordBreak: 'break-all' }}
                                    >
                                        <strong>{I18n.t('Extended Address')}:</strong>{' '}
                                        <span style={{ fontFamily: 'monospace', fontSize: '0.85em' }}>
                                            {parseExtendedAddressToHex(node.thread.extendedAddress)}
                                        </span>
                                    </Typography>
                                )}
                                {node.thread.neighborTable && node.thread.neighborTable.length > 0 && (
                                    <Typography variant="body2">
                                        <strong>{I18n.t('Direct Neighbors')}:</strong>{' '}
                                        {node.thread.neighborTable.length}
                                    </Typography>
                                )}
                                {(() => {
                                    const routableCount = getRoutableDestinationsCount(node.thread.routeTable);
                                    return routableCount > 0 ? (
                                        <Typography variant="body2">
                                            <strong>{I18n.t('Routable Destinations')}:</strong> {routableCount}
                                        </Typography>
                                    ) : null;
                                })()}
                            </Box>
                        )}
                        {node.networkType === 'thread' && this.renderCommissionedNodeBorderRouterAnnotation(node)}
                        {node.networkType === 'wifi' && node.wifi && (
                            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                                {node.wifi.bssid && (
                                    <Typography
                                        variant="body2"
                                        sx={{ wordBreak: 'break-all' }}
                                    >
                                        <strong>{I18n.t('BSSID')}:</strong>{' '}
                                        <span style={{ fontFamily: 'monospace', fontSize: '0.85em' }}>
                                            {parseBssidToMac(node.wifi.bssid)}
                                        </span>
                                    </Typography>
                                )}
                                {node.wifi.rssi !== null && (
                                    <Typography variant="body2">
                                        <strong>{I18n.t('RSSI')}:</strong> {node.wifi.rssi} dBm
                                    </Typography>
                                )}
                                {node.wifi.channel !== null && (
                                    <Typography variant="body2">
                                        <strong>{I18n.t('Channel')}:</strong> {node.wifi.channel}
                                    </Typography>
                                )}
                                <Typography variant="body2">
                                    <strong>{I18n.t('Security')}:</strong>{' '}
                                    {getWiFiSecurityTypeName(node.wifi.securityType)}
                                </Typography>
                                <Typography variant="body2">
                                    <strong>{I18n.t('WiFi Version')}:</strong>{' '}
                                    {getWiFiVersionName(node.wifi.wifiVersion)}
                                </Typography>
                            </Box>
                        )}
                    </>
                )}

                {externalDevice && this.renderExternalDeviceDetails(externalDevice)}

                {/* Connections list for Thread nodes */}
                {node && node.networkType === 'thread' && this.renderConnectionsList(node)}

                {/* UpdateConnectionsDialog (also used for the Border-Router refresh variant) */}
                {(onUpdateConnections || this.props.onRefreshDiagnostics) && (
                    <UpdateConnectionsDialog
                        open={this.state.updateDialogOpen}
                        selectedNodeType={nodeType}
                        selectedNodeName={externalDevice ? externalTitle : (node?.name ?? '')}
                        selectedNodeId={selectedNodeId}
                        onlineNeighborIds={onlineNeighborIds}
                        borderRouterRefresh={this.state.brRefreshExtPanId !== null}
                        onClose={this.handleCloseUpdateDialog}
                        onUpdate={this.handleUpdateConnections}
                        getIcdMode={this.props.getIcdMode}
                    />
                )}
            </Paper>
        );
    }

    renderContent(): React.ReactNode {
        const { data, darkMode, error, networkType } = this.props;
        const { loading, selectedNodeId } = this.state;

        if (loading) {
            return (
                <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: 1 }}>
                    <CircularProgress />
                </Box>
            );
        }

        if (error) {
            return (
                <Box
                    sx={{
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'center',
                        alignItems: 'center',
                        flex: 1,
                        gap: 2,
                    }}
                >
                    <Typography
                        color="error"
                        variant="h6"
                    >
                        {I18n.t('Error loading network data')}
                    </Typography>
                    <Typography
                        color="textSecondary"
                        variant="body2"
                    >
                        {error}
                    </Typography>
                </Box>
            );
        }

        if (!data || !data.nodes.length) {
            return (
                <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: 1 }}>
                    <Typography color="textSecondary">{I18n.t('No network data available')}</Typography>
                </Box>
            );
        }

        const categorized = categorizeNodes(data.nodes);
        const relevantNodes = networkType === 'thread' ? categorized.thread : categorized.wifi;

        if (relevantNodes.length === 0) {
            return (
                <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: 1 }}>
                    <Typography color="textSecondary">
                        {networkType === 'thread' ? I18n.t('No Thread devices found') : I18n.t('No WiFi devices found')}
                    </Typography>
                </Box>
            );
        }

        return (
            <Box sx={{ display: 'flex', flex: 1, gap: 2, minHeight: 0 }}>
                {/* Graph area */}
                <Box sx={{ flex: 1, minWidth: 0 }}>
                    {networkType === 'thread' ? (
                        <ThreadGraph
                            ref={this.graphRef as React.RefObject<ThreadGraph>}
                            nodes={data.nodes}
                            darkMode={darkMode}
                            onNodeSelect={this.handleNodeSelect}
                            selectedNodeId={selectedNodeId}
                            onPhysicsChange={this.handlePhysicsChange}
                            borderRouters={this.getBorderRoutersMap()}
                            threadDiagnostics={this.props.threadDiagnostics}
                            hideOfflineNodes={this.state.hideOfflineNodes}
                            hideWeakSignalEdges={this.state.hideWeakSignalEdges}
                            hideMediumSignalEdges={this.state.hideMediumSignalEdges}
                            hideStrongSignalEdges={this.state.hideStrongSignalEdges}
                        />
                    ) : (
                        <WiFiGraph
                            ref={this.graphRef as React.RefObject<WiFiGraph>}
                            nodes={data.nodes}
                            darkMode={darkMode}
                            onNodeSelect={this.handleNodeSelect}
                            selectedNodeId={selectedNodeId}
                            onPhysicsChange={this.handlePhysicsChange}
                        />
                    )}
                </Box>
                {/* Node details panel on the right */}
                {this.renderSelectedNodeDetails()}
            </Box>
        );
    }

    render(): React.ReactNode {
        const { open, onClose, networkType } = this.props;
        const { loading } = this.state;

        const title = networkType === 'thread' ? I18n.t('Thread Topology') : I18n.t('WiFi Topology');

        return (
            <Dialog
                open={open}
                onClose={onClose}
                maxWidth="lg"
                fullWidth
                slotProps={{
                    paper: { sx: { height: '80vh' } },
                }}
            >
                <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, pb: 1 }}>
                    <Typography
                        variant="h6"
                        sx={{ flex: 1 }}
                    >
                        {title}
                    </Typography>
                    {networkType === 'thread' && (
                        <>
                            <TextField
                                size="small"
                                variant="outlined"
                                placeholder={I18n.t('Search mesh')}
                                value={this.state.searchQuery}
                                onChange={e => this.setState({ searchQuery: e.target.value })}
                                onKeyDown={e => {
                                    if (e.key === 'Enter') {
                                        this.handleSearch();
                                    }
                                }}
                                sx={{ mr: 1, width: 200 }}
                                slotProps={{
                                    input: {
                                        endAdornment: (
                                            <InputAdornment position="end">
                                                <IconButton
                                                    onClick={this.handleSearch}
                                                    size="small"
                                                    edge="end"
                                                >
                                                    <SearchIcon fontSize="small" />
                                                </IconButton>
                                            </InputAdornment>
                                        ),
                                    },
                                }}
                            />
                            <Tooltip title={I18n.t('Filter')}>
                                <IconButton
                                    onClick={e => this.setState({ filterAnchorEl: e.currentTarget })}
                                    size="small"
                                    sx={{ mr: 1 }}
                                >
                                    <FilterListIcon />
                                </IconButton>
                            </Tooltip>
                            <Menu
                                anchorEl={this.state.filterAnchorEl}
                                open={Boolean(this.state.filterAnchorEl)}
                                onClose={() => this.setState({ filterAnchorEl: null })}
                            >
                                <MenuItem
                                    onClick={() => this.setState(s => ({ hideOfflineNodes: !s.hideOfflineNodes }))}
                                >
                                    <Checkbox
                                        edge="start"
                                        checked={this.state.hideOfflineNodes}
                                        disableRipple
                                    />
                                    <ListItemText primary={I18n.t('Hide offline nodes')} />
                                </MenuItem>
                                <MenuItem
                                    onClick={() =>
                                        this.setState(s => ({ hideWeakSignalEdges: !s.hideWeakSignalEdges }))
                                    }
                                >
                                    <Checkbox
                                        edge="start"
                                        checked={this.state.hideWeakSignalEdges}
                                        disableRipple
                                    />
                                    <ListItemText primary={I18n.t('Hide weak links')} />
                                </MenuItem>
                                <MenuItem
                                    onClick={() =>
                                        this.setState(s => ({ hideMediumSignalEdges: !s.hideMediumSignalEdges }))
                                    }
                                >
                                    <Checkbox
                                        edge="start"
                                        checked={this.state.hideMediumSignalEdges}
                                        disableRipple
                                    />
                                    <ListItemText primary={I18n.t('Hide medium links')} />
                                </MenuItem>
                                <MenuItem
                                    onClick={() =>
                                        this.setState(s => ({ hideStrongSignalEdges: !s.hideStrongSignalEdges }))
                                    }
                                >
                                    <Checkbox
                                        edge="start"
                                        checked={this.state.hideStrongSignalEdges}
                                        disableRipple
                                    />
                                    <ListItemText primary={I18n.t('Hide strong links')} />
                                </MenuItem>
                            </Menu>
                        </>
                    )}
                    <Box sx={{ display: 'flex', gap: 0.5, mr: 1 }}>
                        <Tooltip title={I18n.t('Zoom in')}>
                            <IconButton
                                onClick={this.handleZoomIn}
                                size="small"
                            >
                                <ZoomInIcon />
                            </IconButton>
                        </Tooltip>
                        <Tooltip title={I18n.t('Zoom out')}>
                            <IconButton
                                onClick={this.handleZoomOut}
                                size="small"
                            >
                                <ZoomOutIcon />
                            </IconButton>
                        </Tooltip>
                        <Tooltip title={I18n.t('Fit to screen')}>
                            <IconButton
                                onClick={this.handleFitScreen}
                                size="small"
                            >
                                <FitScreenIcon />
                            </IconButton>
                        </Tooltip>
                        <Tooltip
                            title={this.state.physicsEnabled ? I18n.t('Freeze layout') : I18n.t('Unfreeze layout')}
                        >
                            <IconButton
                                onClick={this.handleTogglePhysics}
                                size="small"
                                sx={{
                                    backgroundColor: this.state.physicsEnabled ? 'transparent' : 'action.selected',
                                    '&:hover': {
                                        backgroundColor: this.state.physicsEnabled ? 'action.hover' : 'action.focus',
                                    },
                                }}
                            >
                                {this.state.physicsEnabled ? <PauseIcon /> : <PlayArrowIcon />}
                            </IconButton>
                        </Tooltip>
                    </Box>
                    <Tooltip title={I18n.t('Refresh')}>
                        <IconButton
                            onClick={this.handleRefresh}
                            disabled={loading}
                            size="small"
                        >
                            <RefreshIcon />
                        </IconButton>
                    </Tooltip>
                    <IconButton
                        onClick={onClose}
                        size="small"
                    >
                        <CloseIcon />
                    </IconButton>
                </DialogTitle>

                <DialogContent sx={{ display: 'flex', flexDirection: 'column', p: 2, pt: 0 }}>
                    {this.renderLegend()}
                    {this.renderInfoText()}
                    {this.renderContent()}
                </DialogContent>

                <DialogActions>
                    <Button onClick={onClose}>{I18n.t('Close')}</Button>
                </DialogActions>
            </Dialog>
        );
    }
}

export default NetworkGraphDialog;
