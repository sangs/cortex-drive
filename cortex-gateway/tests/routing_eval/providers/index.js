'use strict';
/** Provider registry: adding a provider is one row. Each module: { name, paid, prepare(opts, env) → instance }. */
const REGISTRY = Object.freeze({
    routing_v2: require('./routing_v2.js'),   // baseline, free, offline
    own: require('./own.js'),                 // option 2, precomputed embeddings
    jev: require('./jev.js'),                 // option 3, paid, guarded
});

module.exports = { REGISTRY, names: () => Object.keys(REGISTRY) };
