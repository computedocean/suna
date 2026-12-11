import { expect, mock, test } from 'bun:test';
import { act, create } from 'react-test-renderer';
import { NextIntlClientProvider } from '@/i18n/use-translations';
import messages from '../../../../../translations/en.json';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(globalThis, 'window', {
  value: { location: { origin: 'http://localhost', assign: (url: string) => { destination = url; } } },
  configurable: true,
});
mock.module('next/navigation', () => ({
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  usePathname: () => '/auth',
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(query),
}));
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: null, session: null, isLoading: false, supabase: {} }),
}));
let query = '';
let destination = '';
let resolvedDestination: string | undefined;
const SESSION = {
  access_token: 'synthetic-access',
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: 1_900_000_000,
  user: { id: 'synthetic-user' },
};
let adopted: unknown[] = [];
class AuthRouteError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}
mock.module('@/lib/supabase/client', () => ({
  fetchSamlEnabled: async () => true,
}));
mock.module('@/lib/auth/session-api', () => ({
  AuthRouteError,
  // The server answers the IdP URL; this Supabase has no SAML provider.
  authorizeUrl: async () => {
    throw new AuthRouteError('SAML provider unavailable', 400);
  },
  endServerSession: async () => ({ error: null }),
}));
mock.module('@/lib/auth/browser-session', () => ({
  adoptBrowserSession: (session: unknown) => {
    adopted.push(session);
  },
  getBrowserSession: async () => null,
  invalidateBrowserSession: () => {},
}));
mock.module('./actions', () => ({
  resolveAuthMode: async () => ({ mode: 'unknown' }),
  sendEmailCode: async () => ({ success: true, email: 'synthetic@example.test', redirectTo: resolvedDestination }),
}));
mock.module('@/lib/auth/submit-auth', () => ({
  AUTH_SUBMIT_TIMEOUT_MS: 30_000,
  AUTH_TIMEOUT_MESSAGE: 'This is taking longer than expected. Please try again.',
  AUTH_NETWORK_MESSAGE: 'The request could not be sent. Please try again.',
  AUTH_UNEXPECTED_MESSAGE: 'Something went wrong. Please try again.',
  submitAuthForm: async () => ({ ok: true, result: { success: true, email: 'synthetic@example.test', redirectTo: resolvedDestination } }),
}));
mock.module('@/lib/env-config', () => ({
  getEnv: () => ({ AUTH_METHODS: 'magic,password', AUTH_PROVIDERS: '' }),
}));
const uiToastMock = () => ({ errorToast: () => {} });
mock.module('@kortix/ui/toast', uiToastMock);
const { default: AuthPage } = await import('./page');


async function renderPage() {
  let tree!: ReturnType<typeof create>;
  await act(async () => { tree = create(<NextIntlClientProvider locale="en" messages={messages}><AuthPage /></NextIntlClientProvider>); });
  return tree;
}

test('after the send, the link step offers no code field: the email carries a link only', async () => {
  adopted = []; destination = ''; query = '';
  const tree = await renderPage();
  try {
    await act(async () => tree.root.findByProps({ autoComplete: 'email' }).props.onChange({ target: { value: 'synthetic@example.test' } }));
    await act(async () => tree.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    const markup = JSON.stringify(tree.toJSON());
    expect(markup).toContain('Open the link we sent to');
    expect(tree.root.findAllByType('input').filter((n) => n.props.inputMode === 'numeric')).toHaveLength(0);
    expect(tree.root.findAllByType('input').filter((n) => n.props.autoComplete === 'one-time-code')).toHaveLength(0);
    expect(markup).not.toMatch(/\bcode\b/i);
    expect(adopted).toHaveLength(0);
    expect(destination).toBe('');
  } finally { await act(async () => tree.unmount()); }
});

for (const flags of ['expired=true', 'error=private-query-detail']) {
  test(`callback notice is safe for ${flags.split('=')[0]}`, async () => {
    query = flags;
    const tree = await renderPage();
    try {
      expect(tree.root.findAllByProps({ role: 'alert' }).length).toBeGreaterThan(0);
      expect(JSON.stringify(tree.toJSON())).toContain('The link is invalid or expired.');
      expect(JSON.stringify(tree.toJSON())).not.toContain('Invalid or expired code');
      expect(JSON.stringify(tree.toJSON())).not.toContain('private-query-detail');
    } finally { await act(async () => tree.unmount()); }
  });
}
