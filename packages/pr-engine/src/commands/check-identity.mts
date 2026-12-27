import {
  isReadOnly,
  reportMinimizedCommentsSeparately,
  reportResolvedThreadsSeparately,
} from "../execution-context.mts";
import type { BatchPrData } from "../types.mts";

type Threads = BatchPrData["reviewThreads"];
type Comments = BatchPrData["comments"];
type ResolvedThread = { id: string; isOutdated: boolean; commentIds: string[] };

function partitionStatusThreads(threads: Threads) {
  const resolvedThreads: ResolvedThread[] = [];
  if (!reportResolvedThreadsSeparately()) return { threadsForTriage: threads, resolvedThreads };
  const threadsForTriage = threads.filter((thread) => {
    if (thread.isResolved !== true || typeof thread.isOutdated !== "boolean") return true;
    resolvedThreads.push({
      id: thread.id,
      isOutdated: thread.isOutdated,
      commentIds: thread.comments?.map((comment) => comment.id) ?? [],
    });
    return false;
  });
  return { threadsForTriage, resolvedThreads };
}

function partitionStatusComments(comments: Comments) {
  const minimizedCommentIds: string[] = [];
  if (!reportMinimizedCommentsSeparately()) {
    return { commentsForTriage: comments, minimizedCommentIds };
  }
  const commentsForTriage = comments.filter((comment) => {
    if (comment.isMinimized !== true) return true;
    minimizedCommentIds.push(comment.id);
    return false;
  });
  return { commentsForTriage, minimizedCommentIds };
}

export function partitionStatusFeedback(data: Pick<BatchPrData, "reviewThreads" | "comments">) {
  return {
    ...partitionStatusThreads(data.reviewThreads),
    ...partitionStatusComments(data.comments),
  };
}

export function reportIdentity(
  data: BatchPrData,
  resolvedThreads: ResolvedThread[],
  minimizedCommentIds: string[] = [],
) {
  return {
    nodeId: data.nodeId,
    headSha: data.headRefOid,
    baseBranch: data.baseRefName,
    ...(data.baseRefOid && { baseRefOid: data.baseRefOid }),
    ...(data.viewerAuthorization && { viewerAuthorization: data.viewerAuthorization }),
    ...(isReadOnly() && {
      observation: {
        ...(resolvedThreads.length > 0 && { resolvedThreads }),
        ...(minimizedCommentIds.length > 0 && { minimizedCommentIds }),
        headRepoWithOwner: data.headRepoWithOwner,
        ...(data.baseRefOid && { baseRefOid: data.baseRefOid }),
        ...(data.baseTipOid && { baseTipOid: data.baseTipOid }),
        approvalIds: data.latestReviews.flatMap((review) =>
          review.state === "APPROVED" && review.id ? [review.id] : [],
        ),
        ...(data.latestReviewsIncomplete && { latestReviewsIncomplete: true as const }),
      },
    }),
  };
}
