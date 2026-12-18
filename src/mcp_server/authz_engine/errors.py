"""Typed errors of the authorization adapter; every code is an alertable signal (design section 10)."""

BAD_ID = "AUTHZ_BAD_ID"
BAD_RELATION = "AUTHZ_BAD_RELATION"
BAD_SUBJECT = "AUTHZ_BAD_SUBJECT"
UNSCOPED_DELETE = "AUTHZ_UNSCOPED_DELETE"
BAD_MODE = "AUTHZ_BAD_MODE"
UNAVAILABLE = "AUTHZ_UNAVAILABLE"
INVALID_TOKEN = "AUTHZ_INVALID_TOKEN"
WRITE_LOCK_TIMEOUT = "AUTHZ_WRITE_LOCK_TIMEOUT"
PAGE_INCOMPLETE = "AUTHZ_PAGE_INCOMPLETE"
NOT_CONFIGURED = "AUTHZ_NOT_CONFIGURED"
TOKEN_UNSYNCED = "AUTHZ_TOKEN_UNSYNCED"   # the write was applied but its consistency token could not be stored: retry (idempotent)


class AuthzError(ValueError):
    """ValueError subclass so legacy `except ValueError` guards around unscoped deletes keep working."""

    def __init__(self, code: str, message: str):
        super().__init__(f"{code}: {message}")
        self.code = code
