/**
 * What a finished Bot task reported back: the files its report names and the
 * line a notification shows. One parser for the API, which stores a task's
 * outputs when its turn settles (`agent_chat_runs.outputs`), and for the web,
 * which draws the files of a report in the Bot chat. Pure.
 */

/** A file a task's report names: its `/drives/…` path and its kind (the lower-case extension). */
export interface TaskReportOutput {
  path: string;
  kind: string;
}

/** File kinds a person opens first: a page or a document before its screenshots. */
const FILE_RANK: Readonly<Record<string, number>> = { html: 0, htm: 0, pdf: 1, md: 2, docx: 2, csv: 3, xlsx: 3, pptx: 3 };

const kindOf = (path: string): string => path.split('.').pop()!.toLowerCase();

/** `/drives/…` file paths in a report, each once, a page or document first. */
export function reportFiles(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/\/drives\/[^\s`'"()<>\]\[,;]+\.[A-Za-z0-9]{1,5}\b/g)) found.add(match[0]);
  const rank = (path: string) => FILE_RANK[kindOf(path)] ?? 9;
  return [...found].sort((a, b) => rank(a) - rank(b));
}

/** The most outputs one report keeps. */
export const TASK_REPORT_OUTPUTS_MAX = 20;

/** The files of a report with their kinds, in {@link reportFiles} order, at most {@link TASK_REPORT_OUTPUTS_MAX}. */
export function reportOutputs(text: string): TaskReportOutput[] {
  return reportFiles(text)
    .slice(0, TASK_REPORT_OUTPUTS_MAX)
    .map((path) => ({ path, kind: kindOf(path) }));
}

/** The longest notification line. */
export const REPORT_HEADLINE_MAX = 140;

/**
 * The first line of a report a person reads in a notification: the first
 * line with words, without Markdown heading, list, quote or emphasis marks,
 * whitespace collapsed, at most `max` characters. `''` for an empty report.
 */
export function reportHeadline(text: string | null | undefined, max = REPORT_HEADLINE_MAX): string {
  for (const raw of (text ?? '').split('\n')) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
      .replace(/(\*\*|__|`)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
  }
  return '';
}
