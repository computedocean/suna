import { writeOnBase, type SameBytesStore } from '../drives/same-bytes-write';
import { withHtmlTitle } from './formats';

/**
 * Write `title` into the deck page's `<title>` on the version `live` read. The write goes through
 * {@link writeOnBase}: a mounted box that re-committed the same bytes since the read does not
 * refuse it; any real change since the read throws 409 `file_changed` and leaves the file as it is.
 * False when there is nothing to write.
 */
export async function rewriteDeckTitle(
  store: SameBytesStore,
  live: () => Promise<{ version: string | null; text: string }>,
  path: string,
  title: string,
): Promise<boolean> {
  const { version, text } = await live();
  if (!version) return false;
  const next = withHtmlTitle(text, title);
  if (next === null) return false;
  await writeOnBase(store, path, new TextEncoder().encode(next) as Uint8Array<ArrayBuffer>, version);
  return true;
}
