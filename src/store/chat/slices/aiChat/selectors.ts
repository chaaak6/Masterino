import { messageMapKey } from '@/store/chat/utils/messageMapKey';

import { type ChatStoreState } from '../../initialState';
import { operationSelectors } from '../operation/selectors';

const isMessageInReasoning = (id: string) => (s: ChatStoreState) =>
  operationSelectors.isMessageInReasoning(id)(s);

const isMessageInSearchWorkflow = (id: string) => (s: ChatStoreState) =>
  s.searchWorkflowLoadingIds.includes(id);

const isIntentUnderstanding = (id: string) => (s: ChatStoreState) =>
  isMessageInSearchWorkflow(id)(s);

const isCurrentSendMessageLoading = (s: ChatStoreState) => {
  const contextKey = messageMapKey({ agentId: s.activeAgentId, topicId: s.activeTopicId });
  const operationIds = s.operationsByContext[contextKey] || [];

  // Check if there's any running sendMessage operation
  return operationIds.some((opId) => {
    const op = s.operations[opId];
    return op && op.type === 'sendMessage' && op.status === 'running';
  });
};

const sendMessageErrorForContext = (contextKey: string) => (s: ChatStoreState) => {
  const ids = s.operationsByContext[contextKey];
  // A retry supersedes the previous send, even when the retry has no error.
  const latest = ids?.findLast((id) => s.operations[id]?.type === 'sendMessage');
  return latest ? s.operations[latest].metadata.inputSendErrorMsg : undefined;
};

const isCurrentSendMessageError = (s: ChatStoreState) =>
  sendMessageErrorForContext(messageMapKey({ agentId: s.activeAgentId, topicId: s.activeTopicId }))(
    s,
  );

const isSendMessageLoadingForTopic = (topicKey: string) => (s: ChatStoreState) => {
  const operationIds = s.operationsByContext[topicKey] || [];

  // Check if there's any running sendMessage operation for this topic
  return operationIds.some((opId) => {
    const op = s.operations[opId];
    return op && op.type === 'sendMessage' && op.status === 'running';
  });
};

export const aiChatSelectors = {
  sendMessageErrorForContext,
  isCurrentSendMessageError,
  isCurrentSendMessageLoading,
  isIntentUnderstanding,
  isMessageInReasoning,
  isMessageInSearchWorkflow,
  isSendMessageLoadingForTopic,
};
