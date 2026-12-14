'use strict';
/**
 * Adds the delexicalised text to evaluation items, using the static entity catalog as the owner's routing lookups
 * (the same stand-in evaluate.js uses). Offline. Shared by provider_compare.js and own/compute_embeddings.js.
 */
process.env.ENABLE_DOCUMENT_DOMAIN = process.env.ENABLE_DOCUMENT_DOMAIN || 'true';   // as in production

function delexItems(items) {
    const { buildRoutingLookups } = require('../../utils/intent_classifier.js');
    const { delexicalise } = require('../../utils/delexicalise.js');
    const lookups = buildRoutingLookups(require('../../config/entity_catalog.json'));
    return items.map(it => ({ ...it, text: delexicalise(it.q, lookups).text }));
}

module.exports = { delexItems };
