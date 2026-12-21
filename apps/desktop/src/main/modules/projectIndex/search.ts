import path from 'node:path';

import type { ProjectFileIndexParams, ProjectFileIndexResult } from '@lobechat/electron-client-ipc';

import { type IndexedFile, type ListingResult, scanProject, supplement } from './scan';

const MAX_SCOPES = 2;
const MAX_AGE = 30_000;
const LIMIT = 20;

interface Snapshot {
  data: ListingResult;
  refresh?: Promise<void>;
  timestamp: number;
}

// Accept abbreviations and a single typo without running an edit-distance
// search over every absolute path on every keystroke.
function similar(name: string, query: string) {
  let cursor = 0;
  for (const ch of query) {
    cursor = name.indexOf(ch, cursor) + 1;
    if (!cursor) break;
  }
  if (cursor) return true;
  if (query.length < 4 || Math.abs(name.length - query.length) > 1) return false;
  let i = 0;
  while (i < name.length && name[i] === query[i]) i++;
  return (
    name.slice(i + Number(name.length >= query.length)) ===
    query.slice(i + Number(query.length >= name.length))
  );
}

function match(files: IndexedFile[], query: string) {
  const groups: IndexedFile[][] = [[], [], [], [], []];
  const pathQuery = query.includes('/');
  for (const file of files) {
    const name = file.name.toLowerCase();
    const relative = file.relativePath.toLowerCase();
    const rank =
      name === query || relative === query
        ? 0
        : name.startsWith(query)
          ? 1
          : name.includes(query)
            ? 2
            : relative.includes(query)
              ? 3
              : similar(pathQuery ? relative : name, query)
                ? 4
                : -1;
    if (rank >= 0 && groups[rank].length < LIMIT) groups[rank].push(file);
  }
  return groups.flat().slice(0, LIMIT);
}

export class ProjectIndex {
  private readonly snapshots = new Map<string, Snapshot>();

  constructor(private readonly scan = scanProject) {}

  private refresh(scope: string, snapshot: Snapshot) {
    snapshot.refresh ??= this.scan(scope)
      .then((data) => {
        snapshot.data = data;
        snapshot.timestamp = Date.now();
      })
      .finally(() => {
        snapshot.refresh = undefined;
      });
    return snapshot.refresh;
  }

  async read(
    scope: string,
    query?: string,
    mode?: ProjectFileIndexParams['mode'],
  ): Promise<ProjectFileIndexResult> {
    let snapshot = this.snapshots.get(scope);
    if (!snapshot) {
      const data = await this.scan(scope);
      if (this.snapshots.size >= MAX_SCOPES) {
        this.snapshots.delete(this.snapshots.keys().next().value!);
      }
      snapshot = { data, timestamp: Date.now() };
    } else if (mode === 'refresh') {
      await this.refresh(scope, snapshot);
    } else if (Date.now() - snapshot.timestamp >= MAX_AGE) {
      const refresh = this.refresh(scope, snapshot);
      // A tree is a one-shot read. Searches can immediately use stale data
      // while a later keystroke picks up the refreshed snapshot.
      if (query || mode === 'prewarm') void refresh.catch(() => {});
      else await refresh;
    }
    this.snapshots.delete(scope);
    this.snapshots.set(scope, snapshot);

    const { entries, capped, ...meta } = snapshot.data;
    let selected = mode === 'prewarm' ? [] : entries;
    if (query) {
      const relative = path.isAbsolute(query) ? path.relative(meta.root, query) : query;
      const term = relative.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
      if (!term || term === '..' || term.startsWith('../') || path.isAbsolute(relative)) {
        return { ...meta, entries: [] };
      }
      selected = match(entries, term);
      if (
        capped &&
        (selected.length < LIMIT || !selected.at(-1)!.name.toLowerCase().startsWith(term)) &&
        !selected.some(
          (e) => e.relativePath.toLowerCase() === term || e.name.toLowerCase() === term,
        )
      ) {
        const extra = await supplement(meta.root, term);
        const unique = new Map([...selected, ...extra].map((e) => [e.relativePath, e]));
        selected = match([...unique.values()], term);
      }
    }
    return {
      ...meta,
      entries: selected.map((file) => ({
        ...file,
        path: path.join(meta.root, file.relativePath.replace(/\/$/, '')),
      })),
    };
  }
}
