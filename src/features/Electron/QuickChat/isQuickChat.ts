import { isDesktop } from '@/const/version';
import { isMacOS } from '@/utils/platform';

// Quick chat has no topic segment, including after its first message.
export const isQuickChat = () =>
  isDesktop && isMacOS() && /^\/popup\/agent\/[^/]+\/?$/.test(window.location.pathname);
