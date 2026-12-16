"use client";
/** The "N new" pill next to a Sharing & Access link or tab (design shared-with-me-view-design-2026-12-11 Rev 3). */
import { badgeLabel } from '@/utils/receivedShares';

export default function ReceivedBadge({ count }: { count: number }) {
    const label = badgeLabel(count);
    if (!label) return null;
    return (
        <span className="ml-1 px-1.5 py-0.5 rounded-full bg-indigo-600 text-white text-[9px] font-black leading-none" data-testid="received-badge"
            aria-label={`${label} shared with you`}>
            {label}
        </span>
    );
}
