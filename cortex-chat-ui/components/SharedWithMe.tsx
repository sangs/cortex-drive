"use client";
/**
 * "Shared with me": the tab body on Settings → Sharing & Access (design shared-with-me-view-design-2026-12-11,
 * Revision 3 owner decision 2026-12-16: not on the dashboard sidebar). Lists what others shared with the signed-in user
 * (GET /api/share/received: active grants, each re-checked against the user's own permissions) as a table with search,
 * sort and group-by. Open → /dashboard?share=<grantId> (the share's live items); Ask → /dashboard?ask=<Type>.<n>&node=<id>
 * (a server-built question, no text in the URL). Once the list has loaded, the tab marks what it showed as seen (up to the newest arrival), which clears the "N new" badge.
 * Refreshes when the window regains focus, so a new share appears and a revoked one disappears.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '@clerk/nextjs';
import { Inbox, MessageSquare, Network, Search } from 'lucide-react';

import { GATEWAY_URL as GATEWAY } from '@/lib/gateway';
import {
    askHref, filterItems, groupItems, seenUpTo, shareOpenHref, sortItems, viaLabel,
    type GroupKey, type SharedItem, type SortKey,
} from '@/utils/receivedShares';

export type { SharedItem };

interface Props {
    /** Called after the tab was opened and the seen time saved, so the page can refresh its badge. */
    onSeen?: () => void;
}

const fmtDate = (s: string) => new Date(s).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

