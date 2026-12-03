import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageLayout } from '../src/matter/storageLayout';

/** Mirrors production: the target is a sibling of the instance data directory, not a child of it. */
let root: string;
let dataDir: string;
let cacheDir: string;
let customOtaDir: string;

function makeLog(): StorageLayout.Log & { warnings: string[]; errors: string[] } {
    const warnings = new Array<string>();
    const errors = new Array<string>();
    return {
        info: () => {},
        debug: () => {},
        warn: message => {
            warnings.push(message);
        },
        error: message => {
            errors.push(message);
        },
        warnings,
        errors,
    };
}

/** Builds an instance data directory holding the node store plus the directories that must move out. */
function makeDataDir(): string {
    const dir = join(root, 'matter.0');
    mkdirSync(dir);
    dataDir = dir;
    writeFileSync(join(dataDir, 'nodes.peer1.endpoints.0.29.0'), '{}');
    writeFileSync(join(dataDir, 'node-15398113178295236884.0.29.0'), '{}');
    mkdirSync(join(dataDir, 'ns-ota'));
    writeFileSync(join(dataDir, 'ns-ota', 'bin.130a.50.prod.9082'), 'superseded image');
    mkdirSync(join(dataDir, 'ota'));
    writeFileSync(join(dataDir, 'ota', 'bin.130a.50.prod.9082'), 'current image');
    mkdirSync(join(dataDir, 'custom-ota'));
    writeFileSync(join(dataDir, 'custom-ota', 'my-image.ota'), 'hand imported');
    mkdirSync(join(dataDir, 'ns-vendors'));
    writeFileSync(join(dataDir, 'ns-vendors', 'vendors'), '[]');
    return dir;
}

describe('StorageLayout.customOtaPath', () => {
    const legacyDir = join('/data', 'matter.0', 'custom-ota');
    const defaultDir = join('/data', 'matter.0.custom-ota');

    it('uses the default folder when nothing is configured', () => {
        strictEqual(StorageLayout.customOtaPath('', legacyDir, defaultDir, false), defaultDir);
        strictEqual(StorageLayout.customOtaPath(undefined, legacyDir, defaultDir, true), defaultDir);
    });

    it('reads the former default as the new one once its folder was moved', () => {
        strictEqual(StorageLayout.customOtaPath(`${legacyDir}/`, legacyDir, defaultDir, false), defaultDir);
    });

    it('keeps a folder inside the former default at the same place below the new one', () => {
        strictEqual(
            StorageLayout.customOtaPath(join(legacyDir, 'vendor'), legacyDir, defaultDir, false),
            join(defaultDir, 'vendor'),
        );
    });

    it('does not take a sibling whose name only starts like the former default', () => {
        strictEqual(StorageLayout.customOtaPath(`${legacyDir}-old`, legacyDir, defaultDir, false), `${legacyDir}-old`);
    });

    it('keeps the former default while its folder could not be moved', () => {
        strictEqual(StorageLayout.customOtaPath(legacyDir, legacyDir, defaultDir, true), legacyDir);
    });

    it('compares case-insensitively on Windows only', () => {
        const typed = join('/DATA', 'Matter.0', 'Custom-OTA', 'Vendor');
        const onPlatform = (platform: NodeJS.Platform): string => {
            const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
            Object.defineProperty(process, 'platform', { value: platform });
            try {
                return StorageLayout.customOtaPath(typed, legacyDir, defaultDir, false);
            } finally {
                Object.defineProperty(process, 'platform', original);
            }
        };

        strictEqual(onPlatform('linux'), typed);
        strictEqual(onPlatform('win32'), join(defaultDir, 'Vendor'));
    });

    it('keeps any other configured folder', () => {
        strictEqual(StorageLayout.customOtaPath('/media/ota', legacyDir, defaultDir, false), '/media/ota');
    });
});

