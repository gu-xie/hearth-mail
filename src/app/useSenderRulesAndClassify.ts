import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  hearthApi,
  type Account,
  type Category,
  type ClassifyBacklogResult,
  type SenderBundlePref,
  type SenderRule,
  type Thread,
  type UpsertSenderRuleRequest,
} from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_BUNDLE_PREFS,
  BROWSER_DEMO_SENDER_RULES,
  classifyDemoThread,
  createBrowserFallbackInboxApi,
} from "../demoFallback";
import { ALL_ACCOUNT_ID, defaultInboxApi } from "../ui/inbox";
import { isSpamThread, isUnclassifiedInboxThread } from "../ui/inbox/inboxState";
import type { ClassifierConnectionTestResult } from "../ui/settings";

export interface UseSenderRulesAndClassifyOptions {
  tauri: boolean;
  showDemoData: boolean;
  demoInbox: boolean;
  accounts: Account[];
  threads: Thread[];
  setThreads: React.Dispatch<React.SetStateAction<Thread[]>>;
  demoThreads: Thread[];
  setDemoThreads: React.Dispatch<React.SetStateAction<Thread[]>>;
  resolvedShownCategories: Category[];
  activeClassifierId: string;
  refreshInboxData: () => Promise<void>;
}

export function useSenderRulesAndClassify({
  tauri,
  showDemoData,
  demoInbox,
  accounts,
  threads,
  setThreads,
  demoThreads,
  setDemoThreads,
  resolvedShownCategories,
  activeClassifierId,
  refreshInboxData,
}: UseSenderRulesAndClassifyOptions) {
  const [senderRules, setSenderRules] = useState<SenderRule[]>(() =>
    tauri ? [] : BROWSER_DEMO_SENDER_RULES,
  );
  const [demoSenderRules, setDemoSenderRules] = useState<SenderRule[]>(
    () => BROWSER_DEMO_SENDER_RULES,
  );
  const [senderBundlePrefs, setSenderBundlePrefs] = useState<SenderBundlePref[]>(
    () => BROWSER_DEMO_BUNDLE_PREFS,
  );
  const [demoBundlePrefs, setDemoBundlePrefs] = useState<SenderBundlePref[]>(
    () => BROWSER_DEMO_BUNDLE_PREFS,
  );
  const demoRuleSeqRef = useRef(0);
  const [isClassifying, setIsClassifying] = useState(false);
  const [classifyNotice, setClassifyNotice] = useState<string | null>(null);
  const [classifyError, setClassifyError] = useState<string | null>(null);
  const [lastClassifyResult, setLastClassifyResult] =
    useState<ClassifyBacklogResult | null>(null);

  useEffect(() => {
    if (!classifyNotice) return;
    const timer = window.setTimeout(() => setClassifyNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [classifyNotice]);

  const handleUpsertSenderRule = useCallback(
    async (req: UpsertSenderRuleRequest): Promise<SenderRule> => {
      if (!showDemoData) {
        const saved = await hearthApi.upsertSenderRule(req);
        setSenderRules((prev) => [saved, ...prev.filter((r) => r.id !== saved.id)]);
        return saved;
      }
      const now = Math.floor(Date.now() / 1000);
      const normalizedKey = req.sender_key.trim().toLowerCase();
      const normalizedPattern = req.subject_pattern?.trim() || null;
      const created: SenderRule = {
        id: `rule-demo-${++demoRuleSeqRef.current}`,
        account_id: req.account_id ?? null,
        sender_key: normalizedKey,
        subject_pattern: normalizedPattern,
        category_id: req.category_id,
        source: req.source,
        hit_count: 0,
        last_used_at: null,
        created_at: now,
      };
      const updater = (prev: SenderRule[]) => [
        created,
        ...prev.filter(
          (r) =>
            !(
              r.source === created.source &&
              (r.account_id ?? "") === (created.account_id ?? "") &&
              r.sender_key.toLowerCase() === created.sender_key &&
              (r.subject_pattern ?? "") === (created.subject_pattern ?? "")
            ),
        ),
      ];
      if (demoInbox) setDemoSenderRules(updater);
      else setSenderRules(updater);
      return created;
    },
    [showDemoData, demoInbox],
  );

  const handleDeleteSenderRule = useCallback(
    async (ruleId: string): Promise<void> => {
      if (!showDemoData) {
        await hearthApi.deleteSenderRule(ruleId);
        setSenderRules((prev) => prev.filter((r) => r.id !== ruleId));
        return;
      }
      if (demoInbox) {
        setDemoSenderRules((prev) => prev.filter((r) => r.id !== ruleId));
      } else {
        setSenderRules((prev) => prev.filter((r) => r.id !== ruleId));
      }
    },
    [showDemoData, demoInbox],
  );

  const handleSetSenderBundleEnabled = useCallback(
    async (
      senderKey: string,
      enabled: boolean,
      displayName?: string | null,
    ): Promise<SenderBundlePref> => {
      const normalized = senderKey.trim().toLowerCase();
      if (!showDemoData) {
        const saved = await hearthApi.setSenderBundleEnabled(
          normalized,
          enabled,
          displayName ?? null,
        );
        setSenderBundlePrefs((prev) => [
          ...prev.filter((p) => p.sender_key.toLowerCase() !== normalized),
          saved,
        ]);
        return saved;
      }
      const saved: SenderBundlePref = {
        sender_key: normalized,
        display_name: displayName ?? null,
        enabled,
        updated_at: Math.floor(Date.now() / 1000),
      };
      const updater = (prev: SenderBundlePref[]) => [
        ...prev.filter((p) => p.sender_key.toLowerCase() !== normalized),
        saved,
      ];
      if (demoInbox) setDemoBundlePrefs(updater);
      else setSenderBundlePrefs(updater);
      return saved;
    },
    [showDemoData, demoInbox],
  );

  const refreshSenderRules = useCallback(() => {
    if (!tauri || demoInbox) return;
    void hearthApi
      .listSenderRules()
      .then((rows) => setSenderRules(rows))
      .catch(() => {});
  }, [tauri, demoInbox]);

  const browserInboxApi = useMemo(
    () =>
      showDemoData
        ? createBrowserFallbackInboxApi({
            onUpsertRule: handleUpsertSenderRule,
            onDeleteRule: handleDeleteSenderRule,
          })
        : defaultInboxApi,
    [showDemoData, handleUpsertSenderRule, handleDeleteSenderRule],
  );

  const handleTestClassifierConnection = useCallback(
    async (profileId: string): Promise<ClassifierConnectionTestResult> => {
      if (!tauri) {
        return {
          profileId,
          health: {
            provider_id: profileId,
            status: "healthy",
            latency_ms: 12,
            message: `Demo profile '${profileId}' ready`,
            checked_at: new Date().toISOString(),
          },
        };
      }
      const health = await hearthApi.checkClassifierHealth(profileId);
      return {
        profileId,
        health,
      };
    },
    [tauri],
  );

  const handleClassifyBacklog = useCallback(
    async (opts?: {
      accountId?: string | null;
      reclassifyAll?: boolean;
      limit?: number | null;
      profileId?: string | null;
      threadIds?: string[];
    }): Promise<ClassifyBacklogResult | null> => {
      if (isClassifying) return null;
      setIsClassifying(true);
      setClassifyError(null);
      setClassifyNotice(null);
      try {
        if (showDemoData) {
          const targetAccountId =
            opts?.accountId && opts.accountId !== ALL_ACCOUNT_ID
              ? opts.accountId
              : null;
          const targetThreadIds =
            opts?.threadIds && opts.threadIds.length > 0
              ? new Set(opts.threadIds)
              : null;
          const knownIds = new Set(resolvedShownCategories.map((c) => c.id));
          let totalCandidates = 0;
          let classified = 0;
          let categorized = 0;
          let leftInOther = 0;
          const source = demoInbox ? demoThreads : threads;
          const activeRules = demoInbox ? demoSenderRules : senderRules;
          const demoSelfEmails = (showDemoData ? BROWSER_DEMO_ACCOUNTS : accounts).map(
            (a) => a.email,
          );
          const next = source.map((thread) => {
            if (thread.is_archived || thread.is_trashed || isSpamThread(thread)) return thread;
            if (thread.classification_source === "manual") return thread;
            if (targetAccountId && thread.account_id !== targetAccountId) return thread;
            if (targetThreadIds && !targetThreadIds.has(thread.id)) return thread;
            const isUnclassified = isUnclassifiedInboxThread(thread);
            if (!opts?.reclassifyAll && !isUnclassified) return thread;

            totalCandidates += 1;
            classified += 1;
            const decision = classifyDemoThread(thread, activeRules, demoSelfEmails);
            const nextCat = decision.category_id;
            const nextSource = decision.classification_source;

            if (knownIds.has(nextCat)) categorized += 1;
            else leftInOther += 1;

            return {
              ...thread,
              category_id: nextCat,
              classification_source: nextSource,
              sub_category_id: decision.sub_category_id,
              sub_classification_source: decision.sub_classification_source,
              needs_reply: decision.needs_reply,
              needs_reply_source: decision.needs_reply_source,
              ai_provider_id: nextSource === "model" ? activeClassifierId : "rules",
              ai_confidence: nextSource === "fallback" ? 0.5 : 0.94,
            };
          });
          if (demoInbox) setDemoThreads(next);
          else setThreads(next);
          const result: ClassifyBacklogResult = {
            active_profile: activeClassifierId,
            total_candidates: totalCandidates,
            classified,
            categorized,
            left_in_other: leftInOther,
            failed: 0,
            last_error: null,
          };
          setLastClassifyResult(result);
          setClassifyNotice(
            totalCandidates === 0
              ? "All loaded inbox threads are already classified."
              : `${classified} classified with ${activeClassifierId} · ${categorized} categorized`,
          );
          return result;
        }

        const result = await hearthApi.classifyBacklog({
          account_id:
            opts?.accountId && opts.accountId !== ALL_ACCOUNT_ID
              ? opts.accountId
              : null,
          limit: opts?.limit ?? null,
          reclassify_all: opts?.reclassifyAll ?? false,
          profile_id: opts?.profileId ?? null,
          thread_ids: opts?.threadIds ?? null,
        });
        setLastClassifyResult(result);
        await refreshInboxData();
        if (result.last_error && result.classified === 0 && result.failed > 0) {
          setClassifyError(result.last_error);
        } else if (result.total_candidates === 0) {
          setClassifyNotice("All loaded inbox threads are already classified.");
        } else {
          const parts = [
            `${result.classified} classified with ${result.active_profile}`,
            `${result.categorized} categorized`,
          ];
          if (result.left_in_other > 0) parts.push(`${result.left_in_other} in Other`);
          if (result.failed > 0) parts.push(`${result.failed} failed`);
          setClassifyNotice(parts.join(" · "));
          if (result.last_error) setClassifyError(result.last_error);
        }
        return result;
      } catch (err) {
        setClassifyError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setIsClassifying(false);
      }
    },
    [
      isClassifying,
      showDemoData,
      demoInbox,
      accounts,
      demoThreads,
      threads,
      demoSenderRules,
      senderRules,
      resolvedShownCategories,
      activeClassifierId,
      refreshInboxData,
      setDemoThreads,
      setThreads,
    ],
  );

  return {
    senderRules,
    setSenderRules,
    demoSenderRules,
    setDemoSenderRules,
    senderBundlePrefs,
    setSenderBundlePrefs,
    demoBundlePrefs,
    setDemoBundlePrefs,
    isClassifying,
    classifyNotice,
    setClassifyNotice,
    classifyError,
    setClassifyError,
    lastClassifyResult,
    handleUpsertSenderRule,
    handleDeleteSenderRule,
    handleSetSenderBundleEnabled,
    refreshSenderRules,
    browserInboxApi,
    handleTestClassifierConnection,
    handleClassifyBacklog,
  };
}
