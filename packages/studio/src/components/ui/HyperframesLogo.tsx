import { useId } from "react";

// Desktop's HyperFrames mark: two cyan-to-green leaves beside the HyperFrames wordmark.
const LEAVES = {
  left: {
    d: "M10.1851 57.8021L33.1145 73.8313C36.2202 75.9978 41.5173 73.5433 42.4816 69.4984L51.7611 30.4271C52.7253 26.3822 48.5802 23.9277 44.4602 26.0942L13.917 42.1235C6.96677 45.7676 4.97564 54.1579 10.1851 57.8021Z",
    gradient: { x1: 48.57, y1: 25, x2: 44.78, y2: 71.94 },
  },
  right: {
    d: "M87.5129 57.5141L56.9696 73.5433C52.8371 75.7098 48.7046 73.2553 49.6688 69.2104L58.9483 30.1391C59.9125 26.0942 65.2097 23.6397 68.3154 25.8062L91.2447 41.8354C96.4668 45.4796 94.4631 53.8699 87.5129 57.5141Z",
    gradient: { x1: 54.83, y1: 73.84, x2: 72.1, y2: 32.89 },
  },
} as const;

export function HyperframesLogo() {
  const uid = useId().replace(/:/g, "");
  const leftId = `hf-leaf-l-${uid}`;
  const rightId = `hf-leaf-r-${uid}`;
  return (
    <span className="inline-flex shrink-0 items-center gap-2 select-none" aria-label="HyperFrames">
      <svg
        width={22}
        height={22}
        viewBox="0 0 100 100"
        fill="none"
        className="shrink-0"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={leftId} {...LEAVES.left.gradient} gradientUnits="userSpaceOnUse">
            <stop stopColor="var(--color-brand-gradient-from)" />
            <stop offset="1" stopColor="var(--color-brand-gradient-to)" />
          </linearGradient>
          <linearGradient id={rightId} {...LEAVES.right.gradient} gradientUnits="userSpaceOnUse">
            <stop stopColor="var(--color-brand-gradient-from)" />
            <stop offset="1" stopColor="var(--color-brand-gradient-to)" />
          </linearGradient>
        </defs>
        <path d={LEAVES.left.d} fill={`url(#${leftId})`} />
        <path d={LEAVES.right.d} fill={`url(#${rightId})`} />
      </svg>
      <span className="hf-logo-word text-[15px] leading-none font-semibold tracking-[-0.02em] text-text-0">
        HyperFrames
      </span>
    </span>
  );
}
