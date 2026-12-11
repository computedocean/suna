/**
 * A canvas changed by ops (`@kortix/shared/canvas`), server-side: read the
 * newest canvas.json, apply the ops, write it back on the condition that
 * nobody saved in between, and on a conflict read again and re-apply. An
 * agent's change so lands on top of whatever a person did meanwhile, and a
 * task claim is decided against the newest state (two agents never both hold
 * one task).
 */
import { applyOps, CanvasError, canvasOutline, parseCanvas, serializeCanvas, type CanvasDoc, type CanvasOp, type OpResult } from '@kortix/shared/canvas';
import { ArtifactError, entryVersion, publishChanges, readArtifactFile, type ArtifactRow } from './service';

/** Tries before a busy canvas answers 409: each conflict means someone else's save landed first. */
const MAX_TRIES = 5;

export interface CanvasRead {
  doc: CanvasDoc;
  version: string | null;
}

function refuseNotCanvas(row: ArtifactRow): void {
  if (row.type !== 'canvas') throw new ArtifactError(400, 'This artifact is not a canvas', 'not_a_canvas');
}

/** The canvas now (or at a commit), with the entry version it was read at. */
export async function readCanvas(row: ArtifactRow, at?: string): Promise<CanvasRead> {
  refuseNotCanvas(row);
  const version = await entryVersion(row, at);
  const text = await (await readArtifactFile(row, row.entry, at)).text();
  try {
    return { doc: parseCanvas(text), version };
  } catch (err) {
    if (err instanceof CanvasError) throw new ArtifactError(400, `canvas.json: ${err.message}`, 'invalid_canvas');
    throw err;
  }
}

export function outlineOf(read: CanvasRead, page?: string | null): string {
  return canvasOutline(read.doc, { page });
}

const CONFLICT_CODES = new Set(['task_claimed', 'task_not_yours', 'task_done', 'locked', 'exists']);

function opError(err: CanvasError): ArtifactError {
  return new ArtifactError(CONFLICT_CODES.has(err.code) ? 409 : 400, err.message, err.code);
}

/**
 * Apply ops to the newest canvas. `base_version`, when given, refuses the
 * change if the canvas moved since the caller read it (for a caller whose
 * ops depend on what it saw); left out, the ops re-apply on a conflict.
 */
export async function applyCanvasOps(
  row: ArtifactRow,
  input: { ops: CanvasOp[]; by?: string; base_version?: string },
): Promise<{ row: ArtifactRow; doc: CanvasDoc; results: OpResult[]; files: string[] }> {
  refuseNotCanvas(row);
  // A task op without `by` is the caller's own claim.
  const ops = input.ops.map((op) => (op.op.startsWith('task.') && !(op as { by?: string }).by && input.by ? { ...op, by: input.by } : op)) as CanvasOp[];
  for (let attempt = 1; ; attempt++) {
    const read = await readCanvas(row);
    if (input.base_version && read.version !== input.base_version) {
      throw new ArtifactError(409, 'The canvas changed after the version you read. Read it again (kortix canvas get) and send the ops again.', 'version_conflict');
    }
    let applied: ReturnType<typeof applyOps>;
    try {
      applied = applyOps(read.doc, ops, { by: input.by });
    } catch (err) {
      if (err instanceof CanvasError) throw opError(err);
      throw err;
    }
    try {
      const files: Record<string, { content: string }> = { [row.entry]: { content: serializeCanvas(applied.doc) } };
      const dir = row.entry.includes('/') ? row.entry.slice(0, row.entry.lastIndexOf('/') + 1) : '';
      for (const [file, html] of Object.entries(applied.files)) files[`${dir}${file}`] = { content: html };
      const saved = await publishChanges(row, { files, ...(read.version ? { base_version: read.version } : {}) });
      return { row: saved, doc: applied.doc, results: applied.results, files: Object.keys(applied.files) };
    } catch (err) {
      const conflict = err instanceof ArtifactError && err.code === 'version_conflict';
      if (!conflict || attempt >= MAX_TRIES || input.base_version) throw err;
      // Someone saved first: read their version and apply the ops on top of it.
    }
  }
}
