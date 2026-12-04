// Ported from matter-js/matterjs-server (@matter-server/ws-controller) tests, Apache-2.0,
// Copyright 2025-2026 Open Home Foundation.

import { expect } from 'chai';
import { Millis, Observable } from '@matter/main';
import type {
    BorderRouterEntry,
    DiagnosticResponse,
    DiagnosticSource,
    QueryMulticastHandle,
    ThreadNetworkCredentials,
} from '@matter/thread-br-client';
import {
    ThreadDiagnosticsService,
    type ThreadDiagnosticsBatch,
    type ThreadDiagnosticsServiceOpts,
} from '../src/matter/ThreadDiagnosticsService';
import { serializeBatch } from '../src/matter/serializeBatch';

const EXT_PAN_BYTES = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
const EXT_PAN_HEX_LOWER = '1122334455667788';

const FAST_TIMING = {
    windowMs: 20,
    firstBatchMs: 5,
    debounceMs: 5,
    restProbeTimeoutMs: 20,
};

const SAMPLE_NODE: DiagnosticResponse = {
    extMacAddress: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    rloc16: 0x0400,
    unknown: [],
};

function makeBr(): BorderRouterEntry {
    return {
        extAddressHex: 'AAAAAAAAAAAAAAAA',
        extendedPanIdHex: EXT_PAN_HEX_LOWER.toUpperCase(),
        networkName: 'OpenThread',
        addresses: ['fd00::1'],
        sources: ['meshcop'],
        lastSeen: 0,
    };
}

function makeCreds(): ThreadNetworkCredentials {
    return {
        extPanId: EXT_PAN_BYTES.slice(),
        networkName: 'OpenThread',
        pskc: new Uint8Array(16),
        activeTimestamp: 0n,
    };
}

function borderRouters(brs: BorderRouterEntry[]): ThreadDiagnosticsServiceOpts['borderRouters'] {
    return {
        list: () => brs.map(b => ({ ...b, sources: [...b.sources], addresses: [...b.addresses] })),
        events: {
            added: new Observable<[BorderRouterEntry]>(),
            updated: new Observable<[BorderRouterEntry]>(),
            removed: new Observable<[BorderRouterEntry]>(),
        },
    };
}

/** Multicast handle that emits `nodes`, then resolves `done` unless `keepOpen` is set. */
function scriptedHandle(nodes: DiagnosticResponse[], keepOpen = false): QueryMulticastHandle {
    const onNode = new Observable<[DiagnosticResponse]>();
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => {
        resolveDone = resolve;
    });
    setTimeout(() => {
        for (const node of nodes) {
            onNode.emit(node);
        }
        if (!keepOpen) {
            resolveDone();
        }
    }, 0);
    return { onNode, onError: new Observable<[Error]>(), done, close: async () => resolveDone() };
}

function meshcopSource(handle: () => QueryMulticastHandle): DiagnosticSource {
    return {
        kind: 'meshcop',
        canQuery: () => true,
        queryUnicast: async () => ({ unknown: [] }),
        queryMulticast: handle,
        resetCounters: async () => {},
    };
}

function makeService(
    cacheTtlMs: number,
    brs: BorderRouterEntry[],
    handle: () => QueryMulticastHandle,
): ThreadDiagnosticsService {
    return new ThreadDiagnosticsService({
        ...FAST_TIMING,
        cacheTtlMs,
        borderRouters: borderRouters(brs),
        credentials: { getCredentials: () => makeCreds() },
        makeRestSource: () => meshcopSource(handle),
        probeRest: async () => null,
        makeMeshcopSource: async () => ({ source: meshcopSource(handle), close: async () => {} }),
    });
}

function batch(overrides: Partial<ThreadDiagnosticsBatch> = {}): ThreadDiagnosticsBatch {
    return {
        extPanIdHex: 'aabbccddeeff0011',
        networkName: 'TestNet',
        collectedAt: 1_000,
        source: 'meshcop',
        nodes: [],
        ...overrides,
    };
}

