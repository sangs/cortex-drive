'use client';
/**
 * Settings → Profile, "This is me" (design direction-aware-bridges-and-path-questions-design-2026-12-15 §3.2b, owner
 * decisions D-67a, D-68). Link your account to one person profile so "my work" and "I" in a question about how things
 * connect mean that profile. You can link a profile you own; the platform owner can also link a public one. The gateway
 * decides what may be linked: the search only lists those, and saving checks again.
 */
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@clerk/nextjs';
import Link from 'next/link';
import { ArrowLeft, Loader2, Search, UserCheck } from 'lucide-react';
import { GATEWAY_URL as GATEWAY } from '@/lib/gateway';
import AccountMenu from '@/components/AccountMenu';
import { choiceLabel, readPersonLink, readSearchResults, SEARCH_MIN_CHARS, type PersonChoice, type PersonLink } from '@/utils/personLink';

const ME_PATH = '/api/me/person';

export default function ProfilePage() {
    const { getToken, isSignedIn } = useAuth();
    const [link, setLink] = useState<PersonLink | null>(null);
    const [query, setQuery] = useState('');
    const [results, setResults] = useState<PersonChoice[]>([]);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState<string | null>(null);

    const call = useCallback(async (path: string, method = 'GET', body?: unknown) => {
        const token = await getToken();
        const resp = await fetch(`${GATEWAY}${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data?.error || `Request failed (${resp.status})`);
        return data;
    }, [getToken]);

    const load = useCallback(async () => {
        if (!isSignedIn) return;
        try { setLink(readPersonLink(await call(ME_PATH))); } catch (e: any) { setMessage(e.message); setLink({ linked: false, stale: false, person: null }); }
    }, [call, isSignedIn]);
    useEffect(() => { load(); }, [load]);

    const search = async () => {
        setBusy(true); setMessage(null);
        try { setResults(readSearchResults(await call(`${ME_PATH}/search?q=${encodeURIComponent(query.trim())}`))); }
        catch (e: any) { setMessage(e.message); }
        finally { setBusy(false); }
    };
    const choose = async (p: PersonChoice) => {
        setBusy(true); setMessage(null);
        try { await call(ME_PATH, 'PUT', { node_id: p.node_id }); setResults([]); setQuery(''); setMessage('Your profile is linked.'); await load(); }
        catch (e: any) { setMessage(e.message); }
        finally { setBusy(false); }
    };
    const unlink = async () => {
        setBusy(true); setMessage(null);
        try { await call(ME_PATH, 'DELETE'); setMessage('Your profile link was removed.'); await load(); }
        catch (e: any) { setMessage(e.message); }
        finally { setBusy(false); }
    };

    return (
        <div className="min-h-screen bg-slate-50">
            <header className="bg-white border-b border-slate-200 sticky top-0 z-10">
                <div className="max-w-5xl mx-auto px-6 h-16 flex items-center gap-4">
                    <Link href="/settings/sharing" className="flex items-center gap-1.5 text-slate-400 hover:text-slate-700 transition-colors text-sm">
                        <ArrowLeft className="w-4 h-4" /> Sharing & Access
                    </Link>
                    <span className="text-slate-200">/</span>
                    <span className="text-sm font-bold text-slate-700">Profile</span>
                    <div className="ml-auto"><AccountMenu /></div>
                </div>
            </header>
            <div className="max-w-5xl mx-auto px-6 py-10 space-y-8">
                <div>
                    <h1 className="text-2xl font-black text-slate-900">This is me</h1>
                    <p className="text-sm text-slate-500 mt-1">
                        Link your account to a person profile so &quot;my work&quot; in a question about how things connect means that profile.
                        You can link a profile you own. Nothing is added to the graph.
                    </p>
                </div>
                {message && <div role="status" className="text-sm text-slate-700 bg-white border border-slate-200 rounded-xl px-4 py-3">{message}</div>}
                {link === null ? <Loader2 className="w-6 h-6 text-slate-300 animate-spin" /> : (
                    <section className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
                        <h2 className="text-xs font-bold uppercase tracking-widest text-slate-500">Your linked profile</h2>
                        {link.linked && link.person ? (
                            <div className="flex items-center gap-3">
                                <UserCheck className="w-4 h-4 text-emerald-600" />
                                <span className="font-bold text-slate-800">{choiceLabel(link.person)}</span>
                                <button onClick={unlink} disabled={busy}
                                    className="ml-auto px-3 py-1.5 rounded-xl text-xs font-bold bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                                    Remove link
                                </button>
                            </div>
                        ) : (
                            <p className="text-sm text-slate-500">
                                {link.stale ? 'The profile you linked is no longer available to you. Choose another.' : 'No profile linked yet.'}
                            </p>
                        )}
                        <div className="space-y-2">
                            <label htmlFor="person-search" className="text-xs font-bold text-slate-600">Find your profile</label>
                            <div className="flex gap-2">
                                <input id="person-search" value={query} onChange={e => setQuery(e.target.value)}
                                    onKeyDown={e => { if (e.key === 'Enter' && query.trim().length >= SEARCH_MIN_CHARS) search(); }}
                                    placeholder="Start typing a name"
                                    className="flex-1 px-3 py-2 rounded-xl border border-slate-200 text-sm" />
                                <button onClick={search} disabled={busy || query.trim().length < SEARCH_MIN_CHARS}
                                    className="px-3 py-2 rounded-xl text-sm font-bold bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50 flex items-center gap-1">
                                    <Search className="w-3.5 h-3.5" /> Search
                                </button>
                            </div>
                            {results.length > 0 && (
                                <ul className="divide-y divide-slate-100 border border-slate-200 rounded-xl">
                                    {results.map(p => (
                                        <li key={p.node_id} className="flex items-center gap-3 px-3 py-2">
                                            <span className="text-sm text-slate-800">{choiceLabel(p)}</span>
                                            <button onClick={() => choose(p)} disabled={busy}
                                                className="ml-auto px-3 py-1 rounded-lg text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 disabled:opacity-50">
                                                This is me
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                    </section>
                )}
            </div>
        </div>
    );
}
