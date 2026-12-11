import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DECK_SOURCE_DIR, DECK_VENDOR_DIR, slidesVendorClosure, vendoredFiles } from '../../scripts/sync-slides-vendor';

const FIX = 'run `bun packages/starter/scripts/sync-slides-vendor.ts`, then regenerate embedded.generated.json';

describe('kortix-slides vendored deck export code', () => {
  test('the vendor folder holds exactly the import closure of the editor exporter', () => {
    const closure = slidesVendorClosure();
    expect(closure).toContain('deck-measure.ts');
    expect(closure).toContain('deck-export-pptx.ts');
    expect(vendoredFiles(), FIX).toEqual(closure);
  });

  test('every vendored file is a byte copy of its apps/web source', () => {
    const stale = slidesVendorClosure().filter(
      (f) => !readFileSync(join(DECK_SOURCE_DIR, f)).equals(readFileSync(join(DECK_VENDOR_DIR, f))),
    );
    expect(stale, FIX).toEqual([]);
  });
});

describe('slidesVendorClosure', () => {
  function fixture(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'slides-vendor-'));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  }
  const base = {
    'deck-export-pptx.ts': "import type PptxGenJS from 'pptxgenjs';\nimport type { Box } from './deck-model';\nexport const a = 1;\n",
    'deck-model.ts': 'export interface Box { x: number }\n',
  };

  test('follows value, type, re-export, side-effect and dynamic ./ imports, multi-line too', () => {
    const dir = fixture({
      ...base,
      'deck-measure.ts': [
        "import {\n  a,\n} from './deck-export-pptx';",
        "export { b } from './b';",
        "export * from './c.ts';",
        "import './d';",
        "const e = () => import('./e');",
      ].join('\n'),
      'b.ts': 'export const b = 1;',
      'c.ts': '',
      'd.ts': '',
      'e.ts': '',
    });
    try {
      expect(slidesVendorClosure(dir)).toEqual(['b.ts', 'c.ts', 'd.ts', 'deck-export-pptx.ts', 'deck-measure.ts', 'deck-model.ts', 'e.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const line of [
    "import { cn } from '@/lib/utils';",
    "import { x } from '../shared';",
    "import React from 'react';",
    "import 'side-effect-pkg';",
    "const m = await import('jszip');",
    "export { y } from 'some-pkg';",
  ]) {
    test(`refuses a value import outside the folder: ${line}`, () => {
      const dir = fixture({ ...base, 'deck-measure.ts': line });
      try {
        expect(() => slidesVendorClosure(dir)).toThrow(/cannot vendor/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test('allows a type-only import from a package', () => {
    const dir = fixture({ ...base, 'deck-measure.ts': "import type { X } from 'pkg';\nexport type { Y } from 'other';" });
    try {
      expect(slidesVendorClosure(dir)).toEqual(['deck-export-pptx.ts', 'deck-measure.ts', 'deck-model.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
