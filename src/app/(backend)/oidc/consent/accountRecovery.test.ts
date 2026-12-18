// @vitest-environment node
import { createHash } from 'node:crypto';

import { splitCookiesString } from 'next/dist/server/web/utils';
import { NextRequest } from 'next/server';
import Provider from 'oidc-provider';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultClients, defaultScopes } from '@/libs/oidc-provider/config';

import { GET, POST } from '../[...oidc]/route';
import { GET as getDetails } from '../interaction/[uid]/route';
import { POST as consent } from './route';

const origin = 'https://auth.example.test';
const redirectUri = origin + '/oidc/callback/desktop';
const clientId = 'lobehub-desktop';
const verifier = 'v'.repeat(64);
const challenge = createHash('sha256').update(verifier).digest('base64url');
let userId: string | undefined;
const jar = new Map<string, string>();

vi.mock('@/envs/app', () => ({ appEnv: { APP_URL: 'https://auth.example.test' } }));
vi.mock('@/envs/auth', () => ({ authEnv: { ENABLE_OIDC: true } }));
vi.mock('./aihubReadiness', () => ({ scheduleAihubReadinessAfterOidcAuthorization: vi.fn() }));
vi.mock('@lobechat/utils/server', () => ({
  getUserAuth: async () => ({ userId, betterAuth: { user: { username: 'current-user' } } }),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ getAll: () => Array.from(jar, ([name, value]) => ({ name, value })) }),
}));
vi.mock('@/server/services/oidc/oidcProvider', () => ({
  getOIDCProvider: async () => provider,
}));

// Exercise the real provider's session switch, using only its in-memory adapter.
const provider = new Provider(origin + '/oidc', {
  clients: defaultClients,
  scopes: defaultScopes,
  cookies: {
    keys: ['test-only-cookie-key'],
    long: { path: '/', signed: true },
    short: { path: '/', signed: true },
  },
  features: { devInteractions: { enabled: false } },
  interactions: { url: (_, interaction) => '/oauth/consent/' + interaction.uid },
  routes: { authorization: '/oidc/auth', end_session: '/oidc/session/end', token: '/oidc/token' },
});
provider.proxy = true;

const request = (url: string, body?: URLSearchParams) => {
  const headers = new Headers({
    'cookie': Array.from(jar, ([key, value]) => key + '=' + value).join('; '),
    'host': new URL(origin).host,
    'x-forwarded-proto': 'https',
  });
  if (body) {
    headers.set('origin', origin);
    headers.set('content-type', 'application/x-www-form-urlencoded');
    headers.set('content-length', String(Buffer.byteLength(body.toString())));
  }
  return new NextRequest(new URL(url, origin), { body, headers, method: body ? 'POST' : 'GET' });
};

const navigate = async (url: string, body?: URLSearchParams) => {
  const response = await (body ? POST : GET)(request(url, body));
  for (const cookie of response.headers.getSetCookie().flatMap(splitCookiesString)) {
    const [key, value] = cookie.split(';')[0].split('=');
    if (value) jar.set(key, value);
    else jar.delete(key);
  }
  return response;
};

const locationOf = (response: Response) => {
  const location = response.headers.get('location');
  if (!location) throw new Error('Expected a redirect (status ' + response.status + ')');
  return new URL(location, origin);
};

const start = async (state: string) => {
  const params = new URLSearchParams({
    client_id: clientId,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'consent',
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid profile email offline_access',
    state,
  });
  return navigate('/oidc/auth?' + params);
};

const readDetails = (uid: string) =>
  getDetails(request('/oidc/interaction/' + uid), { params: Promise.resolve({ uid }) });

const details = async (response: Response) => {
  const uid = locationOf(response).pathname.split('/').at(-1)!;
  const result = await readDetails(uid);
  expect(result.status).toBe(200);
  return result.json();
};

const submit = (uid: string, confirmedAccountId?: string) => {
  const body = new URLSearchParams({ uid, consent: 'accept' });
  if (confirmedAccountId) body.set('confirmedAccountId', confirmedAccountId);
  return consent(request('/oidc/consent', body));
};

const resume = async (uid: string, confirmedAccountId?: string) =>
  navigate(locationOf(await submit(uid, confirmedAccountId)).href);

