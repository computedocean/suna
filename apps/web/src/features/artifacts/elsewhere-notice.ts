/**
 * "Updated elsewhere": the notice an artifact editor (doc, sheet, deck) shows when the file
 * changed outside this tab and the editor loaded that text. Framework-free, so the rules can be
 * tested on a fake clock; `use-updated-elsewhere.ts` binds it to the toast.
 *
 * - Undo puts back the text the person had open before the FIRST outside change of the notice:
 *   two outside writes in a row (v1 → v2 → v3) undo to v1, not to the agent's v2.
 * - Undo forgets the outside texts (`forget`): the same outside write again is another writer's
 *   and gets a notice again, instead of being taken for an older copy of this tab's text.
 * - Undo acts only while the editor still shows the latest outside text.
 * - The person's next edit, the editor closing, or the toast timing out ends the notice.
 */

/** One outside change the editor just loaded. */
export interface OutsideChange {
  /** The outside text now in the editor. */
  text: string;
  /** The editor still shows `text`: nothing was edited since it loaded. */
  current(): boolean;
  /** Put back the text this change replaced, and save it as a new version. */
  restore(): void;
}

interface NoticeTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface ElsewhereNoticeDeps {
  /** Show the toast (again): one per artifact, a second show replaces the first. */
  show(onUndo: () => void): void;
  /** Take the toast away. */
  dismiss(): void;
  /** The outside texts are not this tab's (see `forget` in `doc-autosave.ts`). */
  forget(texts: string[]): void;
  /** How long the toast stays. */
  durationMs: number;
  timers?: NoticeTimers;
}

const realTimers: NoticeTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createElsewhereNotice(deps: ElsewhereNoticeDeps) {
  const clock = deps.timers ?? realTimers;
  let open: { first: OutsideChange; latest: OutsideChange; texts: string[] } | null = null;
  let timer: unknown = null;

  const end = () => {
    if (timer !== null) clock.clear(timer);
    timer = null;
    open = null;
  };

  const undo = () => {
    const notice = open;
    end();
    if (!notice || !notice.latest.current()) return;
    deps.forget(notice.texts);
    notice.first.restore();
  };

  return {
    /** The editor loaded an outside change. */
    announce(change: OutsideChange) {
      open = open
        ? { ...open, latest: change, texts: [...open.texts, change.text] }
        : { first: change, latest: change, texts: [change.text] };
      if (timer !== null) clock.clear(timer);
      timer = clock.set(end, deps.durationMs);
      deps.show(undo);
    },
    /** The person edited: the notice ends, its Undo would throw the edit away. */
    edited() {
      if (!open) return;
      end();
      deps.dismiss();
    },
    /** The editor closes. */
    close() {
      if (!open) return;
      end();
      deps.dismiss();
    },
  };
}

export type ElsewhereNotice = ReturnType<typeof createElsewhereNotice>;
