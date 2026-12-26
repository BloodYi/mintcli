import { useCallback } from 'react';

import { clearReviewComments, removeReviewComment, updateReviewComment } from '@/shared/reviewComments';

/** Changes the review comments that go along with the next message. Used by useChatComposerState. */
export function useReviewCommentActions(projectId: string | undefined) {
  const handleRemoveReviewComment = useCallback(
    (id: string) => {
      if (projectId) removeReviewComment(projectId, id);
    },
    [projectId],
  );

  const handleUpdateReviewComment = useCallback(
    (id: string, text: string) => {
      if (projectId) updateReviewComment(projectId, id, text);
    },
    [projectId],
  );

  const handleClearReviewComments = useCallback(() => {
    if (projectId) clearReviewComments(projectId);
  }, [projectId]);

  return { handleRemoveReviewComment, handleUpdateReviewComment, handleClearReviewComments };
}
