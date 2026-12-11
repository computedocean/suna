/** The deck download formats and the api the viewer's Download menu drives. No runtime deps. */
export type DeckExportFormat = 'pptx' | 'pdf' | 'pdfNotes' | 'png' | 'html';
export const DECK_EXPORT_FORMATS: readonly DeckExportFormat[] = ['pptx', 'pdf', 'pdfNotes', 'png', 'html'];

export interface DeckExportApi {
  run(format: DeckExportFormat): void;
  /** An export is running: the menu rows wait for it. */
  busy: boolean;
  /** The HTML download is a zip (the deck uses files of its folder). */
  htmlZip: boolean;
}
