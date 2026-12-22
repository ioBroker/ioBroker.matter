/**
 * @license
 * Copyright 2025-2026 Open Home Foundation
 * SPDX-License-Identifier: Apache-2.0
 */

// Ported from matterjs-server, packages/ble-proxy (commit 8e5c5ea). Its BleProxyHandler without the HTTP part, for any kind of link.

import { Logger, Minutes, Observable, Time, Timestamp } from "@matter/main";
import type { BleProxyLink } from "./BleProxyLink";
import {
    BleProxyCommand,
    BleProxyCommandError,
    BleProxyErrorCode,
    type BleProxyErrorCodeValue,
    BleProxyEvent,
    type DeviceDiscoveredData,
    isDeviceDiscoveredData,
    type StartScanArgs,
} from "./BleProxyProtocol";

const logger = Logger.get("BleProxyHub");

/**
 * Age after which an ownership entry is dropped when a new scan starts. The entry ages like the BLE scanner's record for
 * a client without listening time: from the later of its last report and the end of the last scan, so it never expires
 * while the scanner still offers the device.
 */
const OWNER_MAX_AGE = Minutes(15);

function isErrorCode(err: unknown, code: BleProxyErrorCodeValue): boolean {
    return err instanceof BleProxyCommandError && err.code === code;
}

/**
 * The BLE proxies the controller can use.
 *
 * Accepts any number of links, broadcasts scan commands to all of them, and
 * tracks which link owns each discovered peripheral so that per-peripheral
 * traffic routes to a single link.
 */
export class BleProxyHub {
    #connections = new Set<BleProxyLink>();
    #closed = false;

    /** Active scan intent + args, so clients joining mid-scan can be synced. */
    #scanActive = false;
    #scanArgs?: StartScanArgs;
    #scanStoppedAt?: Timestamp;
    /** Connections currently told to scan, for aggregate `scanStopped`. */
    #scanning = new Set<BleProxyLink>();
    readonly #warnedInvalidDiscovery = new WeakSet<BleProxyLink>();

    /** address -> owning connection, every connection that has seen it, and when it was last reported. */
    #owners = new Map<
        string,
        { owner: BleProxyLink; seers: Set<BleProxyLink>; lastReportedAt: Timestamp }
    >();

    /** Emitted whenever a link is added. */
    readonly connectionEstablished = new Observable<[]>();
    /** Emitted for each `device_discovered`, after ownership is updated. */
    readonly deviceDiscovered = new Observable<[data: DeviceDiscoveredData, connection: BleProxyLink]>();
    /** Emitted once no connection is scanning anymore. */
    readonly scanStopped = new Observable<[reason: string]>();

    get connected(): boolean {
        for (const c of this.#connections) {
            if (c.connected) return true;
        }
        return false;
    }

    /** Takes over a link that is ready for commands. It leaves the hub when it closes. */
    add(connection: BleProxyLink): void {
        if (this.#closed) {
            connection.close();
            return;
        }
        this.#connections.add(connection);
        connection.eventReceived.on((event, data) => this.#onConnectionEvent(connection, event, data));
        connection.closed.on(() => this.#onConnectionClosed(connection));
        this.#onReady(connection);
    }

    /** Closes all links; later ones are closed at once. */
    close(): void {
        this.#closed = true;
        for (const connection of [...this.#connections]) {
            connection.close();
        }
        this.#connections.clear();
        this.#scanning.clear();
        this.#owners.clear();
    }

    /**
     * Returns the connected connection that owns `address`. An owner that is no longer connected but whose close has
     * not been processed yet hands ownership to a connected seer, so the peripheral stays reachable meanwhile.
     */
    getOwner(address: string): BleProxyLink | undefined {
        const entry = this.#owners.get(address);
        if (entry === undefined) return undefined;
        if (!entry.owner.connected) {
            const seer = this.#connectedSeer(entry.seers);
            if (seer === undefined) return undefined;
            entry.owner = seer;
        }
        return entry.owner;
    }

    #connectedSeer(seers: Set<BleProxyLink>): BleProxyLink | undefined {
        for (const seer of seers) {
            if (seer.connected) return seer;
        }
        return undefined;
    }

    async startScan(args: StartScanArgs): Promise<void> {
        if (!this.#scanActive) {
            this.#forgetUnreportedOwners();
        }
        this.#scanActive = true;
        this.#scanArgs = args;
        const sends = new Array<Promise<unknown>>();
        for (const connection of this.#connections) {
            if (connection.connected) {
                this.#scanning.add(connection);
                sends.push(
                    connection.sendCommand(BleProxyCommand.StartScan, args).catch(err => {
                        this.#onStartScanRejected(connection, err);
                    }),
                );
            }
        }
        await Promise.all(sends);
    }

    async stopScan(): Promise<void> {
        this.#scanActive = false;
        this.#scanStoppedAt = Time.nowUs;
        const sends = new Array<Promise<unknown>>();
        for (const connection of this.#connections) {
            if (connection.connected) {
                sends.push(
                    connection.sendCommand(BleProxyCommand.StopScan).catch(err => {
                        if (isErrorCode(err, BleProxyErrorCode.NotScanning)) {
                            logger.debug(`[${connection.id}] was not scanning`);
                            return;
                        }
                        logger.warn(`[${connection.id}] Failed to stop scan:`, err);
                    }),
                );
            }
        }
        this.#scanning.clear();
        await Promise.all(sends);
    }

    #onReady(connection: BleProxyLink): void {
        this.connectionEstablished.emit();
        if (this.#scanActive && this.#scanArgs) {
            this.#scanning.add(connection);
            connection.sendCommand(BleProxyCommand.StartScan, this.#scanArgs).catch(err => {
                this.#onStartScanRejected(connection, err);
            });
        }
    }

