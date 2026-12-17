import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CommitSweepItem,
  CommitSweepRequest,
  CommitSweepResult,
  SweepBucket,
  SweepBucketKind,
  SweepPlan,
  SweepPlanRequest,
  SweepRecipe,
  SweepRun,
  UndoSweepResult,
} from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { enterKeyLabel, formatShortcut } from "../shared/platform";
import "./sweepModal.css";

export type SweepModalTab = "sweep" | "history";

export interface SweepScopeContext {
  /** Human label for the scoped view (e.g. "Promotions", "Work · Primary"). */
  label: string;
  accountId: string | null;
  spaceId: string | null;
  categoryId: string | null;
  subCategoryId: string | null;
  /** True when the current view is narrower than All Inbox. */
  isNarrow: boolean;
}

export interface SweepModalProps {
  open: boolean;
  initialTab?: SweepModalTab;
  scope: SweepScopeContext;
  extraDraftThreadIds?: string[];
  planSweep: (req: SweepPlanRequest) => Promise<SweepPlan>;
  commitSweepRun: (req: CommitSweepRequest) => Promise<CommitSweepResult>;
  listSweepRuns: (limit?: number) => Promise<SweepRun[]>;
  undoSweepRun: (runId: string) => Promise<UndoSweepResult>;
  onCommitted: (result: CommitSweepResult) => void;
  onUndoneFromHistory: (result: UndoSweepResult) => void;
  onClose: () => void;
}

const RECIPES: { id: SweepRecipe; label: string }[] = [
  { id: "daily", label: "Daily" },
  { id: "weekly", label: "Weekly" },
  { id: "clean_slate", label: "Clean Slate" },
];

export function recipeLabel(recipe: SweepRecipe): string {
  return RECIPES.find((r) => r.id === recipe)?.label ?? "Weekly";
}

function formatRunTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const diffMs = Date.now() - parsed.getTime();
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return parsed.toLocaleDateString();
}

const EMPTY_DRAFT_IDS: string[] = [];

