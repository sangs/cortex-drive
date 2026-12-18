"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play, RotateCcw } from "lucide-react";

type AudienceMode = "plain" | "arch";
type BeatId = 1 | 2 | 3 | 4;

interface BeatSpec {
  id: BeatId;
  label: string;
  start: number;
  end: number;
}

interface BeatCaption {
  lead: string;
  body: string;
}

interface BeatCopy {
  leftStatus: string;
  rightStatus: string;
  leftCaption: BeatCaption;
  rightCaption: BeatCaption;
}

interface AudienceCopy {
  subtitle: string;
  legendBridge: string;
  legendSlice: string;
  beats: Record<BeatId, BeatCopy>;
  svg: {
    rightQueryText: string;
    sliceTagActive: string;
    sliceTagRevoked: string;
    virtualBridgeLabel: string;
    probeText: string;
    rightAnswerHeader: string;
    rightAnswerSources: string;
    rightRevokeHeader: string;
    rightRevokeSub: string;
  };
}

const DURATION_MS = 14000;
const REDUCED_MOTION_REST_MS = 8600;

const BEATS: readonly BeatSpec[] = [
  { id: 1, label: "1. Structure", start: 0, end: 3200 },
  { id: 2, label: "2. Share", start: 3200, end: 6400 },
  { id: 3, label: "3. Ask & Trace", start: 6400, end: 10600 },
  { id: 4, label: "4. Revoke", start: 10600, end: 14000 },
];

const COPY: Record<AudienceMode, AudienceCopy> = {
  plain: {
    subtitle: "Files · Folders · Slice · Map · Instant Revoke",
    legendBridge: "Temporary virtual bridge (never saved)",
    legendSlice: "Governed slice",
    beats: {
      1: {
        leftStatus: "Isolated silos",
        rightStatus: "Connected map",
        leftCaption: {
          lead: "1. Structure:",
          body: "Files sit inside separate folders with no links explaining why they relate.",
        },
        rightCaption: {
          lead: "1. Structure:",
          body: "Knowledge forms a clean map of linked decisions, projects, talks, and evidence.",
        },
      },
      2: {
        leftStatus: "Whole folder exposed",
        rightStatus: "1 slice shared · private dimmed",
        leftCaption: {
          lead: "2. Share:",
          body: "Sharing one folder exposes everything inside — or forces manual copy-paste that goes stale.",
        },
        rightCaption: {
          lead: "2. Share:",
          body: "Share one connected slice with a colleague or AI tool. Locked private notes stay outside.",
        },
      },
      3: {
        leftStatus: "Missed 2 folders · flat guess",
        rightStatus: "Rules first · grounded + filtered",
        leftCaption: {
          lead: "3. Ask & Trace:",
          body: "AI hits one keyword chunk in a PDF, misses other folders, and guesses without lineage.",
        },
        rightCaption: {
          lead: "3. Ask & Trace:",
          body: "Rules run before AI, a temporary gold bridge links evidence, and private nodes never leave the gate.",
        },
      },
      4: {
        leftStatus: "Copies still linger",
        rightStatus: "Instant deny · Link unavailable",
        leftCaption: {
          lead: "4. Revoke:",
          body: "Closing the folder link leaves downloaded files and pasted snippets outside your control.",
        },
        rightCaption: {
          lead: "4. Revoke:",
          body: "One click snaps the slice shut — the very next request is immediately denied.",
        },
      },
    },
    svg: {
      rightQueryText: "Check rules first → Slice only",
      sliceTagActive: "SHARED SLICE · SCOPED",
      sliceTagRevoked: "SLICE CLOSED · REVOKED",
      virtualBridgeLabel: "Session-only bridge",
      probeText: "Excluded before AI reads",
      rightAnswerHeader: "GROUNDED ANSWER · SOURCES VERIFIED",
      rightAnswerSources: "Sources: [Decision] · [Project] · [Talk] · [Evidence] (bridge not saved)",
      rightRevokeHeader: "REVOKED · LINK UNAVAILABLE (DENIED)",
      rightRevokeSub: "Zero stale link copies · enforced on next request",
    },
  },
  arch: {
    subtitle: "Deterministic Routing · Zanzibar ReBAC · Session-Only Virtual Bridge · auditResponseUrls()",
    legendBridge: "Session-only virtual bridge (0 writes)",
    legendSlice: "ReBAC-enforced subgraph",
    beats: {
      1: {
        leftStatus: "Unlinked hierarchy",
        rightStatus: "Typed property graph",
        leftCaption: {
          lead: "1. Structure:",
          body: "Tree folders store blobs without typed provenance edges across artifacts.",
        },
        rightCaption: {
          lead: "1. Structure:",
          body: "Typed nodes & recorded edges capture decision lineage and supporting evidence.",
        },
      },
      2: {
        leftStatus: "Coarse folder ACL / copy drift",
        rightStatus: "Zanzibar ReBAC slice perimeter",
        leftCaption: {
          lead: "2. Share:",
          body: "Folder ACLs over-expose sibling files; ad-hoc excerpts break permission inheritance.",
        },
        rightCaption: {
          lead: "2. Share:",
          body: "ReBAC scopes a shared slice for recipients/agents; locked private & unrelated nodes stay excluded.",
        },
      },
      3: {
        leftStatus: "Top-k chunk RAG · no lineage",
        rightStatus: "Deterministic route → ReBAC gate",
        leftCaption: {
          lead: "3. Ask & Trace:",
          body: "Vector/keyword lookup matches one PDF chunk, misses cross-folder edges, and guesses.",
        },
        rightCaption: {
          lead: "3. Ask & Trace:",
          body: "Deterministic routing + query-time ReBAC filter; virtual bridge runs in-session; locked nodes never reach the LLM.",
        },
      },
      4: {
        leftStatus: "Unrevoked downstream copies",
        rightStatus: "Access invalidated · 404 Denied",
        leftCaption: {
          lead: "4. Revoke:",
          body: "Revoking the folder URL cannot invalidate exported files or copied text blocks.",
        },
        rightCaption: {
          lead: "4. Revoke:",
          body: "Access invalidates at the source — the next request fails closed (Link unavailable).",
        },
      },
    },
    svg: {
      rightQueryText: "Deterministic Router → ReBAC Gate",
      sliceTagActive: "REBAC SLICE · QUERY-GATED",
      sliceTagRevoked: "REBAC REVOKED · CLOSED",
      virtualBridgeLabel: "0-write virtual bridge",
      probeText: "Filtered at ReBAC gate",
      rightAnswerHeader: "GROUNDED · auditResponseUrls() PASSED",
      rightAnswerSources: "Tool-verified URLs: [Decision] · [Project] · [Talk] · [Evidence]",
      rightRevokeHeader: "REVOKED · ACCESS INVALIDATED · 404 DENIED",
      rightRevokeSub: "Fail-closed at query layer · zero stale link copies",
    },
  },
};

