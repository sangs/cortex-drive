"use client";
/**
 * The "N new" badge state for Sharing & Access (design shared-with-me-view-design-2026-12-11 Rev 3): GET
 * /api/share/received/summary → { new, total }. One indexed gateway query per call (cached per user server-side, key carries
 * perm_gen). Any failure means "no badge", never an error banner. `refresh` re-reads after the tab marked everything seen.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@clerk/nextjs';

import { GATEWAY_URL as GATEWAY } from '@/lib/gateway';
import { readSummary } from '@/utils/receivedShares';

export function useReceivedSummary(enabled = true) {
    const { getToken, isSignedIn } = useAuth();
    const [summary, setSummary] = useState({ new: 0, total: 0 });

    const latest = useRef(0);   // only the newest request may set state: a slower, older response is ignored
    const refresh = useCallback(async () => {
        if (!enabled || !isSignedIn) return;
        const mine = ++latest.current;
        try {
            const token = await getToken();
            const resp = await fetch(`${GATEWAY}/api/share/received/summary`, { headers: { Authorization: `Bearer ${token}` } });
            const body = readSummary(await resp.json());
                if (resp.ok && mine === latest.current) setSummary(body);
        } catch { /* no badge */ }
    }, [enabled, isSignedIn, getToken]);

    // Read on load and again when the window regains focus (a share may have arrived while the tab was in the background).
    useEffect(() => {
        refresh();
        window.addEventListener('focus', refresh);
        return () => window.removeEventListener('focus', refresh);
    }, [refresh]);
    return { ...summary, refresh };
}
