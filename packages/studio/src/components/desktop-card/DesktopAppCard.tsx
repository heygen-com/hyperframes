import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PlatformMark, resolveDesktopCardAgent } from "./agentBrands";
import { createCardChoreography, type CardChoreographyController } from "./cardChoreography";
import { CARD_W, createEmptyStageElements, SECTIONS } from "./cardStageTypes";
import { DesktopAppCardStage } from "./DesktopAppCardStage";
import type { DesktopCardSceneIndex } from "./desktopCardStore";

export interface DesktopAppCardProps {
  open: boolean;
  initialScene: DesktopCardSceneIndex;
  openSeq: number;
  anchorRef: React.RefObject<HTMLElement | null>;
  osKey: "mac" | "win" | "linux";
  osLabel: string;
  downloaded: boolean;
  onDownload: () => void;
  onClose: () => void;
}

function useCardAnchorPosition(
  open: boolean,
  anchorRef: React.RefObject<HTMLElement | null>,
  openSeq: number,
) {
  const [pos, setPos] = useState<{ left: number; top: number; originX: number }>({
    left: 16,
    top: 44,
    originX: CARD_W - 80,
  });

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const vw = window.innerWidth || 1440;
      const anchor = anchorRef.current?.getBoundingClientRect();
      if (anchor && anchor.width > 0) {
        const left = Math.max(8, Math.min(vw - CARD_W - 8, anchor.right - CARD_W));
        const top = Math.max(8, anchor.bottom + 7);
        setPos({ left, top, originX: anchor.left + anchor.width / 2 - left });
      } else {
        setPos({ left: Math.max(8, vw - CARD_W - 16), top: 44, originX: CARD_W - 80 });
      }
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, anchorRef, openSeq]);

  return pos;
}

function useCardDismiss(
  open: boolean,
  cardRef: React.RefObject<HTMLDivElement | null>,
  anchorRef: React.RefObject<HTMLElement | null>,
  onClose: () => void,
) {
  useEffect(() => {
    const cardEl = cardRef.current;
    if (!cardEl) return;
    if (open) cardEl.removeAttribute("inert");
    else cardEl.setAttribute("inert", "");
  }, [cardRef, open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || cardRef.current?.contains(target) || anchorRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, cardRef, anchorRef, onClose]);
}

function useCardChoreography(params: {
  open: boolean;
  initialScene: DesktopCardSceneIndex;
  openSeq: number;
  agentHeadline: string;
  cardRef: React.RefObject<HTMLDivElement | null>;
  stageRef: React.RefObject<ReturnType<typeof createEmptyStageElements>>;
  lineBoxRef: React.RefObject<HTMLDivElement | null>;
  segFillRefs: React.RefObject<(HTMLElement | null)[]>;
}) {
  const { open, initialScene, openSeq, agentHeadline, cardRef, stageRef, lineBoxRef, segFillRefs } =
    params;
  const controllerRef = useRef<CardChoreographyController | null>(null);

  useEffect(() => {
    const cardEl = cardRef.current;
    if (!cardEl || openSeq === 0) return;
    const ctrl = createCardChoreography({
      cardEl,
      stage: stageRef.current,
      lineBox: lineBoxRef.current,
      segBars: segFillRefs.current,
      agentHeadline,
    });
    controllerRef.current = ctrl;
    if (!ctrl) return;
    if (open) ctrl.jump(initialScene);
    else ctrl.stop();
    return () => {
      controllerRef.current = null;
      ctrl.stop();
    };
  }, [open, initialScene, openSeq, agentHeadline, cardRef, stageRef, lineBoxRef, segFillRefs]);

  return controllerRef;
}

function DesktopAppCardStageSlot({
  openSeq,
  agentLogo,
  stageRef,
  onDownload,
}: {
  openSeq: number;
  agentLogo: ReturnType<typeof resolveDesktopCardAgent>["logo"];
  stageRef: React.RefObject<ReturnType<typeof createEmptyStageElements>>;
  onDownload: () => void;
}) {
  if (openSeq === 0) return <div className="hf-dc-vis" aria-hidden="true" />;
  return <DesktopAppCardStage agentLogo={agentLogo} stageRef={stageRef} onDownload={onDownload} />;
}

function DesktopAppCardSegments({
  segFillRefs,
  onJump,
}: {
  segFillRefs: React.RefObject<(HTMLElement | null)[]>;
  onJump: (scene: DesktopCardSceneIndex) => void;
}) {
  return (
    <div className="hf-dc-segs" data-testid="desktop-app-card-segs">
      {SECTIONS.map((name, idx) => (
        <button
          key={name}
          type="button"
          className="hf-dc-seg"
          data-scene={idx}
          aria-label={name}
          onClick={() => onJump(idx as DesktopCardSceneIndex)}
        >
          <i
            ref={(el) => {
              segFillRefs.current[idx] = el;
            }}
          />
        </button>
      ))}
    </div>
  );
}

/** Floating 5-scene Desktop showcase card, matching the prototype's liquid glass and motion 1:1. */
export function DesktopAppCard({
  open,
  initialScene,
  openSeq,
  anchorRef,
  osKey,
  osLabel,
  downloaded,
  onDownload,
  onClose,
}: DesktopAppCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef(createEmptyStageElements());
  const lineBoxRef = useRef<HTMLDivElement | null>(null);
  const segFillRefs = useRef<(HTMLElement | null)[]>([]);

  const agent = resolveDesktopCardAgent();
  const pos = useCardAnchorPosition(open, anchorRef, openSeq);
  useCardDismiss(open, cardRef, anchorRef, onClose);
  const controllerRef = useCardChoreography({
    open,
    initialScene,
    openSeq,
    agentHeadline: agent.headline,
    cardRef,
    stageRef,
    lineBoxRef,
    segFillRefs,
  });

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={cardRef}
      role="dialog"
      aria-label="Get the desktop app"
      aria-hidden={!open}
      data-testid="desktop-app-card"
      data-open={open ? "true" : "false"}
      className="hf-dc-card"
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        transformOrigin: `${pos.originX.toFixed(1)}px -10px`,
      }}
    >
      <DesktopAppCardStageSlot
        openSeq={openSeq}
        agentLogo={agent.logo}
        stageRef={stageRef}
        onDownload={onDownload}
      />

      <button
        type="button"
        className="hf-dc-x"
        aria-label="Close"
        data-testid="desktop-app-card-close"
        onClick={onClose}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 14 14"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M3 3l8 8M11 3l-8 8" />
        </svg>
      </button>

      <DesktopAppCardSegments
        segFillRefs={segFillRefs}
        onJump={(scene) => controllerRef.current?.jump(scene)}
      />

      <div ref={lineBoxRef} className="hf-dc-line" data-testid="desktop-app-card-headline">
        <span>{agent.headline}</span>
      </div>

      <button
        type="button"
        className="hf-dc-cta"
        data-testid="desktop-app-card-cta"
        onClick={onDownload}
      >
        <PlatformMark os={osKey} />
        <span>{downloaded ? "Download started" : osLabel}</span>
      </button>
    </div>,
    document.body,
  );
}
