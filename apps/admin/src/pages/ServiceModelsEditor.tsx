import { MotionProvider, ThemeProvider } from '@lobehub/ui';
import { ToastHost } from '@lobehub/ui/base-ui';
import { motion } from 'motion/react';

import ServiceModelsPanel from './ServiceModelsPanel';

export default function ServiceModelsEditor({ userId }: { userId?: string }) {
  return (
    <ThemeProvider
      appearance="light"
      customTheme={{ primaryColor: 'blue' }}
      enableGlobalStyle={false}
    >
      <MotionProvider motion={motion}>
        {/* The models route already hosts notifications in its always-mounted catalog tab. */}
        {userId && <ToastHost duration={2500} limit={3} position="top" />}
        <ServiceModelsPanel userId={userId} />
      </MotionProvider>
    </ThemeProvider>
  );
}
