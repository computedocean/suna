'use client';

/**
 * A canvas artifact (`canvas.json` with HTML artboards beside it) opened as an
 * editable infinite canvas, laid out and drawn like Claude's Design canvas.
 *
 * canvas.json is the only source of truth. Every change here goes through the
 * shared ops (`@kortix/shared/canvas`) into a new document; the doc autosave
 * (`doc-autosave.ts`) writes it as the next version, naming the version it
 * edited. Agents change the same file through `POST …/canvas` at any time, so
 * a save that meets their write does not ask Reload or Keep mine: the editor
 * merges its changes onto theirs, item by item and field by field, and saves
 * the merge. With nothing unsaved, their version simply loads in place.
 */

import { artifactFileUrl, getArtifact, readArtifactFile, type ArtifactDetail } from '@kortix/sdk';
import { useArtifactMutations } from '@kortix/sdk/react';
import { mergeCanvas, parseCanvas, serializeCanvas, type CanvasDoc } from '@kortix/shared/canvas';
import { Button } from '@kortix/ui/button';
import { ErrorState } from '@kortix/ui/error-state';
import Loading from '@kortix/ui/loading';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { createDocSaver, pendingSave, type DocSaver, type DocSaveStatus, type Known } from '../doc-autosave';
import { CanvasStage, type FileInput } from './canvas-stage';

const isConflict = (err: unknown) =>
  (err as { status?: number }).status === 409 &&
  (err as { code?: string }).code === 'version_conflict';

