// The camera view of the admin, ported from matter-js/matterjs-server (dashboard `pages/camera-overlay.ts`),
// Apache-2.0, Copyright 2025-2026 Open Home Foundation.
// SPDX-License-Identifier: Apache-2.0

import React, { Component } from 'react';

import {
    Box,
    Button,
    Checkbox,
    Chip,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControl,
    FormControlLabel,
    IconButton,
    InputLabel,
    MenuItem,
    Select,
    Tooltip,
    Typography,
} from '@mui/material';
import { CameraAlt, Close, Mic, MicOff, PlayArrow, Stop, VolumeOff, VolumeUp } from '@mui/icons-material';

import { I18n } from '@iobroker/gui-components';

import type { CameraClient } from './CameraClient';
import {
    cameraErrorText,
    type CameraQualityBadge,
    hasCameraFeature,
    microphoneErrorText,
    microphoneUnavailableReason,
    parseResolutionOption,
    resolutionOption,
    snapshotResolutionOptions,
    videoResolutionOptions,
} from './cameraApi';
import type { CameraCapabilitiesResult, CameraResolution } from './cameraTypes';
import { type StreamState, WebRtcStream } from './WebRtcStream';

/** The camera endpoint the backend asked the page to show. */
export interface CameraViewRequest {
    nodeId: string;
    endpointId: number;
    name?: ioBroker.StringOrTranslated;
    liveView: boolean;
    snapshot: boolean;
}

interface CameraDialogProps {
    client: CameraClient;
    camera: CameraViewRequest;
    onClose: () => void;
    /** Called on every stream state change; `active` while the stream is connecting or streaming. */
    onStreamActiveChange: (active: boolean) => void;
}

interface CameraDialogState {
    streamState: StreamState;
    errorMessage: string | null;
    capabilities: CameraCapabilitiesResult | null;
    capabilitiesError: string | null;
    capabilitiesLoading: boolean;
    /** null is "Auto": no resolution hint. */
    resolution: CameraResolution | null;
    snapshotResolution: CameraResolution | null;
    watermarkEnabled: boolean;
    osdEnabled: boolean;
    snapshotDataUri: string | null;
    snapshotSize: CameraResolution | null;
    snapshotDegraded: boolean;
    snapshotBusy: boolean;
    snapshotError: string | null;
    qualityBadges: CameraQualityBadge[];
    muted: boolean;
    talkAvailable: boolean;
    talking: boolean;
    talkBusy: boolean;
    talkError: string | null;
    closing: boolean;
}

function snapshotExtension(dataUri: string): string {
    const mime = /^data:image\/([a-z0-9.+-]+)/i.exec(dataUri)?.[1]?.toLowerCase();
    return mime === 'heic' ? 'heic' : 'jpg';
}

function cameraName(camera: CameraViewRequest): string {
    const { name } = camera;
    if (!name) {
        return `${I18n.t('Node')} ${camera.nodeId} • ${I18n.t('Endpoint')} ${camera.endpointId}`;
    }
    if (typeof name === 'string') {
        return name;
    }
    return name[I18n.getLanguage()] || name.en || '';
}

export default class CameraDialog extends Component<CameraDialogProps, CameraDialogState> {
    private readonly videoRef = React.createRef<HTMLVideoElement>();

    private readonly stream: WebRtcStream;

    /** Bumped when a stream ends, so a talk toggle still pending from it leaves the next stream's state alone. */
    private talkGeneration = 0;

    private unmounted = false;

