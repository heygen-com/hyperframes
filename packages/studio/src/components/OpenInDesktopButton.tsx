import { useCallback, useEffect, useRef, useState } from "react";
import { useStudioShellContext } from "../contexts/StudioContext";
import { useFileManagerContextOptional } from "../contexts/FileManagerContext";
import { usePlayerStore } from "../player";
import { resolveTabId } from "../telemetry/tabId";
import { studioApiFetch } from "../utils/studioApiFetch";
import { trackStudioEvent } from "../utils/studioTelemetry";
import { DesktopAppCard } from "./desktop-card/DesktopAppCard";
import { DesktopInstallPill } from "./desktop-card/DesktopInstallPill";
import {
  canShowDesktopUpsell,
  closeDesktopCard,
  launchDesktopDownload,
  maybeAutoOpenDesktopCard,
  openDesktopCard,
  resolveDownloadOs,
  setDesktopCardRoute,
  useDesktopCardStore,
  withDesktopCta,
} from "./desktop-card/desktopCardStore";
import {
  GuideCard,
  Swap,
  isWaiting,
  labelOf,
  moodOf,
  type DesktopCtaPlacement,
  type DesktopRoute,
  type Progress,
} from "./DesktopGuideCard";
import { FrameyGlyph } from "./FrameyGlyph";
import { Button, Popover, cn } from "./ui";

// "Install the desktop app": the preview server (`/api/open-in-desktop`) says whether to show it, whether the app is
// here and whether it takes the project. With the app ready a press opens the project in it; otherwise in the header
// it renders the glowing "Make editing easier" pill and 5-scene Desktop card (with once-a-week auto-open after
// watching or exporting).
const ROUTE = "/api/open-in-desktop";
const GAZE = 2.2;
const OPENING_MS = 1600;
const POLL_MS = 2000;
const SLOW_MS = 60_000;

type OpenResult = { opened: true } | { opened: false; reason: string; downloadUrl: string };
type Eligibility = "open_in_app" | "download" | "no_app_for_platform";
type GuideStep = "opened" | "closed" | "download_opened" | "install_detected";

const eligibilityOf = (route: DesktopRoute): Eligibility =>
  route.handoff ? "open_in_app" : route.downloadUrl ? "download" : "no_app_for_platform";

async function readRoute(placement: DesktopCtaPlacement): Promise<DesktopRoute | null> {
  const res = await studioApiFetch(ROUTE);
  if (!res.ok) return null;
  const body = (await res.json()) as {
    available?: unknown;
    handoff?: unknown;
    downloadUrl?: unknown;
    os?: unknown;
    installed?: unknown;
  } | null;
  if (!body) return null;
  const downloadUrl = typeof body.downloadUrl === "string" ? body.downloadUrl : null;
  return {
    handoff: body.available === true && body.handoff === true,
    downloadUrl: body.available === true ? downloadUrl : null,
    context: {
      os: typeof body.os === "string" ? body.os : "unknown",
      app_installed: body.installed === true,
      download_available: downloadUrl !== null,
      placement,
    },
  };
}

