import { useEffect, useState } from "react";
import { AGENT_PLACEHOLDERS } from "./agentChatPrompt";

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function letterDelay(phase: "enter" | "exit", index: number, total: number): string {
  if (prefersReducedMotion()) return "0ms";
  const stagger = phase === "exit" ? (total - 1 - index) * 15 : index * 25;
  return `${stagger}ms`;
}

export function AgentChatPlaceholder({ visible }: { visible: boolean }) {
  const [index, setIndex] = useState(0);
  const [phase, setPhase] = useState<"enter" | "exit">("enter");
  const text = AGENT_PLACEHOLDERS[index] ?? AGENT_PLACEHOLDERS[0];

  useEffect(() => {
    if (!visible) return;
    const cycle = window.setInterval(() => {
      if (prefersReducedMotion()) {
        setIndex((current) => (current + 1) % AGENT_PLACEHOLDERS.length);
        return;
      }
      setPhase("exit");
      window.setTimeout(() => {
        setIndex((current) => (current + 1) % AGENT_PLACEHOLDERS.length);
        setPhase("enter");
      }, 400);
    }, 3000);
    return () => window.clearInterval(cycle);
  }, [visible]);

  return (
    <div
      className="pointer-events-none absolute inset-0 flex items-center overflow-hidden px-3"
      aria-hidden="true"
      data-placeholder={visible ? "shown" : "hidden"}
      style={{ opacity: visible ? 1 : 0 }}
    >
      <span className="truncate text-step-12 text-text-off">
        {text.split("").map((char, letter) => (
          <span
            key={`${index}-${letter}`}
            className={`hf-agent-letter ${phase}`}
            style={{ transitionDelay: letterDelay(phase, letter, text.length) }}
          >
            {char === " " ? "\u00A0" : char}
          </span>
        ))}
      </span>
    </div>
  );
}
