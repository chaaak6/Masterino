import { toast } from '@lobehub/ui/base-ui';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { EditorModal } from '@/features/EditorModal';

import { useConversationStore } from '../../../store';

export interface EditStateProps {
  content: string;
  editorData?: unknown;
  id: string;
}

const EditState = memo<EditStateProps>(({ id, content, editorData }) => {
  const { t } = useTranslation('error');
  const [toggleMessageEditing, updateMessageContent] = useConversationStore((s) => [
    s.toggleMessageEditing,
    s.modifyMessageContent,
  ]);

  const { t } = useTranslation('common');

  return (
    <EditorModal
      editorData={editorData}
      open={!!id}
      value={content ? String(content) : ''}
      onCancel={() => {
        toggleMessageEditing(id, false);
      }}
      onConfirm={async (value, newEditorData) => {
        if (!id) return;
        const saved = await updateMessageContent(
          id,
          value,
          newEditorData as Record<string, any> | undefined,
        ).catch(() => false);
        if (!saved) {
          toast.error(t('feedback.errors.submitFailed'));
          return;
        }
        toggleMessageEditing(id, false);
      }}
    />
  );
});

export default EditState;
