import type { SelectedLineRange } from '@pierre/diffs/react';
import { describe, expect, it, vi } from 'vitest';
import {
  prReviewTourAnnotationId,
  type PrReviewTour,
} from '../../../../shared/pr-review-tour';
import {
  createReviewNavigationModel,
  reviewCursorTargets,
} from '../../../../shared/review-navigation';
import {
  evaluateReviewRefreshSafety,
  reconcileReviewOrientation,
} from '../../../../shared/review-refresh';
import {
  ApiError,
  type GitHubPrReviewDraft,
  type GitHubPullRequestReviewThread,
} from '../../api';
import type { DiffFilePatch } from '../diff-viewer/types';
import {
  buildPatchAnchorIndex,
  commentAnchorExists,
  commentInputFromSelection,
  draftCommentIdsForSubmission,
  draftSnapshotIsAtOrBeyondFrontier,
  draftSnapshotMatches,
  failingCommentIdsFromError,
  hasUnsettledDraftEditor,
  normalizeReviewBody,
  reviewDraftNeedsSubmitSave,
  reviewCommentPreview,
  settleAndSubmitPrReview,
  staleDraftCommentIds,
  waitForPendingDraftMutations,
} from './review-helpers';
import {
  annotationsFromDraft,
  annotationsFromThreads,
  backgroundReviewPatchPaths,
  draftCommentIdsWithUnknownPatch,
  mutationErrorMessage,
  prReviewMapByPath,
  reviewPatchQuerySettled,
} from './review-view-model';
import {
  reportOnlyFindingBody,
  isReportOnlyFindingDrafted,
} from './PrReviewFindingsSidebar';
import {
  canCommitGitHubRevisionRefresh,
  clearCompletedEditor,
  githubPrReviewRefreshSafety,
  isCurrentReviewOperation,
  prReviewDraftHeadIsStale,
  reanchorDraftToRevision,
  refreshOrientationTargetSettled,
  observePrReviewTourGeneration,
  reviewSurfaceTargetMatchesCurrentTour,
  sameReviewDraftRevision,
  selectionAnchorMatchesPatch,
  shouldAutomaticallyApplyGitHubRevision,
} from './review-ui-helpers';
import capturedReviewPatch from './fixtures/captured-review.patch?raw';

