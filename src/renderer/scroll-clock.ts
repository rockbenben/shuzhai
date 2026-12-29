/** 桌面等待中可能短暂出帧或只来一个迟到的回调，恢复要同时看时长和帧数。 */
export function makeScrollClock(start: number, onStall?: () => void) {
  let last = start;
  let resumeAt = start;
  let framesNeeded = 0;
  return (now: number): number => {
    const gap = now - last;
    if (gap <= 0) return 0;
    last = now;
    if (gap >= 500) {
      onStall?.();
      resumeAt = now + 200;
      framesNeeded = 3;
      return 0;
    }
    if (framesNeeded > 0) framesNeeded--;
    if (framesNeeded || now <= resumeAt) return 0;
    return Math.min(64, gap, now - resumeAt) / 1000;
  };
}
