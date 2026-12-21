import { motion } from 'motion/react';

interface ProgressRingProps {
  percent: number;
  size?: number;
  strokeWidth?: number;
  paused?: boolean;
  completed?: boolean;
}

export function ProgressRing({
  percent,
  size = 96,
  strokeWidth = 6,
  paused = false,
  completed = false,
}: ProgressRingProps) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 100) * circumference;

  const strokeClass = completed
    ? 'stroke-[var(--fd-ok)]'
    : paused
      ? 'stroke-[var(--fd-warn)]'
      : 'stroke-[var(--fd-accent)]';

  return (
    <div
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size }}
      role="progressbar"
      aria-valuenow={clamped}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <svg width={size} height={size} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={strokeWidth}
          className="stroke-[var(--fd-surface-subtle)]"
        />
        <motion.circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: circumference }}
          animate={{ strokeDashoffset: offset }}
          transition={{ duration: 0.25, ease: 'easeOut' }}
          className={strokeClass}
        />
      </svg>
      <div className="absolute flex flex-col items-center">
        <span className="tabular-nums font-mono text-lg font-semibold leading-none text-ink">
          {clamped}%
        </span>
      </div>
    </div>
  );
}
