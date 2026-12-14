import type { OIDCService } from '@/server/services/oidc';

type Interaction = Awaited<ReturnType<OIDCService['getInteractionDetails']>>;

export const isDesktopInteraction = (details: Interaction) =>
  details.params.client_id === 'lobehub-desktop';

// Both the page and the form handler must decide against the current web identity.
// A login result means this request already selected an account. Never switch twice.
export const desktopConsentState = (details: Interaction, userId?: string) => {
  if (!isDesktopInteraction(details) || details.prompt.name !== 'consent') return 'normal';
  const accountId = details.session?.accountId;
  if (!userId || !accountId || accountId === userId) return 'normal';
  return details.lastSubmission?.login || details.result?.login ? 'changed' : 'confirm';
};
