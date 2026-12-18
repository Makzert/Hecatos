import { memo } from "react";
import { formatExactTokens, type ContextOccupancyView } from "../session-usage.ts";
import { UsageStatPopover } from "./UsageStatPopover.tsx";

export interface ContextMeterProps {
  occupancy: ContextOccupancyView | null;
}

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export const ContextMeter = memo(function ContextMeter({ occupancy }: ContextMeterProps) {
  if (!occupancy) return null;

  const reading = `${occupancy.percent}%`;
  const usedPrefix = occupancy.source === "estimated" ? "~" : "";
  const figures = `${usedPrefix}${occupancy.formattedUsed} / ${occupancy.formattedWindow}`;
  const ariaLabel = `${reading} of context used (${figures})`;
  const dashLength = RING_CIRCUMFERENCE * occupancy.ringRatio;
  const toneClass =
    occupancy.tone === "danger"
      ? "context-meter-danger"
      : occupancy.tone === "warn"
        ? "context-meter-warn"
        : "";

  return (
    <UsageStatPopover
      triggerClassName={`context-meter-btn ${toneClass}`.trim()}
      triggerAriaLabel={ariaLabel}
      triggerTitle={ariaLabel}
      title={`${reading} of context used`}
      titleValue={figures}
      popoverClassName="context-meter-popover"
      triggerLabel={
        <>
          <svg
            className="context-meter-ring"
            viewBox="0 0 14 14"
            width="14"
            height="14"
            aria-hidden="true"
          >
            <circle className="context-meter-track" cx="7" cy="7" r={RING_RADIUS} />
            {occupancy.ringRatio > 0 && (
              <circle
                className="context-meter-fill"
                cx="7"
                cy="7"
                r={RING_RADIUS}
                strokeDasharray={`${dashLength} ${RING_CIRCUMFERENCE}`}
                transform="rotate(-90 7 7)"
              />
            )}
          </svg>
          <span className="context-meter-pct">{reading}</span>
        </>
      }
    >
      <div className="context-meter-bar" aria-hidden="true">
        {occupancy.ringRatio > 0 && (
          <div
            className={`context-meter-bar-fill ${toneClass}`.trim()}
            style={{ width: `${occupancy.ringRatio * 100}%` }}
          />
        )}
      </div>
      <dl className="usage-popover-details">
        <dt>{occupancy.source === "estimated" ? "Estimated prompt" : "Last prompt"}</dt>
        <dd>{`${usedPrefix}${formatExactTokens(occupancy.usedTokens)} tok`}</dd>
        {occupancy.source === "provider" && occupancy.lastOutputTokens !== undefined && (
          <>
            <dt>Last output</dt>
            <dd>{`${formatExactTokens(occupancy.lastOutputTokens)} tok`}</dd>
          </>
        )}
        <dt>Context window</dt>
        <dd>{`${formatExactTokens(occupancy.contextWindow)} tok`}</dd>
      </dl>
      {occupancy.source === "estimated" && (
        <p className="usage-popover-note">
          Estimated after compaction; exact prompt size updates on the next reply.
        </p>
      )}
      {occupancy.modelChangedSinceSample && (
        <p className="usage-popover-note">
          Model changed since the last reply; capacity reflects the active model.
        </p>
      )}
    </UsageStatPopover>
  );
});
