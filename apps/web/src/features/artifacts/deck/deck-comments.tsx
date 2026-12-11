'use client';

/**
 * Comments on a deck: pins on the stage (numbered, the author's initials) anchored to an element
 * or to a slide point, the composer the Comment tool opens, and the Comments tab of the right
 * panel (threads, replies, resolve, delete own, "Send to Kortix"). The data lives in the deck
 * file (`deck-comments-model.ts`); every change is one undo step and saves like any edit.
 */

import { listProjectAccess } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { Button } from '@kortix/ui/button';
import { Checkbox } from '@kortix/ui/checkbox';
import { CountBadge } from '@kortix/ui/count-badge';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@kortix/ui/dropdown-menu';
import { Hint } from '@kortix/ui/hint';
import { Popover, PopoverAnchor, PopoverContent } from '@kortix/ui/popover';
import { Textarea, type AutosizeTextAreaRef } from '@kortix/ui/textarea';
import { UserAvatar } from '@kortix/ui/user-avatar';
import { cn } from '@kortix/ui';
import { ArrowUpIcon, CheckIcon, DotsThreeIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { useAuth } from '@/features/providers/auth-provider';
import { useTranslations } from '@/i18n/use-translations';

import { DeckAskContext, useStageBoxes } from './deck-ask';
import {
  addComment,
  COMMENT_MAX,
  deleteComment,
  deleteReply,
  pinPlace,
  readComments,
  replyTo,
  resolveAuthor,
  setResolved,
  type DeckComment,
  type RosterPerson,
  type ShownAuthor,
} from './deck-comments-model';
import { useDeck, useDeckStore } from './deck-context';
import type { DeckOpResult } from './deck-model';
import { hitChain, measureBox, stageElement, stageSlide } from './deck-stage-dom';
import { SLIDE_H, SLIDE_W } from './deck-view';
import { DeckStageContext } from './deck-context';

/** The name Kortix replies carry. */
export const KORTIX_AUTHOR = 'Kortix';

/** The signed-in person as a comment author. */
function useAuthor() {
  const { user } = useAuth();
  const meta = (user?.user_metadata ?? {}) as { name?: string; full_name?: string };
  const name = meta.name?.trim() || meta.full_name?.trim() || user?.email || '';
  return { author: name, authorId: user?.id ?? null, email: user?.email ?? '' };
}

/** The project the open deck belongs to: its roster names comment authors. */
export const DeckProjectContext = createContext<string | null>(null);

const NO_ROSTER: ReadonlyMap<string, RosterPerson> = new Map();

/**
 * Who wrote a stored comment, as the deck shows it. Author fields in the deck file are claims:
 * only an id of the signed-in person or a project member shows a person (`resolveAuthor`).
 */
function useAuthorOf(): (stored: { author: string; authorId: string | null }) => ShownAuthor {
  const projectId = useContext(DeckProjectContext);
  const me = useAuthor();
  const roster = useQuery({
    queryKey: qk.project.access(projectId ?? ''),
    queryFn: () => listProjectAccess(projectId ?? ''),
    enabled: !!projectId,
    ...contract('inventory'),
  });
  const people = useMemo(() => {
    const members = roster.data?.members;
    if (!members) return NO_ROSTER;
    return new Map(members.map((m) => [m.user_id, { name: m.name ?? null, email: m.email }]));
  }, [roster.data]);
  return (stored) => resolveAuthor(stored, me, people);
}

/** The deck's comments, read from the deck on screen (no extra parse). */
export function useComments(): DeckComment[] {
  const deck = useDeck((s) => s.deck);
  return useMemo(() => readComments(deck), [deck]);
}

/** Comment edits: each is one undo step and saves. */
function useCommentOps() {
  const store = useDeckStore();
  const me = useAuthor();
  const apply = (result: DeckOpResult) => store.getState().apply(result, { select: null });
  return {
    me,
    add(input: { slideId: string; elId: string | null; x: number; y: number; text: string }) {
      const { result, comment } = addComment(store.getState().deck, { ...input, author: me.author, authorId: me.authorId });
      return apply(result) ? comment : null;
    },
    reply: (id: string, text: string) => apply(replyTo(store.getState().deck, id, { text, author: me.author, authorId: me.authorId })),
    resolve: (id: string, resolved: boolean) => apply(setResolved(store.getState().deck, id, resolved)),
    remove: (id: string) => apply(deleteComment(store.getState().deck, id)),
    removeReply: (id: string, replyId: string) => apply(deleteReply(store.getState().deck, id, replyId)),
  };
}

/** A verified author's avatar; an unverified one gets a blank disc, never a person's avatar. */
function Author({ who, className }: { who: ShownAuthor; className?: string }) {
  if (!who.verified) return <span aria-hidden className={cn('bg-muted size-5 shrink-0 rounded-full', className)} />;
  return <UserAvatar name={who.name} email={who.email} colorKey={who.email || who.name} size="xs" className={className} />;
}

/** An author's name. An unverified one is the deck file's claim: quoted and muted. */
function authorLabel(who: ShownAuthor, someone: string): string {
  if (!who.name) return someone;
  return who.verified ? who.name : `“${who.name}”`;
}

// ---------------------------------------------------------------------------
// Stage: pins and the composer

/**
 * The comment layer over the stage: a pin per open thread on the slide on screen, and the
 * composer at the point the Comment tool placed. Pins follow their element.
 */
export function DeckCommentLayer({ scale }: { scale: number }) {
  const t = useTranslations('artifacts.deck.comments');
  const store = useDeckStore();
  const comments = useComments();
  const current = useDeck((s) => s.currentSlideId);
  const editable = useDeck((s) => s.editable);
  const focus = useDeck((s) => s.commentFocus);
  const panelOpen = useDeck((s) => s.propertiesOpen && s.panelTab === 'comments');
  const authorOf = useAuthorOf();
  const onSlide = comments
    .map((c, i) => ({ c, n: i + 1 }))
    .filter(({ c }) => c.slideId === current && !c.resolved);
  const elIds = useMemo(() => [...new Set(onSlide.map(({ c }) => c.elId).filter((id): id is string => !!id))], [onSlide]);
  const boxes = useStageBoxes(elIds, scale);
  const slide = { w: SLIDE_W, h: SLIDE_H };
  const place = (c: DeckComment) => {
    if (!c.elId) return pinPlace(c, null, slide, scale);
    const b = boxes.get(c.elId);
    return b ? pinPlace(c, b, slide, scale) : null;
  };
  return (
    <div className="pointer-events-none absolute inset-0" data-testid="deck-comment-layer">
      {onSlide.map(({ c, n }) => {
        const at = place(c);
        if (!at) return null;
        const active = panelOpen && focus.id === c.id;
        const who = authorOf(c);
        const name = authorLabel(who, t('someone'));
        return (
          <Hint key={c.id} label={`${name}: ${c.text.slice(0, 80)}`} side="top">
            <button
              type="button"
              data-testid="deck-comment-pin"
              data-comment={c.id}
              aria-label={t('pinLabel', { n, author: name })}
              className={cn(
                'bg-popover text-foreground pointer-events-auto absolute flex h-6 items-center gap-1 rounded-full border py-0.5 ps-0.5 pe-1.5 text-xs font-medium tabular-nums shadow-xs transition-colors',
                // The pointed corner faces the anchor: bottom-left above it, top-left below it.
                at.below ? 'rounded-tl-none' : 'rounded-bl-none',
                active && 'border-ring ring-ring/30 ring-2',
              )}
              style={{ left: at.left, top: at.top }}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => store.getState().openComment(c.id, c.slideId)}
            >
              <Author who={who} className="size-5 rounded-full" />
              {n}
            </button>
          </Hint>
        );
      })}
      {editable ? <CommentDraft scale={scale} /> : null}
    </div>
  );
}

