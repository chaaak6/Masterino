import type { ISlashMenuOption } from '@lobehub/editor';

export interface UseLocalFileMentionResult {
  enableLocalFileMention: boolean;
  searchLocalFiles: (
    matchingString: string,
  ) => Promise<{ items: ISlashMenuOption[]; truncated?: boolean }>;
}

const searchLocalFiles = async (): Promise<{ items: ISlashMenuOption[]; truncated?: boolean }> => ({
  items: [],
});

export const useLocalFileMention = (): UseLocalFileMentionResult => ({
  enableLocalFileMention: false,
  searchLocalFiles,
});
