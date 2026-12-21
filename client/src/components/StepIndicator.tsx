import { Fragment } from 'react';
import { Check } from 'lucide-react';

export type FlowStep = 0 | 1 | 2 | 3;

const STEPS = ['Select', 'Pair', 'Transfer', 'Done'] as const;

interface StepIndicatorProps {
  activeStep: FlowStep;
}

export function StepIndicator({ activeStep }: StepIndicatorProps) {
  return (
    <nav aria-label="Transfer progress steps" className="w-full">
      <ol className="flex w-full items-center justify-between gap-2 sm:gap-3">
        {STEPS.map((label, idx) => {
          const isCompleted = idx < activeStep;
          const isCurrent = idx === activeStep;
          return (
            <Fragment key={label}>
              <li className="flex shrink-0 items-center gap-1.5 sm:gap-2">
                <span
                  aria-current={isCurrent ? 'step' : undefined}
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold transition-colors sm:h-6 sm:w-6 sm:text-[11px] ${
                    isCompleted
                      ? 'bg-ok text-white dark:text-canvas'
                      : isCurrent
                        ? 'bg-accent text-accent-ink'
                        : 'bg-surface-subtle text-ink-muted'
                  }`}
                >
                  {isCompleted ? (
                    <Check className="h-3 w-3 stroke-[2.5] sm:h-3.5 sm:w-3.5" />
                  ) : (
                    idx + 1
                  )}
                </span>
                <span
                  className={`text-xs font-medium whitespace-nowrap sm:text-[13px] ${
                    isCurrent
                      ? 'font-semibold text-ink'
                      : isCompleted
                        ? 'text-ink-secondary'
                        : 'text-ink-muted'
                  }`}
                >
                  {label}
                </span>
              </li>
              {idx < STEPS.length - 1 && (
                <li
                  aria-hidden="true"
                  className={`h-px min-w-2 flex-1 transition-colors ${
                    idx < activeStep ? 'bg-ok' : 'bg-line'
                  }`}
                />
              )}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