export function SweepModal({
  open,
  initialTab = "sweep",
  scope,
  extraDraftThreadIds = EMPTY_DRAFT_IDS,
  planSweep,
  commitSweepRun,
  listSweepRuns,
  undoSweepRun,
  onCommitted,
  onUndoneFromHistory,
  onClose,
}: SweepModalProps) {
  const [tab, setTab] = useState<SweepModalTab>(initialTab);
  const [recipe, setRecipe] = useState<SweepRecipe>("weekly");
  const [useAllInbox, setUseAllInbox] = useState(false);
  const [markRead, setMarkRead] = useState(false);

  const [plan, setPlan] = useState<SweepPlan | null>(null);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);

  const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(new Set());
  const [expandedBuckets, setExpandedBuckets] = useState<Set<SweepBucketKind>>(new Set());
  const [focusedBucketIndex, setFocusedBucketIndex] = useState(0);
  const [protectedExpanded, setProtectedExpanded] = useState(false);
  const [committing, setCommitting] = useState(false);

  const [runs, setRuns] = useState<SweepRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [undoingRunId, setUndoingRunId] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);

  const effectiveScope = useMemo<SweepScopeContext>(() => {
    if (!useAllInbox && scope.isNarrow) return scope;
    return {
      label: "All Inbox",
      accountId: null,
      spaceId: null,
      categoryId: null,
      subCategoryId: null,
      isNarrow: false,
    };
  }, [
    scope.label,
    scope.accountId,
    scope.spaceId,
    scope.categoryId,
    scope.subCategoryId,
    scope.isNarrow,
    useAllInbox,
  ]);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setUseAllInbox(false);
    setPlanError(null);
    setRunsError(null);
    setExpandedBuckets(new Set());
    setProtectedExpanded(false);
    setFocusedBucketIndex(0);
    requestAnimationFrame(() => dialogRef.current?.focus());
  }, [open, initialTab]);

  // Load sweep plan whenever modal is open on the Sweep tab and recipe/scope changes.
  useEffect(() => {
    if (!open || tab !== "sweep") return;
    let cancelled = false;
    setLoadingPlan(true);
    setPlanError(null);
    void planSweep({
      recipe,
      account_id: effectiveScope.accountId,
      space_id: effectiveScope.spaceId,
      category_id: effectiveScope.categoryId,
      sub_category_id: effectiveScope.subCategoryId,
      extra_draft_thread_ids: extraDraftThreadIds,
    })
      .then((nextPlan) => {
        if (cancelled) return;
        setPlan(nextPlan);
        const initialSelected = new Set<string>();
        for (const bucket of nextPlan.buckets) {
          if (bucket.default_selected) {
            for (const thread of bucket.threads) {
              initialSelected.add(thread.thread_id);
            }
          }
        }
        setSelectedThreadIds(initialSelected);
        setFocusedBucketIndex(0);
      })
      .catch((err) => {
        if (cancelled) return;
        setPlanError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingPlan(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab, recipe, effectiveScope, extraDraftThreadIds, planSweep]);

  const refreshHistory = useCallback(() => {
    setLoadingRuns(true);
    setRunsError(null);
    void listSweepRuns(20)
      .then((list) => setRuns(list))
      .catch((err) => setRunsError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoadingRuns(false));
  }, [listSweepRuns]);

  useEffect(() => {
    if (open && tab === "history") {
      refreshHistory();
    }
  }, [open, tab, refreshHistory]);

  const selectedItems = useMemo<CommitSweepItem[]>(() => {
    if (!plan) return [];
    const out: CommitSweepItem[] = [];
    for (const bucket of plan.buckets) {
      for (const thread of bucket.threads) {
        if (selectedThreadIds.has(thread.thread_id)) {
          out.push({
            thread_id: thread.thread_id,
            account_id: thread.account_id,
            bucket_id: bucket.id,
          });
        }
      }
    }
    return out;
  }, [plan, selectedThreadIds]);

  const toggleBucketSelection = useCallback((bucket: SweepBucket) => {
    setSelectedThreadIds((prev) => {
      const next = new Set(prev);
      const allSelected = bucket.threads.every((t) => next.has(t.thread_id));
      for (const thread of bucket.threads) {
        if (allSelected) {
          next.delete(thread.thread_id);
        } else {
          next.add(thread.thread_id);
        }
      }
      return next;
    });
  }, []);

  const toggleThreadSelection = useCallback((threadId: string) => {
    setSelectedThreadIds((prev) => {
      const next = new Set(prev);
      if (next.has(threadId)) {
        next.delete(threadId);
      } else {
        next.add(threadId);
      }
      return next;
    });
  }, []);

  const toggleBucketExpanded = useCallback((bucketId: SweepBucketKind) => {
    setExpandedBuckets((prev) => {
      const next = new Set(prev);
      if (next.has(bucketId)) {
        next.delete(bucketId);
      } else {
        next.add(bucketId);
      }
      return next;
    });
  }, []);

  const handleCommit = useCallback(async () => {
    if (committing || selectedItems.length === 0) return;
    setCommitting(true);
    setPlanError(null);
    try {
      const result = await commitSweepRun({
        recipe,
        scope_label: effectiveScope.label,
        account_id: effectiveScope.accountId,
        space_id: effectiveScope.spaceId,
        category_id: effectiveScope.categoryId,
        mark_read: markRead,
        items: selectedItems,
      });
      onCommitted(result);
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  }, [
    committing,
    selectedItems,
    commitSweepRun,
    recipe,
    effectiveScope,
    markRead,
    onCommitted,
  ]);

  const handleUndoRun = useCallback(
    async (runId: string) => {
      if (undoingRunId) return;
      setUndoingRunId(runId);
      setRunsError(null);
      try {
        const result = await undoSweepRun(runId);
        setRuns((prev) =>
          prev.map((r) => (r.id === result.run.id ? result.run : r)),
        );
        onUndoneFromHistory(result);
      } catch (err) {
        setRunsError(err instanceof Error ? err.message : String(err));
      } finally {
        setUndoingRunId(null);
      }
    },
    [undoingRunId, undoSweepRun, onUndoneFromHistory],
  );

  if (!open) return null;

  const buckets = plan?.buckets ?? [];

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (tab !== "sweep") return;

    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void handleCommit();
      return;
    }

    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.tagName.toLowerCase() === "input") return;

    if (buckets.length === 0) return;

    if (event.key === "ArrowDown" || event.key === "j") {
      event.preventDefault();
      setFocusedBucketIndex((idx) => Math.min(buckets.length - 1, idx + 1));
      return;
    }
    if (event.key === "ArrowUp" || event.key === "k") {
      event.preventDefault();
      setFocusedBucketIndex((idx) => Math.max(0, idx - 1));
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      const bucket = buckets[focusedBucketIndex];
      if (bucket) toggleBucketSelection(bucket);
      return;
    }
    if (event.key === "ArrowRight" || event.key === "Enter") {
      event.preventDefault();
      const bucket = buckets[focusedBucketIndex];
      if (bucket) toggleBucketExpanded(bucket.id);
      return;
    }
    if (event.key === "ArrowLeft") {
      const bucket = buckets[focusedBucketIndex];
      if (bucket && expandedBuckets.has(bucket.id)) {
        event.preventDefault();
        toggleBucketExpanded(bucket.id);
      }
    }
  };

  return (
    <div
      className="sweep-modal-backdrop"
      data-testid="sweep-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="sweep-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sweep-modal-title"
        data-testid="sweep-modal"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="sweep-modal-head">
          <div className="sweep-modal-title-group">
            <h2 id="sweep-modal-title" className="sweep-modal-title">
              <Icon name="sweep" />
              <span>Sweep Inbox</span>
            </h2>
            {tab === "sweep" && (
              <span className="sweep-scope-pill" title={effectiveScope.label}>
                {effectiveScope.label}
              </span>
            )}
          </div>
          <div className="sweep-modal-head-actions">
            <div className="sweep-mode-tabs" role="tablist" aria-label="Sweep mode">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "sweep"}
                className={`sweep-tab-btn ${tab === "sweep" ? "is-active" : ""}`}
                onClick={() => setTab("sweep")}
              >
                Preview
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "history"}
                className={`sweep-tab-btn ${tab === "history" ? "is-active" : ""}`}
                onClick={() => setTab("history")}
              >
                History
              </button>
            </div>
            <button
              type="button"
              className="sweep-modal-close"
              onClick={onClose}
              aria-label="Close Sweep"
            >
              <KeyboardHint>Esc</KeyboardHint>
            </button>
          </div>
        </div>

        {tab === "sweep" ? (
          <>
            <div className="sweep-modal-controls">
              <div className="sweep-recipe-tabs" role="tablist" aria-label="Sweep recipe">
                {RECIPES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={recipe === item.id}
                    className={`sweep-tab-btn ${recipe === item.id ? "is-active" : ""}`}
                    onClick={() => setRecipe(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              {scope.isNarrow && (
                <div className="sweep-recipe-tabs" role="group" aria-label="Sweep scope">
                  <button
                    type="button"
                    aria-pressed={!useAllInbox}
                    className={`sweep-tab-btn ${!useAllInbox ? "is-active" : ""}`}
                    onClick={() => setUseAllInbox(false)}
                  >
                    This view
                  </button>
                  <button
                    type="button"
                    aria-pressed={useAllInbox}
                    className={`sweep-tab-btn ${useAllInbox ? "is-active" : ""}`}
                    onClick={() => setUseAllInbox(true)}
                  >
                    All inbox
                  </button>
                </div>
              )}
            </div>

            <div className="sweep-modal-body">
              {loadingPlan ? (
                <div className="sweep-loading" role="status">
                  Scanning local inbox…
                </div>
              ) : planError ? (
                <div className="sweep-error" role="alert">
                  {planError}
                </div>
              ) : buckets.length === 0 ? (
                <div className="sweep-empty" data-testid="sweep-empty">
                  <p className="sweep-empty-title">Already spotless</p>
                  <p className="sweep-empty-sub">
                    Nothing in {effectiveScope.label} matches the{" "}
                    {recipeLabel(recipe)} recipe.
                    {recipe !== "clean_slate"
                      ? " Try a broader recipe above to sweep older mail."
                      : ""}
                  </p>
                </div>
              ) : (
                <>
                  {buckets.map((bucket, index) => {
                    const selectedInBucket = bucket.threads.filter((t) =>
                      selectedThreadIds.has(t.thread_id),
                    ).length;
                    const allSelected =
                      bucket.threads.length > 0 &&
                      selectedInBucket === bucket.threads.length;
                    const partiallySelected =
                      selectedInBucket > 0 && !allSelected;
                    const expanded = expandedBuckets.has(bucket.id);
                    const focused = index === focusedBucketIndex;

                    return (
                      <div
                        key={bucket.id}
                        className={`sweep-bucket ${focused ? "is-focused" : ""}`}
                        data-testid={`sweep-bucket-${bucket.id}`}
                        onMouseEnter={() => setFocusedBucketIndex(index)}
                      >
                        <div className="sweep-bucket-header">
                          <input
                            type="checkbox"
                            className="sweep-checkbox"
                            checked={allSelected}
                            ref={(el) => {
                              if (el) el.indeterminate = partiallySelected;
                            }}
                            aria-label={`Select ${bucket.label}`}
                            onChange={() => toggleBucketSelection(bucket)}
                          />
                          <button
                            type="button"
                            className="sweep-bucket-toggle"
                            aria-expanded={expanded}
                            onClick={() => toggleBucketExpanded(bucket.id)}
                          >
                            <span className="sweep-bucket-text">
                              <span className="sweep-bucket-label">
                                {bucket.label}
                              </span>
                              <span className="sweep-bucket-desc">
                                {bucket.description}
                              </span>
                            </span>
                            <span className="sweep-bucket-meta">
                              <span className="sweep-bucket-count">
                                {selectedInBucket}/{bucket.threads.length}
                              </span>
                              <Icon
                                name={expanded ? "chevronDown" : "chevronRight"}
                              />
                            </span>
                          </button>
                        </div>

                        {expanded && (
                          <div className="sweep-bucket-threads">
                            {bucket.threads.map((thread) => {
                              const checked = selectedThreadIds.has(
                                thread.thread_id,
                              );
                              return (
                                <label
                                  key={thread.thread_id}
                                  className="sweep-thread-row"
                                >
                                  <input
                                    type="checkbox"
                                    className="sweep-checkbox"
                                    checked={checked}
                                    onChange={() =>
                                      toggleThreadSelection(thread.thread_id)
                                    }
                                  />
                                  <span className="sweep-thread-sender">
                                    {thread.sender_label}
                                  </span>
                                  <span className="sweep-thread-subject">
                                    {thread.subject}
                                  </span>
                                  <span className="sweep-thread-reason">
                                    {thread.reason}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {plan?.truncated && (
                    <p className="sweep-truncated-note">
                      Showing the first {plan.buckets.reduce((sum, b) => sum + b.threads.length, 0)} of{" "}
                      {plan.total_candidate_count} matching threads. Run Sweep again after archiving to clear the rest.
                    </p>
                  )}
                </>
              )}
            </div>

            {plan && plan.protected_total > 0 && (
              <div className="sweep-protected">
                <button
                  type="button"
                  className="sweep-protected-toggle"
                  aria-expanded={protectedExpanded}
                  onClick={() => setProtectedExpanded((v) => !v)}
                >
                  <Icon name="shield" />
                  <span>
                    Protected: {plan.protected_total}{" "}
                    {plan.protected_total === 1 ? "thread" : "threads"} skipped
                  </span>
                  <Icon
                    name={protectedExpanded ? "chevronDown" : "chevronRight"}
                  />
                </button>
                {protectedExpanded && (
                  <div className="sweep-protected-list">
                    {plan.protected_by_reason.map((item) => (
                      <span
                        key={item.reason}
                        className="sweep-protected-chip"
                      >
                        {item.count} {item.label.toLowerCase()}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="sweep-modal-foot">
              <label className="sweep-mark-read">
                <input
                  type="checkbox"
                  className="sweep-checkbox"
                  checked={markRead}
                  onChange={(e) => setMarkRead(e.target.checked)}
                />
                <span>Mark read too</span>
              </label>
              <div className="sweep-foot-actions">
                <button type="button" className="sweep-btn" onClick={onClose}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="sweep-btn is-primary"
                  data-testid="sweep-commit-btn"
                  disabled={loadingPlan || committing || selectedItems.length === 0}
                  onClick={() => void handleCommit()}
                >
                  <span>
                    {committing
                      ? "Archiving…"
                      : `Archive ${selectedItems.length} ${
                          selectedItems.length === 1 ? "thread" : "threads"
                        }`}
                  </span>
                  {selectedItems.length > 0 && !committing && (
                    <KeyboardHint>
                      {formatShortcut({ mod: true, key: enterKeyLabel() })}
                    </KeyboardHint>
                  )}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="sweep-modal-body" data-testid="sweep-history">
            {loadingRuns ? (
              <div className="sweep-loading" role="status">
                Loading Sweep history…
              </div>
            ) : runsError ? (
              <div className="sweep-error" role="alert">
                {runsError}
              </div>
            ) : runs.length === 0 ? (
              <div className="sweep-empty">
                <p className="sweep-empty-title">No sweeps yet</p>
                <p className="sweep-empty-sub">
                  Past sweeps appear here so you can undo any batch at a later time.
                </p>
              </div>
            ) : (
              <div className="sweep-history-list">
                {runs.map((run) => (
                  <div key={run.id} className="sweep-history-row">
                    <div className="sweep-history-info">
                      <span className="sweep-history-title">
                        {recipeLabel(run.recipe)} · {run.scope_label}
                      </span>
                      <span className="sweep-history-meta">
                        {run.thread_count}{" "}
                        {run.thread_count === 1 ? "thread" : "threads"}
                        {run.mark_read ? " · marked read" : ""} ·{" "}
                        {formatRunTimestamp(run.created_at)}
                      </span>
                    </div>
                    {run.reverted_at ? (
                      <span className="sweep-history-reverted">Undone</span>
                    ) : (
                      <button
                        type="button"
                        className="sweep-btn"
                        disabled={undoingRunId !== null}
                        onClick={() => void handleUndoRun(run.id)}
                      >
                        {undoingRunId === run.id ? "Undoing…" : "Undo"}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