    constructor(props: CameraDialogProps) {
        super(props);
        this.state = {
            streamState: 'idle',
            errorMessage: null,
            capabilities: null,
            capabilitiesError: null,
            capabilitiesLoading: true,
            resolution: null,
            snapshotResolution: null,
            watermarkEnabled: false,
            osdEnabled: false,
            snapshotDataUri: null,
            snapshotSize: null,
            snapshotDegraded: false,
            snapshotBusy: false,
            snapshotError: null,
            qualityBadges: [],
            muted: true,
            talkAvailable: false,
            talking: false,
            talkBusy: false,
            talkError: null,
            closing: false,
        };
        this.stream = new WebRtcStream({
            client: props.client,
            nodeId: props.camera.nodeId,
            endpointId: props.camera.endpointId,
            liveViewSupported: props.camera.liveView,
            video: () => this.videoRef.current,
            onStateChange: (state, errorMessage) => this.onStreamState(state, errorMessage),
            onTalkChange: () => this.onTalkChange(),
            onConnectionStateChange: state => this.onConnectionState(state),
        });
    }

    componentDidMount(): void {
        this.loadCapabilities().catch(error => console.warn('[camera] loading capabilities failed', error));
    }

    componentWillUnmount(): void {
        this.unmounted = true;
        // Closing the dialog another way than the close button still ends the session and its streams
        this.stream.dispose().catch(error => console.warn('[camera] ending the camera view failed', error));
    }

    private update(state: Partial<CameraDialogState>): void {
        if (!this.unmounted) {
            this.setState(previous => ({ ...previous, ...state }));
        }
    }

    private async loadCapabilities(): Promise<void> {
        try {
            const capabilities = await this.props.client.sendCommand('camera_get_capabilities', {
                node_id: this.props.camera.nodeId,
                endpoint_id: this.props.camera.endpointId,
            });
            this.stream.capabilities = capabilities;
            this.update({ capabilities });
        } catch (error) {
            this.update({ capabilitiesError: cameraErrorText(error) });
        } finally {
            this.update({ capabilitiesLoading: false });
        }
    }

    private onStreamState(streamState: StreamState, errorMessage: string | null): void {
        if (!this.unmounted) {
            this.props.onStreamActiveChange(streamState === 'connecting' || streamState === 'streaming');
        }
        const streaming = streamState === 'streaming';
        const state: Partial<CameraDialogState> = {
            streamState,
            errorMessage,
            qualityBadges: streaming ? this.stream.qualityBadges : [],
            talkAvailable: streaming && this.stream.talkAvailable,
            talking: streaming && this.stream.talking,
        };
        if (!streaming) {
            state.talkError = null;
            state.talkBusy = false;
            this.talkGeneration++;
        }
        // Audio-only "Listen" sessions have no video; starting muted would defeat the feature, so unmute on stream
        // start. Started from the user's Start click, so autoplay policy allows it.
        if (streaming && this.stream.audioOnlySession) {
            this.stream.setMuted(false);
            state.muted = false;
        }
        this.update(state);
    }

    /**
     * `failed`: ICE never connected (the camera is not reachable from this browser), or the backend ended the session
     * while this page missed the event, e.g. during a reconnect. Reported like a failed start.
     */
    private onConnectionState(state: RTCPeerConnectionState): void {
        if (state !== 'failed') {
            return;
        }
        this.stream
            .stop()
            .catch(error => console.warn('[camera] stopping the failed stream failed', error))
            .finally(() =>
                this.onStreamState(
                    'error',
                    I18n.t('The connection to the camera failed. Is the camera reachable from this browser?'),
                ),
            );
    }

    private onTalkChange(): void {
        this.update({
            talkAvailable: this.stream.state === 'streaming' && this.stream.talkAvailable,
            talking: this.stream.talking,
        });
    }

    private onStart = (): void => {
        this.stream.resolution = this.state.resolution;
        this.stream.watermarkEnabled = this.state.watermarkEnabled;
        this.stream.osdEnabled = this.state.osdEnabled;
        this.stream.start().catch(error => console.warn('[camera] starting the stream failed', error));
    };

    private onStop = (): void => {
        this.stream.stop().catch(error => console.warn('[camera] stopping the stream failed', error));
    };

    private onClose = async (): Promise<void> => {
        this.update({ closing: true });
        try {
            await this.stream.stop();
            await this.stream.releaseSnapshotStreams();
        } catch (error) {
            console.warn('[camera] closing the camera view failed', error);
        } finally {
            this.props.onClose();
        }
    };

