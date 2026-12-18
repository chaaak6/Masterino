import { getUserAuth } from '@lobechat/utils/server';
import debug from 'debug';
import { type NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { authEnv } from '@/envs/auth';
import { defaultClients } from '@/libs/oidc-provider/config';
import { OIDCService } from '@/server/services/oidc';
import type { OidcInteractionDetailsResponse, OidcInteractionErrorResponse } from '@/types/oidc';

import { desktopConsentState, isDesktopInteraction } from '../../desktopConsent';

const log = debug('lobe-oidc:interaction');

export async function GET(request: NextRequest, props: { params: Promise<{ uid: string }> }) {
  if (!authEnv.ENABLE_OIDC) {
    log('OIDC is not enabled');
    return new NextResponse(null, { status: 404 });
  }

  const { uid } = await props.params;
  log('Received GET request for /oidc/interaction/%s, URL: %s', uid, request.url);

  try {
    const oidcService = await OIDCService.initialize();
    const details = await oidcService.getInteractionDetails(uid);

    log(
      'Interaction details found - prompt=%s, client=%s',
      details.prompt.name,
      details.params.client_id,
    );

    if (details.prompt.name !== 'consent' && details.prompt.name !== 'login') {
      return NextResponse.json<OidcInteractionErrorResponse>(
        { error: 'unsupported_interaction', promptName: details.prompt.name },
        { status: 409 },
      );
    }

    const clientId = (details.params.client_id as string) || 'unknown';
    const scopes = (details.params.scope as string)?.split(' ') || [];

    let accountConflict: OidcInteractionDetailsResponse['accountConflict'];
    const isDesktop = isDesktopInteraction(details);
    if (isDesktop && details.uid !== uid) {
      return NextResponse.json<OidcInteractionErrorResponse>(
        { error: 'session_invalid' },
        { status: 400 },
      );
    }
    if (isDesktop && details.prompt.name === 'consent' && details.session?.accountId) {
      const { userId, betterAuth } = await getUserAuth();
      const state = desktopConsentState(details, userId);
      if (state === 'changed') {
        return NextResponse.json<OidcInteractionErrorResponse>(
          { error: 'account_changed' },
          { status: 409 },
        );
      }
      if (state === 'confirm' && userId) {
        const user = betterAuth?.user;
        accountConflict = {
          accountLabel: user?.username || user?.email || user?.name || userId,
          userId,
        };
      }
    }

    const clientDetail = await oidcService.getClientMetadata(clientId);

    const response = NextResponse.json<OidcInteractionDetailsResponse>({
      accountConflict,
      clientId,
      clientMetadata: {
        clientName: clientDetail?.client_name,
        isFirstParty: defaultClients.map((c) => c.client_id).includes(clientId),
        logo: clientDetail?.logo_uri,
      },
      prompt: details.prompt.name,
      redirectUri: details.params.redirect_uri as string,
      scopes,
      uid,
    });
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : undefined;

    if (errorMessage?.includes('interaction session not found')) {
      return NextResponse.json<OidcInteractionErrorResponse>(
        { error: 'session_invalid' },
        { status: 400 },
      );
    }

    log('Error handling OIDC interaction: %O', error);
    return NextResponse.json<OidcInteractionErrorResponse>(
      { error: 'server_error' },
      { status: 500 },
    );
  }
}