describe('StorageLayout.relocate', () => {
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'iobroker-matter-layout-'));
        dataDir = makeDataDir();
        cacheDir = join(root, 'matter.0.cache');
        customOtaDir = join(root, 'matter.0.custom-ota');
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('leaves the controller node store in place', async () => {
        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir }, makeLog());

        ok(existsSync(join(dataDir, 'nodes.peer1.endpoints.0.29.0')));
        ok(existsSync(join(dataDir, 'node-15398113178295236884.0.29.0')));
    });

    it('moves the namespace directories without touching their content', async () => {
        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir }, makeLog());

        ok(!existsSync(join(dataDir, 'ota')));
        ok(!existsSync(join(dataDir, 'ns-vendors')));
        strictEqual(readFileSync(join(cacheDir, 'ota', 'bin.130a.50.prod.9082'), 'utf8'), 'current image');
        strictEqual(readFileSync(join(cacheDir, 'ns-vendors', 'vendors'), 'utf8'), '[]');
    });

    it('gives hand-imported OTA images a folder of their own, outside the cache', async () => {
        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir }, makeLog());

        strictEqual(readFileSync(join(customOtaDir, 'my-image.ota'), 'utf8'), 'hand imported');
        ok(!existsSync(join(cacheDir, 'custom-ota')));
        ok(!existsSync(join(dataDir, 'custom-ota')));
    });

    it('drops the pre-0.17 OTA copy instead of moving it', async () => {
        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir }, makeLog());

        ok(!existsSync(join(dataDir, 'ns-ota')));
        ok(!existsSync(join(cacheDir, 'ns-ota')));
    });

    it('is a silent no-op on a second run', async () => {
        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir }, makeLog());
        const log = makeLog();

        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir }, log);

        deepStrictEqual(log.warnings, []);
        strictEqual(readFileSync(join(cacheDir, 'ota', 'bin.130a.50.prod.9082'), 'utf8'), 'current image');
    });

    it('leaves a target that already holds data untouched, and says so', async () => {
        const target = cacheDir;
        mkdirSync(join(target, 'ota'), { recursive: true });
        writeFileSync(join(target, 'ota', 'bin.fff1.8004.test.1'), 'only at the target');
        const log = makeLog();

        await StorageLayout.relocate(dataDir, { cacheDir: target, customOtaDir }, log);

        // Merging the two would have to decide which copy wins, so both are kept and the user decides
        strictEqual(readFileSync(join(dataDir, 'ota', 'bin.130a.50.prod.9082'), 'utf8'), 'current image');
        strictEqual(readFileSync(join(target, 'ota', 'bin.fff1.8004.test.1'), 'utf8'), 'only at the target');
        ok(!existsSync(join(target, 'ota', 'bin.130a.50.prod.9082')));
        strictEqual(log.errors.length, 1);
        ok(log.errors[0].includes('"ota"'));
    });

    it('does not delete a subdirectory of the source it did not move', async () => {
        const target = customOtaDir;
        mkdirSync(join(dataDir, 'custom-ota', 'vendor'), { recursive: true });
        writeFileSync(join(dataDir, 'custom-ota', 'vendor', 'image.bin'), 'hand imported');
        mkdirSync(join(target, 'vendor'), { recursive: true });

        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir: target }, makeLog());

        strictEqual(readFileSync(join(dataDir, 'custom-ota', 'vendor', 'image.bin'), 'utf8'), 'hand imported');
    });

    it('preserves a directory it cannot move and says so loudly', async () => {
        const target = cacheDir;
        mkdirSync(target, { recursive: true });
        // A file where the directory should go
        writeFileSync(join(target, 'ota'), 'in the way');
        const log = makeLog();

        await StorageLayout.relocate(dataDir, { cacheDir: target, customOtaDir }, log);

        strictEqual(readFileSync(join(dataDir, 'ota', 'bin.130a.50.prod.9082'), 'utf8'), 'current image');
        strictEqual(log.errors.length, 1);
        ok(log.errors[0].includes('"ota"'));
        ok(log.errors[0].includes(target));
    });

    it('moves the certificate namespace into the cache', async () => {
        mkdirSync(join(dataDir, 'ns-certificates'));
        writeFileSync(join(dataDir, 'ns-certificates', 'paa'), 'certificate');

        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir }, makeLog());

        ok(!existsSync(join(dataDir, 'ns-certificates')));
        strictEqual(readFileSync(join(cacheDir, 'ns-certificates', 'paa'), 'utf8'), 'certificate');
    });

    it('treats an existing but empty target directory as taken', async () => {
        mkdirSync(join(cacheDir, 'ota'), { recursive: true });
        const log = makeLog();

        await StorageLayout.relocate(dataDir, { cacheDir, customOtaDir }, log);

        strictEqual(readFileSync(join(dataDir, 'ota', 'bin.130a.50.prod.9082'), 'utf8'), 'current image');
        deepStrictEqual(readdirSync(join(cacheDir, 'ota')), []);
        strictEqual(log.errors.length, 1);
        ok(log.errors[0].includes('"ota"'));
    });

    it('warns and reports every directory it fails to move', async () => {
        writeFileSync(join(root, 'blocker'), 'a file where the cache folder should be created');
        const blockedCacheDir = join(root, 'blocker', 'cache');
        const log = makeLog();

        await StorageLayout.relocate(dataDir, { cacheDir: blockedCacheDir, customOtaDir }, log);

        strictEqual(log.warnings.length, 2);
        ok(log.warnings.every(warning => warning.includes('Can not move storage directory')));
        strictEqual(log.errors.length, 1);
        ok(log.errors[0].includes('"ota"') && log.errors[0].includes('"ns-vendors"'));
        ok(existsSync(join(dataDir, 'ota')) && existsSync(join(dataDir, 'ns-vendors')));
        // The directory that could be moved still was
        strictEqual(readFileSync(join(customOtaDir, 'my-image.ota'), 'utf8'), 'hand imported');
    });
});

