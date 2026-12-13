import type { ManagedServiceModelKey } from '@lobechat/types';

import { DEFAULT_SYSTEM_AGENT_CONFIG } from '@/const/settings';
import { type UserStore } from '@/store/user';
import { merge } from '@/utils/merge';

import { currentSettings } from './settings';

const currentSystemAgent = (s: UserStore) =>
  merge(DEFAULT_SYSTEM_AGENT_CONFIG, currentSettings(s).systemAgent);

export const managedServiceModelProjection = (s: UserStore) =>
  s.managedServiceModels?.userId === s.user?.id && s.managedServiceModels?.active
    ? s.managedServiceModels
    : undefined;

const serviceModel =
  <Key extends ManagedServiceModelKey>(key: Key) =>
  (s: UserStore) =>
    managedServiceModelProjection(s)?.assignments[key] ?? currentSystemAgent(s)[key];

const translation = (s: UserStore) => currentSystemAgent(s).translation;
const topic = (s: UserStore) => currentSystemAgent(s).topic;
const thread = (s: UserStore) => currentSystemAgent(s).thread;
const agentMeta = (s: UserStore) => currentSystemAgent(s).agentMeta;
const promptRewrite = serviceModel('promptRewrite');
const historyCompress = serviceModel('historyCompress');
const generationTopic = (s: UserStore) => currentSystemAgent(s).generationTopic;
const inputCompletion = serviceModel('inputCompletion');
const followUpAction = serviceModel('followUpAction');

export const systemAgentSelectors = {
  agentMeta,
  followUpAction,
  generationTopic,
  historyCompress,
  inputCompletion,
  promptRewrite,
  thread,
  topic,
  translation,
};
