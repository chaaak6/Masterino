import { Tabs, Typography } from 'antd';

import ModelCatalogPage from './ModelCatalogPage';
import ServiceModelsEditor from './ServiceModelsEditor';

export default function ModelManagementPage() {
  return (
    <>
      <Typography.Title level={3}>模型管理和同步</Typography.Title>
      <Tabs
        items={[
          { children: <ModelCatalogPage />, key: 'catalog', label: '模型目录' },
          {
            children: <ServiceModelsEditor />,
            key: 'service',
            label: '客户端功能模型',
          },
        ]}
      />
    </>
  );
}
