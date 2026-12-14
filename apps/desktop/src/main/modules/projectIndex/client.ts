import path from 'node:path';
import { Worker } from 'node:worker_threads';

import type { ProjectFileIndexParams, ProjectFileIndexResult } from '@lobechat/electron-client-ipc';

let worker: Worker | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let tail = Promise.resolve();
const pending = new Map<string, Promise<ProjectFileIndexResult>>();

const stop = (current: Worker) => {
  if (worker === current) worker = undefined;
  void current.terminate();
};

function createWorker() {
  const current = new Worker(path.join(__dirname, 'project-index-worker.js'));
  // An idle worker may also exit between requests.
  const forget = () => {
    if (worker === current) {
      clearTimeout(idle);
      worker = undefined;
    }
  };
  current.once('error', forget);
  current.once('exit', forget);
  return current;
}

async function request(scope: string, query?: string, mode?: ProjectFileIndexParams['mode']) {
  clearTimeout(idle);
  let cleanup: (() => void) | undefined;
  const current = (worker ??= createWorker());
  try {
    return await new Promise<ProjectFileIndexResult>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Project index timed out')), 30_000);
      const onError = (error: Error) => reject(error);
      const onExit = () => reject(new Error('Project index worker exited'));
      const onMessage = ({ data, error }: { data: ProjectFileIndexResult; error?: string }) =>
        error ? reject(new Error(error)) : resolve(data);
      current.once('error', onError);
      current.once('exit', onExit);
      current.once('message', onMessage);
      cleanup = () => {
        clearTimeout(deadline);
        current.off('error', onError);
        current.off('exit', onExit);
        current.off('message', onMessage);
      };
      current.postMessage({ query, scope, mode });
    });
  } catch (error) {
    stop(current);
    throw error;
  } finally {
    cleanup?.();
    if (worker === current) idle = setTimeout(() => stop(current), 60_000).unref();
  }
}

// One worker per desktop process, even if several editors and windows open at once.
export function getDesktopProjectIndex(
  scope: string,
  query?: string,
  mode?: ProjectFileIndexParams['mode'],
) {
  const key = JSON.stringify([scope, query, mode]);
  const existing = pending.get(key);
  if (existing) return existing;
  const job = tail.then(() => request(scope, query, mode)).finally(() => pending.delete(key));
  pending.set(key, job);
  tail = job.then(
    () => {},
    () => {},
  );
  return job;
}
