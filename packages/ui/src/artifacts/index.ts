// Kortix Artifacts in any host: the frame policy and link parsing (server-safe),
// the pooled page frame, and the session views (chat card, panel preview).
export {
  ARTIFACT_FRAME_ALLOW,
  ARTIFACT_FRAME_PREFIX,
  ARTIFACT_IFRAME_SANDBOX,
  artifactFrameKey,
  parseArtifactUrl,
  printArtifact,
} from './frame-policy';
export { ArtifactFrame, SLIDE_STAGE, ensureArtifactFrame } from './artifact-frame';
export {
  ArtifactFileThumbnail,
  ArtifactFileView,
  ArtifactPptxView,
  downloadArtifactFile,
  type ArtifactPptxPresenter,
} from './artifact-file-view';
export { artifactDownloads, downloadArtifactZip, offersZip, type ArtifactDownload, type ArtifactDownloadFormat } from './artifact-downloads';
export { ArtifactPanelPreview, ShowArtifactCard } from './artifact-session';
