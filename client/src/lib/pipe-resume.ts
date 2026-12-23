export interface ResumeStatus {
  /** First unit (chunk or slab) the receiver is missing. */
  nextChunkIndex: number;
  /** Inclusive unit ranges still missing. */
  missingRanges: Array<[number, number]>;
  completed?: boolean;
}

export interface PipeResumePlan {
  /** Everything from here to the end of the file still has to be sent. */
  startOffset: number;
  /** Earlier holes as `[start, end)` byte ranges. */
  gaps: Array<[number, number]>;
  /** Bytes the receiver already holds, so progress continues instead of restarting. */
  deliveredBytes: number;
}

/** Turns a receiver BitSet report into the smallest set of byte ranges to send. */
export function planPipeResume(
  fileSize: number,
  unitBytes: number,
  status: ResumeStatus,
): PipeResumePlan {
  if (status.completed || fileSize === 0) {
    return { startOffset: fileSize, gaps: [], deliveredBytes: fileSize };
  }
  const ranges = status.missingRanges
    .map(([first, last]): [number, number] => [
      Math.min(fileSize, first * unitBytes),
      Math.min(fileSize, (last + 1) * unitBytes),
    ])
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);

  const tail = ranges[ranges.length - 1];
  if (!tail || tail[1] < fileSize) {
    // No report, or one cut short: resend from the first hole and let duplicates be dropped.
    const startOffset = Math.min(fileSize, status.nextChunkIndex * unitBytes);
    return { startOffset, gaps: [], deliveredBytes: startOffset };
  }
  const gaps = ranges.slice(0, -1);
  const missingBefore = gaps.reduce((sum, [start, end]) => sum + (end - start), 0);
  return { startOffset: tail[0], gaps, deliveredBytes: tail[0] - missingBefore };
}
