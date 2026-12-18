'use strict';
/**
 * Cloud Run IAM credential for the SpiceDB client (design section 3): Cloud Run IAM and SpiceDB both read `Authorization: Bearer`, so the Google
 * ID token travels in `X-Serverless-Authorization` (Cloud Run honours and strips it) and the preshared key stays in `Authorization`.
 * serverlessAuthInterceptor(getToken) is a gRPC client interceptor (one per client, next to the deadline interceptor); idTokenProvider(audience)
 * is the token source for a Cloud Run caller (google-auth-library, cached by the library). Both are injectable: tests use fakes, no network.
 */
const cfg = require('../../config/spicedb_schema_job.json');

function serverlessAuthInterceptor(getToken, grpc = require('@grpc/grpc-js')) {
  return (options, nextCall) => new grpc.InterceptingCall(nextCall(options), {
    start(metadata, listener, next) {
      Promise.resolve().then(getToken).then((token) => {
        if (!token) throw new Error('empty ID token');
        metadata.set(cfg.serverless_auth_header, `Bearer ${token}`);
        next(metadata, listener);
      }).catch((e) => {
        // Fail loudly and at once: sending without the header would come back as an unexplained IAM refusal.
        listener.onReceiveStatus({ code: grpc.status.UNAUTHENTICATED, details: `cannot get a Cloud Run ID token: ${e.message}`, metadata: new grpc.Metadata() });
      });
    },
  });
}

/** audience = the service URL (https://<host>); returns an async () => token. The IdTokenClient caches the token and fetches a new one before it
 *  expires (google-auth-library `getRequestHeaders`), so a call costs a cache read, never a token request; the client itself is built once. */
function idTokenProvider(audience, { GoogleAuth } = require('google-auth-library')) {
  let client = null;
  return async () => {
    if (!client) client = await new GoogleAuth().getIdTokenClient(audience);
    const h = await client.getRequestHeaders();
    const bearer = h && (typeof h.get === 'function' ? h.get('authorization') : h.Authorization);
    const m = /^Bearer (.+)$/.exec(bearer || '');
    if (!m) throw new Error('the ID token client returned no Bearer token');
    return m[1];
  };
}

module.exports = { serverlessAuthInterceptor, idTokenProvider };