describe('StorageLayout.removeLeftoverLocks', () => {
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'matter-locks-'));
        dataDir = join(root, 'matter.0');
        cacheDir = join(root, 'matter.0.cache');
        mkdirSync(dataDir);
        mkdirSync(join(cacheDir, 'ota'), { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('removes the lock and pid files left in the storages and below them, with a warning each', async () => {
        writeFileSync(join(dataDir, 'matter.lock'), '');
        writeFileSync(join(dataDir, 'matter.pid'), '2087 228c20699dd9506e');
        writeFileSync(join(cacheDir, 'ota', 'matter.lock'), '');
        writeFileSync(join(cacheDir, 'ota', 'matter.pid'), '3751 228c20699dd9506e');
        writeFileSync(join(cacheDir, 'ota', 'driver.json'), '{}');
        const log = makeLog();

        await StorageLayout.removeLeftoverLocks([dataDir, cacheDir], log);

        deepStrictEqual(readdirSync(dataDir), []);
        deepStrictEqual(readdirSync(join(cacheDir, 'ota')), ['driver.json']);
        strictEqual(log.warnings.length, 2);
        ok(log.warnings.some(warning => warning.includes('pid 2087')));
        ok(log.warnings.some(warning => warning.includes('pid 3751')));
    });

    it('removes a lock without a pid file, and leaves a pid file without a lock alone', async () => {
        writeFileSync(join(dataDir, 'matter.lock'), '');
        writeFileSync(join(cacheDir, 'ota', 'matter.pid'), '3751 228c20699dd9506e');
        const log = makeLog();

        await StorageLayout.removeLeftoverLocks([dataDir, cacheDir], log);

        deepStrictEqual(readdirSync(dataDir), []);
        deepStrictEqual(readdirSync(join(cacheDir, 'ota')), ['matter.pid']);
        deepStrictEqual(log.warnings.length, 1);
        ok(log.warnings[0].includes('pid unknown'));
    });

    it('does nothing for storages without a lock and for a directory that does not exist', async () => {
        writeFileSync(join(dataDir, 'nodes.peer1.endpoints.0.29.0'), '{}');
        const log = makeLog();

        await StorageLayout.removeLeftoverLocks([dataDir, join(root, 'missing')], log);

        deepStrictEqual(readdirSync(dataDir), ['nodes.peer1.endpoints.0.29.0']);
        deepStrictEqual(log.warnings, []);
    });
});
