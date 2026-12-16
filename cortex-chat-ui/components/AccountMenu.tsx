"use client";
/**
 * The signed-in user's account menu, the same on every signed-in page (S2-92).
 * Design: documents/architecture/sign-out-and-sign-in-design-2026-11-18.md §3.1.
 *
 * Clerk's UserButton gives "Manage account" (profile, security, active devices → sign out of other
 * devices). The visible Sign out button ends THIS account only (design R12): signOut with a callback so Clerk does not
 * navigate, then clear browser state and hard-navigate (location.replace) to Clerk's account chooser when other accounts
 * remain (otherwise the sign-in page). "Sign out of all accounts" (owner/org admin only) ends every session. Both are disabled until Clerk has loaded.
 */
import { useEffect, useState } from 'react';
import { OrganizationSwitcher, UserButton, useClerk, useOrganization, useUser } from '@clerk/nextjs';
import Link from 'next/link';
import { LogOut, UserCircle, Users } from 'lucide-react';

import { AUTH_ROUTES, SignOutNavigationError, signOutAllAccounts, signOutThisAccount } from '@/lib/session-state';
import { useCapabilities } from '@/hooks/use-capabilities';

const PERSONAL_ACCOUNT_LABEL = 'Personal account';
const SIGN_OUT_ERROR = 'Sign out failed. You are still signed in; try again.';
const PROFILE_PATH = '/settings/profile';   // "This is me" (design 2026-12-15 §3.2b)

const THEMES = {
    light: {
        name: 'text-slate-900', sub: 'text-slate-500',
        button: 'text-slate-500 hover:text-red-600 hover:bg-red-50 border-slate-200',
        switcher: 'w-full justify-start p-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 transition-colors shadow-sm font-bold text-slate-900',
    },
    dark: {
        name: 'text-white', sub: 'text-slate-400',
        button: 'text-slate-300 hover:text-red-300 hover:bg-white/10 border-white/10',
        switcher: 'w-full justify-start p-2.5 rounded-xl border border-white/10 bg-white/5 hover:bg-white/10 transition-colors font-bold text-white',
    },
} as const;

interface AccountMenuProps {
    /** Sidebar layout shows the org switcher above the user row; header layout is one compact row. */
    layout?: 'sidebar' | 'header';
    theme?: keyof typeof THEMES;
    /** Extra page links shown next to the user (e.g. the dashboard's Costs and Settings icons). */
    children?: React.ReactNode;
}

export default function AccountMenu({ layout = 'header', theme = 'light', children }: AccountMenuProps) {
    const { user } = useUser();
    const { organization } = useOrganization();
    const { signOut, session, client, loaded } = useClerk();
    const { admin } = useCapabilities();
    const [error, setError] = useState<string | null>(null);
    const t = THEMES[theme];

    const [pending, setPending] = useState(false);
    useEffect(() => {   // restored from bfcache: the page was frozen mid-sign-out
        const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) setPending(false); };
        window.addEventListener('pageshow', onPageShow);
        return () => window.removeEventListener('pageshow', onPageShow);
    }, []);
    const hardNavigate = (url: string) => window.location.replace(url);

    const run = (action: () => Promise<void>) => {
        if (pending) return;   // ignore repeat clicks
        setError(null);
        setPending(true);
        // pending stays true on success: the hard navigation unloads the page; reset only on failure
        action().catch((e) => { setError(e instanceof SignOutNavigationError ? e.message : SIGN_OUT_ERROR); setPending(false); });
    };
    const handleSignOut = () => {
        if (!loaded || !session) return;   // never fall back to the all-sessions call (R8)
        const otherSessionCount = client.signedInSessions.filter(s => s.id !== session.id).length;
        run(() => signOutThisAccount({ sessionId: session.id, otherSessionCount, signOut, navigate: hardNavigate }));
    };

    const signOutButton = (
        <button
            type="button"
            onClick={handleSignOut}
            disabled={!loaded || !session || pending}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-bold transition-colors ${t.button}`}
            title="Sign out"
            aria-label="Sign out"
        >
            <LogOut className="w-3.5 h-3.5" />
            {layout === 'header' && <span>Sign out</span>}
        </button>
    );

    const signOutAllButton = admin && (
        <button
            type="button"
            disabled={!loaded || pending}
            onClick={() => run(() => signOutAllAccounts({ signOut, navigate: hardNavigate }))}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-bold transition-colors ${t.button}`}
            title="Sign out of all accounts"
            aria-label="Sign out of all accounts"
            data-testid="sign-out-all"
        >
            <Users className="w-3.5 h-3.5" />
            {layout === 'header' && <span>Sign out of all accounts</span>}
        </button>
    );
    const errorNote = error && <span role="alert" className="text-[10px] font-bold text-red-600">{error}</span>;

    const profileLink = (
        <Link href={PROFILE_PATH} title="Profile: link your account to a person profile" aria-label="Profile"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-bold transition-colors ${t.button}`}>
            <UserCircle className="w-3.5 h-3.5" />
            {layout === 'header' && <span>Profile</span>}
        </Link>
    );

    const identity = (
        <div className="flex items-center gap-3 min-w-0">
            <UserButton userProfileMode="modal" />
            <div className="flex flex-col min-w-0">
                <span className={`text-xs font-black truncate max-w-[140px] ${t.name}`}>
                    {user?.fullName || user?.primaryEmailAddress?.emailAddress || ''}
                </span>
                <span className={`text-[10px] font-bold truncate max-w-[140px] ${t.sub}`}>
                    {organization?.name || PERSONAL_ACCOUNT_LABEL}
                </span>
            </div>
        </div>
    );

    if (layout === 'header') {
        return (
            <div className="flex items-center gap-3" data-testid="account-menu">
                {identity}
                {children}
                {profileLink}
                {signOutButton}
                {signOutAllButton}
                {errorNote}
            </div>
        );
    }

    return (
        <div className="flex flex-col gap-3" data-testid="account-menu">
            <div className="px-1">
                <OrganizationSwitcher
                    afterCreateOrganizationUrl={AUTH_ROUTES.afterSignIn}
                    appearance={{ elements: { rootBox: 'w-full', organizationSwitcherTrigger: t.switcher } }}
                />
            </div>
            <div className="flex items-center justify-between gap-2 px-3 py-2.5 bg-white rounded-xl border border-slate-200 shadow-sm">
                {identity}
                <div className="flex items-center gap-2 shrink-0">
                    {children}
                    {profileLink}
                    {signOutButton}
                    {signOutAllButton}
                </div>
                {errorNote}
            </div>
        </div>
    );
}
