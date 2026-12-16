import { forwardRef } from "react";
import { AuroraPill } from "../ui/AuroraPill";

export interface DesktopInstallPillProps {
  label?: string;
  open: boolean;
  onClick: () => void;
  testId?: string;
}

/** The header's glowing "Make editing easier" pill, offering the desktop app. */
export const DesktopInstallPill = forwardRef<HTMLButtonElement, DesktopInstallPillProps>(
  function DesktopInstallPill(
    { label = "Make editing easier", open, onClick, testId = "header-open-in-desktop" },
    ref,
  ) {
    return (
      <AuroraPill
        ref={ref}
        data-testid={testId}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Get the free HyperFrames desktop app"
        onClick={onClick}
        shine={label}
      >
        {label}
      </AuroraPill>
    );
  },
);
