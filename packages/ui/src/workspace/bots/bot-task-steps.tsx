'use client';

import type { BotRun, BotRunStep } from '@kortix/sdk';
import { CaretRightIcon, CircleDashedIcon, XCircleIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { cn } from '../../lib/utils';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import Loading from '../../primitives/loading';
import { TextShimmer } from '../../primitives/text-shimmer';

/** A step as the screen shows it: a finished task has no step in progress. */
export type ShownStepState = 'done' | 'now' | 'todo' | 'stopped';

export interface ShownStep {
  title: string;
  state: ShownStepState;
}

/**
 * A task's plan as the screen shows it. While the task runs, each step keeps
 * the state its session wrote. Once it is done, the step it was on counts as
 * done; once it failed, that step is where it stopped. Pure.
 */
export function shownSteps(run: Pick<BotRun, 'status'> & { steps?: readonly BotRunStep[] }): ShownStep[] {
  return (run.steps ?? []).map((step) => {
    if (step.status === 'completed') return { title: step.title, state: 'done' };
    if (step.status === 'pending') return { title: step.title, state: 'todo' };
    if (run.status === 'done') return { title: step.title, state: 'done' };
    return { title: step.title, state: run.status === 'failed' ? 'stopped' : 'now' };
  });
}

/** Steps done out of all, for "2 of 4 steps". Pure. */
export function stepProgress(steps: readonly ShownStep[]): { done: number; total: number } {
  return { done: steps.filter((step) => step.state === 'done').length, total: steps.length };
}

/**
 * The running count of sessions a task started itself (a `child` run whose
 * parent is the task's session). They show on the step in progress, not as
 * tasks of their own. Pure.
 */
export function workingSubagents(run: Pick<BotRun, 'session_id'>, runs: readonly BotRun[]): number {
  return runs.filter((other) => other.parent_session_id === run.session_id && other.status === 'running').length;
}

/**
 * The steps a long plan folds away: the finished steps before the one in
 * progress (all but the last when every step is done). Fewer than two fold
 * nothing: "1 earlier step" hides no more than it shows. Pure.
 */
export function foldSteps(steps: readonly ShownStep[]): { earlier: ShownStep[]; rest: ShownStep[] } {
  const firstOpen = steps.findIndex((step) => step.state !== 'done');
  const cut = firstOpen < 0 ? steps.length - 1 : firstOpen;
  if (cut < 2) return { earlier: [], rest: [...steps] };
  return { earlier: steps.slice(0, cut), rest: steps.slice(cut) };
}

const GLYPH: Record<ShownStepState, React.ReactNode> = {
  done: <SolidCheckIcon className="text-muted-foreground size-4" />,
  // The step in progress works: the same spinner as "Planning the steps…", so the working mark never changes family.
  now: <Loading className="size-3.5" />,
  todo: <CircleDashedIcon className="text-muted-foreground/70 size-4" />,
  stopped: <XCircleIcon weight="fill" className="text-destructive size-4" />,
};

/**
 * A task's plan as a checklist: done steps checked and quiet, the step in
 * progress in full ink behind the working spinner, with what it waits on beneath it ("1 subagent
 * working"), steps to do behind a dashed circle. Each row keeps its place as
 * states change (keyed by position and title), so a step that finishes changes
 * its mark in place and nothing moves.
 */
export function BotTaskSteps({
  steps,
  subagents = 0,
  className,
  fold = false,
  planning = false,
}: {
  steps: readonly ShownStep[];
  subagents?: number;
  className?: string;
  /** Fold the finished steps before the one in progress under "N earlier steps" (`foldSteps`). */
  fold?: boolean;
  /** No plan yet: one "Planning the steps…" row in place of the list. */
  planning?: boolean;
}) {
  const t = useTranslations('botPage.tasks');
  if (steps.length === 0) {
    if (!planning) return null;
    return (
      <div role="status" className={cn('flex gap-2.5', className)}>
        <span aria-hidden className="flex h-6 w-4 shrink-0 items-center justify-center">
          <Loading className="size-3.5" />
        </span>
        <TextShimmer className="py-0.5 text-sm leading-5">{t('planning')}</TextShimmer>
      </div>
    );
  }
  const { earlier, rest } = fold ? foldSteps(steps) : { earlier: [], rest: [...steps] };
  const row = (step: ShownStep, index: number) => (
    <li key={`${index}:${step.title}`} className="flex gap-2.5">
      <span role="img" aria-label={t(`step.${step.state}`)} className="flex h-6 w-4 shrink-0 items-center justify-center">
        {GLYPH[step.state]}
      </span>
      <div className="min-w-0 flex-1 py-0.5">
        <p
          className={cn(
            'truncate text-sm leading-5 transition-colors duration-(--duration-fast)',
            step.state === 'now' ? 'text-foreground' : 'text-muted-foreground',
          )}
          title={step.title}
        >
          {step.title}
        </p>
        {step.state === 'now' && subagents > 0 ? (
          <p className="text-foreground/80 text-xs leading-5 tabular-nums">{t('subagents', { count: subagents })}</p>
        ) : null}
      </div>
    </li>
  );
  return (
    <div aria-label={t('stepsLabel', stepProgress(steps))} role="group" className={cn('flex flex-col gap-1', className)}>
      {earlier.length > 0 ? (
        <Disclosure transition={{ duration: 0.15, ease: 'easeOut' }}>
          <DisclosureTrigger>
            <button
              type="button"
              className="group/fold text-muted-foreground hover:text-foreground focus-visible:ring-ring flex h-6 w-fit items-center gap-2.5 rounded-sm text-sm transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2"
            >
              <span aria-hidden className="flex w-4 shrink-0 justify-center">
                <CaretRightIcon className="size-3.5 transition-transform duration-(--duration-fast) ease-out group-aria-expanded/fold:rotate-90 motion-reduce:transition-none" />
              </span>
              <span className="tabular-nums">{t('earlierSteps', { count: earlier.length })}</span>
            </button>
          </DisclosureTrigger>
          <DisclosureContent contentClassName="pt-1">
            <ol className="flex flex-col gap-1">{earlier.map(row)}</ol>
          </DisclosureContent>
        </Disclosure>
      ) : null}
      <ol className="flex flex-col gap-1">{rest.map((step, index) => row(step, earlier.length + index))}</ol>
    </div>
  );
}
