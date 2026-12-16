'use strict';
/**
 * Person name variants for routing (design 2026-12-15 §3.2c, owner decision D-67b). One shared function, read by
 * buildRoutingLookups(); the catalog builder (src/mcp_server/entity_catalog.py) only carries data (name, aliases), so
 * Python and JS never each hold an algorithm.
 *
 * Variants of one visible Person:
 *   - each name part of at least PERSON_NAME_PART_MIN_CHARS letters (first, last, middle: as before);
 *   - each explicit alias (Person.aliases, set only by seed / ingest): letters only, at least alias_min_chars;
 *     a shorter or malformed alias is skipped and logged [ENTCAT-ALIAS] (fail loudly);
 *   - honorific + last name, ONLY for a last name shorter than the part minimum ("Ms. Li"): a longer last name already
 *     matches as a part ("Ms. Ramadurai" works through "Ramadurai"), so no separate variant.
 * Honorifics and limits are data (config/person_name_variants.json). Matching is case- and punctuation-insensitive
 * (`Ms` = `Ms.`), whole word. A variant owned by more than one visible person is shared: the existing person clarify asks
 * which one (routing_v2.js); never a guess.
 */
const CFG = require('../config/person_name_variants.json');

const LOG_TAG = 'ENTCAT-ALIAS';
const LETTERS_ONLY = /^[\p{L}][\p{L} '’-]*$/u;
const letterCount = s => [...s].filter(c => /\p{L}/u.test(c)).length;
const logged = new Set();
function logOnce(log, message) {
    if (logged.has(message)) return;
    logged.add(message);
    log.warn(`[${LOG_TAG}] ${message}`);
}

/** Normalised variant key: lower case, honorific periods removed, single spaces. */
const normalise = s => String(s).toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();

/**
 * @param {{name: string, aliases?: string[]}} entry
 * @param {number} partMinChars  PERSON_NAME_PART_MIN_CHARS
 * @returns {string[]} normalised variant keys (unique), not including the full name (matched separately)
 */
function variantsOf(entry, partMinChars, log = console) {
    const out = new Set();
    const parts = entry.name.split(/\s+/);
    for (const part of parts) {
        if (letterCount(part) >= partMinChars && /^\p{L}+$/u.test(part)) out.add(normalise(part));
    }
    for (const alias of entry.aliases || []) {
        const a = String(alias || '').trim();
        if (!LETTERS_ONLY.test(a) || letterCount(a) < CFG.alias_min_chars) {
            logOnce(log, `alias skipped (not letters only, or shorter than ${CFG.alias_min_chars}): ${JSON.stringify(a.slice(0, 20))} of ${entry.name}`);
            continue;
        }
        out.add(normalise(a));
    }
    const last = parts.length > 1 ? parts[parts.length - 1] : '';
    if (last && /^\p{L}+$/u.test(last) && letterCount(last) < partMinChars && letterCount(last) >= CFG.honorific_last_name_min_chars) {
        for (const h of CFG.honorifics) out.add(normalise(`${h} ${last}`));
    }
    return [...out];
}

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A whole-word, case-insensitive pattern for a normalised variant; a period after an honorific is optional. */
function variantPattern(key) {
    const words = key.split(' ').map(escapeRegex);
    return new RegExp(`(?<!\\p{L})${words.join('\\.?\\s+')}(?!\\p{L})`, 'iu');
}

module.exports = { variantsOf, variantPattern, normalise, LOG_TAG };