export function CanvasEditor({
  projectId,
  artifact,
  editable,
  onStatus,
  onAsk,
  chatOpen,
}: {
  projectId: string;
  artifact: ArtifactDetail;
  editable: boolean;
  onStatus: (status: DocSaveStatus) => void;
  /** Ask Kortix about the canvas or the selection: the chat opens beside it. */
  onAsk: (text: string) => void;
  chatOpen: boolean;
}) {
  const t = useTranslations('artifacts.canvas');
  const { save: saveMutation } = useArtifactMutations(projectId);
  const latest = useRef({ save: saveMutation, onStatus, artifact });
  useEffect(() => {
    latest.current = { save: saveMutation, onStatus, artifact };
  });

  const oldVersion = artifact.version.id ?? undefined;
  const readNow = useCallback(async (): Promise<Known> => {
    const { artifact: current } = latest.current;
    const [detail, blob] = await Promise.all([
      getArtifact(projectId, current.artifact_id),
      readArtifactFile(projectId, current.artifact_id, oldVersion ? { version: oldVersion } : {}),
    ]);
    return { version: detail.entry_version, text: await blob.text() };
  }, [projectId, oldVersion]);

  // ── Load ─────────────────────────────────────────────────────────────────
  const [doc, setDocState] = useState<CanvasDoc | null>(null);
  const docRef = useRef<CanvasDoc | null>(null);
  const [start, setStart] = useState<Known | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** The text the saver last knew was in the file: the base a merge starts from. */
  const baseText = useRef<string>('');
  /** The text of what the editor shows, serialized once per change. */
  const shownText = useRef<string>('');

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        await pendingSave(artifact.artifact_id);
        const known = await readNow();
        if (!live) return;
        const parsed = parseCanvas(known.text);
        baseText.current = known.text;
        shownText.current = known.text;
        docRef.current = parsed;
        setDocState(parsed);
        setStart(known);
      } catch (err) {
        if (live) setLoadError((err as Error).message || 'load');
      }
    })();
    return () => {
      live = false;
    };
    // The editor opens once per artifact; a new version reaches it through `refresh` below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifact.artifact_id, attempt]);

  // ── Save ─────────────────────────────────────────────────────────────────
  const saver = useRef<DocSaver | null>(null);
  useEffect(() => {
    if (!editable || !start) return;
    const { artifact: current } = latest.current;
    const canvasSaver: DocSaver = createDocSaver(start, {
      artifactId: current.artifact_id,
      write: async (text, base) => {
        const next = await latest.current.save.mutateAsync({
          artifactId: current.artifact_id,
          ...(base ? { base_version: base } : {}),
          files: { [current.entry]: { content: text } },
        });
        baseText.current = text;
        return next.entry_version;
      },
      read: readNow,
      text: () => shownText.current,
      onStatus: (status) => latest.current.onStatus(status === 'conflict' ? 'saving' : status),
      // Someone else (an agent) saved first: merge our changes onto theirs and save the merge.
      onConflict: () => {
        void readNow()
          .then((theirs) => {
            const mine = docRef.current;
            if (!mine) return;
            const merged = mergeCanvas(parseCanvas(baseText.current || theirs.text), mine, parseCanvas(theirs.text));
            baseText.current = theirs.text;
            show(merged);
            canvasSaver.keepMine();
          })
          .catch(() => latest.current.onStatus('error'));
      },
      isConflict,
    });
    saver.current = canvasSaver;
    const onLeave = (e: BeforeUnloadEvent) => {
      if (canvasSaver.busy()) e.preventDefault();
    };
    window.addEventListener('beforeunload', onLeave);
    return () => {
      window.removeEventListener('beforeunload', onLeave);
      canvasSaver.close();
      if (saver.current === canvasSaver) saver.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editable, start, readNow]);

  /** Show a document (no save). */
  const show = (next: CanvasDoc) => {
    docRef.current = next;
    shownText.current = serializeCanvas(next);
    setDocState(next);
  };

  /** The editor changed the canvas: show it, and save it after the autosave's quiet. */
  const change = useCallback((next: CanvasDoc) => {
    show(next);
    saver.current?.edited();
  }, []);

  /** Write artboard files now (a new board's page): they are not the entry, so no version pin. */
  const writeFiles = useCallback(async (files: Record<string, FileInput | string>) => {
    const { artifact: current } = latest.current;
    const dir = current.entry.includes('/') ? current.entry.slice(0, current.entry.lastIndexOf('/') + 1) : '';
    await latest.current.save.mutateAsync({
      artifactId: current.artifact_id,
      files: Object.fromEntries(Object.entries(files).map(([path, file]) => [`${dir}${path}`, typeof file === 'string' ? { content: file } : file])),
    });
  }, []);

  // The file moved (an agent wrote it): an editor with nothing unsaved shows the new version.
  const fileVersion = artifact.entry_version;
  useEffect(() => {
    const canvasSaver = saver.current;
    if (!canvasSaver) return;
    let live = true;
    void canvasSaver.refresh(fileVersion).then((now) => {
      if (!live || !now) return;
      try {
        baseText.current = now.text;
        show(parseCanvas(now.text));
      } catch {
        // An agent wrote a canvas.json the API refused to draw: keep showing the last good one.
      }
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileVersion]);

  // ⌘S saves now.
  useEffect(() => {
    if (!editable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 's' || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      saver.current?.flush();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editable]);

  // A read-only editor (an old version, view access) follows the artifact's file.
  useEffect(() => {
    if (editable || !start) return;
    if (fileVersion && fileVersion !== start.version) setAttempt((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileVersion]);

  /** Each board's frame URL, under the signed view URL, refreshed when its file changes. */
  const viewUrl = artifact.version.view_url;
  const revisions = useMemo(
    () => new Map(artifact.version.files.map((f) => [f.path, f.revision ?? String(f.size)])),
    [artifact.version.files],
  );
  const dir = artifact.entry.includes('/') ? artifact.entry.slice(0, artifact.entry.lastIndexOf('/') + 1) : '';
  const fileUrl = useCallback(
    (file: string) => {
      const url = artifactFileUrl(viewUrl, `${dir}${file}`);
      const rev = revisions.get(`${dir}${file}`);
      return rev ? `${url}${url.includes('?') ? '&' : '?'}r=${encodeURIComponent(rev)}` : url;
    },
    [viewUrl, dir, revisions],
  );

  if (loadError) {
    return (
      <div className="grid flex-1 place-items-center">
        <ErrorState
          title={t('loadFailed')}
          description={loadError}
          action={
            <Button variant="outline" size="sm" onClick={() => { setLoadError(null); setAttempt((n) => n + 1); }}>
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  }
  if (!doc) {
    return (
      <div className="grid flex-1 place-items-center">
        <Loading className="size-4" />
      </div>
    );
  }
  return (
    <CanvasStage
      key={artifact.artifact_id}
      doc={doc}
      editable={editable}
      onChange={change}
      writeFiles={writeFiles}
      fileUrl={fileUrl}
      onAsk={chatOpen ? undefined : onAsk}
      askInChat={chatOpen ? onAsk : undefined}
    />
  );
}
