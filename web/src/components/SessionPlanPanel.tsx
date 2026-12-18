import { useId, useState } from "react";
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Circle, ListChecks, Loader2, MinusCircle } from "lucide-react";
import type { SessionPlanStepStatus, SessionPlanView } from "../session-plan.ts";

export interface SessionPlanPanelProps {
  plan: SessionPlanView;
  isRunning: boolean;
}

const STATUS_SR_LABEL: Record<SessionPlanStepStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  done: "Done",
  blocked: "Blocked",
  skipped: "Skipped",
};

function StepStatusIcon({ status, isRunning }: { status: SessionPlanStepStatus; isRunning: boolean }) {
  if (status === "done") {
    return <CheckCircle2 size={13} className="session-plan-icon-done" aria-hidden="true" />;
  }
  if (status === "in_progress") {
    return (
      <Loader2
        size={13}
        className={`session-plan-icon-active ${isRunning ? "spin" : ""}`}
        aria-hidden="true"
      />
    );
  }
  if (status === "blocked") {
    return <AlertCircle size={13} className="session-plan-icon-blocked" aria-hidden="true" />;
  }
  if (status === "skipped") {
    return <MinusCircle size={13} className="session-plan-icon-skipped" aria-hidden="true" />;
  }
  return <Circle size={12} className="session-plan-icon-pending" aria-hidden="true" />;
}

export function SessionPlanPanel({ plan, isRunning }: SessionPlanPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const { counts, goal, steps, summaryText, hasBlocked } = plan;
  const allComplete = counts.done + counts.skipped === counts.total;

  return (
    <section className="session-plan-panel" aria-label="Session plan">
      <button
        type="button"
        className="session-plan-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? bodyId : undefined}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="session-plan-toggle-main">
          <span className="session-plan-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <ListChecks size={13} className="session-plan-leading-icon" aria-hidden="true" />
          <span className="session-plan-badge">
            Plan · {counts.done}/{counts.total}
          </span>
          {hasBlocked && counts.inProgress === 0 && (
            <span className="session-plan-pill-blocked">Blocked</span>
          )}
          <span
            className={`session-plan-summary ${allComplete ? "session-plan-summary-done" : ""}`}
            title={summaryText}
          >
            {summaryText}
          </span>
        </span>
      </button>

      {expanded && (
        <div id={bodyId} className="session-plan-body">
          {goal && <div className="session-plan-goal">{goal}</div>}
          <ol className="session-plan-list">
            {steps.map((step, index) => (
              <li
                key={`${index}-${step.title}`}
                className={`session-plan-item session-plan-item-${step.status}`}
                aria-current={step.status === "in_progress" ? "step" : undefined}
              >
                <span className="session-plan-item-icon">
                  <StepStatusIcon status={step.status} isRunning={isRunning} />
                </span>
                <span className="session-plan-item-content">
                  <span className="sr-only">{STATUS_SR_LABEL[step.status]}: </span>
                  <span className="session-plan-item-title-row">
                    <span className="session-plan-item-title">{step.title}</span>
                    {(step.status === "blocked" || step.status === "skipped") && (
                      <span
                        className={`session-plan-status-tag session-plan-status-tag-${step.status}`}
                        aria-hidden="true"
                      >
                        {STATUS_SR_LABEL[step.status]}
                      </span>
                    )}
                  </span>
                  {step.note && <span className="session-plan-item-note">{step.note}</span>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
