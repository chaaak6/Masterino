import { DEFAULT_SETTINGS } from '@lobechat/config';
import { type ManagedServiceModelProjection, type UserSettings } from '@lobechat/types';
import { type PartialDeep } from 'type-fest';

export interface UserSettingsState {
  defaultSettings: UserSettings;
  managedServiceModels?: ManagedServiceModelProjection & { userId: string };
  settings: PartialDeep<UserSettings>;
  updateSettingsSignal?: AbortController;
}

export const initialSettingsState: UserSettingsState = {
  defaultSettings: DEFAULT_SETTINGS,
  settings: {},
};
