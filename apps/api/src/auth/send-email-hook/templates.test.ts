import { expect, test } from 'bun:test';
import { renderAuthEmail } from './templates';

const LINK = 'https://app.example.test/auth/email-link?token_hash=synthetic-hash&type=magiclink';

for (const actionType of ['signup', 'magiclink', 'recovery', 'invite', 'email_change'] as const) {
  test(`${actionType} carries the link and never the numeric code`, () => {
    const email = renderAuthEmail({ actionType, actionUrl: LINK, token: '482915' });
    for (const part of [email.html, email.text]) {
      expect(part).not.toContain('482915');
      expect(part).not.toMatch(/enter this code/i);
    }
    expect(email.html).toContain(LINK.replace(/&/g, '&amp;'));
    expect(email.text).toContain(LINK);
    // An HTML part with the logo under 3,200 bytes scores on SpamAssassin's
    // HTML_IMAGE_ONLY rules (kortix-brand voice-and-tone 5.5).
    expect(email.html.length).toBeGreaterThan(3200);
  });
}

test('reauthentication, issued only to a signed-in person, is the one email with a code', () => {
  const email = renderAuthEmail({ actionType: 'reauthentication', actionUrl: '', token: '482915' });
  expect(email.html).toContain('482915');
  expect(email.text).toContain('482915');
});
