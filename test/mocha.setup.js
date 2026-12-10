process.on('unhandledRejection', r => {
    throw r;
});

// The custom cluster sources import each other as `./x.js`, which exists only after the build; tests run the `.ts` files
const Module = require('node:module');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    try {
        return resolveFilename.call(this, request, ...rest);
    } catch (error) {
        if (request.startsWith('.') && request.endsWith('.js')) {
            return resolveFilename.call(this, `${request.slice(0, -3)}.ts`, ...rest);
        }
        throw error;
    }
};