    #onConnectionEvent(connection: BleProxyLink, event: string, data: Record<string, unknown>): void {
        if (event === BleProxyEvent.DeviceDiscovered) {
            if (isDeviceDiscoveredData(data)) {
                this.#onDeviceDiscovered(connection, data);
            } else if (this.#warnedInvalidDiscovery.has(connection)) {
                logger.debug(`[${connection.id}] Ignored an invalid device_discovered event:`, data);
            } else {
                // A broken proxy sends every advertisement like this, so only the first one is a warning
                this.#warnedInvalidDiscovery.add(connection);
                logger.warn(`[${connection.id}] Ignored an invalid device_discovered event:`, data);
            }
        } else if (event === BleProxyEvent.ScanStopped) {
            this.#markNotScanning(connection, typeof data.reason === "string" ? data.reason : "unknown");
        }
    }

    #onStartScanRejected(connection: BleProxyLink, err: unknown): void {
        // `already_scanning` means the client is scanning. A client that cannot re-arm keeps the
        // parameters of its running scan, so this is only equivalent while the args do not change.
        if (isErrorCode(err, BleProxyErrorCode.AlreadyScanning)) {
            logger.debug(`[${connection.id}] was already scanning`);
            return;
        }
        logger.warn(`[${connection.id}] Failed to start scan:`, err);
        this.#markNotScanning(connection, "start scan failed");
    }

    /** Drop a connection from the scanning set; emit aggregate scanStopped once none remain. */
    #markNotScanning(connection: BleProxyLink, reason: string): void {
        if (!this.#scanning.delete(connection)) {
            return;
        }
        if (this.#scanning.size === 0) {
            this.scanStopped.emit(reason);
        }
    }

    #onDeviceDiscovered(connection: BleProxyLink, data: DeviceDiscoveredData): void {
        let entry = this.#owners.get(data.address);
        if (!entry) {
            entry = { owner: connection, seers: new Set([connection]), lastReportedAt: Time.nowUs };
            this.#owners.set(data.address, entry);
        } else {
            entry.seers.add(connection);
            entry.lastReportedAt = Time.nowUs;
            if (!entry.owner.connected) {
                entry.owner = connection;
            }
        }
        logger.debug(
            `[${connection.id}] device_discovered ${data.address} rssi=${data.rssi ?? "n/a"} seers=${entry.seers.size} isOwner=${entry.owner === connection}`,
        );
        this.deviceDiscovered.emit(data, connection);
    }

    #forgetUnreportedOwners(): void {
        const now = Time.nowUs;
        if (this.#scanStoppedAt !== undefined && Timestamp.delta(this.#scanStoppedAt, now) <= OWNER_MAX_AGE) {
            return;
        }
        for (const [address, { lastReportedAt }] of this.#owners) {
            if (Timestamp.delta(lastReportedAt, now) > OWNER_MAX_AGE) {
                this.#owners.delete(address);
            }
        }
    }

    #onConnectionClosed(connection: BleProxyLink): void {
        this.#connections.delete(connection);
        this.#markNotScanning(connection, "client disconnected");

        for (const [address, entry] of this.#owners) {
            entry.seers.delete(connection);
            if (entry.owner === connection) {
                const next = this.#connectedSeer(entry.seers);
                if (next) {
                    entry.owner = next;
                    logger.info(`Reassigned ownership of ${address} to [${next.id}]`);
                } else {
                    this.#owners.delete(address);
                }
            }
        }
    }
}
