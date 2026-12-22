import config from '@iobroker/eslint-config';

export default [
    ...config,
    {
        languageOptions: {
            parserOptions: {
                projectService: {
                    allowDefaultProject: ['*.mjs', 'examples/*/*.mjs'],
                },
                tsconfigRootDir: import.meta.dirname,
            },
        },
    },
    {
        ignores: [
            'src-admin/**/*',
            'admin/**/*',
            'node_modules/**/*',
            'test/**/*',
            'build/**/*',
            'tasks.ts',
            'tmp/**/*',
            // Copied unchanged from matterjs-server, so updates stay a plain copy
            'src/matter/custom-clusters/**/*',
            // Ported from there with few changes, for the same reason
            'src/matter/ble-proxy/BleProxy{Connection,Hub,Protocol}.ts',
            'src/matter/ble-proxy/ProxyBle*.ts',
            '.**/*',
        ],
    },
    {
        // disable temporary the rule 'jsdoc/require-param' and enable 'jsdoc/require-jsdoc'
        rules: {
            'jsdoc/require-jsdoc': 'off',
            'jsdoc/require-param': 'off',

            '@typescript-eslint/no-require-imports': 'off',
        },
    },
];
