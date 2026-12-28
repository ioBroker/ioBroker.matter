import config from '@iobroker/ox-config/oxfmt.config.mjs';

export default {
    ...config,
    ignorePatterns: [
        ...config.ignorePatterns,
        '.*/',
        'admin/',
        'test/',
        'build/',
        'tasks.ts',
        'tmp/',
        'src-admin/build/',
        'src-admin/vite.config.mjs',
        // Copied unchanged from matterjs-server, so updates stay a plain copy
        'src/matter/custom-clusters/',
    ],
};