function useDesktopRoute(placement: DesktopCtaPlacement) {
  const [route, setRoute] = useState<DesktopRoute | null>(null);
  useEffect(() => {
    let live = true;
    readRoute(placement)
      .then((answered) => {
        if (!live || !answered) return;
        trackStudioEvent("desktop_cta_eligibility", {
          eligibility: eligibilityOf(answered),
          ...answered.context,
        });
        if (answered.handoff || answered.downloadUrl) {
          setRoute(answered);
          if (placement === "header") setDesktopCardRoute(answered);
        } else if (placement === "header") {
          setDesktopCardRoute(null);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
      if (placement === "header") {
        closeDesktopCard();
        setDesktopCardRoute(null);
      }
    };
  }, [placement]);
  const updateRoute = useCallback(
    (next: DesktopRoute) => {
      setRoute(next);
      if (placement === "header") setDesktopCardRoute(next);
    },
    [placement],
  );
  return [route, updateRoute] as const;
}

function useImpression(anchor: React.RefObject<HTMLElement | null>, route: DesktopRoute | null) {
  const shown = route !== null;
  const routeRef = useRef(route);
  routeRef.current = route;
  useEffect(() => {
    const el = anchor.current;
    if (!shown || !el) return;
    const record = () => {
      const now = routeRef.current!;
      trackStudioEvent("desktop_cta_impression", {
        eligibility: eligibilityOf(now),
        ...now.context,
      });
    };
    if (typeof IntersectionObserver === "undefined") return record();
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      record();
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [anchor, shown]);
}

function useGaze(
  anchor: React.RefObject<HTMLElement | null>,
  eye: React.RefObject<SVGGElement | null>,
) {
  useEffect(() => {
    let frame = 0;
    const look = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = anchor.current?.getBoundingClientRect();
        if (!box || !eye.current) return;
        const dx = event.clientX - (box.left + box.height / 2);
        const dy = event.clientY - (box.top + box.height / 2);
        const distance = Math.hypot(dx, dy) || 1;
        eye.current.style.transform = `translate(${(dx / distance) * GAZE}px, ${(dy / distance) * GAZE}px)`;
      });
    };
    window.addEventListener("pointermove", look);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", look);
    };
  }, [anchor, eye]);
}

function useInstallWatch(
  watching: boolean,
  placement: DesktopCtaPlacement,
  onAnswer: (route: DesktopRoute) => void,
): void {
  useEffect(() => {
    if (!watching) return;
    let live = true;
    const ask = () =>
      readRoute(placement)
        .then((answered) => live && answered && onAnswer(answered))
        .catch(() => {});
    void ask();
    const timer = setInterval(ask, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [watching, placement, onAnswer]);
}

function didPlaybackReachEnd(
  wasPlaying: boolean,
  prevTime: number,
  next: { isPlaying: boolean; currentTime: number; duration: number },
): boolean {
  if (!wasPlaying || next.duration <= 0) return false;
  if (!next.isPlaying) return Math.max(next.currentTime, prevTime) >= next.duration - 0.15;
  return next.duration > 1 && prevTime >= next.duration - 0.25 && next.currentTime < 0.25;
}

function completedRenderIds(rawJobs: unknown): Set<string> {
  const jobs = (rawJobs ?? []) as ReadonlyArray<{ id?: string; status?: string }>;
  const ids = new Set<string>();
  for (const job of jobs) {
    if (job.status === "complete" && typeof job.id === "string") ids.add(job.id);
  }
  return ids;
}

function hasUnseenId(next: Set<string>, known: Set<string>): boolean {
  for (const id of next) {
    if (!known.has(id)) return true;
  }
  return false;
}

/** Auto-open the Desktop card (at most once a week) when playback finishes or an export completes. */
function useAutoOpenTriggers(enabled: boolean): void {
  const shell = useStudioShellContext();
  const rawJobs = shell.renderQueue?.jobs;
  const knownCompleted = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let wasPlaying = usePlayerStore.getState().isPlaying;
    let prevTime = usePlayerStore.getState().currentTime;
    return usePlayerStore.subscribe((next) => {
      const reachedEnd = didPlaybackReachEnd(wasPlaying, prevTime, next);
      wasPlaying = next.isPlaying;
      prevTime = next.currentTime;
      if (reachedEnd) maybeAutoOpenDesktopCard("auto_watch");
    });
  }, [enabled]);

  useEffect(() => {
    const completedIds = completedRenderIds(rawJobs);
    const prev = knownCompleted.current;
    knownCompleted.current = completedIds;
    if (enabled && prev !== null && hasUnseenId(completedIds, prev)) {
      maybeAutoOpenDesktopCard("auto_export");
    }
  }, [enabled, rawJobs]);
}

function useShowcaseOpenTelemetry(
  active: boolean,
  route: DesktopRoute | null,
  open: boolean,
  source: string,
): void {
  const prevOpen = useRef(false);
  useEffect(() => {
    if (!active || !route) {
      prevOpen.current = false;
      return;
    }
    if (open === prevOpen.current) return;
    prevOpen.current = open;
    trackStudioEvent("desktop_cta_guide", {
      step: open ? "opened" : "closed",
      ...route.context,
      source,
    });
  }, [active, route, open, source]);
}

