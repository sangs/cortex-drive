"use client";

import React, { useState, useCallback, useEffect } from 'react';
import ReactDOM from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { X, UserPlus, Building2, Check, Loader2, Share2, Link2, Copy } from 'lucide-react';
import { useAuth } from '@clerk/nextjs';

import { GATEWAY_URL as GATEWAY } from '@/lib/gateway';
import { SHARE_EXPIRY_OPTIONS } from '@/utils/expiryOptions';
import { realNodeIds } from '@/utils/graphConstants';
import { readShareResult, inviteMessage, needsGrant, PUBLIC_ONLY_TEXT } from '@/utils/shareResult';

type GraphTab = 'user' | 'group' | 'link';

const EXPIRY_OPTIONS = SHARE_EXPIRY_OPTIONS;   // one list for every dialog (utils/expiryOptions.ts)

interface GraphShareModalProps {
    graphData: { nodes: any[]; links: any[] };
    open: boolean;
    onClose: () => void;
}

export default function GraphShareModal({ graphData, open, onClose }: GraphShareModalProps) {
    const { getToken } = useAuth();
    const [tab, setTab] = useState<GraphTab>('user');

    // --- User tab state ---
    const [email, setEmail] = useState('');
    const [resolvedUser, setResolvedUser] = useState<{ sub: string; name: string } | null>(null);
    const [resolveError, setResolveError] = useState('');
    const [resolving, setResolving] = useState(false);
    const [userExpiry, setUserExpiry] = useState(0);
    const [userSharing, setUserSharing] = useState(false);
    const [userSuccess, setUserSuccess] = useState('');
    const [userError, setUserError] = useState('');

    // --- Group tab state ---
    const [groups, setGroups] = useState<{ group_id: string; name: string; member_count: number }[]>([]);
    const [groupsLoading, setGroupsLoading] = useState(false);
    const [selectedGroupId, setSelectedGroupId] = useState('');
    const [selectedGroupCount, setSelectedGroupCount] = useState(0);
    const [groupExpiry, setGroupExpiry] = useState(0);
    const [groupSharing, setGroupSharing] = useState(false);
    const [groupSuccess, setGroupSuccess] = useState('');
    const [groupError, setGroupError] = useState('');
    // S2-93: does anything in the selection need a grant? 'public-only' → nothing to share (Invariant 9).
    const [shareCheck, setShareCheck] = useState<'checking' | 'needs-grant' | 'public-only' | 'unknown'>('checking');

    // --- Public Link tab state ---
    const [linkTitle, setLinkTitle] = useState('');
    const [linkExpiry, setLinkExpiry] = useState(0);
    const [linkGenerating, setLinkGenerating] = useState(false);
    const [generatedUrl, setGeneratedUrl] = useState('');
    const [linkCopied, setLinkCopied] = useState(false);
    const [linkError, setLinkError] = useState('');
    // What a live link would include, shown before it is created (unified shares §3).
    const [linkPreview, setLinkPreview] = useState<{ roots: number; totalNodes: number; publicCount: number; excluded: number; dropped: { everyone: number; display: number } } | null>(null);

    // D-42 step 2: share the real items of the view (groupers expanded to their children; display-only ids never sent).
    const { ids: nodeIds } = realNodeIds(graphData.nodes as any);

    // Profile link (guest-access design 2026-12-01 §4, S2-100 A): offered when the view has exactly one person.
    // The link stores the person and resolves their career graph live, so new items appear without re-sharing.
    const people = graphData.nodes.filter(n => n.type === 'Person' && (n.node_id || n.id));
    const profilePerson = people.length === 1 ? people[0] : null;
    const [asProfile, setAsProfile] = useState(true);
    const [allowExpand, setAllowExpand] = useState(true);
    const sharingProfile = !!profilePerson && asProfile;

    const authHeaders = useCallback(async () => {
        const token = await getToken();
        return {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        };
    }, [getToken]);

    const loadGroups = useCallback(async () => {
        setGroupsLoading(true);
        try {
            const headers = await authHeaders();
            const resp = await fetch(`${GATEWAY}/api/groups`, { headers });
            if (resp.ok) {
                const data = await resp.json();
                setGroups(data);
                if (data.length > 0) {
                    setSelectedGroupId(data[0].group_id);
                    setSelectedGroupCount(data[0].member_count);
                }
            }
        } catch { /* non-fatal */ } finally { setGroupsLoading(false); }
    }, [authHeaders]);

    useEffect(() => {
        if (!open) return;
        if (tab === 'group') loadGroups();
    }, [open, tab, loadGroups]);

    // Same check the link preview uses: nodes needing a grant (roots). Checked before any invite is offered.
    useEffect(() => {
        if (!open || nodeIds.length === 0) return;
        let cancelled = false;
        setShareCheck('checking');
        (async () => {
            try {
                const headers = await authHeaders();
                const r = await readShareResult(await fetch(`${GATEWAY}/api/share/graph-link/preview`, {
                    method: 'POST', headers, body: JSON.stringify({ nodeIds }) }));
                if (cancelled) return;
                if (r.ok) setShareCheck(needsGrant(r.data) ? 'needs-grant' : 'public-only');
                else setShareCheck(r.status === 409 ? 'public-only' : 'unknown');
            } catch { if (!cancelled) setShareCheck('unknown'); }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, nodeIds.join('|'), authHeaders]);
    const publicOnly = shareCheck === 'public-only';

    useEffect(() => {
        setEmail(''); setResolvedUser(null); setResolveError('');
        setUserSuccess(''); setGroupSuccess(''); setUserError(''); setGroupError('');
        setGeneratedUrl(''); setLinkCopied(false); setLinkError('');
    }, [tab]);

    if (!open) return null;

    async function resolveEmail() {
        if (!email) return;
        setResolving(true); setResolvedUser(null); setResolveError('');
        try {
            const headers = await authHeaders();
            const resp = await fetch(`${GATEWAY}/api/user/resolve?email=${encodeURIComponent(email)}`, { headers });
            if (resp.ok) setResolvedUser(await resp.json());
            else setResolveError('not_found'); // sentinel — triggers invite UI below
        } catch { setResolveError('error'); } finally { setResolving(false); }
    }

    async function shareWithUser() {
        if (!resolvedUser || nodeIds.length === 0) return;
        setUserSharing(true);
        try {
            const headers = await authHeaders();
            const body: any = { nodeIds, targetSub: resolvedUser.sub };
            if (userExpiry > 0) body.expiresAt = new Date(Date.now() + userExpiry * 86400000).toISOString();
            setUserSuccess(''); setUserError('');
            const r = await readShareResult(await fetch(`${GATEWAY}/api/share/graph-island`, { method: 'POST', headers, body: JSON.stringify(body) }));
            if (!r.ok) { setUserError(r.error || 'The share did not go through.'); return; }
            const data = r.data;
            const msg = data.reused
                ? `${resolvedUser.name} added to existing grant (${data.totalNodes} nodes).`
                : `Graph shared with ${resolvedUser.name}. ${data.totalNodes} nodes shared.`;
            setUserSuccess(msg);
            setEmail(''); setResolvedUser(null);
        } catch { setUserError('Could not reach the server. Try again.'); } finally { setUserSharing(false); }
    }

    async function sendInvite() {
        if (!email || nodeIds.length === 0) return;
        setUserSharing(true);
        try {
            const headers = await authHeaders();
            const body: any = { nodeIds, pendingEmail: email };
            if (userExpiry > 0) body.expiresAt = new Date(Date.now() + userExpiry * 86400000).toISOString();
            setUserSuccess(''); setUserError('');
            const r = await readShareResult(await fetch(`${GATEWAY}/api/share/graph-island`, { method: 'POST', headers, body: JSON.stringify(body) }));
            if (!r.ok) { setUserError(r.error || 'The invite did not go through.'); return; }
            const m = inviteMessage(email, r.data);
            if (m.ok) setUserSuccess(m.text); else setUserError(m.text);
            setEmail(''); setResolveError('');
        } catch { setUserError('Could not reach the server. Try again.'); } finally { setUserSharing(false); }
    }

    async function shareWithGroup() {
        if (!selectedGroupId || nodeIds.length === 0) return;
        setGroupSharing(true);
        try {
            const headers = await authHeaders();
            const body: any = { nodeIds, groupId: selectedGroupId };
            if (groupExpiry > 0) body.expiresAt = new Date(Date.now() + groupExpiry * 86400000).toISOString();
            setGroupSuccess(''); setGroupError('');
            const r = await readShareResult(await fetch(`${GATEWAY}/api/share/graph-island`, { method: 'POST', headers, body: JSON.stringify(body) }));
            if (!r.ok) { setGroupError(r.error || 'The share did not go through.'); return; }
            const gData = r.data;
            const g = groups.find(g => g.group_id === selectedGroupId);
            const gMsg = gData.reused
                ? `Group "${g?.name}" added to existing grant.`
                : `Graph shared with group "${g?.name}". ${gData.totalNodes ?? nodeIds.length} nodes shared.`;
            setGroupSuccess(gMsg);
        } catch { setGroupError('Could not reach the server. Try again.'); } finally { setGroupSharing(false); }
    }

    // Live link (unified shares phase 1, 2026-10-29): the server picks the roots and stores no graph data.
    const linkErrorText = (err: any, status: number) =>
        err?.denied?.length ? `${err.error} (${err.denied.length} node${err.denied.length > 1 ? 's' : ''})` : (err?.error || `Server error (${status})`);

    async function previewLink() {
        if (nodeIds.length === 0) return;
        setLinkGenerating(true);
        setLinkError('');
        try {
            const headers = await authHeaders();
            const resp = await fetch(`${GATEWAY}/api/share/graph-link/preview`, { method: 'POST', headers, body: JSON.stringify({ nodeIds }) });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) { setLinkError(linkErrorText(data, resp.status)); return; }
            setLinkPreview(data);
        } catch (e: any) {
            setLinkError(e?.message || 'Network error — try again.');
        } finally { setLinkGenerating(false); }
    }

    async function generateLink() {
        if (nodeIds.length === 0) return;
        setLinkGenerating(true);
        setLinkError('');
        try {
            const headers = await authHeaders();
            const body: any = sharingProfile
                ? { nodeIds: [profilePerson.node_id || profilePerson.id], linkType: 'profile', title: linkTitle || undefined }
                : { nodeIds, title: linkTitle || undefined };
            body.capabilities = { expand: allowExpand };
            if (linkExpiry > 0) body.expiresAt = new Date(Date.now() + linkExpiry * 86400000).toISOString();
            const resp = await fetch(`${GATEWAY}/api/share/graph-link`, { method: 'POST', headers, body: JSON.stringify(body) });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) { setLinkError(linkErrorText(data, resp.status)); return; }
            if (data.shareUrl) { setGeneratedUrl(data.shareUrl); setLinkPreview(null); }
            else setLinkError('No URL returned — try again.');
        } catch (e: any) {
            setLinkError(e?.message || 'Network error — try again.');
        } finally { setLinkGenerating(false); }
    }

    async function copyLink() {
        if (!generatedUrl) return;
        await navigator.clipboard.writeText(generatedUrl);
        setLinkCopied(true);
        setTimeout(() => setLinkCopied(false), 2000);
    }

    const tabs = [
        { id: 'user'  as GraphTab, label: 'Person',      icon: <UserPlus className="w-3.5 h-3.5" /> },
        { id: 'group' as GraphTab, label: 'Group',        icon: <Building2 className="w-3.5 h-3.5" /> },
        { id: 'link'  as GraphTab, label: 'Public Link',  icon: <Link2 className="w-3.5 h-3.5" /> },
    ];

    return ReactDOM.createPortal(
        <AnimatePresence>
            <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
                onClick={onClose}
            >
                <motion.div
                    initial={{ opacity: 0, scale: 0.95, y: 8 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.95, y: 8 }}
                    transition={{ type: 'spring', stiffness: 400, damping: 30 }}
                    className="bg-[#0f1117] border border-white/10 rounded-3xl p-6 w-full max-w-md shadow-2xl"
                    onClick={e => e.stopPropagation()}
                >
                    {/* Header */}
                    <div className="flex items-start justify-between mb-5">
                        <div>
                            <p className="text-[10px] font-bold uppercase tracking-widest text-indigo-400 mb-0.5">Share Graph</p>
                            <div className="flex items-center gap-2">
                                <Share2 className="w-4 h-4 text-slate-400" />
                                <span className="text-base font-bold text-white">{nodeIds.length} node{nodeIds.length !== 1 ? 's' : ''}</span>
                            </div>
                        </div>
                        <button onClick={onClose} className="p-1.5 rounded-xl hover:bg-white/5 text-slate-500 hover:text-white transition-all">
                            <X className="w-4 h-4" />
                        </button>
                    </div>

                    {/* Tab bar */}
                    <div className="flex gap-1 p-1 bg-white/5 rounded-2xl mb-5">
                        {tabs.map(t => (
                            <button
                                key={t.id}
                                onClick={() => setTab(t.id)}
                                className={`flex-1 flex items-center justify-center gap-1.5 py-2 px-2 rounded-xl text-[11px] font-bold transition-all ${
                                    tab === t.id ? 'bg-indigo-600 text-white shadow-md' : 'text-slate-400 hover:text-white'
                                }`}
                            >
                                {t.icon}
                                <span className="hidden sm:inline">{t.label}</span>
                            </button>
                        ))}
                    </div>

                    {/* ── USER TAB ── */}
                    {tab === 'user' && publicOnly && (
                        <p role="status" className="text-xs text-slate-300 bg-white/5 border border-white/10 rounded-xl p-3 leading-snug">{PUBLIC_ONLY_TEXT}</p>
                    )}
                    {tab === 'user' && !publicOnly && (
                        <div className="space-y-4">
                            <div className="flex gap-2">
                                <input
                                    type="email"
                                    value={email}
                                    onChange={e => { setEmail(e.target.value); setResolvedUser(null); setResolveError(''); }}
                                    onBlur={resolveEmail}
                                    onKeyDown={e => e.key === 'Enter' && resolveEmail()}
                                    placeholder="Email address"
                                    className="flex-1 bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white placeholder-slate-500 outline-none focus:border-indigo-500/50 transition-all"
                                />
                                {resolving && <Loader2 className="w-4 h-4 text-slate-500 animate-spin self-center" />}
                            </div>
                            {resolvedUser && <p className="text-xs text-emerald-400 font-medium">→ {resolvedUser.name}</p>}
                            {resolveError === 'error' && <p className="text-xs text-red-400">Could not reach server — try again.</p>}

                            {/* No account found — offer invite instead of failing */}
                            {resolveError === 'not_found' && shareCheck === 'needs-grant' && (
                                <div className="bg-amber-500/10 border border-amber-500/20 rounded-xl p-3 space-y-2">
                                    <p className="text-[11px] font-bold text-amber-400">No Cortex-Drive account found</p>
                                    <p className="text-[10px] text-slate-400 leading-snug">Send an invite? They'll get access automatically the moment they sign up — no action needed on your end.</p>
                                    <div className="flex items-center gap-2">
                                        <div className="flex items-center gap-2">
                                            <span className="text-xs text-slate-400">Expires:</span>
                                            <select value={userExpiry} onChange={e => setUserExpiry(Number(e.target.value))}
                                                className="bg-white/5 border border-white/10 rounded-lg px-2 py-1.5 text-xs text-slate-300 outline-none cursor-pointer">
                                                {EXPIRY_OPTIONS.map(o => <option key={o.days} value={o.days} className="bg-[#0f1117]">{o.label}</option>)}
                                            </select>
                                        </div>
                                        <button onClick={sendInvite} disabled={userSharing}
                                            className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold transition-all disabled:opacity-40">
                                            {userSharing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserPlus className="w-3.5 h-3.5" />}
                                            Send Invite
                                        </button>
                                    </div>
                                </div>
                            )}

                            {!resolveError && (
                                <div className="flex items-center gap-2">
                                    <span className="text-xs text-slate-400">Expires:</span>
                                    <select value={userExpiry} onChange={e => setUserExpiry(Number(e.target.value))}
                                        className="bg-white/5 border border-white/10 rounded-lg px-2 py-1.5 text-xs text-slate-300 outline-none cursor-pointer">
                                        {EXPIRY_OPTIONS.map(o => <option key={o.days} value={o.days} className="bg-[#0f1117]">{o.label}</option>)}
                                    </select>
                                </div>
                            )}

                            {userSuccess && (
                                <p className="text-xs text-emerald-400 font-medium flex items-center gap-1.5">
                                    <Check className="w-3.5 h-3.5" />{userSuccess}
                                </p>
                            )}
                            {userError && <p role="alert" className="text-xs text-red-400 font-medium">{userError}</p>}

                            {!resolveError && (
                                <>
                                    <button onClick={shareWithUser} disabled={!resolvedUser || userSharing || nodeIds.length === 0}
                                        className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold transition-all disabled:opacity-40">
                                        {userSharing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Share2 className="w-4 h-4" />}
                                        Share Graph
                                    </button>
                                    <p className="text-[10px] text-slate-500">Recipients must sign in to Cortex-Drive to access the shared graph.</p>
                                </>
                            )}
                        </div>
                    )}

                    {/* ── GROUP TAB ── */}
                    {tab === 'group' && publicOnly && (
                        <p role="status" className="text-xs text-slate-300 bg-white/5 border border-white/10 rounded-xl p-3 leading-snug">{PUBLIC_ONLY_TEXT}</p>
                    )}
                    {tab === 'group' && !publicOnly && (
                        <div className="space-y-4">
                            {groupsLoading ? (
                                <div className="flex justify-center py-4"><Loader2 className="w-5 h-5 text-slate-500 animate-spin" /></div>
                            ) : groups.length === 0 ? (
                                <p className="text-xs text-slate-500 text-center py-4">No groups yet. Create one at Settings → Groups.</p>
                            ) : (
                                <>
                                    <select value={selectedGroupId}
                                        onChange={e => {
                                            setSelectedGroupId(e.target.value);
                                            const g = groups.find(g => g.group_id === e.target.value);
                                            setSelectedGroupCount(g?.member_count ?? 0);
                                        }}
                                        className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white outline-none focus:border-indigo-500/50 cursor-pointer">
                                        {groups.map(g => (
                                            <option key={g.group_id} value={g.group_id} className="bg-[#0f1117]">
                                                {g.name} ({g.member_count} member{g.member_count !== 1 ? 's' : ''})
                                            </option>
                                        ))}
                                    </select>

                                    {selectedGroupId && (
                                        <p className="text-[11px] text-indigo-400">
                                            Access will be granted to all {selectedGroupCount} member{selectedGroupCount !== 1 ? 's' : ''} of this group.
                                        </p>
                                    )}

                                    <div className="flex items-center gap-2">
                                        <span className="text-xs text-slate-400">Expires:</span>
                                        <select value={groupExpiry} onChange={e => setGroupExpiry(Number(e.target.value))}
                                            className="bg-white/5 border border-white/10 rounded-lg px-2 py-1.5 text-xs text-slate-300 outline-none cursor-pointer">
                                            {EXPIRY_OPTIONS.map(o => <option key={o.days} value={o.days} className="bg-[#0f1117]">{o.label}</option>)}
                                        </select>
                                    </div>

                                    {groupSuccess && (
                                        <p className="text-xs text-emerald-400 font-medium flex items-center gap-1.5">
                                            <Check className="w-3.5 h-3.5" />{groupSuccess}
                                        </p>
                                    )}
                                    {groupError && <p role="alert" className="text-xs text-red-400 font-medium">{groupError}</p>}

                                    <button onClick={shareWithGroup} disabled={!selectedGroupId || groupSharing || nodeIds.length === 0}
                                        className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold transition-all disabled:opacity-40">
                                        {groupSharing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Building2 className="w-4 h-4" />}
                                        Share Graph with Group
                                    </button>
                                    <p className="text-[10px] text-slate-500">Recipients must sign in to Cortex-Drive to access the shared graph.</p>
                                </>
                            )}
                        </div>
                    )}

                    {/* ── PUBLIC LINK TAB ── */}
                    {tab === 'link' && (
                        <div className="space-y-4">
                            <div>
                                <input
                                    type="text"
                                    value={linkTitle}
                                    onChange={e => setLinkTitle(e.target.value)}
                                    placeholder="Link title (optional)"
                                    className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white placeholder-slate-500 outline-none focus:border-indigo-500/50 transition-all"
                                />
                                <p className="text-[10px] text-slate-500 mt-1.5">e.g. "Career Graph — Q3 2026 Application"</p>
                            </div>

                            {profilePerson && (
                                <label className="flex items-start gap-2 text-xs text-slate-300 cursor-pointer">
                                    <input type="checkbox" checked={asProfile} onChange={e => setAsProfile(e.target.checked)} className="mt-0.5" />
                                    <span>Share as a live profile of <b>{profilePerson.name}</b>
                                        <span className="block text-[10px] text-slate-500">The whole career graph, newest first; new items appear without sharing again.</span>
                                    </span>
                                </label>
                            )}
                            <label className="flex items-start gap-2 text-xs text-slate-300 cursor-pointer">
                                <input type="checkbox" checked={allowExpand} onChange={e => setAllowExpand(e.target.checked)} className="mt-0.5" />
                                <span>Let viewers explore (double-click a node)
                                    <span className="block text-[10px] text-slate-500">Only into what this link can show; never private notes.</span>
                                </span>
                            </label>

                            <div className="flex items-center gap-2">
                                <span className="text-xs text-slate-400">Expires:</span>
                                <select value={linkExpiry} onChange={e => setLinkExpiry(Number(e.target.value))}
                                    className="bg-white/5 border border-white/10 rounded-lg px-2 py-1.5 text-xs text-slate-300 outline-none cursor-pointer">
                                    {EXPIRY_OPTIONS.map(o => <option key={o.days} value={o.days} className="bg-[#0f1117]">{o.label}</option>)}
                                </select>
                            </div>

                            {linkError && (
                                <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2">{linkError}</p>
                            )}

                            {!generatedUrl && linkPreview && (
                                <div className="bg-white/5 border border-indigo-500/30 rounded-xl p-3 space-y-1" data-testid="link-preview">
                                    {/* S3-7: links carry public content only (guest-links-public-only-design-2026-12-05.md §1.3 step 4). */}
                                    <p className="text-xs text-slate-200 font-semibold">
                                        {linkPreview.publicCount > 0
                                            ? `${linkPreview.publicCount} of ${linkPreview.publicCount + linkPreview.excluded} item${linkPreview.publicCount + linkPreview.excluded === 1 ? ' is' : 's are'} public and will be visible.`
                                            : 'Nothing public to share. Links show public content only.'}
                                    </p>
                                    {linkPreview.excluded > 0 && (
                                        <p className="text-[11px] text-slate-400">{linkPreview.excluded} organization/private item{linkPreview.excluded === 1 ? '' : 's'} won&apos;t be included. Links show public content only; to share private items with a person, use the Person tab.</p>
                                    )}
                                </div>
                            )}

                            {!generatedUrl ? (
                                <button onClick={linkPreview ? generateLink : previewLink} disabled={linkGenerating || nodeIds.length === 0 || (!!linkPreview && !sharingProfile && linkPreview.publicCount === 0)}
                                    className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold transition-all disabled:opacity-40">
                                    {linkGenerating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link2 className="w-4 h-4" />}
                                    {linkPreview ? 'Create live link' : 'Check what will be shared'}
                                </button>
                            ) : (
                                <div className="space-y-3">
                                    <div className="flex items-center gap-2 bg-white/5 border border-emerald-500/30 rounded-xl px-3 py-2.5">
                                        <p className="flex-1 text-xs text-emerald-300 truncate font-mono">{generatedUrl}</p>
                                        <button onClick={copyLink}
                                            className="shrink-0 p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white transition-all">
                                            {linkCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                                        </button>
                                    </div>
                                    <div className="flex items-center justify-between">
                                        <button onClick={() => { setGeneratedUrl(''); setLinkTitle(''); setLinkExpiry(0); setLinkPreview(null); }}
                                            className="text-xs text-slate-500 hover:text-slate-300 transition-colors">
                                            Generate another link
                                        </button>
                                        <a href="/settings/sharing" target="_blank" rel="noopener noreferrer"
                                            className="text-xs text-indigo-400 hover:text-indigo-300 transition-colors">
                                            Manage all links →
                                        </a>
                                    </div>
                                </div>
                            )}

                            <div className="bg-amber-500/10 border border-amber-500/20 rounded-xl p-3 space-y-1">
                                <p className="text-[11px] font-bold text-amber-400">Anyone with this link can view the graph</p>
                                <p className="text-[10px] text-slate-500">No sign-in required. The link is live and read-only: viewers see the current graph, never a copy, and lose access the moment you revoke it or make a node private.</p>
                            </div>
                        </div>
                    )}
                </motion.div>
            </motion.div>
        </AnimatePresence>,
        document.body
    );
}