/** The composer the Comment tool opens at its click: anchored to the element under it, else the point. */
function CommentDraft({ scale }: { scale: number }) {
  const t = useTranslations('artifacts.deck.comments');
  const comment = useDeck((s) => s.comment);
  const bridge = useContext(DeckStageContext);
  const ask = useContext(DeckAskContext);
  const ops = useCommentOps();
  const store = useDeckStore();
  const [draft, setDraft] = useState<{ slideId: string; elId: string | null; x: number; y: number; px: number; py: number } | null>(null);
  const [text, setText] = useState('');
  const [toKortix, setToKortix] = useState(false);
  const field = useRef<AutosizeTextAreaRef>(null);
  const seen = useRef(comment.count);
  useEffect(() => {
    if (comment.count === seen.current) return;
    seen.current = comment.count;
    if (!comment.slideId) return;
    const doc = bridge?.frame()?.contentDocument;
    const slide = doc ? stageSlide(doc, comment.slideId) : null;
    const elId = doc && slide ? (hitChain(doc, slide, comment.x, comment.y)[0] ?? null) : null;
    const el = elId && slide ? stageElement(slide, elId) : null;
    const b = el && slide ? measureBox(el, slide) : null;
    // Element anchors keep the point as fractions of the element's box, so the pin moves with it.
    const anchor =
      b && b.w > 0 && b.h > 0
        ? { elId, x: (comment.x - b.x) / b.w, y: (comment.y - b.y) / b.h }
        : { elId: null, x: Math.round(comment.x), y: Math.round(comment.y) };
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDraft({ slideId: comment.slideId, ...anchor, px: comment.x, py: comment.y });
    setText('');
    setToKortix(false);
  }, [comment, bridge]);
  const submit = () => {
    if (!draft || !text.trim()) return;
    const made = ops.add({ slideId: draft.slideId, elId: draft.elId, x: draft.x, y: draft.y, text });
    if (made && toKortix && ask) {
      ask.run({ text: made.text, target: { slideId: made.slideId, elementIds: made.elId ? [made.elId] : [] }, commentId: made.id });
    }
    setDraft(null);
    if (made) store.getState().openComment(made.id, made.slideId);
  };
  return (
    <Popover open={!!draft} onOpenChange={(open) => !open && setDraft(null)}>
      <PopoverAnchor asChild>
        <div
          aria-hidden
          className="pointer-events-none absolute size-px"
          style={draft ? { left: draft.px * scale, top: draft.py * scale } : { left: 0, top: 0 }}
        />
      </PopoverAnchor>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={8}
        className="flex w-72 flex-col gap-2 p-2"
        aria-label={t('new')}
        data-testid="deck-comment-draft"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          field.current?.focus();
        }}
      >
        <Textarea
          ref={field}
          value={text}
          minHeight={52}
          maxHeight={160}
          maxLength={COMMENT_MAX}
          placeholder={t('placeholder')}
          aria-label={t('placeholder')}
          // The popover is the box: the field draws no border, only the focus halo.
          className="border-0 bg-transparent px-1.5 focus-visible:ring-ring/30"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            submit();
          }}
        />
        <div className="flex items-center justify-between gap-2">
          {ask ? (
            <Checkbox
              checked={toKortix}
              onCheckedChange={(v) => setToKortix(v === true)}
              label={t('sendToKortix')}
              data-testid="deck-comment-to-kortix"
            />
          ) : (
            <span />
          )}
          <Button size="xs" disabled={!text.trim()} onClick={submit} data-testid="deck-comment-submit">
            {t('submit')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Panel: the Comments tab

/** The open threads count, for the tab. */
export function useOpenCommentCount() {
  return useComments().filter((c) => !c.resolved).length;
}

export function DeckCommentsPanel() {
  const t = useTranslations('artifacts.deck.comments');
  const tDeck = useTranslations('artifacts.deck');
  const comments = useComments();
  const current = useDeck((s) => s.currentSlideId);
  const slides = useDeck((s) => s.slides);
  const focus = useDeck((s) => s.commentFocus);
  const editable = useDeck((s) => s.editable);
  const setMode = useDeck((s) => s.setCommentMode);
  const [all, setAll] = useState(false);
  const numbered = comments.map((c, i) => ({ c, n: i + 1 }));
  const shown = numbered.filter(({ c }) => all || c.slideId === current);
  // Open threads first, newest last; resolved below them.
  const ordered = [...shown.filter(({ c }) => !c.resolved), ...shown.filter(({ c }) => c.resolved)];
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus.id) return;
    list.current?.querySelector(`[data-comment="${CSS.escape(focus.id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [focus]);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="deck-comments">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 px-3">
        <Checkbox
          checked={all}
          onCheckedChange={(v) => setAll(v === true)}
          label={t('allSlides')}
          data-testid="deck-comments-all"
        />
        {editable ? (
          <Button size="xs" variant="outline" onClick={() => setMode(true)}>
            {t('add')}
          </Button>
        ) : null}
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto pb-20">
        {ordered.length === 0 ? (
          <p className="text-muted-foreground px-3 py-6 text-xs">{all ? t('emptyAll') : t('empty')}</p>
        ) : (
          ordered.map(({ c, n }) => (
            <Thread
              key={c.id}
              comment={c}
              n={n}
              focused={focus.id === c.id}
              slideLabel={all ? tDeck('slideNumber', { n: slides.findIndex((s) => s.id === c.slideId) + 1 }) : null}
            />
          ))
        )}
      </div>
    </div>
  );
}

function Thread({ comment: c, n, focused, slideLabel }: { comment: DeckComment; n: number; focused: boolean; slideLabel: string | null }) {
  const t = useTranslations('artifacts.deck.comments');
  const ops = useCommentOps();
  const store = useDeckStore();
  const editable = useDeck((s) => s.editable);
  const [reply, setReply] = useState('');
  const authorOf = useAuthorOf();
  const who = authorOf(c);
  const mine = !!ops.me.authorId && c.authorId === ops.me.authorId;
  const send = () => {
    if (ops.reply(c.id, reply)) setReply('');
  };
  return (
    <article
      data-comment={c.id}
      data-testid="deck-comment-thread"
      data-resolved={c.resolved || undefined}
      className={cn('border-b px-3 py-3', focused && 'bg-muted/60', c.resolved && 'text-muted-foreground')}
    >
      <div className="flex items-center gap-2">
        <Author who={who} />
        <button
          type="button"
          className={cn('min-w-0 flex-1 truncate text-start text-xs font-medium', !who.verified && 'text-muted-foreground')}
          onClick={() => store.getState().openComment(c.id, c.slideId)}
        >
          {authorLabel(who, t('someone'))}
        </button>
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
          {slideLabel ? `${slideLabel} · ` : ''}#{n}
        </span>
        {editable ? (
          <div className="flex shrink-0 items-center">
            <Hint label={c.resolved ? t('reopen') : t('resolve')} side="bottom">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={c.resolved ? t('reopen') : t('resolve')}
                aria-pressed={c.resolved}
                onClick={() => ops.resolve(c.id, !c.resolved)}
                data-testid="deck-comment-resolve"
              >
                <CheckIcon />
              </Button>
            </Hint>
            {mine ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="icon-xs" variant="ghost" aria-label={t('more')} data-testid="deck-comment-more">
                    <DotsThreeIcon />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem variant="destructive" onSelect={() => ops.remove(c.id)}>
                    {t('delete')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        ) : null}
      </div>
      <p className="mt-1.5 text-sm break-words whitespace-pre-wrap" data-testid="deck-comment-text">
        {c.text}
      </p>
      {c.replies.map((r) => {
        // Not an identity: a reply stored as Kortix's may be removed by the thread's author.
        const kortix = r.authorId === null && r.author === KORTIX_AUTHOR;
        const own = !!ops.me.authorId && r.authorId === ops.me.authorId;
        const rWho = authorOf(r);
        return (
          <div key={r.id} className="mt-3 ms-7" data-testid="deck-comment-reply">
            <div className="flex items-center gap-2">
              <Author who={rWho} />
              <span className={cn('min-w-0 flex-1 truncate text-xs font-medium', !rWho.verified && 'text-muted-foreground')}>
                {authorLabel(rWho, t('someone'))}
              </span>
              {(own || (kortix && mine)) && editable ? (
                <Button size="xs" variant="ghost" className="-me-2" onClick={() => ops.removeReply(c.id, r.id)}>
                  {t('delete')}
                </Button>
              ) : null}
            </div>
            <p className="mt-1 text-sm break-words whitespace-pre-wrap">{r.text}</p>
          </div>
        );
      })}
      {editable && !c.resolved ? (
        <div className="mt-3 flex items-end gap-2">
          <Textarea
            value={reply}
            minHeight={33}
            maxHeight={120}
            rows={1}
            maxLength={COMMENT_MAX}
            placeholder={t('reply')}
            aria-label={t('reply')}
            className="min-w-0 flex-1"
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              send();
            }}
          />
          {reply.trim() ? (
            <Button size="icon-sm" aria-label={t('send')} onClick={send}>
              <ArrowUpIcon />
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

/** The tab label with the open thread count. */
export function CommentsTabLabel() {
  const t = useTranslations('artifacts.deck.comments');
  const count = useOpenCommentCount();
  return (
    <>
      {t('tab')}
      {count ? <CountBadge count={count} /> : null}
    </>
  );
}