    private onToggleMute = (): void => {
        const muted = !this.state.muted;
        this.stream.setMuted(muted);
        this.update({ muted });
    };

    private onToggleTalk = async (): Promise<void> => {
        const generation = this.talkGeneration;
        this.update({ talkBusy: true, talkError: null });
        try {
            await this.stream.setTalking(!this.stream.talking);
        } catch (error) {
            if (generation === this.talkGeneration) {
                this.update({ talkError: microphoneErrorText(error) });
            }
        } finally {
            if (generation === this.talkGeneration) {
                this.update({ talkBusy: false, talking: this.stream.talking });
            }
        }
    };

    private onSnapshot = async (): Promise<void> => {
        this.stream.snapshotResolution = this.state.snapshotResolution;
        this.stream.watermarkEnabled = this.state.watermarkEnabled;
        this.stream.osdEnabled = this.state.osdEnabled;
        this.update({ snapshotBusy: true, snapshotError: null });
        try {
            const { dataUri, resolution, degraded } = await this.stream.takeSnapshot();
            this.update({ snapshotDataUri: dataUri, snapshotSize: resolution, snapshotDegraded: degraded });
        } catch (error) {
            this.update({ snapshotError: cameraErrorText(error) });
        } finally {
            this.update({ snapshotBusy: false });
        }
    };

    private onDownloadSnapshot = (): void => {
        const dataUri = this.state.snapshotDataUri;
        if (!dataUri) {
            return;
        }
        const { nodeId, endpointId } = this.props.camera;
        const a = document.createElement('a');
        a.href = dataUri;
        a.download = `snapshot-node${nodeId}-ep${endpointId}-${Date.now()}.${snapshotExtension(dataUri)}`;
        a.click();
    };

    private static renderResolutionSelect(args: {
        label: string;
        autoLabel: string;
        options: CameraResolution[];
        optionLabel: (resolution: CameraResolution) => string;
        selected: CameraResolution | null;
        onChange: (resolution: CameraResolution | null) => void;
    }): React.JSX.Element {
        return (
            <FormControl
                size="small"
                variant="standard"
                sx={{ minWidth: 140 }}
            >
                <InputLabel>{args.label}</InputLabel>
                <Select
                    value={resolutionOption(args.selected)}
                    onChange={e => args.onChange(parseResolutionOption(e.target.value))}
                >
                    <MenuItem value={resolutionOption(null)}>{args.autoLabel}</MenuItem>
                    {args.options.map(resolution => (
                        <MenuItem
                            key={resolutionOption(resolution)}
                            value={resolutionOption(resolution)}
                        >
                            {args.optionLabel(resolution)}
                        </MenuItem>
                    ))}
                </Select>
            </FormControl>
        );
    }

    private renderOverlayToggles(): React.JSX.Element | null {
        const { capabilities } = this.state;
        const watermark = hasCameraFeature(capabilities, 'Watermark');
        const osd = hasCameraFeature(capabilities, 'OnScreenDisplay');
        if (!watermark && !osd) {
            return null;
        }
        return (
            <>
                {watermark ? (
                    <FormControlLabel
                        control={
                            <Checkbox
                                size="small"
                                checked={this.state.watermarkEnabled}
                                onChange={e => this.update({ watermarkEnabled: e.target.checked })}
                            />
                        }
                        label={I18n.t('Watermark')}
                    />
                ) : null}
                {osd ? (
                    <FormControlLabel
                        control={
                            <Checkbox
                                size="small"
                                checked={this.state.osdEnabled}
                                onChange={e => this.update({ osdEnabled: e.target.checked })}
                            />
                        }
                        label={I18n.t('OSD')}
                    />
                ) : null}
            </>
        );
    }

