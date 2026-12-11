import type { IconWeight } from 'phosphor-react-native';

/**
 * THE icon weight for the whole app. Change this one constant to restyle every
 * icon; call sites never pass `weight` (the only override is `weight="fill"`).
 * Use `regular` for outline glyphs. Small controls improve legibility through
 * glyph size, not a jump to another weight. Web keeps its own weight.
 */
export const DEFAULT_ICON_WEIGHT: IconWeight = 'regular';
