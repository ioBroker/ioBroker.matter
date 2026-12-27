import { reactConfig } from '@iobroker/ox-config';

export default {
    ...reactConfig,
    // Oxlint accepts options only in the root config
    options: undefined,
    ignorePatterns: ['build/', 'src/serviceWorker.js', 'vite.config.mjs'],
    rules: {
        'jsdoc/require-param': 'off',
        'no-eval': 'warn',
        'no-extend-native': 'warn',
        'no-new-func': 'warn',
    },
};
