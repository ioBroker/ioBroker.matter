import config from '@iobroker/ox-config';

export default {
    ...config,
    ignorePatterns: [
        '.*/',
        'admin/',
        'test/',
        'build/',
        'tasks.ts',
        'tmp/',
        // Copied unchanged from matterjs-server, so updates stay a plain copy
        'src/matter/custom-clusters/',
    ],
    rules: {
        'jsdoc/require-param': 'off',
        'typescript/no-require-imports': 'off',
    },
};
