import type { ProjectFileIndexResult } from '@lobechat/electron-client-ipc';
import Fuse from 'fuse.js';

import { scanProject } from './scan';

const MAX_SCOPES = 2;
const MAX_AGE = 30_000;

interface Snapshot {
  data: ProjectFileIndexResult;
  fuse?: Fuse<ProjectFileIndexResult['entries'][number]>;
  timestamp: number;
}

// Called serially by the worker. Never retain more than two project snapshots.
export class ProjectIndex {
  private readonly snapshots = new Map<string, Snapshot>();

  constructor(private readonly scan = scanProject) {}

  async read(scope: string, query?: string): Promise<ProjectFileIndexResult> {
    let snapshot = this.snapshots.get(scope);
    this.snapshots.delete(scope);
    // Opening or explicitly refreshing the file tree always reads current files.
    if (!snapshot || !query || Date.now() - snapshot.timestamp >= MAX_AGE) {
      if (this.snapshots.size >= MAX_SCOPES) {
        this.snapshots.delete(this.snapshots.keys().next().value!);
      }
      snapshot = { data: await this.scan(scope), timestamp: Date.now() };
    }
    this.snapshots.set(scope, snapshot);
    const { data } = snapshot;
    if (!query) return data;

    snapshot.fuse ??= new Fuse(data.entries, {
      ignoreLocation: true,
      keys: ['relativePath', 'name', 'path'],
      threshold: 0.35,
    });
    const entries = snapshot.fuse.search(query, { limit: 20 }).map(({ item }) => item);
    return { ...data, entries };
  }
}
