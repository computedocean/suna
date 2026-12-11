import { describe, expect, test } from 'bun:test';
import { REPORT_HEADLINE_MAX, reportFiles, reportHeadline, reportOutputs, TASK_REPORT_OUTPUTS_MAX } from './task-report';

describe('task report', () => {
  test('files: each /drives path once, a page or document first', () => {
    const text = 'Saved `/drives/me/Bots/shot.png` and /drives/me/Bots/report.html, see /drives/me/Bots/report.html again and /drives/me/Bots/notes.md.';
    expect(reportFiles(text)).toEqual(['/drives/me/Bots/report.html', '/drives/me/Bots/notes.md', '/drives/me/Bots/shot.png']);
    expect(reportFiles('no files here, only /tmp/x.txt')).toEqual([]);
  });

  test('outputs carry the lower-case extension as kind and stop at the cap', () => {
    expect(reportOutputs('Done: /drives/me/Plan.PDF')).toEqual([{ path: '/drives/me/Plan.PDF', kind: 'pdf' }]);
    const many = Array.from({ length: TASK_REPORT_OUTPUTS_MAX + 5 }, (_, i) => `/drives/me/f${i}.txt`).join(' ');
    expect(reportOutputs(many)).toHaveLength(TASK_REPORT_OUTPUTS_MAX);
  });

  test('headline: the first line with words, Markdown marks removed, cut at the cap', () => {
    expect(reportHeadline('\n\n## **Reminder:** call the vendor\nMore detail.')).toBe('Reminder: call the vendor');
    expect(reportHeadline('---\n- `3` invoices sent')).toBe('3 invoices sent');
    expect(reportHeadline('')).toBe('');
    expect(reportHeadline(null)).toBe('');
    const long = reportHeadline('x'.repeat(500));
    expect(long).toHaveLength(REPORT_HEADLINE_MAX);
    expect(long.endsWith('…')).toBe(true);
  });
});