const LOOK =
  "hf-framey-trigger gap-1.5 border border-accent/40 bg-accent/10 pl-1 font-semibold text-text-0 enabled:hover:bg-accent/20 hover:bg-accent/20";
const LOOK_FAILED = "border-danger/45 bg-danger/8 text-danger-ink enabled:hover:bg-danger/14";

function useGuide(
  route: DesktopRoute | null,
  setRoute: (route: DesktopRoute) => void,
  placement: DesktopCtaPlacement,
  showcaseOpen: boolean,
) {
  const { showToast } = useStudioShellContext();
  const [cardOpen, setCardOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [slow, setSlow] = useState(false);
  const [arrived, setArrived] = useState(false);
  const installed = route?.context.app_installed === true;
  const installCounted = useRef(false);

  const onAnswer = useCallback(
    (answered: DesktopRoute) => {
      if (!answered.context.app_installed) return;
      setRoute(answered);
      setArrived(true);
      if (installCounted.current) return;
      installCounted.current = true;
      trackStudioEvent("desktop_cta_guide", { step: "install_detected", ...answered.context });
    },
    [setRoute],
  );
  useInstallWatch((cardOpen || showcaseOpen) && route !== null && !installed, placement, onAnswer);

  useEffect(() => {
    if (!downloaded || installed) return;
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [downloaded, installed]);

  if (!route) return null;
  const context = route.context;
  const guideStep = (step: GuideStep) =>
    trackStudioEvent("desktop_cta_guide", { step, ...context });
  const outcome = (result: "opened" | "sent_to_download" | "failed", reason?: string) =>
    trackStudioEvent("desktop_cta_outcome", {
      outcome: result,
      ...(reason ? { reason } : {}),
      ...context,
    });

  const showCard = (next: boolean) => {
    if (next === cardOpen) return;
    setCardOpen(next);
    guideStep(next ? "opened" : "closed");
  };

  const download = () => {
    if (!route.downloadUrl) return;
    trackStudioEvent("toolbar_action", { action: "get_desktop_app", ...context });
    const tab = window.open(withDesktopCta(route.downloadUrl), "_blank");
    if (!tab) {
      showToast(`Get the HyperFrames desktop app at ${route.downloadUrl}`, "info");
      outcome("failed", "download_tab_blocked");
      return;
    }
    tab.opener = null;
    setDownloaded(true);
    outcome("sent_to_download");
    guideStep("download_opened");
  };

  const landed = async (result: OpenResult) => {
    if (result.opened) {
      outcome("opened");
      showCard(false);
      showToast("Opening this project in the HyperFrames desktop app", "info");
      await new Promise((done) => setTimeout(done, OPENING_MS));
      return;
    }
    outcome("failed", result.reason);
    if (result.reason === "not-installed") {
      setRoute({ ...route, handoff: false, context: { ...context, app_installed: false } });
      if (placement === "header") {
        openDesktopCard(0, "header");
        return;
      }
    } else {
      setFailed(true);
    }
    showCard(true);
  };

  const open = async () => {
    if (opening) return;
    setOpening(true);
    setFailed(false);
    trackStudioEvent("toolbar_action", { action: "open_in_desktop", ...context });
    try {
      const res = await studioApiFetch(ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cta: resolveTabId(),
          ...(placement === "storyboard" ? { doc: "storyboard" } : {}),
        }),
      });
      await landed((await res.json()) as OpenResult);
    } catch {
      outcome("failed", "preview_server_unreachable");
      showToast("Couldn't reach the preview server to open the app", "error");
    } finally {
      setOpening(false);
    }
  };

  const progress: Progress = { route, opening, failed, downloaded, slow, arrived };
  return { progress, cardOpen, showCard, download, open, guideStep };
}

