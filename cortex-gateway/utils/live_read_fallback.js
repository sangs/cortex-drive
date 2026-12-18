'use strict';
/**
 * How a failed guest live read is told apart (D-109, guest-grouped design 38.1-38.3). One classifier, read by viewGraphLink,
 * node details, expand and the /status probe, so the copy fallback never depends on which error type a layer happened to throw.
 *
 *   'named'    Bento answered 503 graph_unavailable (a driver outage; GraphUnavailableError). Final: never retried.
 *   'timeout'  the live deadline fired, a network error, Bento's 504 link_read_timeout, or a bare Cloud Run 502/503/504
 *              with no code. Bento did not confirm a pause; the copy is served for THIS request only.
 *   null       anything else (a 4xx, the 413 size guard, a bug): not a graph-availability problem, so it is rethrown.
 */
const { isFatalToolError } = require('./user_errors');
const { RETRYABLE_STATUSES } = require('./upstream_fetch');

const LINK_READ_TIMEOUT_CODE = 'link_read_timeout';   // Bento 504 body code (src/mcp_server/domain_registry.py LINK_READ_TIMEOUT_CODE)
/** A bare Cloud Run 502/503/504 (no body code): the same set the cold-start helper retries, one list (upstream_fetch). */
const isBareGatewayStatus = status => RETRYABLE_STATUSES.has(status);
const ABORT_NAMES = new Set(['TimeoutError', 'AbortError']);

function classifyLiveReadFailure(err) {
    if (!err) return null;
    if (isFatalToolError(err)) return 'named';
    if (ABORT_NAMES.has(err.name)) return 'timeout';
    if (err.body && err.body.error_code === LINK_READ_TIMEOUT_CODE) return 'timeout';
    if (isBareGatewayStatus(err.status)) return 'timeout';
    if (err.name === 'TypeError' && /fetch failed/i.test(String(err.message))) return 'timeout';   // undici network error (DNS, reset, refused)
    return null;
}

/** An AbortSignal that fires after `seconds`; each call is a new, independent deadline. */
const deadlineSignal = seconds => AbortSignal.timeout(Math.round(seconds * 1000));

/** The promise's result, or a rejection with the signal's reason when it aborts first. For reads that cannot be cancelled (SQL). */
function abortable(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(v => { signal.removeEventListener('abort', onAbort); resolve(v); },
                     e => { signal.removeEventListener('abort', onAbort); reject(e); });
    });
}

module.exports = { classifyLiveReadFailure, isBareGatewayStatus, deadlineSignal, abortable, LINK_READ_TIMEOUT_CODE };
