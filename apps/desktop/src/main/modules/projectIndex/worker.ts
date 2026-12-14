import { parentPort } from 'node:worker_threads';

import { ProjectIndex } from './search';

const index = new ProjectIndex();
parentPort!.on('message', async ({ scope, query }) => {
  try {
    parentPort!.postMessage({ data: await index.read(scope, query) });
  } catch (error) {
    parentPort!.postMessage({ error: String(error) });
  }
});