export default function SharedWithMe({ onSeen }: Props) {
    const { getToken, isSignedIn } = useAuth();
    const [items, setItems] = useState<SharedItem[] | null>(null);
    const [counts, setCounts] = useState<{ total: number; shown: number; truncated: boolean }>({ total: 0, shown: 0, truncated: false });
    const [failed, setFailed] = useState(false);
    const [query, setQuery] = useState('');
    const [sort, setSort] = useState<SortKey>('newest');
    const [group, setGroup] = useState<GroupKey>('none');

    const load = useCallback(async () => {
        if (!isSignedIn) return;
        try {
            const token = await getToken();
            const resp = await fetch(`${GATEWAY}/api/share/received`, { headers: { Authorization: `Bearer ${token}` } });
            if (resp.ok) {
                // A4-M2: { items, total, shown, truncated }; truncated means some shared items could not be checked.
                const body = await resp.json();
                // Accept the old array shape too (a gateway not yet redeployed): then nothing is truncated.
                const list: SharedItem[] = Array.isArray(body) ? body : (Array.isArray(body?.items) ? body.items : []);
                setItems(list);
                setFailed(false);
                setCounts({ total: body?.total ?? list.length, shown: body?.shown ?? list.length, truncated: body?.truncated === true });
            } else setFailed(true);
        } catch { setFailed(true); /* keep the last list */ }
    }, [getToken, isSignedIn]);

    useEffect(() => {
        load();
        window.addEventListener('focus', load);
        return () => window.removeEventListener('focus', load);
    }, [load]);

    // Opening the tab = seen, AFTER the list has loaded, up to the newest arrival that list showed: a share that arrives between
    // the list request and this call stays "new". The user is the verified caller; only a timestamp is sent.
    const reported = useRef<string | null>(null);
    useEffect(() => {
        if (!isSignedIn || items === null) return;
        const upTo = seenUpTo(items);
        if (!upTo || reported.current === upTo) return;
        reported.current = upTo;
        (async () => {
            try {
                const token = await getToken();
                const resp = await fetch(`${GATEWAY}/api/share/received/seen`, {
                    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ upTo }),
                });
                if (resp.ok) { if (onSeen) onSeen(); }
                else if (resp.status >= 500 && reported.current === upTo) reported.current = null;   // server trouble: retried with the next list; a 4xx is final
            } catch { if (reported.current === upTo) reported.current = null; /* retried with the next list; never clobbers a newer upTo */ }
        })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isSignedIn, getToken, items]);

    const groups = useMemo(() => groupItems(sortItems(filterItems(items || [], query), sort), group), [items, query, sort, group]);

    if (items === null) {
        return <div className="text-sm text-slate-400 px-1" data-testid="shared-loading">{failed ? 'Could not load what was shared with you.' : 'Loading…'}</div>;
    }
    const truncatedNote = counts.truncated && (
        <div className="text-xs text-amber-700" data-testid="shared-truncated">
            Showing {counts.shown} of {counts.total} &mdash; some results could not be shown.
        </div>
    );
    if (items.length === 0) {
        // Nothing visible but some shared items could not be checked: say so instead of "nothing shared".
        if (counts.truncated) return <div className="space-y-2" data-testid="shared-with-me">{truncatedNote}</div>;
        return (
            <div className="px-4 py-6 rounded-2xl bg-white border border-slate-200 text-sm text-slate-500 flex items-center gap-2" data-testid="shared-empty">
                <Inbox className="w-4 h-4 text-slate-300" />
                Nothing has been shared with you yet. You can still ask about Public content.
            </div>
        );
    }

    return (
        <div className="space-y-4" data-testid="shared-with-me">
            {truncatedNote}
            <div className="flex flex-wrap items-center gap-3">
                <label className="relative">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search title, type, person, group"
                        aria-label="Search shared items" className="pl-8 pr-3 py-2 rounded-xl border border-slate-200 text-sm w-72" />
                </label>
                <label className="text-xs text-slate-500 flex items-center gap-1.5">Sort
                    <select value={sort} onChange={e => setSort(e.target.value as SortKey)} className="rounded-lg border border-slate-200 px-2 py-1.5 text-sm text-slate-700">
                        <option value="newest">Newest</option>
                        <option value="expiring">Expiring soon</option>
                        <option value="sharer">Shared by</option>
                    </select>
                </label>
                <label className="text-xs text-slate-500 flex items-center gap-1.5">Group by
                    <select value={group} onChange={e => setGroup(e.target.value as GroupKey)} className="rounded-lg border border-slate-200 px-2 py-1.5 text-sm text-slate-700">
                        <option value="none">None</option>
                        <option value="sharer">Shared by</option>
                        <option value="group">Via (you / group)</option>
                    </select>
                </label>
            </div>
            <div className="rounded-2xl bg-white border border-slate-200 shadow-sm overflow-x-auto">
                <table className="w-full text-sm">
                    <thead>
                        <tr className="text-left text-[10px] uppercase tracking-widest text-slate-500 border-b border-slate-200">
                            <th className="px-4 py-3">Title</th><th className="px-3 py-3">Type</th><th className="px-3 py-3">Shared by</th>
                            <th className="px-3 py-3">Via</th><th className="px-3 py-3">Shared on</th><th className="px-3 py-3">Expires</th>
                            <th className="px-3 py-3 text-right">Items</th><th className="px-4 py-3" />
                        </tr>
                    </thead>
                    {groups.map(g => (
                        <tbody key={g.label || 'all'}>
                            {g.label && (
                                <tr><td colSpan={8} className="px-4 py-2 bg-slate-50 text-xs font-bold text-slate-600" data-testid="shared-group">{g.label} &mdash; {g.items.length}</td></tr>
                            )}
                            {g.items.map(item => (
                                <tr key={item.grantId} className="border-b border-slate-100 last:border-0 align-top" data-testid="shared-row">
                                    <td className="px-4 py-3 font-bold text-slate-900 max-w-xs truncate" title={item.title}>{item.title}</td>
                                    <td className="px-3 py-3 text-slate-600">{item.type}</td>
                                    <td className="px-3 py-3 text-slate-600">{item.sharedBy}</td>
                                    <td className="px-3 py-3 text-slate-600">{viaLabel(item)}</td>
                                    <td className="px-3 py-3 text-slate-600 whitespace-nowrap">{fmtDate(item.receivedAt || item.sharedAt)}</td>
                                    <td className="px-3 py-3 text-slate-600 whitespace-nowrap">{item.expiresAt ? fmtDate(item.expiresAt) : 'Never'}</td>
                                    <td className="px-3 py-3 text-slate-600 text-right">{item.nodeCount}</td>
                                    <td className="px-4 py-3">
                                        <div className="flex flex-col gap-1 items-start">
                                            <Link href={shareOpenHref(item.grantId)}
                                                className="inline-flex items-center gap-1.5 text-xs font-bold text-indigo-600 hover:text-indigo-500">
                                                <Network className="w-3.5 h-3.5" /> Open
                                            </Link>
                                            {item.questions.map((q, i) => (
                                                <Link key={q} href={askHref(item, i)} title={q}
                                                    className="inline-flex items-start gap-1.5 text-xs text-slate-600 hover:text-slate-900 max-w-[16rem] text-left">
                                                    <MessageSquare className="w-3.5 h-3.5 mt-0.5 text-slate-400 shrink-0" />
                                                    <span className="truncate">{i === 0 ? 'Ask: ' : ''}{q}</span>
                                                </Link>
                                            ))}
                                        </div>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    ))}
                </table>
                {groups.every(g => g.items.length === 0) && (
                    <div className="px-4 py-6 text-sm text-slate-500" data-testid="shared-no-match">No shared item matches &ldquo;{query}&rdquo;.</div>
                )}
            </div>
        </div>
    );
}
