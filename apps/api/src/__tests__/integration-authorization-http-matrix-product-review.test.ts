import { expect } from 'bun:test';
import { reviewItems } from '@kortix/db';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line kortix-api/projects-surface -- Seed the native review row; the contract executes through the assembled HTTP app.
import { insertReviewItem } from '../projects/review-items';
import { validateServiceAccountToken } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const operations = ['review.summary.get', 'review.items.list', 'review.items.get', 'review.items.submit', 'review.items.act', 'review.items.bulk_act'];
registerAuthorizationMatrix('product-review', Object.fromEntries(operations.map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const userId = cell.caller === 'service-account' ? (await validateServiceAccountToken(cell.token)).serviceAccountId : cell.userId;
    if (!userId) throw new Error('Missing synthetic principal');
    const item = await insertReviewItem({ accountId: cell.accountId, projectId: cell.projectId, kind: 'output', title: 'Synthetic review', createdBy: userId });
    if (!item) throw new Error('Missing synthetic review item');
    const stored = () => db.select().from(reviewItems).where(eq(reviewItems.projectId, cell.projectId));
    const before = await stored();
    const acting = operation === 'review.items.act' || operation === 'review.items.bulk_act';
    const submitting = operation === 'review.items.submit';
    const input = operation === 'review.items.get' ? { params: { reviewItemId: item.reviewItemId } }
      : operation === 'review.items.act' ? { params: { reviewItemId: item.reviewItemId }, body: { verdict: 'approve', feedback: 'Synthetic decision' } }
      : operation === 'review.items.bulk_act' ? { body: { ids: [item.reviewItemId], verdict: 'approve' } }
      : submitting ? { body: { kind: 'output', title: 'Synthetic submitted output', detail: { synthetic: true } } }
      : operation === 'review.items.list' ? { query: { kind: 'output' } } : {};
    const member = cell.role !== 'none' || cell.caller === 'service-account';
    // Governed named agents use their permission ceiling, not the launcher's role (authorize.ts step 5a).
    const manager = cell.caller === 'named-agent' || cell.caller === 'child' || cell.caller === 'cron' ||
      ((cell.caller === 'person' || cell.caller === 'my-kortix') && (cell.role === 'owner' || cell.role === 'manager'));
    const allowed = member && (!acting || manager);
    const expected = operation === 'review.summary.get' ? { needs_you_total: 1 }
      : operation === 'review.items.list' ? { review_items: expect.arrayContaining([expect.objectContaining({ review_item_id: item.reviewItemId })]) }
      : operation === 'review.items.get' ? { review_item: { review_item_id: item.reviewItemId, title: item.title } }
      : submitting ? { title: 'Synthetic submitted output', created_by: userId, detail: { synthetic: true } }
      : operation === 'review.items.bulk_act' ? { updated: 1, results: [{ id: item.reviewItemId, ok: true }] }
      : { review_item_id: item.reviewItemId, status: 'approved', acted_by: userId };
    const changed = async () => {
      const rows = await stored();
      if (submitting) {
        expect(rows).toHaveLength(2);
        expect(rows.find(row => row.title === 'Synthetic submitted output')).toMatchObject({ createdBy: userId, detail: { synthetic: true } });
      } else if (acting) expect(rows).toEqual([expect.objectContaining({ reviewItemId: item.reviewItemId, status: 'approved', actedBy: userId })]);
      else expect(rows).toEqual(before);
    };
    const response = await cell.request(operation, input);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      expect(await stored()).toEqual(before);
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await stored()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        if (cell.decision === 'deny') {
          expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
          expect(await stored()).toEqual(before);
        } else if (allowed) {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${submitting ? 201 : 200}`) } });
          await changed();
        } else {
          expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
          expect(await stored()).toEqual(before);
        }
      }
    } else if (allowed) {
      expect(response.status, operation).toBe(submitting ? 201 : 200);
      expect(await response.json()).toMatchObject(expected);
      await changed();
    } else {
      expect(response.status, operation).toBe(403);
      expect(await stored()).toEqual(before);
    }
    await db.delete(reviewItems).where(eq(reviewItems.projectId, cell.projectId));
  },
])));
