const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
    {
        ignores: ['vendor/**', 'node_modules/**', 'tmp/**']
    },
    {
        files: ['*.js', 'scripts/**/*.js', 'tests/**/*.js'],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'script',
            globals: {
                ...globals.browser,
                ...globals.node
            }
        },
        rules: {
            ...js.configs.recommended.rules,
            'no-undef': 'off',
            'no-unused-vars': 'off',
            'no-empty': 'off',
            'no-useless-assignment': 'off',
            'no-redeclare': 'off',
            'no-async-promise-executor': 'off',
            'no-control-regex': 'off'
        }
    },
    {
        files: ['server.js'],
        rules: {
            'no-undef': 'error'
        }
    },
    {
        files: ['app.js', 'shared.js', 'webrtc.js', 'hosted-drop.js', 'activity-tracker.js', 'lofi-radio.js'],
        rules: {
            'no-undef': 'off',
            'no-unused-vars': 'warn'
        }
    },
    {
        files: ['scripts/**/*.js', 'tests/**/*.js'],
        rules: {
            'no-undef': 'error',
            'no-unused-vars': 'error'
        }
    }
];
