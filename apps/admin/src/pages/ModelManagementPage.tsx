import { MotionProvider, ThemeProvider } from '@lobehub/ui';
import { ToastHost } from '@lobehub/ui/base-ui';
import { Tabs, Typography } from 'antd';
import { motion } from 'motion/react';

import ModelCatalogPage from './ModelCatalogPage';
import ServiceModelsPanel from './ServiceModelsPanel';

export default function ModelManagementPage() {
  return (
    <>
      <Typography.Title level={3}>模型管理和同步</Typography.Title>
      <Tabs
        items={[
          { children: <ModelCatalogPage />, key: 'catalog', label: '模型目录' },
          {
            children: (
              <ThemeProvider
                appearance="light"
                customTheme={{ primaryColor: 'blue' }}
                enableGlobalStyle={false}
              >
                <MotionProvider motion={motion}>
                  <ToastHost duration={2500} limit={3} position="top" />
                  <ServiceModelsPanel />
                </MotionProvider>
              </ThemeProvider>
            ),
            key: 'service',
            label: '客户端功能模型',
          },
        ]}
      />
    </>
  );
}
