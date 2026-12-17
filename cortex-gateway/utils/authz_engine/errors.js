'use strict';
/** Typed errors of the authorization adapter. Every code is an alertable signal (design section 10); none is swallowed. */
const CODES = Object.freeze({
  BAD_ID: 'AUTHZ_BAD_ID',
  BAD_RELATION: 'AUTHZ_BAD_RELATION',
  BAD_SUBJECT: 'AUTHZ_BAD_SUBJECT',
  UNSCOPED_DELETE: 'AUTHZ_UNSCOPED_DELETE',
  BAD_MODE: 'AUTHZ_BAD_MODE',
  UNAVAILABLE: 'AUTHZ_UNAVAILABLE',
  INVALID_TOKEN: 'AUTHZ_INVALID_TOKEN',
  WRITE_LOCK_TIMEOUT: 'AUTHZ_WRITE_LOCK_TIMEOUT',
  PAGE_INCOMPLETE: 'AUTHZ_PAGE_INCOMPLETE',
  NOT_CONFIGURED: 'AUTHZ_NOT_CONFIGURED',
  TOKEN_UNSYNCED: 'AUTHZ_TOKEN_UNSYNCED',   // the write was applied but its consistency token could not be stored: retry (idempotent)
});

class AuthzError extends Error {
  constructor(code, message, extra = {}) {
    super(`${code}: ${message}`);
    this.name = 'AuthzError';
    this.code = code;
    Object.assign(this, extra);
  }
}

module.exports = { AuthzError, CODES };
