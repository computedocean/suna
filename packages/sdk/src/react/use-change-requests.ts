'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { invalidateWorkspace } from './invalidate-project';
import { qk } from './query-keys';
import {
  closeChangeRequest,
  listChangeRequests,
  listConfigSuggestions,
  mergeChangeRequest,
  openChangeRequest,
  requestChangesOnChangeRequest,
  type ChangeRequest,
  type ChangeRequestStatus,
  type ListConfigSuggestionsOptions,
} from '../core/rest/projects-client';

/** Stable query-key factory — reuse to read/invalidate the same cache entry
 *  `useChangeRequests` populates. */
export const changeRequestsKey = (projectId: string | null | undefined) =>
  ['project-change-requests', projectId] as const;

/**
 * Change requests — the Kortix-native PR layer. List + open/merge/close/
 * request-changes, the CRUD surface a Review Center / workbench "Changes" tab
 * needs. Thin React Query binding over `projects-client/change-requests.ts`;
 * every mutation invalidates the list so status transitions (open → merged/
 * closed, or back to open on reopen) show up without a manual refetch.
 * Per-CR detail reads (diff, merge-preview) stay direct client calls — they're
 * one-shot views, not a list this hook owns.
 */
export function useChangeRequests(
  projectId: string | null | undefined,
  status?: ChangeRequestStatus | 'all',
) {
  const queryClient = useQueryClient();
  const queryKey = [...changeRequestsKey(projectId), status ?? 'open'] as const;

  const query = useQuery<{ change_requests: ChangeRequest[] }>({
    queryKey,
    queryFn: () => listChangeRequests(projectId as string, status),
    enabled: !!projectId,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: changeRequestsKey(projectId) });

  const open = useMutation({
    mutationFn: (input: Parameters<typeof openChangeRequest>[1]) =>
      openChangeRequest(projectId as string, input),
    onSuccess: invalidate,
  });

  const merge = useMutation({
    mutationFn: (args: { crId: string; input?: Parameters<typeof mergeChangeRequest>[2] }) =>
      mergeChangeRequest(projectId as string, args.crId, args.input),
    // A merge changes the config: a merged held config change (an accepted suggestion) is a new config version, a
    // git merge a new commit. With `path_access` on, Files shows the config, and its queries sit outside the workspace.
    onSuccess: async () => {
      await invalidate();
      if (projectId) await invalidateWorkspace(queryClient, projectId);
      await queryClient.invalidateQueries({ queryKey: qk.drives.scope() });
    },
  });

  const close = useMutation({
    mutationFn: (crId: string) => closeChangeRequest(projectId as string, crId),
    onSuccess: invalidate,
  });

  const requestChanges = useMutation({
    mutationFn: (args: { crId: string; feedback: string }) =>
      requestChangesOnChangeRequest(projectId as string, args.crId, args.feedback),
    onSuccess: invalidate,
  });

  return { ...query, open, merge, close, requestChanges };
}

/**
 * One page of the workspace's suggestions (held config changes), open ones by
 * default: `listConfigSuggestions`. Keyed under `changeRequestsKey`, so every
 * `useChangeRequests` mutation refreshes it: an accept (`merge` with
 * `expected_revision`), a reject (`close`). A Files write that was held
 * (`driveWriteHeld`) adds one: invalidate `changeRequestsKey` after it.
 */
export function useConfigSuggestions(workspaceId: string | null | undefined, options?: ListConfigSuggestionsOptions) {
  return useQuery({
    queryKey: [...changeRequestsKey(workspaceId), 'suggestions', options ?? {}] as const,
    queryFn: () => listConfigSuggestions(workspaceId as string, options),
    enabled: !!workspaceId,
  });
}
