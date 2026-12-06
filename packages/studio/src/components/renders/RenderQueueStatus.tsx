import { useStudioI18n } from "../../i18n/StudioI18n";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";

export function RenderActionError({ error, onDismiss }: { error: string; onDismiss?: () => void }) {
  const { t } = useStudioI18n();
  return (
    <div
      role="alert"
      className="flex items-start justify-between gap-2 px-3 py-2 border-b border-border bg-danger/10"
    >
      <span className="text-step-10 text-danger-ink">{error}</span>
      {onDismiss && (
        <IconButton
          size="sm"
          onClick={onDismiss}
          aria-label={t("common.dismissError")}
          className="shrink-0"
          icon={
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          }
        />
      )}
    </div>
  );
}

export function RenderHistoryEmpty({
  error,
  onRetry,
}: {
  error?: string | null;
  onRetry?: () => void;
}) {
  const { t } = useStudioI18n();
  return error ? (
    <div className="flex flex-col items-center justify-center h-full px-4 gap-2" role="alert">
      <p className="text-step-10 text-danger-ink text-center">{error}</p>
      {onRetry && (
        <Button size="sm" variant="secondary" onClick={onRetry}>
          {t("common.retry")}
        </Button>
      )}
    </div>
  ) : (
    <div className="flex flex-col items-center justify-center h-full px-4 gap-2">
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        className="text-text-5"
      >
        <rect
          x="2"
          y="2"
          width="20"
          height="20"
          rx="2.18"
          ry="2.18"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M7 2v20M17 2v20M2 12h20M2 7h5M2 17h5M17 17h5M17 7h5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <p className="text-step-10 text-text-5 text-center">{t("render.empty")}</p>
    </div>
  );
}
