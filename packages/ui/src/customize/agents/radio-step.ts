/**
 * The next radio of a group for an arrow key (wrapping, RTL-aware), or null
 * for any other key: Left/Up go back, Right/Down go on, Home and End jump.
 * The agent color swatches move with it (`AgentColorField`). Pure.
 */
export function radioStep(key: string, index: number, count: number, rtl = false): number | null {
  if (count === 0) return null;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  const back = key === 'ArrowUp' || key === (rtl ? 'ArrowRight' : 'ArrowLeft');
  const on = key === 'ArrowDown' || key === (rtl ? 'ArrowLeft' : 'ArrowRight');
  if (!back && !on) return null;
  return (index + (on ? 1 : -1) + count) % count;
}
