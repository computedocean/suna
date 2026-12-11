'use client';

import { CaretDownIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { DotmCircular2 } from '../../primitives/dot-matrix/dotm-circular-2';
import { fiveByFiveDotSizeFor } from '../../primitives/dot-matrix/session-dot-matrix';
import { STATUS_BG } from '../../primitives/status';

/**
 * What is waiting below the fold when the reader has scrolled up.
 *
 * - `idle`: nothing new; the button is the plain caret.
 * - `working`: the agent is still writing below. The caret becomes a ring
 *   dot matrix in the brand blue (`ring`).
 * - `question`, `permission`, `access`: the run stopped for the person. The
 *   button opens into an amber pill whose verb names what to do: answer the
 *   agent's question, approve the action it asked to run (a tool permission
 *   or a connector approval), or allow a colleague's access.
 *
 * Pointing at the button (mouse) or focusing it from the keyboard brings the
 * caret back in every state: it says what a click does, the status says why.
 */
export type ScrollToLatestStatus = 'idle' | 'working' | 'question' | 'permission' | 'access';

type ScrollToLatestButtonProps = {
  visible: boolean;
  status: ScrollToLatestStatus;
  /** Questions in the pending asks; sets the plural of the pill label. */
  questionCount?: number;
  onClick: () => void;
};

// One round glyph for every state that has one: a ring of dots that orbits.
// At this size a square matrix reads as a grid; the ring reads as "busy".
const GLYPH_PX = 14;

function CircleMatrix() {
  return <DotmCircular2 size={GLYPH_PX} dotSize={fiveByFiveDotSizeFor(GLYPH_PX)} />;
}

// One curve for the morph and the glyph swap: strong ease-out, the UI
// workhorse. Enter `duration-normal` (150ms), leave `duration-fast` (100ms).
const EASE = 'ease-[cubic-bezier(0.23,1,0.32,1)]';

export function ScrollToLatestButton({
  visible,
  status,
  questionCount = 1,
  onClick,
}: ScrollToLatestButtonProps) {
  const t = useTranslations('threads');
  const needsYou = status === 'question' || status === 'permission' || status === 'access';
  const label =
    status === 'question'
      ? t('scrollToLatestAnswer', { count: questionCount })
      : status === 'permission'
        ? t('scrollToLatestPermission')
        : status === 'access'
          ? t('scrollToLatestAccess')
          : null;
  const ariaLabel = label ?? (status === 'working' ? t('scrollToLatestWorking') : t('scrollToBottom'));
  // The label column collapses over `duration-fast`; keep the last words in
  // it so the text slides out with the pill instead of vanishing at once.
  const [lastLabel, setLastLabel] = useState(label);
  if (label && label !== lastLabel) setLastLabel(label);
  const shownLabel = label ?? lastLabel;

  // Mouse hover only: a touch tap fires pointerenter too, and its "hover"
  // would stick on the caret after the tap. Keyboard focus counts only when
  // it is visible focus, not the focus a click leaves behind.
  const [pointing, setPointing] = useState(false);
  const [keyFocus, setKeyFocus] = useState(false);
  // A hidden button never keeps a stale hover: it hides under the pointer
  // after a click, and pointerleave does not fire on a pointer-events-none
  // element.
  if (!visible && (pointing || keyFocus)) {
    setPointing(false);
    setKeyFocus(false);
  }
  const showCaret = status === 'idle' || pointing || keyFocus;

  return (
    <Button
      variant="outline"
      size="icon"
      aria-label={ariaLabel}
      aria-hidden={!visible}
      tabIndex={visible ? undefined : -1}
      data-status={status}
      onClick={onClick}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') setPointing(true);
      }}
      onPointerLeave={() => setPointing(false)}
      onFocus={(event) => setKeyFocus(event.currentTarget.matches(':focus-visible'))}
      onBlur={() => setKeyFocus(false)}
      className={cn(
        // The outline icon button, fully round, on a solid fill in both themes: the outline
        // variant's dark fill is translucent and shows the thread through it. Width follows the
        // label, up to the column it sits in; a longer label ends in an ellipsis.
        'hit-area-2 bg-background dark:bg-background relative h-8 w-auto max-w-full min-w-8 gap-0 rounded-full',
        'transition-[opacity,scale,border-color,padding] active:scale-[0.96] motion-reduce:scale-100 motion-reduce:transition-opacity',
        EASE,
        // The pill keeps its own amber hover (the wash below); grey would muddy it.
        needsYou ? 'border-kortix-orange/40 hover:bg-background dark:hover:bg-background px-3' : 'hover:bg-muted dark:hover:bg-muted px-0',
        // While the agent works, the border takes the ring's blue too.
        status === 'working' && !showCaret && 'border-ring/50',
        visible
          ? 'duration-normal pointer-events-auto scale-100 opacity-100'
          : 'duration-fast pointer-events-none scale-[0.97] opacity-0',
      )}
    >
      {/* The amber wash sits on an opaque base, so text behind the pill never shows through. */}
      <span
        aria-hidden="true"
        className={cn(
          needsYou && pointing ? 'bg-kortix-orange/25' : STATUS_BG.warning,
          'pointer-events-none absolute inset-0 rounded-full transition-[opacity,background-color]',
          needsYou ? 'duration-normal opacity-100' : 'duration-fast opacity-0',
          EASE,
        )}
      />

      {/* Glyph slot: the three glyphs share one 16px box and cross-fade, so the pill's left edge never jumps. */}
      <span aria-hidden="true" className="relative grid size-4 shrink-0 place-items-center">
        <Glyph shown={visible && showCaret}>
          <CaretDownIcon className="size-4" />
        </Glyph>
        <Glyph shown={visible && !showCaret && status === 'working'} lazy className="text-ring">
          <CircleMatrix />
        </Glyph>
        <Glyph shown={visible && !showCaret && needsYou} lazy className="text-kortix-orange">
          <CircleMatrix />
        </Glyph>
      </span>

      {/* Label: a 0fr → 1fr column, so the pill widens to exactly the text it holds. */}
      <span
        className={cn(
          'relative grid min-w-0 transition-[grid-template-columns,opacity] motion-reduce:transition-opacity',
          label ? 'duration-normal grid-cols-[1fr] opacity-100' : 'duration-fast grid-cols-[0fr] opacity-0',
          EASE,
        )}
      >
        <span className="min-w-0 overflow-hidden">
          <span className="block truncate ps-1.5 text-xs font-medium">{shownLabel}</span>
        </span>
      </span>
    </Button>
  );
}

/**
 * One glyph of the slot. A `lazy` glyph (the animated dot matrices) mounts
 * when it shows and unmounts after its fade-out (`duration-fast`, 100ms), so
 * a hidden matrix never keeps animating and the outgoing one still
 * cross-fades. A timer, not `transitionend`: a cancelled transition (a hidden
 * tab, a quick flip back) never fires that event.
 */
function Glyph({
  shown,
  lazy = false,
  className,
  children,
}: {
  shown: boolean;
  lazy?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const [mounted, setMounted] = useState(shown);
  if (shown && !mounted) setMounted(true);
  useEffect(() => {
    if (shown || !lazy) return;
    const timer = setTimeout(() => setMounted(false), 200);
    return () => clearTimeout(timer);
  }, [shown, lazy]);
  return (
    <span
      className={cn(
        'col-start-1 row-start-1 inline-flex items-center justify-center',
        'transition-[opacity,scale,filter] motion-reduce:transition-opacity',
        EASE,
        shown ? 'duration-normal blur-none scale-100 opacity-100' : 'duration-fast scale-[0.85] opacity-0 blur-[2px]',
        className,
      )}
    >
      {!lazy || mounted ? children : null}
    </span>
  );
}
