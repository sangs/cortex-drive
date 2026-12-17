"use client";
/**
 * Clears every user's browser state whenever their session ends (S2-92).
 * Design: documents/architecture/sign-out-and-sign-in-design-2026-11-18.md §3.3.
 *
 * Mounted once in app/layout.tsx. It watches Clerk's signed-in user, not the Sign out button, so it
 * covers every way a session ends: the button, another tab (Clerk syncs tabs), expiry, an admin
 * revoke in the Clerk dashboard, and "sign out of other devices". The hard navigation also drops
 * in-memory state (graph, undo stack, messages) and cancels requests still in flight.
 */
import { useEffect, useRef } from 'react';
import { useAuth } from '@clerk/nextjs';

import { AFTER_SIGN_OUT_URL, clearUserClientState, bfcacheRecovery, guardAction, isExpectedSignOut, ownerKeyFromToken, sessionOwnerKey, sessionTransition } from '@/lib/session-state';

export default function SessionGuard() {
    const { isLoaded, userId, orgId, getToken } = useAuth();
    const prevUserId = useRef<string | null>(null);   // owner key: user + organization (A5-L4)

    useEffect(() => {
        if (!isLoaded) return;
        const current = sessionOwnerKey(userId, orgId);
        const action = guardAction(sessionTransition(prevUserId.current, current, window.location.pathname), isExpectedSignOut());
        prevUserId.current = current;
        if (action === 'none') return;
        clearUserClientState();
        if (action === 'clear-and-redirect') window.location.replace(AFTER_SIGN_OUT_URL);
        else if (action === 'clear-and-reload') window.location.reload();
    }, [isLoaded, userId, orgId]);

    const latest = useRef({ getToken });
    latest.current = { getToken };
    useEffect(() => {   // bfcache restore: the frozen page may belong to a session that has ended since
        const onPageShow = async (e: PageTransitionEvent) => {
            if (!e.persisted) return;
            const pageOwner = prevUserId.current;   // captured before the await: the main effect may change it meanwhile
            const fresh = await latest.current.getToken({ skipCache: true }).catch(() => null);   // fresh check with Clerk, not the frozen state
            const currentOwner = ownerKeyFromToken(fresh);   // owner from the fresh token's claims: the hook's userId/orgId are frozen
            if (bfcacheRecovery({ persisted: true, pageOwner, currentOwner }) === 'reload') {
                clearUserClientState();
                window.location.reload();
            }
        };
        window.addEventListener('pageshow', onPageShow);
        return () => window.removeEventListener('pageshow', onPageShow);
    }, []);

    return null;
}
