"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { SignedIn, SignedOut, SignInButton } from "@clerk/nextjs";
import {
  Activity,
  ArrowRight,
  Bot,
  BrainCircuit,
  Briefcase,
  Building2,
  ChevronRight,
  Compass,
  FileWarning,
  GitBranch,
  Layers,
  Lock,
  MessageSquareOff,
  SearchX,
  ShieldCheck,
  Sparkles,
  UserSearch,
  X,
} from "lucide-react";
import { VideoPlayer } from "@/components/VideoPlayer";
import { BeforeAfterDiagram } from "@/components/BeforeAfterDiagram";

// Videos are hosted on GCS (not bundled in the Docker image — public/videos/ is excluded
// from the Cloud Build context to keep image size manageable).
const GCS_VIDEOS = "https://storage.googleapis.com/cortex-drive-videos";
const VIDEOS = [
  { src: `${GCS_VIDEOS}/CortexDrive-Introduction.mp4`, title: "Introduction", label: "What is CortexDrive?" },
  { src: `${GCS_VIDEOS}/CortexDrive-KnowledgeThatReasons.mp4`, title: "Knowledge That Reasons", label: "Knowledge That Reasons" },
  {
    src: `${GCS_VIDEOS}/CortexDrive-InstitutionalMemoryMadeNavigable.mp4`,
    title: "Institutional Memory Made Navigable",
    label: "Institutional Memory Made Navigable",
  },
];

const PROPERTIES = [
  {
    title: "Deterministic Routing Before Any LLM Call",
    body: "Questions are classified and scoped deterministically before any model runs; every response is grounded to that turn’s tool results (auditResponseUrls(), and \"No data found\" when nothing exists).",
    icon: Compass,
    accent: "bg-primary/5 text-primary border-primary/15",
  },
  {
    title: "Inferred Connections, Never Polluted Data",
    body: "Cross-domain links are discovered at query time as session-only gold dashed bridges—never written back to the graph, keeping your institutional record clean.",
    icon: GitBranch,
    accent: "bg-amber-500/10 text-amber-700 border-amber-500/20",
  },
  {
    title: "Access Enforced Before the AI Reads",
    body: "Relationship-based access control (Zanzibar model) and query-time boundaries decide what can be retrieved—never a prompt. Share a slice with expiry, lock private notes, or revoke access immediately on the next request.",
    icon: ShieldCheck,
    accent: "bg-emerald-500/10 text-emerald-700 border-emerald-500/20",
  },
];

const LIMITATIONS = [
  {
    title: "Not cloud file storage",
    body: "Folders hold isolated files without structure. CortexDrive holds connected knowledge and enforces access per slice at the query layer.",
    icon: FileWarning,
  },
  {
    title: "Not a keyword search bar or wiki",
    body: "Search ranks the nearest text chunk. CortexDrive traverses relationships across sources and explains why ideas connect.",
    icon: SearchX,
  },
  {
    title: "Not a prompt-filtered chatbot (and guests explore read-only today)",
    body: "The AI never decides who sees what. Unauthenticated public guest links are read-only graph exploration (click, search, expand)—sign in to ask natural-language questions and generate cross-domain bridges.",
    icon: MessageSquareOff,
  },
];

const USE_CASES = [
  {
    title: "Organizational Memory",
    body: "Keep senior engineers’ and architects’ decision traces as a permanent asset.",
    icon: Building2,
  },
  {
    title: "Long-Term Memory for AI Agents",
    body: "Plug tools and agents into governed context over API/MCP without duplicating data.",
    icon: Bot,
  },
  {
    title: "Enterprise Knowledge Layer",
    body: "Connect documents, websites, talks, and work history with session-only cross-domain bridges.",
    icon: Layers,
  },
  {
    title: "Personal Career Memory",
    body: "Render a career, publications, and projects as an explorable topology you can share live.",
    icon: Briefcase,
  },
];

interface LandingPageClientProps {
  guestProfileUrl: string | null;
}