const signIn = async () => {
  const login = await details(await start('first'));
  expect(login.prompt).toBe('login');
  const first = await details(await resume(login.uid));
  expect(first.accountConflict).toBeUndefined();
  expect(locationOf(await resume(first.uid)).searchParams.has('code')).toBe(true);
};

const confirmSwitch = async (uid: string) => {
  const switching = await resume(uid, userId);
  const form = await switching.text();
  const action = form.match(/<form method="post" action="([^"]+)"/)?.[1];
  expect(action).toBe(origin + '/oidc/session/end/confirm');
  const fields = new URLSearchParams();
  for (const m of form.matchAll(/name="([^"]+)" value="([^"]+)"/g)) fields.set(m[1], m[2]);
  const logout = await navigate(action!, fields);
  return navigate(locationOf(logout).href);
};

describe('desktop account recovery', () => {
  beforeEach(() => {
    jar.clear();
    userId = 'first-user';
  });

  it('rejects a stale tab and keeps the active interaction intact', async () => {
    const { uid } = await details(await start('active'));
    expect((await readDetails('stale')).status).toBe(400);
    expect((await submit('stale')).status).toBe(400);
    expect((await readDetails(uid)).status).toBe(200);
  });

  it('returns to the same interaction on web sign-in and keeps same-account consent automatic', async () => {
    await signIn();
    const current = await details(await start('same'));
    expect(current.accountConflict).toBeUndefined();
    userId = undefined;
    const signInUrl = locationOf(await submit(current.uid));
    expect(signInUrl.pathname).toBe('/signin');
    expect(signInUrl.searchParams.get('callbackUrl')).toBe('/oauth/consent/' + current.uid);
    userId = 'first-user';
    expect(locationOf(await resume(current.uid)).searchParams.has('code')).toBe(true);
  });

  it('stops if the web identity changes again after a switch', async () => {
    await signIn();
    userId = 'second-user';
    const { uid } = await details(await start('changing'));
    const next = await details(await confirmSwitch(uid));
    userId = 'third-user';
    const result = await readDetails(next.uid);
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ error: 'account_changed' });
    expect(locationOf(await submit(next.uid, userId)).searchParams.get('accountChanged')).toBe('1');
  });

  it('switches only the confirmed browser and completes the original PKCE request', async () => {
    await signIn();
    const otherSession = jar.get('_session')!;
    jar.clear();
    await signIn();
    userId = 'second-user';
    const conflict = await details(await start('second'));
    expect(conflict.accountConflict).toEqual({ accountLabel: 'current-user', userId });
    expect(JSON.stringify(conflict)).not.toContain('first-user');
    expect(locationOf(await submit(conflict.uid)).pathname).toBe('/oauth/consent/' + conflict.uid);
    expect(
      locationOf(await submit(conflict.uid, 'another-user')).searchParams.get('accountChanged'),
    ).toBe('1');

    const foreign = request(
      '/oidc/consent',
      new URLSearchParams({
        uid: conflict.uid,
        consent: 'accept',
        confirmedAccountId: userId,
      }),
    );
    foreign.headers.set('origin', 'https://other.example.test');
    expect(locationOf(await consent(foreign)).searchParams.get('accountChanged')).toBe('1');
    const second = await details(await confirmSwitch(conflict.uid));
    expect(second.prompt).toBe('consent');
    expect(second.accountConflict).toBeUndefined();
    const callback = locationOf(await resume(second.uid));
    expect(callback.pathname).toBe('/oidc/callback/desktop');
    expect(callback.searchParams.get('state')).toBe('second');
    const code = await provider.AuthorizationCode.find(callback.searchParams.get('code')!);
    expect(code).toMatchObject({
      accountId: userId,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      redirectUri,
    });
    expect(await provider.Session.find(otherSession)).toMatchObject({ accountId: 'first-user' });
    const exchange = await navigate(
      '/oidc/token',
      new URLSearchParams({
        client_id: clientId,
        code: callback.searchParams.get('code')!,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      }),
    );
    expect(exchange.status).toBe(200);
    expect(await exchange.json()).toMatchObject({
      access_token: expect.any(String),
      refresh_token: expect.any(String),
    });
  });
});
