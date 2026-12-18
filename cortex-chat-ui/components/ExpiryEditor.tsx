"use client";

/**
 * Change an active share's or link's expiry (D-40, security/share-records-authorization-and-expiry-design-2026-12-09.md
 * §3.3): extend, shorten, remove, or end now. The gateway checks who may change it (the share's issuer / the link's
 * owner) and ends access immediately for a date already passed; this control only offers the choice.
 */
import { useState } from 'react';
import { Clock } from 'lucide-react';
import { GATEWAY_URL as GATEWAY } from '@/lib/gateway';
import { SHARE_EXPIRY_OPTIONS, expiryFromDays, expiryFromMinutes, parseDuration } from '@/utils/expiryOptions';

type Props = {
    kind: 'grant' | 'link';
    id: string;
    authHeaders: () => Promise<Record<string, string>>;
    onChanged: (expiresAt: string | null, endedNow: boolean) => void;
};

const END_NOW = -1;
const CUSTOM = -2;   // free-form duration (owner 2026-12-10): "2 days", "1 hr", "30 mins"

export default function ExpiryEditor({ kind, id, authHeaders, onChanged }: Props) {
    const [open, setOpen] = useState(false);
    const [choice, setChoice] = useState<number>(7);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [custom, setCustom] = useState('');
    const parsed = choice === CUSTOM ? parseDuration(custom) : null;

    async function save() {
        setSaving(true); setError('');
        try {
            if (parsed && 'error' in parsed) { setError(parsed.error); return; }
            const expiresAt = choice === END_NOW ? new Date().toISOString()
                : parsed && 'minutes' in parsed ? expiryFromMinutes(parsed.minutes) : expiryFromDays(choice);
            const path = kind === 'grant' ? `/api/share/grants/${id}/expiry` : `/api/share/graph-link/${id}/expiry`;
            const headers = { ...(await authHeaders()), 'Content-Type': 'application/json' };
            const resp = await fetch(`${GATEWAY}${path}`, { method: 'PATCH', headers, body: JSON.stringify({ expiresAt }) });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) { setError(data.error || `Could not change the expiry (${resp.status}).`); return; }
            onChanged(data.expiresAt ?? null, Boolean(data.endedNow));
            setOpen(false);
        } catch (e: unknown) {
            setError(e instanceof Error ? e.message : 'Network error — try again.');
        } finally { setSaving(false); }
    }

    if (!open) {
        return (
            <button onClick={() => setOpen(true)} data-testid="expiry-change"
                className="flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-800">
                <Clock className="w-3 h-3" />Change expiry
            </button>
        );
    }
    return (
        <span className="flex items-center gap-2" data-testid="expiry-editor">
            <select value={choice} onChange={e => setChoice(Number(e.target.value))} disabled={saving}
                className="text-xs border border-slate-200 rounded-lg px-2 py-1 bg-white">
                {SHARE_EXPIRY_OPTIONS.map(o => (
                    <option key={o.days} value={o.days}>{o.days === 0 ? 'No expiry' : `${o.label} from now`}</option>
                ))}
                <option value={CUSTOM}>Custom…</option>
                <option value={END_NOW}>End access now</option>
            </select>
            {choice === CUSTOM && (
                <>
                    <input value={custom} onChange={e => setCustom(e.target.value)} placeholder="e.g. 2 days, 1 hr, 30 mins"
                        aria-label="Custom expiry" data-testid="expiry-custom" disabled={saving}
                        className="text-xs border border-slate-200 rounded-lg px-2 py-1 w-40" />
                    <span className="text-xs text-slate-400">
                        {parsed && 'minutes' in parsed ? `until ${new Date(expiryFromMinutes(parsed.minutes)).toLocaleString()}`
                            : custom ? (parsed && 'error' in parsed ? parsed.error : '') : ''}
                    </span>
                </>
            )}
            <button onClick={save} disabled={saving || (choice === CUSTOM && !(parsed && 'minutes' in parsed))}
                className="text-xs font-bold px-2 py-1 rounded-lg bg-indigo-600 text-white disabled:opacity-40">
                {saving ? 'Saving…' : 'Save'}
            </button>
            <button onClick={() => { setOpen(false); setError(''); }} disabled={saving} className="text-xs text-slate-500">Cancel</button>
            {error && <span className="text-xs text-red-600">{error}</span>}
        </span>
    );
}
