import { isReadOnly, reportResolvedThreadsSeparately } from "../execution-context.mts";
import type { BatchPrData } from "../types.mts";

type Threads = BatchPrData["reviewThreads"];
type ResolvedThread = { id: string; isOutdated: boolean; commentIds: string[] };

export function partitionStatusThreads(threads: Threads) {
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

export function reportIdentity(data: BatchPrData, resolvedThreads: ResolvedThread[]) {
  return {
    nodeId: data.nodeId,
    headSha: data.headRefOid,
    baseBranch: data.baseRefName,
    ...(data.baseRefOid && { baseRefOid: data.baseRefOid }),
    ...(data.viewerAuthorization && { viewerAuthorization: data.viewerAuthorization }),
    ...(isReadOnly() && {
      observation: {
        ...(resolvedThreads.length > 0 && { resolvedThreads }),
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