function HeaderShowcaseTrigger({
  placement,
  route,
  triggerRef,
}: {
  placement: DesktopCtaPlacement;
  route: DesktopRoute;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const { showToast } = useStudioShellContext();
  const store = useDesktopCardStore();
  const { key: osKey, label: osLabel } = resolveDownloadOs(route.context.os);

  return (
    <>
      <DesktopInstallPill
        ref={triggerRef}
        open={store.open}
        testId={`${placement}-open-in-desktop`}
        onClick={() => (store.open ? closeDesktopCard() : openDesktopCard(0, "header"))}
      />
      <DesktopAppCard
        open={store.open}
        initialScene={store.scene}
        openSeq={store.openSeq}
        anchorRef={triggerRef}
        osKey={osKey}
        osLabel={osLabel}
        downloaded={store.downloaded}
        onDownload={() => launchDesktopDownload(route, store.source, showToast)}
        onClose={closeDesktopCard}
      />
    </>
  );
}

function GuidePopoverTrigger({
  placement,
  projectDir,
  triggerRef,
  eyeRef,
  progress,
  cardOpen,
  showCard,
  download,
  open,
}: {
  placement: DesktopCtaPlacement;
  projectDir: string | null;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  eyeRef: React.RefObject<SVGGElement | null>;
  progress: Progress;
  cardOpen: boolean;
  showCard: (next: boolean) => void;
  download: () => void;
  open: () => Promise<void>;
}) {
  const label = labelOf(progress);
  const waiting = isWaiting(progress);

  return (
    <Popover
      open={cardOpen}
      onOpenChange={(next) => {
        if (next && progress.route.handoff && !progress.failed) return void open();
        showCard(next);
      }}
      side="bottom"
      align="end"
      aria-label="Get the desktop app"
      className="w-[360px] overflow-hidden p-0"
      trigger={
        <Button
          ref={triggerRef}
          variant="ghost"
          data-testid={`${placement}-open-in-desktop`}
          data-opening={progress.opening || undefined}
          aria-busy={progress.opening || waiting || undefined}
          title={
            progress.route.handoff
              ? "Open this project in the HyperFrames desktop app"
              : "Get the free HyperFrames desktop app"
          }
          className={cn(LOOK, progress.failed && LOOK_FAILED)}
          icon={
            <FrameyGlyph size={24} className="hf-framey" eyeRef={eyeRef} mood={moodOf(progress)} />
          }
        >
          <Swap value={label}>{label}</Swap>
          {waiting && (
            <span className="rounded-full bg-on px-1.5 text-[10px] leading-4 font-bold text-accent-ink tabular-nums">
              2 of 3
            </span>
          )}
        </Button>
      }
    >
      <GuideCard
        progress={progress}
        projectDir={projectDir}
        onDownload={download}
        onOpen={() => void open()}
      />
    </Popover>
  );
}

function useShowcaseState(placement: DesktopCtaPlacement, route: DesktopRoute | null) {
  const store = useDesktopCardStore();
  const useShowcase = placement === "header" && canShowDesktopUpsell(route);
  useAutoOpenTriggers(useShowcase);
  useShowcaseOpenTelemetry(useShowcase, route, store.open, store.source);
  return { useShowcase, showcaseOpen: useShowcase && store.open };
}

export function OpenInDesktopButton({
  placement = "header",
}: {
  placement?: DesktopCtaPlacement;
} = {}) {
  const projectDir = useFileManagerContextOptional()?.projectDir ?? null;
  const [route, setRoute] = useDesktopRoute(placement);
  const trigger = useRef<HTMLButtonElement>(null);
  const eye = useRef<SVGGElement>(null);

  useGaze(trigger, eye);
  useImpression(trigger, route);
  const { useShowcase, showcaseOpen } = useShowcaseState(placement, route);

  const guide = useGuide(route, setRoute, placement, showcaseOpen);
  if (!guide) return null;

  if (useShowcase && route && !guide.progress.failed) {
    return <HeaderShowcaseTrigger placement={placement} route={route} triggerRef={trigger} />;
  }

  return (
    <GuidePopoverTrigger
      placement={placement}
      projectDir={projectDir}
      triggerRef={trigger}
      eyeRef={eye}
      progress={guide.progress}
      cardOpen={guide.cardOpen}
      showCard={guide.showCard}
      download={guide.download}
      open={guide.open}
    />
  );
}