    private renderStatus(): React.JSX.Element | null {
        const { streamState, closing } = this.state;
        let text: string | null = null;
        let error = false;
        if (closing) {
            text = I18n.t('Closing…');
        } else if (streamState === 'connecting') {
            text = I18n.t('Waiting for camera response…');
        } else if (streamState === 'error' && this.state.errorMessage) {
            text = this.state.errorMessage;
            error = true;
        } else if (streamState === 'idle' && this.state.capabilitiesError) {
            text = `${I18n.t('Camera capabilities unavailable')}: ${this.state.capabilitiesError}`;
            error = true;
        } else if (streamState === 'streaming' && this.state.talkError) {
            text = this.state.talkError;
            error = true;
        } else if (streamState === 'idle' && !this.props.camera.liveView) {
            text = I18n.t('This camera offers snapshots only');
        }
        if (text === null) {
            return null;
        }
        return (
            <Typography
                variant="body2"
                color={error ? 'error' : 'text.secondary'}
            >
                {text}
            </Typography>
        );
    }

    private renderTalkButton(): React.JSX.Element {
        const unavailable = microphoneUnavailableReason();
        const title =
            unavailable ??
            (this.stream.talkMutesPlayback ? I18n.t("The camera's audio is muted while talking (half duplex)") : '');
        return (
            <Tooltip title={title}>
                <span>
                    <Button
                        variant="outlined"
                        onClick={this.onToggleTalk}
                        disabled={unavailable !== null || this.state.talkBusy}
                        startIcon={this.state.talking ? <Mic /> : <MicOff />}
                    >
                        {this.state.talking ? I18n.t('Stop talking') : I18n.t('Talk')}
                    </Button>
                </span>
            </Tooltip>
        );
    }