describe('serializeBatch lifetime', () => {
    it('uppercases the extPanId for the wire', () => {
        expect(serializeBatch(batch()).extPanIdHex).to.equal('AABBCCDDEEFF0011');
    });

    it('carries the remaining lifetime when one is given', () => {
        expect(serializeBatch(batch(), Millis(42_000)).expiresInMs).to.equal(42_000);
    });

    it('omits the lifetime for a batch that never expires', () => {
        const wire = serializeBatch(batch({ partialReason: 'border_router_unreachable' }), undefined);
        expect('expiresInMs' in wire).to.equal(false);
        expect(wire.partialReason).to.equal('border_router_unreachable');
    });
});

describe('ThreadDiagnosticsService cache TTL', () => {
    it('remainingTtl counts down from the cache TTL by the age of the batch', () => {
        const service = makeService(60_000, [], () => scriptedHandle([]));
        const remaining = service.remainingTtl(batch({ collectedAt: Date.now() - 10_000 }));
        expect(remaining).to.not.equal(undefined);
        if (remaining !== undefined) {
            expect(Millis.of(remaining)).to.be.within(49_000, 50_000);
        }
    });

    it('remainingTtl is absent for a terminal partial and present while a query still collects', () => {
        const service = makeService(60_000, [], () => scriptedHandle([]));
        expect(service.remainingTtl(batch({ partialReason: 'border_router_unreachable' }))).to.equal(undefined);
        const stillCollecting = new Array<ThreadDiagnosticsBatch['partialReason']>(
            'in_progress',
            'meshcop_no_responses_yet',
            'rest_no_responses_yet',
        );
        for (const partialReason of stillCollecting) {
            expect(service.remainingTtl(batch({ partialReason, collectedAt: Date.now() })), partialReason).to.not.equal(
                undefined,
            );
        }
    });

    it('listCached serves a complete batch within the cache TTL', async () => {
        const service = makeService(60_000, [makeBr()], () => scriptedHandle([SAMPLE_NODE]));

        const fetched = await service.getOrFetch(EXT_PAN_HEX_LOWER);
        expect(fetched, 'fetched batch').to.not.equal(undefined);
        expect(fetched?.partialReason).to.equal(undefined);
        const cached = service.listCached();
        expect(cached).to.have.lengthOf(1);
        expect(cached[0].nodes).to.have.lengthOf(1);
        await service.stop();
    });

    it('remainingTtl clamps at zero once a batch is past the TTL', () => {
        const service = makeService(1_000, [], () => scriptedHandle([]));
        const remaining = service.remainingTtl(batch({ collectedAt: Date.now() - 5_000 }));
        expect(remaining !== undefined && Millis.of(remaining)).to.equal(0);
    });

    it('listCached withholds a complete batch once it is past the cache TTL', async () => {
        const service = makeService(0, [makeBr()], () => scriptedHandle([SAMPLE_NODE]));

        const fetched = await service.getOrFetch(EXT_PAN_HEX_LOWER);
        expect(fetched?.partialReason).to.equal(undefined);
        expect(service.listCached()).to.have.lengthOf(0);
        await service.stop();
    });

    it('listCached withholds a streaming snapshot past the cache TTL', async () => {
        const service = new ThreadDiagnosticsService({
            windowMs: 800,
            firstBatchMs: 20,
            debounceMs: 10,
            cacheTtlMs: 0,
            borderRouters: borderRouters([makeBr()]),
            credentials: { getCredentials: () => makeCreds() },
            makeRestSource: () => meshcopSource(() => scriptedHandle([])),
            probeRest: async () => null,
            makeMeshcopSource: async () => ({
                source: meshcopSource(() => scriptedHandle([SAMPLE_NODE], true)),
                close: async () => {},
            }),
        });

        const first = await service.getOrFetch(EXT_PAN_HEX_LOWER);
        expect(first?.partialReason).to.equal('in_progress');
        expect(service.listCached()).to.have.lengthOf(0);
        await service.stop();
    });

    it('listCached keeps a terminal partial batch past the cache TTL', async () => {
        const service = makeService(0, [], () => scriptedHandle([]));

        const fetched = await service.getOrFetch(EXT_PAN_HEX_LOWER);
        expect(fetched?.partialReason).to.equal('border_router_unreachable');
        expect(service.listCached()).to.have.lengthOf(1);
        await service.stop();
    });
});