export function LandingPageClient({ guestProfileUrl }: LandingPageClientProps) {
  const [showOrientation, setShowOrientation] = useState(false);

  useEffect(() => {
    if (!showOrientation) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setShowOrientation(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showOrientation]);

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground overflow-x-hidden font-sans">
      <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-primary via-accent to-primary" />
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-full max-w-7xl h-[600px] bg-primary/5 blur-[120px] rounded-full -z-10" />

      {/* Header */}
      <header className="container mx-auto px-6 sm:px-8 h-20 flex items-center justify-between z-40">
        <Link href="/" className="flex items-center gap-3 group">
          <div className="w-10 h-10 rounded-xl bg-primary flex items-center justify-center shadow-xl shadow-primary/20 group-hover:scale-105 transition-transform">
            <BrainCircuit className="text-white w-6 h-6" />
          </div>
          <span className="text-2xl font-extrabold tracking-tighter font-display">CortexDrive</span>
        </Link>

        <nav aria-label="Primary navigation" className="flex items-center gap-4 sm:gap-7">
          <a href="#properties" className="hidden md:inline-block text-sm font-bold text-slate-600 hover:text-primary transition-colors">
            How It Works
          </a>
          <a href="#limitations" className="hidden md:inline-block text-sm font-bold text-slate-600 hover:text-primary transition-colors">
            What It Isn&apos;t
          </a>
          <a href="#use-cases" className="hidden md:inline-block text-sm font-bold text-slate-600 hover:text-primary transition-colors">
            Use Cases
          </a>
          <button
            type="button"
            onClick={() => setShowOrientation(true)}
            className="hidden sm:inline-flex items-center gap-1.5 text-sm font-bold text-primary hover:opacity-80 transition-opacity cursor-pointer"
          >
            Live Guest Demo
          </button>
          <div className="hidden md:block h-4 w-px bg-slate-200" />
          <SignedIn>
            <Link
              href="/dashboard"
              className="text-sm font-bold text-primary flex items-center gap-1.5 hover:translate-x-0.5 transition-transform"
            >
              Go to Dashboard <ChevronRight className="w-4 h-4" />
            </Link>
          </SignedIn>
          <SignedOut>
            <SignInButton mode="modal" fallbackRedirectUrl="/dashboard">
              <button
                type="button"
                className="px-4 sm:px-5 py-2 rounded-xl border border-primary/25 text-sm font-bold text-primary hover:bg-primary/5 transition-colors cursor-pointer"
              >
                Sign In
              </button>
            </SignInButton>
          </SignedOut>
        </nav>
      </header>

      <main className="flex-1 flex flex-col container mx-auto px-6 sm:px-8 pt-16 sm:pt-20 pb-24">
        {/* Hero */}
        <section className="flex flex-col items-start gap-7 max-w-5xl">
          <div className="inline-flex items-center gap-2.5 px-4 py-2 rounded-full bg-primary/5 border border-primary/15 text-primary text-[11px] font-black uppercase tracking-[0.18em]">
            <Activity className="w-3.5 h-3.5 animate-pulse" />
            <span>INTELLIGENCE INFRASTRUCTURE · ATOMIC MEMORY PRIMITIVE</span>
          </div>

          <h1 className="text-4xl sm:text-6xl lg:text-7xl font-black font-display tracking-tighter leading-[0.98] text-slate-900">
            Files were built for people.{" "}
            <span className="text-transparent bg-clip-text bg-gradient-to-br from-primary to-accent">
              Knowledge in the age of AI needs a map.
            </span>
          </h1>

          <div className="max-w-3xl space-y-3 text-base sm:text-lg text-muted-foreground leading-relaxed font-medium">
            <p>
              CortexDrive is the memory primitive that people, teams, and AI tools plug into—capturing not just documents and events, but how they connect and{" "}
              <span className="text-foreground font-bold">why</span> decisions were made.
            </p>
            <p>
              Instead of sharing whole folders or trusting prompts to guard data, you share any connected slice of the graph with access rules attached—and take it back in one click.
            </p>
          </div>

          <p className="text-sm sm:text-base italic font-semibold text-primary">
            &ldquo;May your intelligence stay connected, scoped, and ever yours to take back.&rdquo;
          </p>

          <div className="flex flex-col sm:flex-row gap-4 pt-2">
            <button
              type="button"
              onClick={() => setShowOrientation(true)}
              className="h-14 px-8 rounded-2xl border-2 border-primary/30 bg-white text-primary font-black text-base flex items-center justify-center gap-2.5 hover:border-primary hover:bg-primary/5 transition-all shadow-sm cursor-pointer"
            >
              Explore a Live Slice
              <ArrowRight className="w-4 h-4" />
            </button>

            <SignedIn>
              <Link
                href="/dashboard"
                className="h-14 px-9 rounded-2xl bg-primary text-white font-black text-base flex items-center justify-center hover:scale-[1.02] transition-all shadow-xl shadow-primary/25 active:scale-95 group"
              >
                Ask CortexDrive
                <ArrowRight className="ml-2.5 w-4 h-4 group-hover:translate-x-1 transition-transform" />
              </Link>
            </SignedIn>
            <SignedOut>
              <SignInButton mode="modal" fallbackRedirectUrl="/dashboard">
                <button
                  type="button"
                  className="h-14 px-9 rounded-2xl bg-primary text-white font-black text-base flex items-center justify-center hover:scale-[1.02] transition-all shadow-xl shadow-primary/25 active:scale-95 group cursor-pointer"
                >
                  Ask CortexDrive
                  <ArrowRight className="ml-2.5 w-4 h-4 group-hover:translate-x-1 transition-transform" />
                </button>
              </SignInButton>
            </SignedOut>
          </div>
        </section>

        {/* Interactive Before vs. After Architecture Contrast (S4-12) */}
        <BeforeAfterDiagram />

        {/* Three Properties */}
        <section id="properties" className="mt-24 scroll-mt-24">
          <div className="mb-10 max-w-2xl">
            <p className="text-[11px] font-black uppercase tracking-[0.2em] text-primary mb-2">How It Works</p>
            <h2 className="text-3xl sm:text-4xl font-black font-display tracking-tight text-slate-900">
              Three properties enforced in code, not prompts
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
            {PROPERTIES.map((prop) => {
              const Icon = prop.icon;
              return (
                <div
                  key={prop.title}
                  className="flex flex-col gap-4 rounded-3xl bg-white border border-slate-200/80 p-7 shadow-sm"
                >
                  <div className={`w-12 h-12 rounded-xl flex items-center justify-center border ${prop.accent}`}>
                    <Icon className="w-6 h-6" />
                  </div>
                  <h3 className="text-xl font-black font-display tracking-tight text-slate-900">{prop.title}</h3>
                  <p className="text-muted-foreground text-sm leading-relaxed font-medium">{prop.body}</p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Honest Boundaries ("What CortexDrive Is NOT") */}
        <section id="limitations" className="mt-24 scroll-mt-24">
          <div className="mb-10 max-w-2xl">
            <p className="text-[11px] font-black uppercase tracking-[0.2em] text-primary mb-2">Honest Boundaries</p>
            <h2 className="text-3xl sm:text-4xl font-black font-display tracking-tight text-slate-900">
              What CortexDrive Is NOT
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {LIMITATIONS.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="rounded-3xl bg-slate-100/75 border border-slate-200/90 p-7 flex flex-col gap-3"
                >
                  <div className="w-10 h-10 rounded-xl bg-white border border-slate-200 flex items-center justify-center text-slate-700">
                    <Icon className="w-5 h-5" />
                  </div>
                  <h3 className="text-lg font-black font-display text-slate-900">{item.title}</h3>
                  <p className="text-sm text-slate-600 leading-relaxed font-medium">{item.body}</p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Four Equal Use Cases */}
        <section id="use-cases" className="mt-24 scroll-mt-24">
          <div className="mb-10 max-w-2xl">
            <p className="text-[11px] font-black uppercase tracking-[0.2em] text-primary mb-2">Use Cases</p>
            <h2 className="text-3xl sm:text-4xl font-black font-display tracking-tight text-slate-900">
              One memory primitive across four surfaces
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {USE_CASES.map((uc) => {
              const Icon = uc.icon;
              return (
                <div
                  key={uc.title}
                  className="rounded-3xl bg-white border border-slate-200/80 p-6 flex flex-col gap-3 shadow-sm"
                >
                  <div className="w-10 h-10 rounded-xl bg-primary/5 border border-primary/15 flex items-center justify-center text-primary">
                    <Icon className="w-5 h-5" />
                  </div>
                  <h3 className="text-base font-black font-display text-slate-900">{uc.title}</h3>
                  <p className="text-sm text-slate-600 leading-relaxed font-medium">{uc.body}</p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Video Walkthroughs */}
        <section className="mt-24 relative">
          <div className="mb-4 flex flex-col sm:flex-row sm:items-end justify-between gap-2">
            <div>
              <p className="text-[11px] font-black uppercase tracking-[0.2em] text-primary">Walkthroughs</p>
              <p className="text-sm text-slate-600 font-medium mt-1">
                Product walkthrough videos (recorded May 2026) — core graph &amp; decision-trace concepts.
              </p>
            </div>
          </div>
          <div className="relative z-10 p-2 bg-slate-900 rounded-[2.5rem] shadow-[0_30px_80px_-20px_rgba(2,6,23,0.35)] border border-slate-800 overflow-hidden">
            <VideoPlayer videos={VIDEOS} />
          </div>
        </section>

        {/* Discovery Strip */}
        <section className="mt-16 flex flex-col sm:flex-row items-center justify-center gap-3 py-8 border-y border-slate-200 text-center sm:text-left">
          <UserSearch className="w-5 h-5 text-primary shrink-0" />
          <p className="text-sm font-medium text-slate-600">
            Explore 26 years of real work, projects, and publications as a live public knowledge graph — no sign-in required.{" "}
            <button
              type="button"
              onClick={() => setShowOrientation(true)}
              className="text-primary font-bold underline underline-offset-2 hover:opacity-75 transition-opacity cursor-pointer"
            >
              Explore Live Career Graph →
            </button>
          </p>
        </section>

        {/* Closing Band */}
        <section className="mt-16 rounded-3xl bg-white border border-slate-200 p-8 sm:p-10 flex flex-col md:flex-row items-start md:items-center justify-between gap-6 shadow-sm">
          <div className="space-y-1.5">
            <h2 className="text-2xl sm:text-3xl font-black font-display text-slate-900">
              Ready to explore a connected slice?
            </h2>
            <p className="text-sm text-slate-600 font-medium">
              Open the public career graph immediately with zero sign-in, or sign in to ask questions over your own knowledge.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setShowOrientation(true)}
              className="px-6 py-3 rounded-xl border border-primary/30 text-sm font-black text-primary hover:bg-primary/5 transition-colors cursor-pointer"
            >
              Explore Live Graph (No Sign-In)
            </button>
            <SignedIn>
              <Link
                href="/dashboard"
                className="px-6 py-3 rounded-xl bg-primary text-white text-sm font-black hover:opacity-95 transition-opacity"
              >
                Go to Dashboard
              </Link>
            </SignedIn>
            <SignedOut>
              <SignInButton mode="modal" fallbackRedirectUrl="/dashboard">
                <button
                  type="button"
                  className="px-6 py-3 rounded-xl bg-primary text-white text-sm font-black hover:opacity-95 transition-opacity cursor-pointer"
                >
                  Sign In
                </button>
              </SignInButton>
            </SignedOut>
          </div>
        </section>
      </main>

      {/* 1-Screen Orientation Card Modal */}
      {showOrientation && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="orientation-card-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
        >
          <div
            className="absolute inset-0 bg-slate-950/60 backdrop-blur-sm"
            onClick={() => setShowOrientation(false)}
          />
          <div className="relative w-full max-w-2xl rounded-3xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-6 sm:px-8 py-5 border-b border-slate-100 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
                  <Compass className="w-5 h-5" />
                </div>
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.18em] text-primary">Public Guest Explorer</p>
                  <h2 id="orientation-card-title" className="text-xl font-black font-display text-slate-900">
                    1-Screen Orientation
                  </h2>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close orientation card"
                onClick={() => setShowOrientation(false)}
                className="p-2 rounded-full hover:bg-slate-100 text-slate-500 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 sm:p-8 space-y-5">
              <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-4 space-y-1">
                <p className="text-xs font-black uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-primary" />
                  What you&apos;re looking at
                </p>
                <p className="text-sm text-slate-600 leading-relaxed">
                  A live <strong className="text-slate-900">public-only</strong> career graph (<code className="text-xs">PUBLIC</code>/<code className="text-xs">SYSTEM</code> tier only; private notes and org data are excluded at the database layer).
                </p>
              </div>

              <div className="space-y-2.5">
                <p className="text-xs font-black uppercase tracking-wider text-slate-700">How to explore in 30 seconds</p>
                <ol className="space-y-2 text-sm text-slate-700">
                  <li className="flex gap-2.5">
                    <span className="font-black text-primary shrink-0">1.</span>
                    <span>
                      <strong>Double-click any category grouper (⊕)</strong> to bloom connected items (⊖ collapses back; <strong>Undo</strong> steps back).
                    </span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-black text-primary shrink-0">2.</span>
                    <span>
                      <strong>Click any node (ⓘ)</strong> to read grounded details, grouper items, and source links.
                    </span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-black text-primary shrink-0">3.</span>
                    <span>
                      <strong>Use Search</strong> at the top-left to jump to any role, technology, or publication.
                    </span>
                  </li>
                </ol>
              </div>

              <div className="rounded-2xl bg-primary/5 border border-primary/15 p-4 flex items-start gap-2.5">
                <Sparkles className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                <p className="text-xs sm:text-sm text-slate-700 leading-relaxed">
                  <strong>Guest scope note:</strong> Read-only exploration, zero sign-in required (even if the live graph is paused or waking up, a saved copy loads cleanly). Sign in to ask natural-language questions and generate cross-domain gold dashed bridges.
                </p>
              </div>

              <div className="pt-1 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                {guestProfileUrl ? (
                  <Link
                    href={guestProfileUrl}
                    prefetch={false}
                    className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-primary text-white text-sm font-black hover:opacity-95 transition-opacity shadow-md shadow-primary/20"
                  >
                    Open Live Career Graph →
                  </Link>
                ) : (
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3 w-full justify-between">
                    <button
                      type="button"
                      disabled
                      className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-slate-200 text-slate-500 text-sm font-black cursor-not-allowed"
                    >
                      Open Live Career Graph →
                    </button>
                    <p className="text-xs font-semibold text-amber-700">
                      Public career link is not configured yet — sign in to explore.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <footer className="border-t border-slate-200 py-12 bg-slate-50/70 mt-auto">
        <div className="container mx-auto px-6 sm:px-8 flex flex-col md:flex-row items-center justify-between gap-6">
          <div className="flex flex-col gap-2 items-center md:items-start">
            <div className="flex items-center gap-2">
              <BrainCircuit className="w-5 h-5 text-primary" />
              <span className="font-black text-lg tracking-tighter">CortexDrive</span>
            </div>
            <p className="text-xs font-semibold text-slate-500">
              May your intelligence stay connected, scoped, and ever yours to take back.
            </p>
          </div>
          <nav aria-label="Footer navigation" className="flex flex-wrap items-center justify-center gap-6 text-xs font-bold text-slate-600">
            <a href="#properties" className="hover:text-primary transition-colors">
              How It Works
            </a>
            <a href="#limitations" className="hover:text-primary transition-colors">
              Security &amp; Boundaries
            </a>
            <button
              type="button"
              onClick={() => setShowOrientation(true)}
              className="hover:text-primary transition-colors cursor-pointer"
            >
              Live Career Graph
            </button>
            <SignedIn>
              <Link href="/dashboard" className="text-primary hover:opacity-80 transition-opacity">
                Go to Dashboard
              </Link>
            </SignedIn>
            <SignedOut>
              <SignInButton mode="modal" fallbackRedirectUrl="/dashboard">
                <button type="button" className="text-primary hover:opacity-80 transition-opacity cursor-pointer">
                  Sign In / Create Account
                </button>
              </SignInButton>
            </SignedOut>
          </nav>
        </div>
      </footer>
    </div>
  );
}
