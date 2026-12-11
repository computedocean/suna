'use client';

import { uiRoutes } from '../../lib/routes';
import { capabilityTabHref, reviewHref } from '../../internal/lib/capability-tab-routes';
import { useWorkspaceMemory } from '../../internal/lib/workspace-memory';
import { useAppsRowVisible, useArtifactsRowVisible } from './footer/project-apps-nav';
import { useGoalsRowVisible } from './footer/project-goals-nav';
import { filesRow } from '../../internal/layout/files-nav-label';
import {
  CustomizeGlyph,
  useCapabilityAccess,
  useProjectNavRows,
} from '../../internal/layout/project-settings-nav';
import { useTranslations } from '../../i18n';
import type { SidebarNavItemId } from '../../internal/stores/sidebar-nav-store';
import {
  CardsThreeIcon,
  FoldersIcon,
  GitPullRequestIcon,
  GlobeSimpleIcon,
  HardDrivesIcon,
  SunDimIcon,
  TargetIcon,
} from '@phosphor-icons/react';
import { useMemo, type ReactNode } from 'react';

export interface NavRowMeta {
  label: string;
  icon: ReactNode;
  href: string;
}

/**
 * Label, glyph, destination and availability of every customizable nav row,
 * read through the same gates the sidebar rows use. A row this project does
 * not offer is absent, so the Customize sidebar modal and the More menu never
 * list a dead row.
 */
export function useNavRowMeta(projectId: string): Partial<Record<SidebarNavItemId, NavRowMeta>> {
  const t = useTranslations('sidebar');
  const tMemory = useTranslations('spaces.memory.company');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const access = useCapabilityAccess(projectId);
  const { customize: customizeTab, files: filesTarget } = useProjectNavRows(projectId);
  const appsVisible = useAppsRowVisible(projectId);
  const artifactsVisible = useArtifactsRowVisible(projectId);
  const tArtifacts = useTranslations('artifacts');
  const goalsVisible = useGoalsRowVisible(projectId);
  const memoryVisible = useWorkspaceMemory(projectId).row;
  const reviewVisible = access.settled && access.tabs.includes('review');

  // Memoized on the gates: the modal memoizes its rows on this object.
  return useMemo(() => {
    const review = reviewVisible ? reviewHref(projectId) : null;
    const appsHref = uiRoutes().apps(projectId);
    const goalsHref = uiRoutes().goals(projectId);
    const memoryHref = uiRoutes().memory(projectId);
    const files = filesTarget ? filesRow(projectId, filesTarget) : null;
    const out: Partial<Record<SidebarNavItemId, NavRowMeta>> = {};
    if (review) out.review = { label: t('spaces.review'), icon: <GitPullRequestIcon />, href: review };
    if (customizeTab) {
      out.customize = { label: t('customize'), icon: <CustomizeGlyph />, href: capabilityTabHref(projectId, customizeTab) };
    }
    if (files) {
      out.files = {
        label: t(files.label),
        icon: files.label === 'drive' ? <HardDrivesIcon /> : <FoldersIcon />,
        href: files.href,
      };
    }
    if (appsVisible && appsHref) {
      out.apps = { label: tI18nComplete.raw('text89dd748442c1'), icon: <GlobeSimpleIcon />, href: appsHref };
    }
    const artifactsHref = uiRoutes().artifacts(projectId);
    if (artifactsVisible && artifactsHref) {
      out.artifacts = { label: tArtifacts('title'), icon: <CardsThreeIcon />, href: artifactsHref };
    }
    if (goalsVisible && goalsHref) out.goals = { label: t('goals'), icon: <TargetIcon />, href: goalsHref };
    if (memoryVisible && memoryHref) out.memory = { label: tMemory('title'), icon: <SunDimIcon />, href: memoryHref };
    return out;
  }, [t, tMemory, tI18nComplete, projectId, reviewVisible, customizeTab, filesTarget, appsVisible, artifactsVisible, tArtifacts, goalsVisible, memoryVisible]);
}