describe('GitHubPrReview helpers', () => {
  it('detects a replacement within the current tour conversation', () => {
    const tour = {
      conversationId: 'review-1@head',
      id: 'tour-2',
      generation: 2,
    } as PrReviewTour;

    expect(
      observePrReviewTourGeneration(
        { conversationId: tour.conversationId, identity: 'tour-1:1' },
        tour,
      ),
    ).toEqual({
      changed: true,
      next: {
        conversationId: tour.conversationId,
        identity: 'tour-2:2',
      },
      replacesCurrentConversation: true,
    });
    expect(
      observePrReviewTourGeneration(
        { conversationId: tour.conversationId, identity: 'tour-2:2' },
        tour,
      ),
    ).toMatchObject({
      changed: false,
      replacesCurrentConversation: false,
    });
    expect(
      observePrReviewTourGeneration(
        { conversationId: 'review-2@head', identity: 'tour-1:1' },
        tour,
      ),
    ).toMatchObject({
      changed: true,
      replacesCurrentConversation: false,
    });
  });

  it('resolves a closed current-tour target from its exact persisted anchor', () => {
    const tour = {
      id: 'tour-1',
      steps: [
        {
          id: 'step-1',
          file: 'README.md',
          anchor: {
            side: 'additions',
            startLine: 3,
            endLine: 4,
          },
        },
      ],
    } as PrReviewTour;
    const target = {
      path: 'README.md',
      focus: true,
      annotationId: prReviewTourAnnotationId('step-1'),
      anchor: { side: 'additions', startLine: 3, endLine: 4 },
      correlationId: 'surface-1:1',
    } as const;

    expect(
      reviewSurfaceTargetMatchesCurrentTour(target, tour, 'surface-1:1'),
    ).toBe(true);
    expect(
      reviewSurfaceTargetMatchesCurrentTour(
        { ...target, anchor: { ...target.anchor, endLine: 5 } },
        tour,
        'surface-1:1',
      ),
    ).toBe(false);
    expect(
      reviewSurfaceTargetMatchesCurrentTour(
        { ...target, annotationId: prReviewTourAnnotationId('step-2') },
        tour,
        'surface-1:1',
      ),
    ).toBe(false);
    expect(
      reviewSurfaceTargetMatchesCurrentTour(
        { ...target, correlationId: undefined },
        tour,
        'surface-1:1',
      ),
    ).toBe(false);
    expect(
      reviewSurfaceTargetMatchesCurrentTour(target, tour, 'surface-1:2'),
    ).toBe(false);
  });

  it('binds submission to the exact post-barrier draft revision', () => {
    expect(
      draftSnapshotMatches(
        { id: 'draft-1', revision: 3 },
        { id: 'draft-1', revision: 3 },
      ),
    ).toBe(true);
    expect(
      draftSnapshotMatches(
        { id: 'draft-1', revision: 3 },
        { id: 'draft-1', revision: 4 },
      ),
    ).toBe(false);
  });

  it('settles the review body and verdict before submitting that exact revision', async () => {
    const barrierDraft = draftWithComments([
      draftComment('comment-1', 'src/app.ts'),
    ]);
    const settledDraft = {
      ...barrierDraft,
      body: 'Reviewed by a human.',
      verdict: 'approve' as const,
      revision: 2,
    };
    const saveDraft = vi.fn(async () => settledDraft);
    const submitReview = vi.fn(async () => undefined);

    await expect(
      settleAndSubmitPrReview({
        barrierDraft,
        body: 'Reviewed by a human.',
        commentIds: (draft) => draft.comments.map((comment) => comment.id),
        headSha: 'head123',
        number: 123,
        refetchDraft: vi.fn(async () => barrierDraft),
        repo: 'pandemicsyn/neondeck',
        saveDraft,
        submitReview,
        verdict: 'approve',
      }),
    ).resolves.toEqual(settledDraft);
    expect(saveDraft).toHaveBeenCalledWith({
      body: 'Reviewed by a human.',
      draftId: 'draft-1',
      expectedRevision: 1,
      headSha: 'head123',
      number: 123,
      repo: 'pandemicsyn/neondeck',
      verdict: 'approve',
    });
    expect(submitReview).toHaveBeenCalledWith({
      body: 'Reviewed by a human.',
      commentIds: ['comment-1'],
      draftId: 'draft-1',
      expectedDraftRevision: 2,
      headSha: 'head123',
      number: 123,
      repo: 'pandemicsyn/neondeck',
      verdict: 'approve',
    });
  });

  it('refuses submission when the live draft changes across the barrier', async () => {
    const barrierDraft = draftWithComments([]);
    const saveDraft = vi.fn();
    const submitReview = vi.fn();

    await expect(
      settleAndSubmitPrReview({
        barrierDraft,
        body: null,
        commentIds: () => [],
        headSha: 'head123',
        number: 123,
        refetchDraft: vi.fn(async () => ({
          ...barrierDraft,
          revision: 2,
        })),
        repo: 'pandemicsyn/neondeck',
        saveDraft,
        submitReview,
        verdict: 'approve',
      }),
    ).rejects.toThrow('draft changed');
    expect(saveDraft).not.toHaveBeenCalled();
    expect(submitReview).not.toHaveBeenCalled();
  });

  it('rejects delayed replacement-draft snapshots behind the target frontier', () => {
    expect(
      draftSnapshotIsAtOrBeyondFrontier(
        '2026-08-18T03:16:00.000Z',
        '2026-08-18T03:15:00.000Z',
      ),
    ).toBe(false);
    expect(
      draftSnapshotIsAtOrBeyondFrontier(
        '2026-08-18T03:16:00.000Z',
        '2026-08-18T03:17:00.000Z',
      ),
    ).toBe(true);
  });

  it('shows structured GitHub diagnostics for failed review operations', () => {
    const error = new ApiError(
      'Could not fetch GitHub PR event state.',
      400,
      '/api/reviews',
      {
        errors: [
          'GitHub request failed with 403: Resource not accessible by integration',
        ],
      },
    );

    expect(mutationErrorMessage(error, null)).toBe(
      'Could not fetch GitHub PR event state. GitHub request failed with 403: Resource not accessible by integration',
    );
  });

  it('detects an initially stale draft even when no newer diff revision is pending', () => {
    expect(prReviewDraftHeadIsStale('draft-head', 'mounted-head')).toBe(true);
    expect(prReviewDraftHeadIsStale('mounted-head', 'mounted-head')).toBe(
      false,
    );
    expect(prReviewDraftHeadIsStale('draft-head', null)).toBe(false);
  });

  it('revalidates the same draft and head before moving it to a new revision', () => {
    const expected = { id: 'draft-1', revision: 3, headSha: 'head-a' };

    expect(
      sameReviewDraftRevision(expected, { ...expected, status: 'draft' }),
    ).toBe(true);
    expect(
      sameReviewDraftRevision(expected, {
        id: 'draft-2',
        revision: 3,
        headSha: 'head-a',
        status: 'draft',
      }),
    ).toBe(false);
    expect(
      sameReviewDraftRevision(expected, {
        id: 'draft-1',
        revision: 3,
        headSha: 'head-b',
        status: 'draft',
      }),
    ).toBe(false);
    expect(
      sameReviewDraftRevision(expected, {
        ...expected,
        status: 'discarded',
      }),
    ).toBe(false);
    expect(sameReviewDraftRevision(expected, null)).toBe(false);
  });

  it('updates the draft to the validated candidate revision without consulting a stale queue snapshot', async () => {
    const candidateHeadSha = 'candidate-head';
    const saveDraft = vi.fn<
      Parameters<typeof reanchorDraftToRevision>[0]['saveDraft']
    >(async () => undefined);
    const invalidateReviewSources = vi.fn<
      Parameters<typeof reanchorDraftToRevision>[0]['invalidateReviewSources']
    >(async () => undefined);

    await reanchorDraftToRevision({
      repo: 'pandemicsyn/neondeck',
      number: 66,
      draftId: 'draft-1',
      expectedRevision: 3,
      expectedHeadSha: 'original-head',
      headSha: candidateHeadSha,
      saveDraft,
      invalidateReviewSources,
    });

    expect(saveDraft).toHaveBeenCalledWith({
      repo: 'pandemicsyn/neondeck',
      number: 66,
      expectedDraftId: 'draft-1',
      expectedRevision: 3,
      expectedHeadSha: 'original-head',
      headSha: candidateHeadSha,
      reanchorHeadSha: true,
    });
    expect(invalidateReviewSources).toHaveBeenCalledOnce();
  });

  it.each([
    ['composer', { composerDirty: true }],
    ['comment editor', { commentEditorDirty: true }],
    ['reply editor', { replyEditorDirty: true }],
    ['review body', { reviewBodyDirty: true }],
  ])('pauses a new-head refresh for dirty %s input', (_label, dirty) => {
    expect(
      githubPrReviewRefreshSafety({
        composerDirty: false,
        commentEditorDirty: false,
        replyEditorDirty: false,
        reviewBodyDirty: false,
        activeSelection: false,
        staleDraft: false,
        reanchorActive: false,
        mutationPending: false,
        safetyUncertain: false,
        ...dirty,
      }),
    ).toEqual({ safe: false, reasons: ['dirty-editor'] });
  });

  it('keeps stale-draft and selection authority distinct from clean auto-refresh', () => {
    expect(
      githubPrReviewRefreshSafety({
        composerDirty: false,
        commentEditorDirty: false,
        replyEditorDirty: false,
        reviewBodyDirty: false,
        activeSelection: true,
        staleDraft: true,
        reanchorActive: false,
        mutationPending: false,
        safetyUncertain: false,
      }),
    ).toEqual({
      safe: false,
      reasons: ['active-selection', 'stale-draft'],
    });
  });

  it('rechecks the candidate and editor identity after an asynchronous prime', () => {
    const safety = evaluateReviewRefreshSafety({ activeSelection: true });
    expect(
      canCommitGitHubRevisionRefresh({
        candidateRevisionKey: 'git-commit:base:head-b',
        currentCandidateRevisionKey: 'git-commit:base:head-b',
        inputSignature: 'no-editor',
        currentInputSignature: 'no-editor',
        safety,
      }),
    ).toBe(true);
    expect(
      canCommitGitHubRevisionRefresh({
        candidateRevisionKey: 'git-commit:base:head-b',
        currentCandidateRevisionKey: 'git-commit:base:head-b',
        inputSignature: 'no-editor',
        currentInputSignature: 'composer-opened',
        safety,
      }),
    ).toBe(false);
  });

  it('holds the reviewed revision when only the live base has changed', () => {
    const safety = evaluateReviewRefreshSafety({});
    expect(
      shouldAutomaticallyApplyGitHubRevision({
        attemptedRevisionKey: null,
        candidateRevisionKey: 'git-commit:new-base:same-head',
        holdReviewedRevision: true,
        isApplyingRevision: false,
        safety,
      }),
    ).toBe(false);
  });

  it('does not automatically retry the same failed revision refresh', () => {
    const safety = evaluateReviewRefreshSafety({});

    expect(
      shouldAutomaticallyApplyGitHubRevision({
        attemptedRevisionKey: null,
        candidateRevisionKey: 'git-commit:base:head-b',
        isApplyingRevision: false,
        safety,
      }),
    ).toBe(true);
    expect(
      shouldAutomaticallyApplyGitHubRevision({
        attemptedRevisionKey: 'git-commit:base:head-b',
        candidateRevisionKey: 'git-commit:base:head-b',
        isApplyingRevision: false,
        safety,
      }),
    ).toBe(false);
    expect(
      shouldAutomaticallyApplyGitHubRevision({
        attemptedRevisionKey: 'git-commit:base:head-b',
        candidateRevisionKey: 'git-commit:base:head-c',
        isApplyingRevision: false,
        safety,
      }),
    ).toBe(true);
  });

  it('preserves a composer only when the selected patch lines remain identical', () => {
    const previous = '@@ -1,2 +1,2 @@\n context\n+selected\n';
    const stable = '@@ -1,2 +1,2 @@\n context\n+selected\n';
    const shifted = '@@ -1,2 +1,3 @@\n+prefix\n context\n+selected\n';
    const removed = '@@ -1,2 +1 @@\n context\n';
    const selected = selection({ side: 'additions', line: 2 });
    expect(
      selectionAnchorMatchesPatch({
        previousPatch: previous,
        nextPatch: stable,
        selection: selected,
      }),
    ).toBe(true);
    expect(
      selectionAnchorMatchesPatch({
        previousPatch: previous,
        nextPatch: shifted,
        selection: selected,
      }),
    ).toBe(false);
    expect(
      selectionAnchorMatchesPatch({
        previousPatch: previous,
        nextPatch: removed,
        selection: selected,
      }),
    ).toBe(false);
  });

  it.each([
    [
      'changes',
      [
        '@@ -1,3 +1,3 @@',
        '-old start',
        '+new first changed',
        ' context',
        '-old middle',
        '+new end',
      ].join('\n'),
    ],
    [
      'disappears',
      [
        '@@ -1,2 +1,3 @@',
        '-old start',
        '+new first',
        ' context',
        '+new end',
      ].join('\n'),
    ],
  ])(
    'rejects a cross-side composer range when an intermediate patch position %s',
    (_change, nextPatch) => {
      const previousPatch = [
        '@@ -1,3 +1,3 @@',
        '-old start',
        '+new first',
        ' context',
        '-old middle',
        '+new end',
      ].join('\n');
      expect(
        selectionAnchorMatchesPatch({
          previousPatch,
          nextPatch,
          selection: {
            side: 'deletions',
            endSide: 'additions',
            start: 1,
            end: 3,
          } as SelectedLineRange,
        }),
      ).toBe(false);
    },
  );

  it.each(['hunk', 'finding'] as const)(
    'retains a selected %s until its refreshed patch settles',
    (kind) => {
      const model = createReviewNavigationModel({
        files: [{ path: 'src/app.ts' }],
        items: [
          kind === 'hunk'
            ? { kind, id: 'selected', path: 'src/app.ts', newStart: 2 }
            : { kind, id: 'selected', path: 'src/app.ts', line: 2 },
        ],
      });
      const target = reviewCursorTargets(model, kind)[0]!;
      expect(refreshOrientationTargetSettled(target, 'loading')).toBe(false);
      expect(refreshOrientationTargetSettled(target, 'loaded')).toBe(true);
      expect(refreshOrientationTargetSettled(target, 'unavailable')).toBe(true);
      expect(
        reconcileReviewOrientation({
          previousFiles: [{ path: 'src/app.ts', previousPath: null }],
          nextFiles: [{ path: 'src/app.ts', previousPath: null }],
          activePath: 'src/app.ts',
          previousTargets: [target],
          nextTargets: [],
          currentTargetKey: target.key,
        }),
      ).toMatchObject({ status: 'degraded', target: null });
    },
  );

  it('maps Pierre same-side selections to GitHub review comment anchors', () => {
    expect(
      commentInputFromSelection(selection({ side: 'deletions', line: 7 })),
    ).toEqual({
      side: 'LEFT',
      line: 7,
      startLine: null,
      startSide: null,
    });
    expect(
      commentInputFromSelection(selection({ side: 'additions', line: 12 })),
    ).toEqual({
      side: 'RIGHT',
      line: 12,
      startLine: null,
      startSide: null,
    });
  });

  it('normalizes reverse same-side selections before creating range anchors', () => {
    expect(
      commentInputFromSelection({
        side: 'additions',
        start: 20,
        end: 18,
      } as SelectedLineRange),
    ).toEqual({
      side: 'RIGHT',
      line: 20,
      startLine: 18,
      startSide: 'RIGHT',
    });
  });

  it('preserves cross-side range anchors', () => {
    expect(
      commentInputFromSelection({
        side: 'deletions',
        endSide: 'additions',
        start: 4,
        end: 6,
      } as SelectedLineRange),
    ).toEqual({
      side: 'RIGHT',
      line: 6,
      startLine: 4,
      startSide: 'LEFT',
    });
  });

  it('maps the addressing matrix from a captured real patch', () => {
    const reviewIndex = buildPatchAnchorIndex(
      capturedFilePatch('src/review.ts'),
    );
    const renamedIndex = buildPatchAnchorIndex(
      capturedFilePatch('src/new-name.ts'),
    );

    expect(
      commentInputFromSelection(
        selection({ side: 'deletions', line: 3 }),
        reviewIndex,
      ),
    ).toEqual({
      side: 'LEFT',
      line: 3,
      startLine: null,
      startSide: null,
    });
    expect(
      commentInputFromSelection(
        selection({ side: 'additions', line: 5 }),
        reviewIndex,
      ),
    ).toEqual({
      side: 'RIGHT',
      line: 5,
      startLine: null,
      startSide: null,
    });

    expect(
      commentInputFromSelection(
        {
          side: 'additions',
          endSide: 'deletions',
          start: 22,
          end: 20,
        } as SelectedLineRange,
        reviewIndex,
      ),
    ).toEqual({
      side: 'RIGHT',
      line: 22,
      startLine: 20,
      startSide: 'LEFT',
    });
    expect(
      commentInputFromSelection(
        selection({ side: 'additions', line: 1 }),
        renamedIndex,
      ),
    ).toEqual({
      side: 'RIGHT',
      line: 1,
      startLine: null,
      startSide: null,
    });
    expect(
      commentAnchorExists(reviewIndex, {
        side: 'RIGHT',
        line: 22,
        startLine: 20,
        startSide: 'LEFT',
      }),
    ).toBe(true);
    expect(
      staleDraftCommentIds(
        draftWithComments([
          {
            id: 'renamed',
            path: 'src/new-name.ts',
            side: 'RIGHT',
            line: 1,
            startLine: null,
            startSide: null,
          },
        ]),
        new Map([['src/new-name.ts', renamedIndex]]),
      ),
    ).toEqual(new Set());
  });

  it('marks stale ranges when endpoints no longer share an ordered hunk', () => {
    const draft = draftWithComments([
      {
        id: 'same-hunk',
        path: 'src/app.ts',
        side: 'RIGHT',
        line: 3,
        startLine: 2,
        startSide: 'RIGHT',
      },
      {
        id: 'cross-hunk',
        path: 'src/app.ts',
        side: 'RIGHT',
        line: 12,
        startLine: 2,
        startSide: 'RIGHT',
      },
      {
        id: 'reversed',
        path: 'src/app.ts',
        side: 'RIGHT',
        line: 2,
        startLine: 3,
        startSide: 'RIGHT',
      },
    ]);
    const patchIndexes = new Map([
      [
        'src/app.ts',
        buildPatchAnchorIndex(
          [
            'diff --git a/src/app.ts b/src/app.ts',
            '--- a/src/app.ts',
            '+++ b/src/app.ts',
            '@@ -1,3 +1,3 @@',
            ' line 1',
            '+line 2',
            '+line 3',
            '@@ -10,3 +10,3 @@',
            ' line 10',
            '+line 11',
            '+line 12',
          ].join('\n'),
        ),
      ],
    ]);

    expect(staleDraftCommentIds(draft, patchIndexes)).toEqual(
      new Set(['cross-hunk', 'reversed']),
    );
  });

  it('does not index a phantom context line from a trailing patch newline', () => {
    const index = buildPatchAnchorIndex(
      [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,1 +1,1 @@',
        ' line 1',
        '',
      ].join('\n'),
    );

    expect(index.has('RIGHT:1')).toBe(true);
    expect(index.has('RIGHT:2')).toBe(false);
    expect(index.has('LEFT:2')).toBe(false);
  });

  it('does not treat stale-head submit failures as failed inline comments', () => {
    expect(
      failingCommentIdsFromError(
        apiError({
          data: {
            code: 'stale-draft',
            failingCommentIds: ['comment-1', 'comment-2'],
          },
        }),
      ),
    ).toEqual([]);
  });

  it('reads failed inline comment ids from GitHub review submit failures', () => {
    expect(
      failingCommentIdsFromError(
        apiError({
          data: {
            code: 'github-review-submit-failed',
            failingCommentIds: ['comment-1', 'comment-2'],
          },
        }),
      ),
    ).toEqual(['comment-1', 'comment-2']);
  });

  it('recomputes submission comment ids from the settled draft', () => {
    const patchIndexes = new Map([
      [
        'src/app.ts',
        buildPatchAnchorIndex(
          [
            'diff --git a/src/app.ts b/src/app.ts',
            '--- a/src/app.ts',
            '+++ b/src/app.ts',
            '@@ -10,3 +10,3 @@',
            ' line 10',
            '+line 11',
            '+line 12',
          ].join('\n'),
        ),
      ],
    ]);
    const settledDraft = draftWithComments([
      {
        id: 'reanchored',
        path: 'src/app.ts',
        side: 'RIGHT',
        line: 11,
        startLine: null,
        startSide: null,
      },
      {
        id: 'still-failed',
        path: 'src/app.ts',
        side: 'RIGHT',
        line: 12,
        startLine: null,
        startSide: null,
      },
    ]);

    expect(
      draftCommentIdsForSubmission({
        draft: settledDraft,
        failedCommentIds: new Set(['still-failed']),
        patchIndexesByPath: patchIndexes,
        unknownPatchCommentIds: new Set(),
      }),
    ).toEqual(['reanchored']);
  });

  it('rejects submission barriers when an admitted draft mutation fails', async () => {
    const pending = new Set<Promise<unknown>>();
    const mutation = Promise.reject(new Error('Draft save failed.'));
    pending.add(mutation);
    void mutation.catch(() => pending.delete(mutation));

    await expect(waitForPendingDraftMutations(pending)).rejects.toThrow(
      'Draft save failed.',
    );
  });

  it('blocks only draft editors that are neither saving nor already settled', () => {
    expect(
      hasUnsettledDraftEditor({
        completedEditorKeys: new Set(),
        editorKeys: ['composer:1'],
        hasPendingAnchor: false,
        inFlightEditorKeys: new Set(),
      }),
    ).toBe(true);
    expect(
      hasUnsettledDraftEditor({
        completedEditorKeys: new Set(['comment:2']),
        editorKeys: ['composer:1', 'comment:2'],
        hasPendingAnchor: false,
        inFlightEditorKeys: new Set(['composer:1']),
      }),
    ).toBe(false);
    expect(
      hasUnsettledDraftEditor({
        completedEditorKeys: new Set(),
        editorKeys: [],
        hasPendingAnchor: true,
        inFlightEditorKeys: new Set(),
      }),
    ).toBe(true);
  });

  it('normalizes blank review bodies to null before draft comparisons', () => {
    expect(normalizeReviewBody('  \n ')).toBeNull();
    expect(normalizeReviewBody(null)).toBeNull();
    expect(normalizeReviewBody(' Looks good. ')).toBe('Looks good.');
  });

  it('requires submit-time saving when the draft head is stale', () => {
    const draft = draftWithComments([]);
    expect(
      reviewDraftNeedsSubmitSave(draft, draft.body, 'comment', 'head456'),
    ).toBe(true);
    expect(
      reviewDraftNeedsSubmitSave(draft, draft.body, 'comment', draft.headSha),
    ).toBe(false);
  });

  it('renders markdown draft comment bodies as plain annotation previews', () => {
    expect(
      reviewCommentPreview(
        [
          '## Suggested change',
          '',
          '- Use `safeValue` here',
          '- Keep **fallbacks** explicit',
        ].join('\n'),
      ),
    ).toBe('Suggested change Use safeValue here Keep fallbacks explicit');
  });

  it('removes nested HTML tags from annotation previews', () => {
    expect(reviewCommentPreview('<scr<script>ipt>alert(123)</script>')).toBe(
      'alert(123)',
    );
  });

  it('keeps active patch work separate from neighbor and review background paths', () => {
    const files = reviewFiles([
      'src/previous.ts',
      'src/active.ts',
      'src/next.ts',
      'src/draft.ts',
      'src/thread.ts',
    ]);
    const draft = draftWithComments([
      draftComment('active', 'src/active.ts'),
      draftComment('draft', 'src/draft.ts'),
      draftComment('missing', 'src/missing.ts'),
    ]);

    expect(
      backgroundReviewPatchPaths({
        activePath: 'src/active.ts',
        draft,
        files,
        unresolvedThreads: [
          reviewThread('active-thread', 'src/active.ts'),
          reviewThread('thread', 'src/thread.ts'),
          reviewThread('missing-thread', 'src/missing.ts'),
        ],
      }),
    ).toEqual([
      'src/previous.ts',
      'src/next.ts',
      'src/draft.ts',
      'src/thread.ts',
    ]);
  });

  it('releases background patch work only after the active query settles', () => {
    expect(reviewPatchQuerySettled(undefined)).toBe(false);
    expect(reviewPatchQuerySettled(patchQueryState({ isLoading: true }))).toBe(
      false,
    );
    expect(reviewPatchQuerySettled(patchQueryState({ hasData: true }))).toBe(
      true,
    );
    expect(reviewPatchQuerySettled(patchQueryState({ isError: true }))).toBe(
      true,
    );
  });

  it('keeps deferred draft anchors unknown without hiding removed-file staleness', () => {
    const draft = draftWithComments([
      draftComment('deferred', 'src/deferred.ts'),
      draftComment('removed', 'src/removed.ts'),
    ]);

    expect(
      draftCommentIdsWithUnknownPatch(
        draft,
        reviewFiles(['src/deferred.ts']),
        new Map(),
        new Set(['src/deferred.ts']),
      ),
    ).toEqual(new Set(['deferred']));
  });

  it('builds per-file review counts without reading patch bodies', () => {
    const files = reviewFiles(['src/a.ts', 'src/new.ts']);
    files[1]!.previousPath = 'src/old.ts';
    const draft = draftWithComments([
      draftComment('draft-a', 'src/a.ts'),
      draftComment('stale-renamed', 'src/old.ts'),
      draftComment('removed', 'src/removed.ts'),
    ]);
    const map = prReviewMapByPath({
      draft,
      files,
      findings: [
        {
          sourceId: 'finding-minor',
          severity: 'minor',
          path: 'src/a.ts',
          line: null,
          summary: 'Minor finding',
          suggestedFix: 'Fix it.',
          reason: 'unanchorable',
        },
        {
          sourceId: 'finding-critical',
          severity: 'critical',
          path: 'src/a.ts',
          line: null,
          summary: 'Critical finding',
          suggestedFix: 'Fix it first.',
          reason: 'unanchorable',
        },
      ],
      staleCommentIds: new Set(['stale-renamed', 'removed']),
      unresolvedThreads: [
        reviewThread('thread-a', 'src/a.ts'),
        reviewThread('thread-renamed', 'src/old.ts'),
        reviewThread('thread-removed', 'src/removed.ts'),
      ],
    });

    expect(map.get('src/a.ts')).toEqual({
      draftCount: 1,
      findingCount: 2,
      findingSummaries: ['Minor finding', 'Critical finding'],
      highestFindingSeverity: 'critical',
      path: 'src/a.ts',
      staleDraftCount: 0,
      tourStepOrdinals: [],
      unresolvedThreadCount: 1,
    });
    expect(map.get('src/new.ts')).toEqual({
      draftCount: 1,
      findingCount: 0,
      findingSummaries: [],
      highestFindingSeverity: null,
      path: 'src/new.ts',
      staleDraftCount: 1,
      tourStepOrdinals: [],
      unresolvedThreadCount: 1,
    });
  });

  it('mounts renamed thread and draft annotations on the canonical file path', () => {
    const files = reviewFiles(['src/new.ts']);
    files[0]!.previousPath = 'src/old.ts';
    const threads = [reviewThread('thread-renamed', 'src/old.ts')];
    const draft = draftWithComments([
      draftComment('draft-renamed', 'src/old.ts'),
    ]);

    expect(annotationsFromThreads(threads, files)).toMatchObject({
      'src/new.ts': [{ metadata: { id: 'thread-renamed' } }],
    });
    expect(annotationsFromDraft(draft, new Set(), files)).toMatchObject({
      'src/new.ts': [{ metadata: { id: 'draft-renamed' } }],
    });
  });

  it('clears only the editor instance whose mutation completed', () => {
    const submitted = { body: 'First draft', commentId: 'comment-1', token: 1 };
    const newerComment = {
      body: 'Do not erase this draft',
      commentId: 'comment-2',
      token: 2,
    };
    const reopenedComment = {
      body: 'A newer draft for the same comment',
      commentId: 'comment-1',
      token: 3,
    };

    expect(clearCompletedEditor(submitted, submitted.token)).toBeNull();
    expect(clearCompletedEditor(newerComment, submitted.token)).toBe(
      newerComment,
    );
    expect(clearCompletedEditor(reopenedComment, submitted.token)).toBe(
      reopenedComment,
    );
  });

  it('ignores status from an operation superseded by newer work', () => {
    expect(isCurrentReviewOperation(2, 1)).toBe(false);
    expect(isCurrentReviewOperation(2, 2)).toBe(true);
  });

  it('matches report-only drafts by persisted source identity', () => {
    const finding = {
      sourceId: 'prf_source_1',
      severity: 'minor' as const,
      path: 'src/review.ts',
      line: null,
      summary: 'Overlapping summary',
      suggestedFix: 'Keep the source identity.',
      reason: 'unanchorable',
    };
    const draft = draftWithComments([draftComment('generated', finding.path)]);
    const comment = draft.comments[0];
    if (!comment) throw new Error('Expected draft comment fixture.');
    comment.body = 'The user edited the generated text.';
    comment.path = 'src/another-file.ts';
    comment.sourceFindingId = finding.sourceId;

    expect(isReportOnlyFindingDrafted(draft, finding)).toBe(true);
    expect(
      isReportOnlyFindingDrafted(draft, {
        ...finding,
        sourceId: 'prf_source_2',
      }),
    ).toBe(false);
  });

  it('builds report-only draft comments without generator attribution', () => {
    expect(
      reportOnlyFindingBody({
        sourceId: 'prf_source_1',
        severity: 'nit',
        path: 'src/review.ts',
        line: null,
        summary: 'Keep this branch explicit.',
        suggestedFix: 'Add a named guard.',
        reason: 'unanchorable',
      }),
    ).toBe(
      [
        'Keep this branch explicit.',
        '',
        'Suggested fix: Add a named guard.',
      ].join('\n'),
    );
  });

  it('falls back to exact text and path for provenance-less legacy drafts', () => {
    const finding = {
      sourceId: 'prf_synthesized_on_read',
      severity: 'minor' as const,
      path: 'src/review.ts',
      line: null,
      summary: 'Shared words',
      suggestedFix: 'Use exact matching.',
      reason: 'unanchorable',
    };
    const draft = draftWithComments([draftComment('legacy', finding.path)]);
    const comment = draft.comments[0];
    if (!comment) throw new Error('Expected draft comment fixture.');
    comment.body = reportOnlyFindingBody(finding);

    expect(isReportOnlyFindingDrafted(draft, finding)).toBe(true);
    comment.sourceFindingId = 'prf_different_finding';
    expect(isReportOnlyFindingDrafted(draft, finding)).toBe(false);
    comment.sourceFindingId = null;
    comment.path = 'src/other.ts';
    expect(isReportOnlyFindingDrafted(draft, finding)).toBe(false);
  });
});

