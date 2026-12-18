export interface OidcClientMetadata {
  clientName?: string;
  isFirstParty: boolean;
  logo?: string;
}

export interface OidcInteractionDetailsResponse {
  accountConflict?: { accountLabel: string; userId: string };
  clientId: string;
  clientMetadata: OidcClientMetadata;
  prompt: 'consent' | 'login';
  redirectUri?: string;
  scopes: string[];
  uid: string;
}

export interface OidcInteractionErrorResponse {
  error: 'account_changed' | 'server_error' | 'session_invalid' | 'unsupported_interaction';
  promptName?: string;
}
