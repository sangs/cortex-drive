"use client";
/**
 * The "N new" badge state for Sharing & Access (design shared-with-me-view-design-2026-12-11 Rev 3): GET
 * /api/share/received/summary → { new, total }. One indexed gateway query per call (cached per user server-side, key carries
 * perm_gen). Any failure means "no badge", never an error banner. `refresh` re-reads after the tab marked everything seen.
 */
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@clerk/nextjs';

import { GATEWAY_URL as GATEWAY } from '@/lib/gateway';
import { readSummary } from '@/utils/receivedShares';

export function useReceivedSummary(enabled = true) {
    const { getToken, isSignedIn } = useAuth();
    const [summary, setSummary] = useState({ new: 0, total: 0 });

    const refresh = useCallback(async () => {
        if (!enabled || !isSignedIn) return;
        try {
            const token = await getToken();
            const resp = await fetch(`${GATEWAY}/api/share/received/summary`, { headers: { Authorization: `Bearer ${token}` } });
            if (resp.ok) setSummary(readSummary(await resp.json()));
        } catch { /* no badge */ }
    }, [enabled, isSignedIn, getToken]);

    useEffect(() => { refresh(); }, [refresh]);
    return { ...summary, refresh };
}
