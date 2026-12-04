/**
 * BaseNetworkGraph - Base component for network graph visualization
 * Provides common vis.js Network functionality for ThreadGraph and WiFiGraph
 */

import React from 'react';
import { Network, type Options } from 'vis-network';
import { DataSet } from 'vis-data';
import type { NetworkGraphNode, NetworkGraphEdge, NetworkNodeData } from './NetworkTypes';

export interface BaseNetworkGraphProps {
    nodes: NetworkNodeData[];
    darkMode: boolean;
    onNodeSelect?: (nodeId: string | null) => void;
    selectedNodeId?: string | null;
    /** Callback when physics state changes (e.g., auto-freeze) */
    onPhysicsChange?: (enabled: boolean) => void;
}

export interface BaseNetworkGraphState {
    physicsEnabled: boolean;
}

abstract class BaseNetworkGraph<
    P extends BaseNetworkGraphProps = BaseNetworkGraphProps,
    S extends BaseNetworkGraphState = BaseNetworkGraphState,
> extends React.Component<P, S> {
    protected containerRef = React.createRef<HTMLDivElement>();
    protected network?: Network;
    protected nodesDataSet?: DataSet<NetworkGraphNode>;
    protected edgesDataSet?: DataSet<NetworkGraphEdge>;
    protected resizeObserver?: ResizeObserver;
    /** Store original edge colors for restoration after highlighting */
    private originalEdgeColors: Map<string, { color: string; highlight: string }> = new Map();
    /** Node currently drawn with its selected icon variant; set only through `setIconHighlight` */
    private highlightedNodeId: string | null = null;
    /** Timer for auto-freeze feature */
    private autoFreezeTimer?: ReturnType<typeof setTimeout>;
    /** Whether auto-freeze has already been applied (to avoid re-freezing after user unfreezes) */
    private autoFreezeApplied = false;
    /** Whether initial fit has been done (to preserve user's zoom/pan after first load) */
    private initialFitDone = false;

    constructor(props: P) {
        super(props);
        this.state = {
            physicsEnabled: true,
        } as S;
    }

    componentDidMount(): void {
        this.initializeNetwork();
        this.setupResizeObserver();
    }

    componentDidUpdate(prevProps: P): void {
        if (prevProps.nodes !== this.props.nodes) {
            this.updateGraph();
        }
        if (prevProps.darkMode !== this.props.darkMode) {
            this.updateTheme();
        }
        if (prevProps.selectedNodeId !== this.props.selectedNodeId) {
            this.handleExternalSelection();
        }
    }

    componentWillUnmount(): void {
        this.resizeObserver?.disconnect();
        this.cancelAutoFreezeTimer();
        // Explicitly remove event listeners before destroying (destroy() also does this, but being explicit)
        if (this.network) {
            this.network.off('click');
            this.network.off('stabilizationIterationsDone');
            this.network.destroy();
        }
    }

    protected setupResizeObserver(): void {
        if (this.containerRef.current) {
            this.resizeObserver = new ResizeObserver(() => {
                if (this.network && this.containerRef.current) {
                    const { clientWidth, clientHeight } = this.containerRef.current;
                    if (clientWidth > 0 && clientHeight > 0) {
                        this.network.setSize(`${clientWidth}px`, `${clientHeight}px`);
                        this.network.redraw();
                    }
                }
            });
            this.resizeObserver.observe(this.containerRef.current);
        }
    }

    protected initializeNetwork(): void {
        if (!this.containerRef.current) {
            return;
        }

        this.nodesDataSet = new DataSet<NetworkGraphNode>();
        this.edgesDataSet = new DataSet<NetworkGraphEdge>();

        const options = this.getNetworkOptions();

        this.network = new Network(
            this.containerRef.current,
            {
                nodes: this.nodesDataSet,
                edges: this.edgesDataSet,
            },
            options,
        );

        this.network.on('click', params => {
            const nodeId = params.nodes?.[0] as string | undefined;
            this.handleNodeSelected(nodeId ?? null);
        });

        // Auto-fit after initial stabilization completes (only once)
        this.network.on('stabilizationIterationsDone', () => {
            if (!this.initialFitDone) {
                // Fit with padding to keep nodes away from edges
                this.network?.fit({
                    animation: {
                        duration: 500,
                        easingFunction: 'easeInOutQuad',
                    },
                });
                this.initialFitDone = true;

                // Start auto-freeze timer (5 seconds after initial stabilization)
                this.startAutoFreezeTimer();
            }
        });

        this.updateGraph();
    }

    protected getNetworkOptions(): Options {
        const { darkMode } = this.props;
        const fontColor = darkMode ? '#e0e0e0' : '#333333';

        return {
            nodes: {
                shape: 'dot',
                size: 25,
                font: {
                    size: 14,
                    color: fontColor,
                },
                borderWidth: 2,
            },
            edges: {
                width: 2,
                smooth: {
                    enabled: true,
                    type: 'continuous',
                    roundness: 0.5,
                },
            },
            physics: this.getPhysicsOptions(),
            interaction: {
                hover: true,
                tooltipDelay: 200,
                hideEdgesOnDrag: true,
            },
            layout: {
                improvedLayout: true,
            },
        };
    }

    // eslint-disable-next-line class-methods-use-this
    protected getPhysicsOptions(): Options['physics'] {
        return {
            enabled: true,
            // barnesHut's avoidOverlap uses only the receiving node's radius, so all nodes must keep the same size or
            // the layout drifts. forceAtlas2Based scales repulsion by the receiving node's degree and rotates forever
            // (visjs/vis-network#2193).
            solver: 'barnesHut',
            barnesHut: {
                gravitationalConstant: -3000,
                centralGravity: 0.3,
                springLength: 130,
                springConstant: 0.04,
                damping: 0.15,
                avoidOverlap: 0.6,
            },
            stabilization: {
                enabled: true,
                iterations: 250,
                updateInterval: 25,
            },
        };
    }

    protected handleNodeSelected(nodeId: string | null): void {
        if (nodeId) {
            this.highlightConnections(nodeId);
        } else {
            this.clearHighlights();
        }
        this.props.onNodeSelect?.(nodeId);
    }

    protected handleExternalSelection(): void {
        const { selectedNodeId } = this.props;
        // vis-network throws on selectNodes() with an id that is not in the graph
        if (selectedNodeId && this.nodesDataSet?.get(selectedNodeId)) {
            this.network?.selectNodes([selectedNodeId]);
            this.highlightConnections(selectedNodeId);
        } else {
            this.network?.unselectAll();
            this.clearHighlights();
        }
    }

    protected highlightConnections(nodeId: string): void {
        if (!this.nodesDataSet || !this.edgesDataSet) {
            return;
        }

        const connectedEdges = this.network?.getConnectedEdges(nodeId) ?? [];
        const connectedNodes = this.network?.getConnectedNodes(nodeId) ?? [];
        const connectedNodeSet = new Set([nodeId, ...connectedNodes.map(String)]);

        const allEdges = this.edgesDataSet.get();
        const allNodes = this.nodesDataSet.get();
        const dimmedColor = this.props.darkMode ? '#555555' : '#cccccc';

        // Store original edge colors FIRST before any modifications (only if not already stored)
        for (const edge of allEdges) {
            const edgeId = String(edge.id);
            if (!this.originalEdgeColors.has(edgeId)) {
                const colorObj = edge.color as { color: string; highlight: string } | undefined;
                this.originalEdgeColors.set(edgeId, {
                    color: colorObj?.color ?? '#999999',
                    highlight: colorObj?.highlight ?? '#999999',
                });
            }
        }

        // Update edges - connected edges keep original color, others get dimmed
        const edgeUpdates = allEdges.map(edge => {
            const isConnected = connectedEdges.includes(edge.id);
            const originalColor = this.originalEdgeColors.get(String(edge.id));
            // Fallback color if original not found
            const fallbackColor = { color: '#999999', highlight: '#999999' };
            return {
                id: edge.id,
                width: isConnected ? 3 : 1,
                color: isConnected ? (originalColor ?? fallbackColor) : { color: dimmedColor, highlight: dimmedColor },
            };
        });
        this.edgesDataSet.update(edgeUpdates);

        const nodeUpdates = allNodes.map(node => {
            const isConnected = connectedNodeSet.has(node.id);
            return {
                id: node.id,
                font: {
                    color: isConnected
                        ? this.props.darkMode
                            ? '#e0e0e0'
                            : '#333333'
                        : this.props.darkMode
                          ? '#666666'
                          : '#999999',
                },
            };
        });
        this.nodesDataSet.update(nodeUpdates);

        this.setIconHighlight(String(nodeId));
    }

    protected clearHighlights(): void {
        if (!this.nodesDataSet || !this.edgesDataSet) {
            return;
        }

        // Edges without a stored color were built after the last highlight and are already in their base state
        const edgeUpdates = new Array<Partial<NetworkGraphEdge> & { id: string }>();
        for (const [id, color] of this.originalEdgeColors) {
            if (this.edgesDataSet.get(id)) {
                edgeUpdates.push({ id, width: 2, color });
            }
        }
        this.edgesDataSet.update(edgeUpdates);

        const nodeUpdates = this.nodesDataSet.get().map(node => ({
            id: node.id,
            font: {
                color: this.props.darkMode ? '#e0e0e0' : '#333333',
            },
        }));
        this.nodesDataSet.update(nodeUpdates);

        this.setIconHighlight(null);
    }

    /**
     * Icon of a node in its plain or selected variant, or undefined when the graph cannot draw it.
     * `updateGraph` builds every node with its plain icon; the selected variant is set only through
     * `setIconHighlight`.
     */
    protected abstract nodeIconUrl(nodeId: string, isHighlighted: boolean): string | undefined;

    /**
     * Draws `nodeId` with its selected icon and the previously selected node with its plain icon.
     * `null` only resets the previous node.
     */
    private setIconHighlight(nodeId: string | null): void {
        const previous = this.highlightedNodeId;
        if (previous !== null && previous !== nodeId) {
            this.applyNodeIcon(previous, false);
        }
        this.highlightedNodeId = nodeId;
        if (nodeId !== null) {
            this.applyNodeIcon(nodeId, true);
        }
    }

    private applyNodeIcon(nodeId: string, isHighlighted: boolean): void {
        // DataSet.update() adds unknown ids, so a node that is not in the graph must be skipped
        if (!this.nodesDataSet?.get(nodeId)) {
            return;
        }
        const image = this.nodeIconUrl(nodeId, isHighlighted);
        if (image !== undefined) {
            this.nodesDataSet.update({ id: nodeId, image });
        }
    }

    /**
     * Applies the current selection to a rebuilt graph, once the datasets hold the new graph, also when the graph is
     * empty. When the selected node is no longer in the graph, the selection is dropped and `onNodeSelect` is called
     * with `null`, because vis-network removes the node without a deselect event.
     */
    private reapplySelection(): void {
        const { selectedNodeId } = this.props;
        if (!selectedNodeId) {
            return;
        }
        if (this.nodesDataSet?.get(selectedNodeId)) {
            this.highlightConnections(selectedNodeId);
            return;
        }
        this.network?.unselectAll();
        this.clearHighlights();
        this.props.onNodeSelect?.(null);
    }

    /**
     * Clear stored edge colors when graph is updated (nodes/edges are recreated).
     * Call this at the beginning of updateGraph() in subclasses.
     */
    // eslint-disable-next-line react/no-unused-class-component-methods
    protected clearOriginalEdgeColors(): void {
        this.originalEdgeColors.clear();
    }

    /**
     * Diff-apply nodes/edges into the DataSets instead of clear()+add(): existing items keep their
     * vis-tracked positions, so a data refresh (e.g. a threadDiagnosticsUpdate push) doesn't restart
     * physics or make the graph jump in from the center. Only new ids are placed; dropped ids removed.
     * Ends by re-applying the current selection to the new graph.
     */
    // eslint-disable-next-line react/no-unused-class-component-methods
    protected applyGraphData(nodes: NetworkGraphNode[], edges: NetworkGraphEdge[]): void {
        if (!this.nodesDataSet || !this.edgesDataSet) {
            return;
        }
        const keepNodeIds = new Set(nodes.map(n => String(n.id)));
        const keepEdgeIds = new Set(edges.map(e => String(e.id)));
        const staleEdgeIds = this.edgesDataSet.getIds().filter(id => !keepEdgeIds.has(String(id)));
        const staleNodeIds = this.nodesDataSet.getIds().filter(id => !keepNodeIds.has(String(id)));
        // Remove edges before nodes so no edge dangles onto a node about to be removed.
        if (staleEdgeIds.length) {
            this.edgesDataSet.remove(staleEdgeIds);
        }
        if (staleNodeIds.length) {
            this.nodesDataSet.remove(staleNodeIds);
        }
        this.nodesDataSet.update(nodes);
        this.edgesDataSet.update(edges);

        this.reapplySelection();
    }

    protected updateTheme(): void {
        if (!this.network) {
            return;
        }
        const options = this.getNetworkOptions();
        this.network.setOptions(options);
        this.updateGraph();
    }

    // eslint-disable-next-line react/no-unused-class-component-methods
    public fit(): void {
        this.network?.fit({
            animation: {
                duration: 500,
                easingFunction: 'easeInOutQuad',
            },
        });
    }

    /**
     * Zooms in by 20%.
     */
    // eslint-disable-next-line react/no-unused-class-component-methods
    public zoomIn(): void {
        if (!this.network) {
            return;
        }
        const scale = this.network.getScale();
        this.network.moveTo({
            scale: scale * 1.2,
            animation: {
                duration: 200,
                easingFunction: 'easeInOutQuad',
            },
        });
    }

    /**
     * Zooms out by 20%.
     */
    // eslint-disable-next-line react/no-unused-class-component-methods
    public zoomOut(): void {
        if (!this.network) {
            return;
        }
        const scale = this.network.getScale();
        this.network.moveTo({
            scale: scale / 1.2,
            animation: {
                duration: 200,
                easingFunction: 'easeInOutQuad',
            },
        });
    }

    /**
     * Returns whether physics simulation is currently enabled.
     */
    // eslint-disable-next-line react/no-unused-class-component-methods
    public get physicsEnabled(): boolean {
        return this.state.physicsEnabled;
    }

    /**
     * Enables or disables physics simulation (node movement/settling).
     * When disabled, nodes freeze in place; when enabled, they resume settling.
     *
     * @param enabled Whether to enable physics
     * @param isManual If true, cancels any pending auto-freeze (user manually toggled)
     */
    public setPhysicsEnabled(enabled: boolean, isManual = true): void {
        // If user manually toggles, cancel auto-freeze to respect their choice
        if (isManual) {
            this.cancelAutoFreezeTimer();
            this.autoFreezeApplied = true; // Prevent future auto-freeze
        }

        this.setState({ physicsEnabled: enabled });
        this.network?.setOptions({
            physics: { enabled },
        });
    }

    /**
     * Starts the auto-freeze timer. Physics will be disabled after 5 seconds
     * unless the user manually toggles physics or the timer is cancelled.
     */
    private startAutoFreezeTimer(): void {
        // Don't auto-freeze if already applied or user has manually controlled physics
        if (this.autoFreezeApplied) {
            return;
        }

        this.cancelAutoFreezeTimer();
        this.autoFreezeTimer = setTimeout(() => {
            if (!this.autoFreezeApplied && this.state.physicsEnabled) {
                this.setPhysicsEnabled(false, false); // false = not manual, don't mark as applied yet
                this.autoFreezeApplied = true;
                // Notify parent so UI can update
                this.props.onPhysicsChange?.(false);
            }
        }, 5000);
    }

    /**
     * Cancels any pending auto-freeze timer.
     */
    private cancelAutoFreezeTimer(): void {
        if (this.autoFreezeTimer) {
            clearTimeout(this.autoFreezeTimer);
            this.autoFreezeTimer = undefined;
        }
    }

    /**
     * Abstract method - must be implemented by subclasses to populate the graph
     */
    protected abstract updateGraph(): void;

    /**
     * Get node color based on connection state
     */
    // eslint-disable-next-line class-methods-use-this, react/no-unused-class-component-methods
    protected getNodeColor(isConnected: boolean, isOffline?: boolean): string | { background: string; border: string } {
        if (isOffline || !isConnected) {
            return {
                background: '#9E9E9E',
                border: '#616161',
            };
        }
        return {
            background: '#2196F3',
            border: '#1565C0',
        };
    }

    render(): React.ReactNode {
        return (
            <div
                ref={this.containerRef}
                style={{
                    width: '100%',
                    height: '100%',
                    minHeight: 400,
                }}
            />
        );
    }
}

export default BaseNetworkGraph;