function selection(input: { side: 'additions' | 'deletions'; line: number }) {
  return {
    side: input.side,
    start: input.line,
    end: input.line,
  } as SelectedLineRange;
}

function capturedFilePatch(path: string) {
  const sections = capturedReviewPatch
    .split(/^diff --git /m)
    .filter(Boolean)
    .map((section) => `diff --git ${section}`);
  const section = sections.find((item) =>
    item.startsWith(`diff --git a/${path} b/${path}\n`),
  );
  if (section) return section;
  const renamedSection = sections.find((item) =>
    item.startsWith(`diff --git a/src/old-name.ts b/${path}\n`),
  );
  if (renamedSection) return renamedSection;
  throw new Error(`Missing captured patch for ${path}.`);
}

function apiError(data: unknown) {
  return new ApiError(
    'Review submit failed.',
    422,
    '/api/github/reviews',
    data,
  );
}

function draftWithComments(
  comments: Array<{
    id: string;
    path: string;
    side: 'RIGHT' | 'LEFT';
    line: number;
    startLine: number | null;
    startSide: 'RIGHT' | 'LEFT' | null;
  }>,
): GitHubPrReviewDraft {
  return {
    id: 'draft-1',
    repo: 'pandemicsyn/neondeck',
    prNumber: 123,
    headSha: 'head123',
    verdict: 'comment',
    body: null,
    status: 'draft',
    revision: 1,
    createdAt: '2026-07-05T00:00:00Z',
    updatedAt: '2026-07-05T00:00:00Z',
    submittedAt: null,
    comments: comments.map((comment) => ({
      ...comment,
      draftId: 'draft-1',
      body: comment.id,
      origin: 'human',
      createdAt: '2026-07-05T00:00:00Z',
      updatedAt: '2026-07-05T00:00:00Z',
    })),
  };
}

function draftComment(id: string, path: string) {
  return {
    id,
    path,
    side: 'RIGHT' as const,
    line: 1,
    startLine: null,
    startSide: null,
  };
}

function reviewFiles(paths: string[]): DiffFilePatch[] {
  return paths.map((path) => ({
    path,
    status: 'modified',
    additions: 1,
    deletions: 0,
  }));
}

function reviewThread(id: string, path: string): GitHubPullRequestReviewThread {
  return {
    id,
    isResolved: false,
    isOutdated: false,
    path,
    line: 1,
    originalLine: null,
    diffSide: 'RIGHT',
    pullRequestRepo: 'pandemicsyn/neondeck',
    pullRequestNumber: 123,
    comments: [],
  };
}

function patchQueryState(
  input: Partial<{
    hasData: boolean;
    isError: boolean;
    isLoading: boolean;
  }>,
) {
  return {
    file: null,
    hasData: false,
    isError: false,
    isLoading: false,
    error: null,
    ...input,
  };
}