    render(): React.JSX.Element {
        const { camera } = this.props;
        const { streamState, capabilities, closing } = this.state;
        const idleOrError = streamState === 'idle' || streamState === 'error';
        const canStart = camera.liveView && idleOrError;

        return (
            <Dialog
                open={!0}
                onClose={closing ? undefined : this.onClose}
                maxWidth="lg"
                fullWidth
            >
                <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <CameraAlt />
                    <span style={{ flexGrow: 1 }}>{cameraName(camera)}</span>
                    <IconButton
                        onClick={this.onClose}
                        disabled={closing}
                        aria-label={I18n.t('Close')}
                    >
                        <Close />
                    </IconButton>
                </DialogTitle>
                <DialogContent>
                    <Box
                        sx={{
                            position: 'relative',
                            width: '100%',
                            aspectRatio: '16 / 9',
                            backgroundColor: '#000',
                            borderRadius: 1,
                            overflow: 'hidden',
                        }}
                    >
                        <video
                            ref={this.videoRef}
                            autoPlay
                            playsInline
                            muted
                            style={{
                                width: '100%',
                                height: '100%',
                                objectFit: 'contain',
                                display: streamState === 'streaming' ? 'block' : 'none',
                            }}
                        />
                        {streamState === 'connecting' ? (
                            <Box
                                sx={{
                                    position: 'absolute',
                                    inset: 0,
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                }}
                            >
                                <CircularProgress />
                            </Box>
                        ) : null}
                        {this.state.snapshotDataUri ? (
                            <Box
                                sx={{
                                    position: 'absolute',
                                    right: 8,
                                    bottom: 8,
                                    width: '30%',
                                    border: '2px solid #fff',
                                    borderRadius: 1,
                                    overflow: 'hidden',
                                    backgroundColor: '#000',
                                }}
                            >
                                <img
                                    src={this.state.snapshotDataUri}
                                    alt={I18n.t('Snapshot')}
                                    title={
                                        this.state.snapshotSize
                                            ? `${I18n.t('Click to download')} (${this.state.snapshotSize.width}×${this.state.snapshotSize.height})`
                                            : I18n.t('Click to download')
                                    }
                                    style={{ width: '100%', display: 'block', cursor: 'pointer' }}
                                    onClick={this.onDownloadSnapshot}
                                />
                                <IconButton
                                    size="small"
                                    sx={{ position: 'absolute', top: 2, right: 2, color: '#fff' }}
                                    onClick={() => this.update({ snapshotDataUri: null })}
                                    aria-label={I18n.t('Close snapshot')}
                                >
                                    <Close fontSize="small" />
                                </IconButton>
                                {this.state.snapshotDegraded ? (
                                    <Tooltip title={I18n.t('Smaller than requested, because no encoder was free')}>
                                        <Chip
                                            size="small"
                                            color="warning"
                                            label={I18n.t('Degraded')}
                                            sx={{ position: 'absolute', left: 4, bottom: 4 }}
                                        />
                                    </Tooltip>
                                ) : null}
                            </Box>
                        ) : null}
                    </Box>
                    {this.state.snapshotError ? (
                        <Typography
                            variant="body2"
                            color="error"
                            sx={{ mt: 1 }}
                        >
                            {this.state.snapshotError}
                        </Typography>
                    ) : null}
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, mt: 1 }}>
                        {this.renderStatus()}
                        {streamState === 'streaming'
                            ? this.state.qualityBadges.map(badge => (
                                  <Tooltip
                                      key={badge.label}
                                      title={badge.detail}
                                  >
                                      <Chip
                                          size="small"
                                          label={badge.label}
                                      />
                                  </Tooltip>
                              ))
                            : null}
                    </Box>
                </DialogContent>
                <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
                    {canStart
                        ? CameraDialog.renderResolutionSelect({
                              label: I18n.t('Resolution'),
                              autoLabel: I18n.t('Auto (best)'),
                              options: videoResolutionOptions(capabilities),
                              optionLabel: r => I18n.t('Up to %s', `${r.width}×${r.height}`),
                              selected: this.state.resolution,
                              onChange: resolution => this.update({ resolution }),
                          })
                        : null}
                    {idleOrError && camera.snapshot
                        ? CameraDialog.renderResolutionSelect({
                              label: I18n.t('Snapshot'),
                              autoLabel: I18n.t('Auto'),
                              options: snapshotResolutionOptions(capabilities),
                              optionLabel: r => `${r.width}×${r.height}`,
                              selected: this.state.snapshotResolution,
                              onChange: snapshotResolution => this.update({ snapshotResolution }),
                          })
                        : null}
                    {idleOrError ? this.renderOverlayToggles() : null}
                    <Box sx={{ flexGrow: 1 }} />
                    {canStart ? (
                        <Button
                            variant="contained"
                            onClick={this.onStart}
                            disabled={this.state.capabilitiesLoading || closing}
                            startIcon={<PlayArrow />}
                        >
                            {streamState === 'error' ? I18n.t('Retry') : I18n.t('Start')}
                        </Button>
                    ) : null}
                    {streamState === 'connecting' || streamState === 'streaming' ? (
                        <Button
                            variant="contained"
                            onClick={this.onStop}
                            startIcon={<Stop />}
                        >
                            {I18n.t('End')}
                        </Button>
                    ) : null}
                    {streamState === 'streaming' ? (
                        <Button
                            variant="outlined"
                            onClick={this.onToggleMute}
                            startIcon={this.state.muted ? <VolumeOff /> : <VolumeUp />}
                        >
                            {this.state.muted ? I18n.t('Unmute') : I18n.t('Mute')}
                        </Button>
                    ) : null}
                    {streamState === 'streaming' && this.state.talkAvailable ? this.renderTalkButton() : null}
                    {camera.snapshot ? (
                        <Button
                            variant="outlined"
                            onClick={this.onSnapshot}
                            disabled={this.state.snapshotBusy || this.state.capabilitiesLoading || closing}
                            startIcon={this.state.snapshotBusy ? <CircularProgress size={16} /> : <CameraAlt />}
                        >
                            {I18n.t('Snapshot')}
                        </Button>
                    ) : null}
                </DialogActions>
            </Dialog>
        );
    }
}
