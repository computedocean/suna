import { describe, expect, test } from 'bun:test';

import { BOT_TEMPLATES, botTemplateOf } from './bot-templates';

describe('botTemplateOf', () => {
  const template = BOT_TEMPLATES[0]!;
  test('matches a Bot made from a template by its instructions', () => {
    expect(botTemplateOf({ name: 'Renamed', instructions: template.instructions })?.id).toBe(template.id);
  });
  test('a blank Bot has no template', () => {
    expect(botTemplateOf({ bot_id: 'blank-bot-x', name: 'Blank bot x', instructions: 'Do things.' })).toBeUndefined();
  });
});