// Light-surface theme tokens harmonizing with the landing page while matching
// the canonical Antes/After semantic colors (teal #0F6B63, gold #B8860B, terracotta #B43714).
const TOKENS = {
  surface: "#FFFFFF",
  surface2: "#F8FBFA",
  fg: "#14211E",
  muted: "#55655F",
  line: "#D6DFDB",
  accent: "#0F6B63",
  accentStrong: "#0B534D",
  accentSoft: "#E1EFEC",
  bridge: "#B8860B",
  bridgeSoft: "#FDF6E2",
  warn: "#B43714",
  warnSoft: "#FBEDE6",
  warnBorder: "#E8A690",
} as const;

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * clamp01(t);
const easeOut = (t: number) => 1 - Math.pow(1 - clamp01(t), 3);

function beatForTime(ms: number): BeatSpec {
  const t = ((ms % DURATION_MS) + DURATION_MS) % DURATION_MS;
  for (const b of BEATS) {
    if (t >= b.start && t < b.end) return b;
  }
  return BEATS[3];
}

export function BeforeAfterDiagram() {
  const [audience, setAudience] = useState<AudienceMode>("plain");
  const [timeMs, setTimeMs] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(true);
  const sectionRef = useRef<HTMLElement | null>(null);
  const progressTrackRef = useRef<HTMLDivElement | null>(null);
  const lastFrameRef = useRef<number | null>(null);

  // Respect prefers-reduced-motion after mount so SSR and initial hydration always match.
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq?.matches) return;
    const id = window.requestAnimationFrame(() => {
      setPlaying(false);
      setTimeMs(REDUCED_MOTION_REST_MS);
    });
    return () => window.cancelAnimationFrame(id);
  }, []);

  // Synchronized 14s rAF timeline loop
  useEffect(() => {
    if (!playing) {
      lastFrameRef.current = null;
      return;
    }

    let rafId = 0;
    const tick = (ts: number) => {
      if (lastFrameRef.current !== null) {
        const dt = Math.min(80, ts - lastFrameRef.current);
        setTimeMs((prev) => (prev + dt) % DURATION_MS);
      }
      lastFrameRef.current = ts;
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
      lastFrameRef.current = null;
    };
  }, [playing]);

  const jumpToBeat = useCallback((beatId: BeatId) => {
    const target = BEATS.find((b) => b.id === beatId);
    if (!target) return;
    setTimeMs(target.start + 2200);
  }, []);

  const handleRestart = useCallback(() => {
    setTimeMs(0);
    setPlaying(true);
  }, []);

  const handleScrub = useCallback((clientX: number) => {
    const track = progressTrackRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = clamp01((clientX - rect.left) / rect.width);
    setTimeMs(frac * DURATION_MS);
  }, []);

  // Keyboard shortcuts (Space: Play/Pause, 1-4: Jump beat) without interfering with inputs/modals
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;

      if (ev.code === "Space") {
        // Avoid hijacking Space when user focuses an unrelated button/link outside the diagram
        if (target && ["BUTTON", "A"].includes(target.tagName)) return;
        ev.preventDefault();
        setPlaying((prev) => !prev);
      } else if (ev.code === "Digit1" || ev.code === "Digit2" || ev.code === "Digit3" || ev.code === "Digit4") {
        const idx = Number(ev.code.replace("Digit", "")) as BeatId;
        jumpToBeat(idx);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [jumpToBeat]);

  const frame = useMemo(() => {
    const t = ((timeMs % DURATION_MS) + DURATION_MS) % DURATION_MS;
    const beat = beatForTime(t);
    const beatProgress = clamp01((t - beat.start) / (beat.end - beat.start));

    // Left panel derived values
    const missingLinksOpacity =
      beat.id === 1 ? 0.55 + 0.45 * Math.sin(beatProgress * Math.PI * 3) : 0.25;

    let strategyGlowOpacity = 0;
    let strategyGlowFillOpacity = 0;
    let strategyBadgeOpacity = 0;
    let leftActionOpacity = 0;
    let leftActionText = "Share Strategy/";
    let staleCopyOpacity = 0;
    let staleCopySub = "Copied out · goes stale immediately";

    if (beat.id === 2) {
      const g = easeOut(beatProgress * 1.4);
      strategyGlowOpacity = g;
      strategyGlowFillOpacity = 0.55 * g;
      strategyBadgeOpacity = g;
      leftActionOpacity = g;
      leftActionText = "Share Strategy/";
      staleCopyOpacity = easeOut((beatProgress - 0.22) * 1.5);
      staleCopySub = "Copied out · goes stale immediately";
    } else if (beat.id === 4) {
      strategyGlowOpacity = 0.25;
      strategyGlowFillOpacity = 0.1;
      leftActionOpacity = 1;
      leftActionText = "Revoke folder link";
      staleCopyOpacity = 1;
      staleCopySub = "STILL LIVE outside folder control";
    }

    let leftQueryBannerOpacity = 0;
    let q4ChunkOpacity = 0;
    let leftPulseOpacity = 0;
    let leftPulseCx = 85;
    let leftPulseCy = 42;
    let leftGuessBoxOpacity = 0;

    if (beat.id === 3) {
      leftQueryBannerOpacity = easeOut(beatProgress * 2.2);
      q4ChunkOpacity = clamp01((beatProgress - 0.15) * 3);
      const pt = clamp01(beatProgress * 2.4);
      leftPulseOpacity = pt > 0 && pt < 1 ? 1 : 0;
      leftPulseCx = lerp(85, 110, pt);
      leftPulseCy = lerp(42, 118, pt);
      leftGuessBoxOpacity = easeOut((beatProgress - 0.35) * 2.0);
    }

    const leftRevokeBoxOpacity = beat.id === 4 ? easeOut(beatProgress * 2.2) : 0;

    // Right panel derived values
    const edgeDraw = beat.id === 1 ? 0.35 + 0.65 * easeOut(beatProgress * 1.45) : 1;
    const edgeDashOffset = (1 - edgeDraw) * 100;

    const sliceIn = beat.id === 2 ? easeOut(beatProgress * 1.6) : 1;
    const sliceBoundaryOpacity = beat.id >= 2 ? sliceIn : 0;
    const outsideNodesOpacity =
      beat.id >= 2 ? (beat.id === 2 ? lerp(1, 0.38, sliceIn) : 0.38) : 1;

    let rightActionOpacity = 0;
    let rightActionText = "Share Slice";
    const isRevokedBeat = beat.id === 4;
    let queryGateShieldOpacity = 0;

    if (beat.id === 2) {
      rightActionOpacity = easeOut(beatProgress * 1.8);
      rightActionText = "Share Slice";
      queryGateShieldOpacity = easeOut((beatProgress - 0.2) * 2);
    } else if (beat.id === 3) {
      queryGateShieldOpacity = 1;
    } else if (beat.id === 4) {
      rightActionOpacity = 1;
      rightActionText = "Revoke Slice";
      queryGateShieldOpacity = 1;
    }

    let rightQueryBannerOpacity = 0;
    let rightPulseOpacity = 0;
    let rightPulseCx = 88;
    let rightPulseCy = 102;
    let virtualBridgeOpacity = 0;
    let virtualBridgeDashOffset = 0;
    let probeOpacity = 0;
    let probeCx = 438;
    let probeCy = 56;
    let rightAnswerBoxOpacity = 0;

    if (beat.id === 3) {
      rightQueryBannerOpacity = easeOut(beatProgress * 2.4);
      const p = clamp01((beatProgress - 0.08) * 1.7);
      rightPulseOpacity = p > 0 && p < 1 ? 1 : 0;
      if (p < 0.5) {
        rightPulseCx = lerp(88, 275, p / 0.5);
        rightPulseCy = 102;
      } else {
        rightPulseCx = 275;
        rightPulseCy = lerp(102, 202, (p - 0.5) / 0.5);
      }

      virtualBridgeOpacity = easeOut((beatProgress - 0.25) * 2.2);
      virtualBridgeDashOffset = -t * 0.025;

      probeOpacity = easeOut((beatProgress - 0.18) * 2.4);
      const bouncePhase = (beatProgress * 2.2) % 1;
      const bounceT =
        bouncePhase < 0.5 ? easeOut(bouncePhase * 2) : easeOut((1 - bouncePhase) * 2);
      probeCx = lerp(438, 370, bounceT);
      probeCy = lerp(56, 126, bounceT);

      rightAnswerBoxOpacity = easeOut((beatProgress - 0.42) * 2.2);
    }

    const rightRevokeBoxOpacity = beat.id === 4 ? easeOut(beatProgress * 2.2) : 0;

    return {
      progressPct: (t / DURATION_MS) * 100,
      beat,
      missingLinksOpacity,
      strategyGlowOpacity,
      strategyGlowFillOpacity,
      strategyBadgeOpacity,
      leftActionOpacity,
      leftActionText,
      staleCopyOpacity,
      staleCopySub,
      leftQueryBannerOpacity,
      q4ChunkOpacity,
      leftPulseOpacity,
      leftPulseCx,
      leftPulseCy,
      leftGuessBoxOpacity,
      leftRevokeBoxOpacity,
      edgeDashOffset,
      sliceBoundaryOpacity,
      outsideNodesOpacity,
      rightActionOpacity,
      rightActionText,
      isRevokedBeat,
      queryGateShieldOpacity,
      rightQueryBannerOpacity,
      rightPulseOpacity,
      rightPulseCx,
      rightPulseCy,
      virtualBridgeOpacity,
      virtualBridgeDashOffset,
      probeOpacity,
      probeCx,
      probeCy,
      rightAnswerBoxOpacity,
      rightRevokeBoxOpacity,
    };
  }, [timeMs]);

  const audienceCopy = COPY[audience];
  const beatCopy = audienceCopy.beats[frame.beat.id];
  const svgCopy = audienceCopy.svg;

  return (
    <section
      ref={sectionRef}
      id="before-after"
      aria-labelledby="before-after-heading"
      className="mt-20 scroll-mt-24"
    >
      {/* Header + Audience Mode Toggle */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 mb-6">
        <div className="space-y-1.5 max-w-3xl">
          <p className="text-[11px] font-black uppercase tracking-[0.2em] text-[#0F6B63]">
            CortexDrive &middot; Interactive Contrast
          </p>
          <h2
            id="before-after-heading"
            className="text-2xl sm:text-3xl lg:text-4xl font-black font-display tracking-tight text-slate-900"
          >
            Files were built for people. Knowledge in the age of AI needs a map.
          </h2>
          <p className="font-mono text-xs sm:text-sm font-medium text-slate-500">
            {audienceCopy.subtitle}
          </p>
        </div>

        <div
          className="inline-flex self-start md:self-auto items-center rounded-full bg-white border border-slate-200 p-1 shadow-xs"
          role="group"
          aria-label="Audience mode"
        >
          <button
            type="button"
            onClick={() => setAudience("plain")}
            aria-pressed={audience === "plain"}
            className={`px-3.5 py-1.5 rounded-full font-mono text-xs font-bold transition-colors cursor-pointer ${
              audience === "plain"
                ? "bg-[#0F6B63] text-white"
                : "text-slate-600 hover:bg-[#E1EFEC] hover:text-slate-900"
            }`}
          >
            Plain English
          </button>
          <button
            type="button"
            onClick={() => setAudience("arch")}
            aria-pressed={audience === "arch"}
            className={`px-3.5 py-1.5 rounded-full font-mono text-xs font-bold transition-colors cursor-pointer ${
              audience === "arch"
                ? "bg-[#0F6B63] text-white"
                : "text-slate-600 hover:bg-[#E1EFEC] hover:text-slate-900"
            }`}
          >
            Architecture
          </button>
        </div>
      </div>

      {/* Synchronized Beat Stepper & Scrub Bar */}
      <div className="rounded-2xl bg-white border border-slate-200/80 p-3 shadow-sm mb-4 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Diagram beats">
            {BEATS.map((b) => {
              const isCurrent = b.id === frame.beat.id;
              return (
                <button
                  key={b.id}
                  type="button"
                  role="tab"
                  aria-selected={isCurrent}
                  aria-current={isCurrent ? "step" : undefined}
                  onClick={() => jumpToBeat(b.id)}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full font-mono text-xs font-bold border transition-all cursor-pointer ${
                    isCurrent
                      ? "bg-[#E1EFEC] border-[#0F6B63] text-[#0B534D]"
                      : "bg-[#F8FBFA] border-slate-200 text-slate-500 hover:bg-[#E1EFEC]/60 hover:text-slate-800"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full bg-current ${
                      isCurrent ? "opacity-100" : "opacity-45"
                    }`}
                  />
                  {b.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPlaying((p) => !p)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-slate-200 bg-white hover:bg-[#E1EFEC] text-slate-700 font-mono text-xs font-bold transition-colors cursor-pointer"
            >
              {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              {playing ? "Pause" : "Play"}
            </button>
            <button
              type="button"
              onClick={handleRestart}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-slate-200 bg-white hover:bg-[#E1EFEC] text-slate-700 font-mono text-xs font-bold transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Restart
            </button>
          </div>
        </div>

        <div
          ref={progressTrackRef}
          onClick={(ev) => handleScrub(ev.clientX)}
          role="slider"
          aria-label="Diagram timeline progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(frame.progressPct)}
          tabIndex={0}
          onKeyDown={(ev) => {
            if (ev.key === "ArrowRight") {
              ev.preventDefault();
              setTimeMs((prev) => (prev + 1000) % DURATION_MS);
            } else if (ev.key === "ArrowLeft") {
              ev.preventDefault();
              setTimeMs((prev) => (prev - 1000 + DURATION_MS) % DURATION_MS);
            }
          }}
          title="Click to scrub timeline"
          className="relative h-1.5 rounded-full bg-slate-200 overflow-hidden cursor-pointer"
        >
          <div
            className="h-full rounded-full"
            style={{
              width: `${frame.progressPct.toFixed(2)}%`,
              background: `linear-gradient(90deg, ${TOKENS.accent}, ${TOKENS.bridge})`,
            }}
          />
        </div>
      </div>

      {/* Synchronized Split Stage */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* LEFT PANEL: BEFORE (Files & Folders) */}
        <div
          className="rounded-3xl bg-white border border-slate-200/80 p-4 shadow-sm flex flex-col gap-2.5 min-w-0"
          aria-label="Before: Files and Folders"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-full bg-[#FBEDE6] text-[#B43714]">
                Before
              </span>
              <span className="font-display text-base font-black text-slate-900">
                Files &amp; Folders
              </span>
            </div>
            <span className="font-mono text-[11px] font-semibold text-slate-500 text-right">
              {beatCopy.leftStatus}
            </span>
          </div>

          <div className="w-full rounded-2xl border border-slate-200 bg-[#F8FBFA] overflow-hidden">
            <svg
              className="w-full h-auto block select-none"
              viewBox="0 0 540 365"
              role="img"
              aria-label="Files and folders showing isolated silos, over-shared folders, missed context, and lingering copies"
            >
              <defs>
                <marker
                  id="cdArrowWarn"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill={TOKENS.warn} />
                </marker>
              </defs>

              {/* Subtle grid */}
              <g opacity="0.22" stroke={TOKENS.line} strokeWidth="1">
                <line x1="0" y1="90" x2="540" y2="90" />
                <line x1="0" y1="180" x2="540" y2="180" />
                <line x1="0" y1="270" x2="540" y2="270" />
              </g>

              {/* Beat 3 Query Header */}
              <g opacity={frame.leftQueryBannerOpacity.toFixed(2)}>
                <rect
                  x="20"
                  y="12"
                  width="336"
                  height="30"
                  rx="8"
                  fill={TOKENS.surface}
                  stroke={TOKENS.warn}
                  strokeWidth="1.5"
                />
                <text
                  x="32"
                  y="31"
                  className="font-mono font-medium"
                  fontSize="11.5"
                  fill={TOKENS.warn}
                >
                  {'Ask: "Why did pricing change?"'}
                </text>
              </g>

              {/* Beat 2/4 Action Pill */}
              <g opacity={frame.leftActionOpacity.toFixed(2)}>
                <rect
                  x="368"
                  y="12"
                  width="152"
                  height="30"
                  rx="15"
                  fill={TOKENS.warnSoft}
                  stroke={TOKENS.warn}
                  strokeWidth="1.5"
                />
                <text
                  x="444"
                  y="31"
                  textAnchor="middle"
                  className="font-mono font-medium"
                  fontSize="11"
                  fill={TOKENS.warn}
                >
                  {frame.leftActionText}
                </text>
              </g>

              {/* Folder 1: Strategy/ */}
              <g>
                <path
                  d="M24 62 H102 L114 74 H202 A10 10 0 0 1 212 84 V210 A10 10 0 0 1 202 220 H34 A10 10 0 0 1 24 210 Z"
                  fill={TOKENS.surface}
                  stroke={TOKENS.line}
                  strokeWidth="1.75"
                />
                <rect
                  x="18"
                  y="56"
                  width="200"
                  height="170"
                  rx="14"
                  fill={TOKENS.warnSoft}
                  fillOpacity={frame.strategyGlowFillOpacity.toFixed(2)}
                  stroke={TOKENS.warn}
                  strokeWidth="2.5"
                  strokeDasharray="6 4"
                  opacity={frame.strategyGlowOpacity.toFixed(2)}
                />
                <text
                  x="36"
                  y="88"
                  className="font-display font-bold"
                  fontSize="13.5"
                  fill={TOKENS.fg}
                >
                  Strategy/
                </text>
                <text
                  x="198"
                  y="88"
                  textAnchor="end"
                  className="font-mono font-medium"
                  fontSize="10"
                  fill={TOKENS.warn}
                  opacity={frame.strategyBadgeOpacity.toFixed(2)}
                >
                  ALL EXPOSED
                </text>

                {/* Files inside Strategy/ */}
                <g>
                  <rect
                    x="36"
                    y="102"
                    width="162"
                    height="32"
                    rx="7"
                    fill={TOKENS.surface2}
                    stroke={TOKENS.line}
                    strokeWidth="1.25"
                  />
                  <text
                    x="48"
                    y="122"
                    className="font-mono font-medium"
                    fontSize="11"
                    fill={TOKENS.fg}
                  >
                    Q4-Notes.pdf
                  </text>
                  <rect
                    x="148"
                    y="109"
                    width="42"
                    height="18"
                    rx="4"
                    fill={TOKENS.warnSoft}
                    stroke={TOKENS.warn}
                    strokeWidth="1"
                    opacity={frame.q4ChunkOpacity.toFixed(2)}
                  />
                  <text
                    x="169"
                    y="121"
                    textAnchor="middle"
                    className="font-mono font-medium"
                    fontSize="9"
                    fill={TOKENS.warn}
                    opacity={frame.q4ChunkOpacity.toFixed(2)}
                  >
                    1 chunk
                  </text>
                </g>

                <g>
                  <rect
                    x="36"
                    y="142"
                    width="162"
                    height="32"
                    rx="7"
                    fill={TOKENS.surface2}
                    stroke={TOKENS.line}
                    strokeWidth="1.25"
                  />
                  <text
                    x="48"
                    y="162"
                    className="font-mono font-medium"
                    fontSize="11"
                    fill={TOKENS.fg}
                  >
                    Draft-Salaries.xlsx
                  </text>
                </g>

                <g>
                  <rect
                    x="36"
                    y="180"
                    width="162"
                    height="28"
                    rx="7"
                    fill={TOKENS.surface2}
                    stroke={TOKENS.line}
                    strokeWidth="1.25"
                  />
                  <text
                    x="48"
                    y="198"
                    className="font-mono font-medium"
                    fontSize="10.5"
                    fill={TOKENS.muted}
                  >
                    Internal-Memos.docx
                  </text>
                </g>
              </g>

              {/* Folder 2: Talks/ */}
              <g>
                <path
                  d="M236 62 H304 L314 74 H372 A10 10 0 0 1 382 84 V178 A10 10 0 0 1 372 188 H246 A10 10 0 0 1 236 178 Z"
                  fill={TOKENS.surface}
                  stroke={TOKENS.line}
                  strokeWidth="1.75"
                />
                <text
                  x="248"
                  y="88"
                  className="font-display font-bold"
                  fontSize="13.5"
                  fill={TOKENS.fg}
                >
                  Talks/
                </text>
                <rect
                  x="248"
                  y="102"
                  width="122"
                  height="32"
                  rx="7"
                  fill={TOKENS.surface2}
                  stroke={TOKENS.line}
                  strokeWidth="1.25"
                />
                <text
                  x="258"
                  y="122"
                  className="font-mono font-medium"
                  fontSize="10.5"
                  fill={TOKENS.fg}
                >
                  Keynote.pptx
                </text>
                <rect
                  x="248"
                  y="142"
                  width="122"
                  height="32"
                  rx="7"
                  fill={TOKENS.surface2}
                  stroke={TOKENS.line}
                  strokeWidth="1.25"
                />
                <text
                  x="258"
                  y="162"
                  className="font-mono font-medium"
                  fontSize="10.5"
                  fill={TOKENS.muted}
                >
                  Panel-Clip.mp4
                </text>
              </g>

              {/* Folder 3: Projects/ */}
              <g>
                <path
                  d="M402 62 H472 L482 74 H512 A10 10 0 0 1 522 84 V178 A10 10 0 0 1 512 188 H412 A10 10 0 0 1 402 178 Z"
                  fill={TOKENS.surface}
                  stroke={TOKENS.line}
                  strokeWidth="1.75"
                />
                <text
                  x="412"
                  y="88"
                  className="font-display font-bold"
                  fontSize="13.5"
                  fill={TOKENS.fg}
                >
                  Projects/
                </text>
                <rect
                  x="412"
                  y="102"
                  width="100"
                  height="32"
                  rx="7"
                  fill={TOKENS.surface2}
                  stroke={TOKENS.line}
                  strokeWidth="1.25"
                />
                <text
                  x="420"
                  y="122"
                  className="font-mono font-medium"
                  fontSize="10"
                  fill={TOKENS.fg}
                >
                  Roadmap.md
                </text>
                <rect
                  x="412"
                  y="142"
                  width="100"
                  height="32"
                  rx="7"
                  fill={TOKENS.surface2}
                  stroke={TOKENS.line}
                  strokeWidth="1.25"
                />
                <text
                  x="420"
                  y="162"
                  className="font-mono font-medium"
                  fontSize="10"
                  fill={TOKENS.muted}
                >
                  Brief.pdf
                </text>
              </g>

              {/* Missing links indicators between folders */}
              <g opacity={frame.missingLinksOpacity.toFixed(2)}>
                <line
                  x1="212"
                  y1="125"
                  x2="236"
                  y2="125"
                  stroke={TOKENS.muted}
                  strokeWidth="1.5"
                  strokeDasharray="3 3"
                />
                <circle cx="224" cy="125" r="9" fill={TOKENS.surface} stroke={TOKENS.line} />
                <text
                  x="224"
                  y="129"
                  textAnchor="middle"
                  className="font-mono font-medium"
                  fontSize="11"
                  fill={TOKENS.muted}
                >
                  ?
                </text>

                <line
                  x1="382"
                  y1="125"
                  x2="402"
                  y2="125"
                  stroke={TOKENS.muted}
                  strokeWidth="1.5"
                  strokeDasharray="3 3"
                />
                <circle cx="392" cy="125" r="9" fill={TOKENS.surface} stroke={TOKENS.line} />
                <text
                  x="392"
                  y="129"
                  textAnchor="middle"
                  className="font-mono font-medium"
                  fontSize="11"
                  fill={TOKENS.muted}
                >
                  ?
                </text>
              </g>

              {/* Beat 2/4: Stale Copy / Downloaded File outside folder control */}
              <g opacity={frame.staleCopyOpacity.toFixed(2)}>
                <path
                  d="M 190 160 C 228 195, 240 220, 265 232"
                  fill="none"
                  stroke={TOKENS.warn}
                  strokeWidth="1.8"
                  strokeDasharray="4 3"
                  markerEnd="url(#cdArrowWarn)"
                />
                <rect
                  x="270"
                  y="210"
                  width="246"
                  height="50"
                  rx="10"
                  fill={TOKENS.warnSoft}
                  stroke={TOKENS.warn}
                  strokeWidth="1.75"
                />
                <text
                  x="284"
                  y="231"
                  className="font-mono font-medium"
                  fontSize="11"
                  fill={TOKENS.warn}
                >
                  Copy-Paste-Doc-v2.docx
                </text>
                <text
                  x="284"
                  y="248"
                  className="font-mono font-medium"
                  fontSize="10"
                  fill={TOKENS.muted}
                >
                  {frame.staleCopySub}
                </text>
              </g>

              {/* Beat 3: Query pulse hitting only 1 chunk + flat guess box */}
              <circle
                cx={frame.leftPulseCx.toFixed(1)}
                cy={frame.leftPulseCy.toFixed(1)}
                r="6"
                fill={TOKENS.warn}
                opacity={frame.leftPulseOpacity}
              />

              <g opacity={frame.leftGuessBoxOpacity.toFixed(2)}>
                <rect
                  x="24"
                  y="274"
                  width="496"
                  height="72"
                  rx="11"
                  fill={TOKENS.surface}
                  stroke={TOKENS.warnBorder}
                  strokeWidth="1.5"
                />
                <text
                  x="38"
                  y="295"
                  className="font-mono font-medium"
                  fontSize="10.5"
                  fill={TOKENS.warn}
                >
                  FLAT KEYWORD GUESS · MISSED TALKS/ &amp; PROJECTS/
                </text>
                <text
                  x="38"
                  y="315"
                  className="font-sans font-semibold"
                  fontSize="12.5"
                  fill={TOKENS.fg}
                >
                  {'"Pricing may have changed in Q4 (no linked decision or talk found)."'}
                </text>
                <text
                  x="38"
                  y="333"
                  className="font-mono font-medium"
                  fontSize="10"
                  fill={TOKENS.muted}
                >
                  No source lineage · isolated text chunk only
                </text>
              </g>

              {/* Beat 4: Revoke warning box */}
              <g opacity={frame.leftRevokeBoxOpacity.toFixed(2)}>
                <rect
                  x="24"
                  y="274"
                  width="496"
                  height="72"
                  rx="11"
                  fill={TOKENS.warnSoft}
                  stroke={TOKENS.warn}
                  strokeWidth="1.75"
                />
                <text
                  x="38"
                  y="296"
                  className="font-mono font-medium"
                  fontSize="10.5"
                  fill={TOKENS.warn}
                >
                  REVOKE INCOMPLETE · LEAKED COPIES REMAIN
                </text>
                <text
                  x="38"
                  y="316"
                  className="font-sans font-semibold"
                  fontSize="12.5"
                  fill={TOKENS.fg}
                >
                  Folder link stopped, but downloaded files &amp; pasted snippets stay live.
                </text>
                <text
                  x="38"
                  y="334"
                  className="font-mono font-medium"
                  fontSize="10"
                  fill={TOKENS.muted}
                >
                  Outside folder control · zero visibility
                </text>
              </g>
            </svg>
          </div>

          <p className="text-[13px] leading-snug font-medium text-slate-600 min-h-[38px]">
            <strong className="font-bold text-slate-900">{beatCopy.leftCaption.lead}</strong>{" "}
            {beatCopy.leftCaption.body}
          </p>
        </div>

        {/* RIGHT PANEL: AFTER (CortexDrive) */}
        <div
          className="rounded-3xl bg-white border p-4 shadow-sm flex flex-col gap-2.5 min-w-0"
          style={{ borderColor: "rgba(15, 107, 99, 0.38)" }}
          aria-label="After: CortexDrive"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-full bg-[#E1EFEC] text-[#0B534D]">
                After
              </span>
              <span className="font-display text-base font-black text-slate-900">
                CortexDrive
              </span>
            </div>
            <span className="font-mono text-[11px] font-semibold text-slate-500 text-right">
              {beatCopy.rightStatus}
            </span>
          </div>

          <div className="w-full rounded-2xl border border-slate-200 bg-[#F8FBFA] overflow-hidden">
            <svg
              className="w-full h-auto block select-none"
              viewBox="0 0 540 365"
              role="img"
              aria-label="CortexDrive connected knowledge graph with slice sharing, query-time ReBAC gate, gold virtual bridge, and instant revoke"
            >
              <defs>
                <marker
                  id="cdArrowMuted"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill={TOKENS.muted} />
                </marker>
              </defs>

              {/* Subtle grid */}
              <g opacity="0.22" stroke={TOKENS.line} strokeWidth="1">
                <line x1="0" y1="90" x2="540" y2="90" />
                <line x1="0" y1="180" x2="540" y2="180" />
                <line x1="0" y1="270" x2="540" y2="270" />
              </g>

              {/* Top Routing / Action Strip */}
              <g opacity={frame.rightQueryBannerOpacity.toFixed(2)}>
                <rect
                  x="20"
                  y="12"
                  width="328"
                  height="30"
                  rx="8"
                  fill={TOKENS.surface}
                  stroke={TOKENS.accent}
                  strokeWidth="1.5"
                />
                <text
                  x="32"
                  y="31"
                  className="font-mono font-medium"
                  fontSize="11"
                  fill={TOKENS.accentStrong}
                >
                  {svgCopy.rightQueryText}
                </text>
              </g>

              <g opacity={frame.rightActionOpacity.toFixed(2)}>
                <rect
                  x="358"
                  y="12"
                  width="162"
                  height="30"
                  rx="15"
                  fill={TOKENS.accentSoft}
                  stroke={TOKENS.accent}
                  strokeWidth="1.5"
                />
                <text
                  x="439"
                  y="31"
                  textAnchor="middle"
                  className="font-mono font-medium"
                  fontSize="11"
                  fill={TOKENS.accentStrong}
                >
                  {frame.rightActionText}
                </text>
              </g>

              {/* Slice Perimeter Boundary (wraps Decision, Project, Talk, Evidence) */}
              <g opacity={frame.sliceBoundaryOpacity.toFixed(2)}>
                <rect
                  x="22"
                  y="54"
                  width="332"
                  height="198"
                  rx="22"
                  fill={TOKENS.accentSoft}
                  fillOpacity={frame.isRevokedBeat ? "0.14" : "0.52"}
                />
                <rect
                  x="22"
                  y="54"
                  width="332"
                  height="198"
                  rx="22"
                  fill="none"
                  stroke={frame.isRevokedBeat ? TOKENS.muted : TOKENS.accent}
                  strokeWidth="2.5"
                  strokeDasharray={frame.isRevokedBeat ? "6 5" : undefined}
                />
                <rect x="34" y="45" width="174" height="18" rx="9" fill={TOKENS.accent} />
                <text
                  x="121"
                  y="57"
                  textAnchor="middle"
                  className="font-mono font-medium"
                  fontSize="9.5"
                  fill="#FFFFFF"
                >
                  {frame.isRevokedBeat ? svgCopy.sliceTagRevoked : svgCopy.sliceTagActive}
                </text>
              </g>

              {/* Query Gate Shield icon on right edge of slice */}
              <g opacity={frame.queryGateShieldOpacity.toFixed(2)}>
                <rect
                  x="340"
                  y="114"
                  width="28"
                  height="34"
                  rx="8"
                  fill={TOKENS.surface}
                  stroke={TOKENS.accent}
                  strokeWidth="2"
                />
                <path
                  d="M354 122 L362 126 V133 C362 138 358 141 354 143 C350 141 346 138 346 133 V126 Z"
                  fill={TOKENS.accentSoft}
                  stroke={TOKENS.accent}
                  strokeWidth="1.5"
                />
              </g>

              {/* Recorded Graph Edges */}
              <g>
                <path
                  d="M 136 104 L 222 104"
                  fill="none"
                  stroke={TOKENS.muted}
                  strokeWidth="2"
                  strokeDasharray="100"
                  strokeDashoffset={frame.edgeDashOffset.toFixed(1)}
                  markerEnd="url(#cdArrowMuted)"
                />
                <text
                  x="179"
                  y="96"
                  textAnchor="middle"
                  className="font-mono font-medium"
                  fontSize="9"
                  fill={TOKENS.muted}
                >
                  DRIVES
                </text>

                <path
                  d="M 88 128 L 88 176"
                  fill="none"
                  stroke={TOKENS.muted}
                  strokeWidth="2"
                  strokeDasharray="100"
                  strokeDashoffset={frame.edgeDashOffset.toFixed(1)}
                  markerEnd="url(#cdArrowMuted)"
                />
                <text
                  x="96"
                  y="156"
                  className="font-mono font-medium"
                  fontSize="9"
                  fill={TOKENS.muted}
                >
                  EXPLAINS
                </text>

                <path
                  d="M 272 128 L 272 176"
                  fill="none"
                  stroke={TOKENS.muted}
                  strokeWidth="2"
                  strokeDasharray="100"
                  strokeDashoffset={frame.edgeDashOffset.toFixed(1)}
                  markerEnd="url(#cdArrowMuted)"
                />
                <text
                  x="280"
                  y="156"
                  className="font-mono font-medium"
                  fontSize="9"
                  fill={TOKENS.muted}
                >
                  BACKED_BY
                </text>

                <path
                  d="M 326 104 L 392 104"
                  fill="none"
                  stroke={TOKENS.line}
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                />
              </g>

              {/* Gold Dashed Virtual Bridge (Talk <-> Evidence, session-only) */}
              <g opacity={frame.virtualBridgeOpacity.toFixed(2)}>
                <path
                  d="M 142 204 L 216 204"
                  fill="none"
                  stroke={TOKENS.bridge}
                  strokeWidth="3"
                  strokeDasharray="7 5"
                  strokeDashoffset={frame.virtualBridgeDashOffset.toFixed(1)}
                />
                <rect
                  x="109"
                  y="218"
                  width="140"
                  height="19"
                  rx="9.5"
                  fill={TOKENS.bridgeSoft}
                  stroke={TOKENS.bridge}
                  strokeWidth="1.2"
                />
                <text
                  x="179"
                  y="231"
                  textAnchor="middle"
                  className="font-mono font-medium"
                  fontSize="9"
                  fill={TOKENS.bridge}
                >
                  {svgCopy.virtualBridgeLabel}
                </text>
              </g>

              {/* Nodes inside slice */}
              <g>
                <g>
                  <rect
                    x="38"
                    y="78"
                    width="98"
                    height="48"
                    rx="12"
                    fill={TOKENS.surface}
                    stroke={TOKENS.accent}
                    strokeWidth="2"
                  />
                  <text
                    x="87"
                    y="99"
                    textAnchor="middle"
                    className="font-display font-bold"
                    fontSize="13"
                    fill={TOKENS.fg}
                  >
                    Decision
                  </text>
                  <text
                    x="87"
                    y="115"
                    textAnchor="middle"
                    className="font-mono font-medium"
                    fontSize="9.5"
                    fill={TOKENS.muted}
                  >
                    Tier Shift Q4
                  </text>
                </g>

                <g>
                  <rect
                    x="224"
                    y="78"
                    width="102"
                    height="48"
                    rx="12"
                    fill={TOKENS.surface}
                    stroke={TOKENS.accent}
                    strokeWidth="2"
                  />
                  <text
                    x="275"
                    y="99"
                    textAnchor="middle"
                    className="font-display font-bold"
                    fontSize="13"
                    fill={TOKENS.fg}
                  >
                    Project
                  </text>
                  <text
                    x="275"
                    y="115"
                    textAnchor="middle"
                    className="font-mono font-medium"
                    fontSize="9.5"
                    fill={TOKENS.muted}
                  >
                    Pricing v2
                  </text>
                </g>

                <g>
                  <rect
                    x="38"
                    y="178"
                    width="102"
                    height="48"
                    rx="12"
                    fill={TOKENS.surface}
                    stroke={TOKENS.accent}
                    strokeWidth="2"
                  />
                  <text
                    x="89"
                    y="199"
                    textAnchor="middle"
                    className="font-display font-bold"
                    fontSize="13"
                    fill={TOKENS.fg}
                  >
                    Talk
                  </text>
                  <text
                    x="89"
                    y="215"
                    textAnchor="middle"
                    className="font-mono font-medium"
                    fontSize="9.5"
                    fill={TOKENS.muted}
                  >
                    Keynote Notes
                  </text>
                </g>

                <g>
                  <rect
                    x="220"
                    y="178"
                    width="110"
                    height="48"
                    rx="12"
                    fill={TOKENS.surface}
                    stroke={TOKENS.accent}
                    strokeWidth="2"
                  />
                  <text
                    x="275"
                    y="199"
                    textAnchor="middle"
                    className="font-display font-bold"
                    fontSize="13"
                    fill={TOKENS.fg}
                  >
                    Evidence
                  </text>
                  <text
                    x="275"
                    y="215"
                    textAnchor="middle"
                    className="font-mono font-medium"
                    fontSize="9.5"
                    fill={TOKENS.muted}
                  >
                    Customer Study
                  </text>
                </g>
              </g>

              {/* Outside nodes (stay dimmed / excluded) */}
              <g opacity={frame.outsideNodesOpacity.toFixed(2)}>
                <g>
                  <rect
                    x="394"
                    y="72"
                    width="128"
                    height="64"
                    rx="12"
                    fill={TOKENS.surface}
                    stroke={TOKENS.warnBorder}
                    strokeWidth="1.5"
                  />
                  <text
                    x="458"
                    y="94"
                    textAnchor="middle"
                    className="font-display font-bold"
                    fontSize="12"
                    fill={TOKENS.fg}
                  >
                    Locked Private
                  </text>
                  <text
                    x="458"
                    y="110"
                    textAnchor="middle"
                    className="font-mono font-medium"
                    fontSize="9.5"
                    fill={TOKENS.muted}
                  >
                    Salary / HR Note
                  </text>
                  <text
                    x="458"
                    y="126"
                    textAnchor="middle"
                    className="font-mono font-medium"
                    fontSize="8.5"
                    fill={TOKENS.warn}
                  >
                    LOCKED OUT
                  </text>
                </g>

                <g>
                  <rect
                    x="394"
                    y="174"
                    width="128"
                    height="52"
                    rx="12"
                    fill={TOKENS.surface}
                    stroke={TOKENS.line}
                    strokeWidth="1.5"
                  />
                  <text
                    x="458"
                    y="197"
                    textAnchor="middle"
                    className="font-display font-bold"
                    fontSize="12"
                    fill={TOKENS.fg}
                  >
                    Unrelated
                  </text>
                  <text
                    x="458"
                    y="213"
                    textAnchor="middle"
                    className="font-mono font-medium"
                    fontSize="9.5"
                    fill={TOKENS.muted}
                  >
                    Project Beta
                  </text>
                </g>
              </g>

              {/* Beat 3: Query traversal pulse + Prompt-Injection Probe bounce */}
              <circle
                cx={frame.rightPulseCx.toFixed(1)}
                cy={frame.rightPulseCy.toFixed(1)}
                r="6"
                fill={TOKENS.accent}
                opacity={frame.rightPulseOpacity}
              />

              <g opacity={frame.probeOpacity.toFixed(2)}>
                <path
                  d="M 458 42 Q 415 80 368 128"
                  fill="none"
                  stroke={TOKENS.warn}
                  strokeWidth="1.8"
                  strokeDasharray="4 3"
                />
                <circle
                  cx={frame.probeCx.toFixed(1)}
                  cy={frame.probeCy.toFixed(1)}
                  r="6"
                  fill={TOKENS.warn}
                />
                <rect
                  x="364"
                  y="138"
                  width="164"
                  height="22"
                  rx="7"
                  fill={TOKENS.warnSoft}
                  stroke={TOKENS.warn}
                  strokeWidth="1.2"
                />
                <text
                  x="446"
                  y="153"
                  textAnchor="middle"
                  className="font-mono font-medium"
                  fontSize="9.5"
                  fill={TOKENS.warn}
                >
                  {svgCopy.probeText}
                </text>
              </g>

              {/* Beat 3: Grounded Answer Card */}
              <g opacity={frame.rightAnswerBoxOpacity.toFixed(2)}>
                <rect
                  x="24"
                  y="274"
                  width="496"
                  height="72"
                  rx="11"
                  fill={TOKENS.surface}
                  stroke={TOKENS.accent}
                  strokeWidth="1.75"
                />
                <text
                  x="38"
                  y="295"
                  className="font-mono font-medium"
                  fontSize="10.5"
                  fill={TOKENS.accentStrong}
                >
                  {svgCopy.rightAnswerHeader}
                </text>
                <text
                  x="38"
                  y="315"
                  className="font-sans font-semibold"
                  fontSize="12.5"
                  fill={TOKENS.fg}
                >
                  {'"Enterprise shift drove the change — linked via Talk & Evidence."'}
                </text>
                <text
                  x="38"
                  y="333"
                  className="font-mono font-medium"
                  fontSize="10"
                  fill={TOKENS.muted}
                >
                  {svgCopy.rightAnswerSources}
                </text>
              </g>

              {/* Beat 4: Revoked / Instant Denial Box */}
              <g opacity={frame.rightRevokeBoxOpacity.toFixed(2)}>
                <rect
                  x="24"
                  y="274"
                  width="496"
                  height="72"
                  rx="11"
                  fill={TOKENS.accentSoft}
                  stroke={TOKENS.accent}
                  strokeWidth="1.75"
                />
                <text
                  x="38"
                  y="296"
                  className="font-mono font-medium"
                  fontSize="10.5"
                  fill={TOKENS.accentStrong}
                >
                  {svgCopy.rightRevokeHeader}
                </text>
                <text
                  x="38"
                  y="316"
                  className="font-sans font-semibold"
                  fontSize="12.5"
                  fill={TOKENS.fg}
                >
                  Slice perimeter snapped shut &mdash; access check immediately blocks all queries.
                </text>
                <text
                  x="38"
                  y="334"
                  className="font-mono font-medium"
                  fontSize="10"
                  fill={TOKENS.muted}
                >
                  {svgCopy.rightRevokeSub}
                </text>
              </g>
            </svg>
          </div>

          <p className="text-[13px] leading-snug font-medium text-slate-600 min-h-[38px]">
            <strong className="font-bold text-slate-900">{beatCopy.rightCaption.lead}</strong>{" "}
            {beatCopy.rightCaption.body}
          </p>
        </div>
      </div>

      {/* Footer Legend */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 px-1 font-mono text-xs text-slate-500">
        <div className="flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-5 h-0.5 bg-[#55655F]" />
            Recorded edge
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-5 border-t-[2.5px] border-dashed border-[#B8860B]" />
            {audienceCopy.legendBridge}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-3.5 h-3.5 rounded-[4px] border-2 border-[#0F6B63] bg-[#E1EFEC]" />
            {audienceCopy.legendSlice}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-3.5 h-3.5 rounded-[4px] border-2 border-[#B43714] bg-[#FBEDE6]" />
            Over-shared / Excluded private node
          </span>
        </div>
        <span className="hidden sm:inline">Space: Play/Pause &middot; Keys 1&ndash;4: Jump beat</span>
      </div>
    </section>
  );
}
