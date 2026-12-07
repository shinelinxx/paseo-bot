import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  deleteMemoryFactRpc,
  listMemoryFactsRpc,
  updateMemoryFactRpc,
  type MemoryEdge,
  type MemoryFact,
  type MemoryFactCategory,
} from "../../shared/contracts";
import type { TranslateFn } from "../ConsoleModals";
import { shortenPathForDisplay } from "../helpers";
import {
  removeMemoryFactFromCache,
  setMemoryFactsCache,
  upsertMemoryFactInCache,
  useBotSelector,
  useMemoryFactsCache,
} from "../store";
import {
  DrawerCard,
  DrawerInsetCard,
  DrawerSearchBox,
  drawerStyles,
  PillBadge,
  SmallBtn,
  type PluginTheme,
} from "./shared";

const FACT_CATEGORY_KEYS: Record<
  MemoryFactCategory,
  | "memoryFactCat_preference"
  | "memoryFactCat_asset"
  | "memoryFactCat_project"
  | "memoryFactCat_commitment"
  | "memoryFactCat_person"
  | "memoryFactCat_knowledge"
> = {
  preference: "memoryFactCat_preference",
  asset: "memoryFactCat_asset",
  project: "memoryFactCat_project",
  commitment: "memoryFactCat_commitment",
  person: "memoryFactCat_person",
  knowledge: "memoryFactCat_knowledge",
};

const MEMORY_FACTS_FETCH_LIMIT = 100;
const MEMORY_FACTS_SEARCH_DEBOUNCE_MS = 220;

const localStyles = StyleSheet.create({
  editInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 7,
    fontSize: 12,
    lineHeight: 17,
    minHeight: 58,
  },
  archivedDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 8,
  },
  actionBtnCompact: {
    paddingHorizontal: 8,
    paddingVertical: 3.5,
  },
});

function sortPinnedFirst(facts: readonly MemoryFact[]): MemoryFact[] {
  return [...facts].sort((a, b) => {
    const aPin = a.pinned ? 1 : 0;
    const bPin = b.pinned ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

const MemoryFactCardItem = memo(function MemoryFactCardItem({
  fact,
  archived = false,
  busy,
  editing,
  editDraft,
  entityToProject,
  theme,
  t,
  onTogglePin,
  onStartEdit,
  onChangeDraft,
  onSaveEdit,
  onCancelEdit,
  onArchive,
  onRestore,
  onForget,
}: {
  fact: MemoryFact;
  archived?: boolean;
  busy: boolean;
  editing: boolean;
  editDraft: string;
  entityToProject: ReadonlyMap<string, string>;
  theme: PluginTheme;
  t: TranslateFn;
  onTogglePin?: (fact: MemoryFact) => void;
  onStartEdit?: (fact: MemoryFact) => void;
  onChangeDraft?: (text: string) => void;
  onSaveEdit?: (fact: MemoryFact) => void;
  onCancelEdit?: () => void;
  onArchive?: (fact: MemoryFact) => void;
  onRestore?: (fact: MemoryFact) => void;
  onForget?: (fact: MemoryFact) => void;
}) {
  const resolvedProject =
    fact.projectKey ||
    fact.entities
      .map((e) => entityToProject.get(e.trim().toLowerCase()))
      .find((p): p is string => Boolean(p));
  const projectLower = resolvedProject?.trim().toLowerCase();
  const seenEntities = new Set<string>();
  const entityTags: string[] = [];
  for (const rawEntity of fact.entities) {
    const clean = rawEntity.trim();
    const lower = clean.toLowerCase();
    if (!clean || lower === projectLower || seenEntities.has(lower)) continue;
    seenEntities.add(lower);
    entityTags.push(clean);
    if (entityTags.length >= 6) break;
  }

  return (
    <DrawerInsetCard
      theme={theme}
      surface="surface2"
      dimmed={busy}
      style={
        !archived && fact.pinned
          ? { borderColor: theme.colors.accent }
          : undefined
      }
    >
      <View style={drawerStyles.rowWrapGap6}>
        {!archived && fact.pinned ? (
          <PillBadge
            theme={theme}
            surface="surface1"
            icon="Pin"
            bold
            color={theme.colors.accent}
            label={t("memoryFactPinnedBadge")}
          />
        ) : null}
        <PillBadge
          theme={theme}
          surface="surface1"
          bold
          color={archived ? theme.colors.foregroundMuted : theme.colors.accent}
          label={t(FACT_CATEGORY_KEYS[fact.category])}
        />
        {resolvedProject ? (
          <PillBadge
            theme={theme}
            surface="surface1"
            icon="Folder"
            maxWidthFull
            label={resolvedProject}
          />
        ) : null}
      </View>

      {editing ? (
        <View style={{ gap: 6 }}>
          <TextInput
            value={editDraft}
            onChangeText={(txt) => onChangeDraft?.(txt)}
            multiline
            maxLength={500}
            placeholder={t("memoryFactEditPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              localStyles.editInput,
              {
                borderColor: theme.colors.accent,
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          />
          <View style={drawerStyles.rowWrapGap6}>
            <SmallBtn
              theme={theme}
              icon="Check"
              bold
              color={theme.colors.accent}
              surface="surface1"
              disabled={busy}
              busy={busy}
              style={localStyles.actionBtnCompact}
              label={t("memoryFactEditSave")}
              onPress={() => onSaveEdit?.(fact)}
            />
            <SmallBtn
              theme={theme}
              color={theme.colors.foregroundMuted}
              surface="surface1"
              disabled={busy}
              style={localStyles.actionBtnCompact}
              label={t("memoryFactEditCancel")}
              onPress={() => onCancelEdit?.()}
            />
          </View>
        </View>
      ) : (
        <Text
          style={[
            drawerStyles.text12,
            {
              color: archived
                ? theme.colors.foregroundMuted
                : theme.colors.foreground,
            },
          ]}
        >
          {fact.fact}
        </Text>
      )}

      {entityTags.length > 0 ? (
        <View style={drawerStyles.rowWrapGap6}>
          {entityTags.map((entity) => (
            <PillBadge
              key={entity}
              theme={theme}
              surface="surface1"
              label={entity}
            />
          ))}
        </View>
      ) : null}

      {!editing ? (
        <View style={drawerStyles.rowWrapGap6}>
          {archived ? (
            <>
              <SmallBtn
                theme={theme}
                icon="RotateCcw"
                color={theme.colors.accent}
                surface="surface1"
                disabled={busy}
                busy={busy}
                style={localStyles.actionBtnCompact}
                label={t("memoryFactRestore")}
                onPress={() => onRestore?.(fact)}
              />
              <SmallBtn
                theme={theme}
                icon="Trash2"
                color={theme.colors.statusDanger}
                surface="surface1"
                disabled={busy}
                busy={busy}
                accessibilityLabel={t("memoryFactForgetA11y", { fact: fact.fact })}
                style={localStyles.actionBtnCompact}
                label={t(busy ? "memoryFactForgetting" : "memoryFactPurge")}
                onPress={() => onForget?.(fact)}
              />
            </>
          ) : (
            <>
              <SmallBtn
                theme={theme}
                icon="Pin"
                color={fact.pinned ? theme.colors.accent : theme.colors.foregroundMuted}
                surface="surface1"
                disabled={busy}
                busy={busy}
                style={localStyles.actionBtnCompact}
                label={t(fact.pinned ? "memoryFactUnpin" : "memoryFactPin")}
                onPress={() => onTogglePin?.(fact)}
              />
              <SmallBtn
                theme={theme}
                icon="Pencil"
                color={theme.colors.foregroundMuted}
                surface="surface1"
                disabled={busy}
                style={localStyles.actionBtnCompact}
                label={t("memoryFactEdit")}
                onPress={() => onStartEdit?.(fact)}
              />
              <SmallBtn
                theme={theme}
                icon="Archive"
                color={theme.colors.foregroundMuted}
                surface="surface1"
                disabled={busy}
                busy={busy}
                style={localStyles.actionBtnCompact}
                label={t("memoryFactArchive")}
                onPress={() => onArchive?.(fact)}
              />
            </>
          )}
        </View>
      ) : null}
    </DrawerInsetCard>
  );
});

const RememberedFactsCard = memo(function RememberedFactsCard({
  theme,
  t,
}: {
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const toast = useToast();
  const listMemoryFacts = useRpc(listMemoryFactsRpc);
  const updateMemoryFact = useRpc(updateMemoryFactRpc);
  const deleteMemoryFact = useRpc(deleteMemoryFactRpc);
  const cached = useMemoryFactsCache();

  const [search, setSearch] = useState("");
  const [searchResult, setSearchResult] = useState<{
    query: string;
    facts: MemoryFact[];
    edges: MemoryEdge[];
  } | null>(null);
  const [loading, setLoading] = useState(!cached.loaded);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");

  const [showArchived, setShowArchived] = useState(false);
  const [archivedFacts, setArchivedFacts] = useState<MemoryFact[]>([]);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [archivedLoaded, setArchivedLoaded] = useState(false);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const cachedLoadedRef = useRef(cached.loaded);
  cachedLoadedRef.current = cached.loaded;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setFactBusy = useCallback((id: string, active: boolean) => {
    setBusyIds((prev) => {
      if (active) return { ...prev, [id]: true };
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const fetchArchivedFacts = useCallback(async () => {
    setArchivedLoading(true);
    try {
      const res = await listMemoryFacts({
        includeArchived: true,
        limit: MEMORY_FACTS_FETCH_LIMIT,
      });
      if (!mountedRef.current) return;
      setArchivedFacts(res.facts.filter((f) => Boolean(f.archivedAt)));
      setArchivedLoaded(true);
    } catch {
      if (mountedRef.current) toast.error(t("memoryFactsLoadFailed"));
    } finally {
      if (mountedRef.current) setArchivedLoading(false);
    }
  }, [listMemoryFacts, t, toast]);

  const fetchFacts = useCallback(
    async (query: string, opts?: { manual?: boolean }) => {
      const cleanQuery = query.trim();
      const seq = ++requestSeqRef.current;
      if (opts?.manual) setRefreshing(true);
      else if (!cleanQuery && !cachedLoadedRef.current) setLoading(true);
      setLoadFailed(false);

      try {
        const res = await listMemoryFacts({
          ...(cleanQuery ? { query: cleanQuery } : {}),
          limit: MEMORY_FACTS_FETCH_LIMIT,
        });
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        if (!cleanQuery) {
          setMemoryFactsCache(res.facts, res.edges, res.archivedCount);
          setSearchResult(null);
        } else {
          setSearchResult({
            query: cleanQuery,
            facts: sortPinnedFirst(res.facts),
            edges: res.edges,
          });
        }
        if (opts?.manual && showArchived) {
          void fetchArchivedFacts();
        }
      } catch {
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        setLoadFailed(true);
      } finally {
        if (mountedRef.current && seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [fetchArchivedFacts, listMemoryFacts, showArchived],
  );

  // Lazy load on mount and debounced server query when searching
  useEffect(() => {
    const trimmed = search.trim();
    if (!trimmed) {
      setSearchResult(null);
      void fetchFacts("");
      return;
    }
    const timer = setTimeout(() => {
      void fetchFacts(trimmed);
    }, MEMORY_FACTS_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [fetchFacts, search]);

  const trimmedQuery = search.trim();

  const { visibleFacts, activeEdges } = useMemo(() => {
    if (!trimmedQuery) {
      return { visibleFacts: sortPinnedFirst(cached.facts), activeEdges: cached.edges };
    }
    if (searchResult && searchResult.query === trimmedQuery) {
      return {
        visibleFacts: sortPinnedFirst(searchResult.facts),
        activeEdges: searchResult.edges,
      };
    }
    const lower = trimmedQuery.toLowerCase();
    const localFiltered = cached.facts.filter((f) => {
      if (f.fact.toLowerCase().includes(lower)) return true;
      if (f.projectKey && f.projectKey.toLowerCase().includes(lower)) return true;
      return f.entities.some((e) => e.toLowerCase().includes(lower));
    });
    return { visibleFacts: sortPinnedFirst(localFiltered), activeEdges: cached.edges };
  }, [cached.edges, cached.facts, searchResult, trimmedQuery]);

  const entityToProject = useMemo(() => {
    const map = new Map<string, string>();
    for (const edge of activeEdges) {
      if (!edge.projectKey) continue;
      const fromKey = edge.fromEntity.trim().toLowerCase();
      const toKey = edge.toEntity.trim().toLowerCase();
      if (fromKey && !map.has(fromKey)) map.set(fromKey, edge.projectKey);
      if (toKey && !map.has(toKey)) map.set(toKey, edge.projectKey);
    }
    return map;
  }, [activeEdges]);

  const applySearchResultUpdate = useCallback((updated: MemoryFact) => {
    setSearchResult((prev) => {
      if (!prev) return prev;
      const rest = prev.facts.filter((item) => item.id !== updated.id);
      const nextFacts = updated.archivedAt ? rest : sortPinnedFirst([updated, ...rest]);
      return { ...prev, facts: nextFacts };
    });
  }, []);

  const handleTogglePin = useCallback(
    async (fact: MemoryFact) => {
      if (busyIds[fact.id]) return;
      setFactBusy(fact.id, true);
      try {
        const nextPinned = !fact.pinned;
        const res = await updateMemoryFact({ id: fact.id, pinned: nextPinned });
        if (!mountedRef.current) return;
        if (!res.ok || !res.fact) {
          toast.error(t("memoryFactUpdateFailed"));
          return;
        }
        upsertMemoryFactInCache(res.fact, res.archivedCount);
        applySearchResultUpdate(res.fact);
        toast.show(
          t(nextPinned ? "memoryFactPinnedToast" : "memoryFactUnpinnedToast"),
          { variant: "success" },
        );
      } catch {
        if (mountedRef.current) toast.error(t("memoryFactUpdateFailed"));
      } finally {
        if (mountedRef.current) setFactBusy(fact.id, false);
      }
    },
    [applySearchResultUpdate, busyIds, setFactBusy, t, toast, updateMemoryFact],
  );

  const handleStartEdit = useCallback((fact: MemoryFact) => {
    setEditingId(fact.id);
    setEditDraft(fact.fact);
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingId(null);
    setEditDraft("");
  }, []);

  const handleSaveEdit = useCallback(
    async (fact: MemoryFact) => {
      if (busyIds[fact.id]) return;
      const trimmed = editDraft.trim();
      if (!trimmed) {
        toast.error(t("memoryFactEditEmpty"));
        return;
      }
      if (trimmed === fact.fact.trim()) {
        setEditingId(null);
        setEditDraft("");
        return;
      }
      setFactBusy(fact.id, true);
      try {
        const res = await updateMemoryFact({ id: fact.id, content: trimmed });
        if (!mountedRef.current) return;
        if (!res.ok || !res.fact) {
          toast.error(t("memoryFactUpdateFailed"));
          return;
        }
        upsertMemoryFactInCache(res.fact, res.archivedCount);
        applySearchResultUpdate(res.fact);
        setEditingId(null);
        setEditDraft("");
        toast.show(t("memoryFactUpdatedToast"), { variant: "success" });
      } catch {
        if (mountedRef.current) toast.error(t("memoryFactUpdateFailed"));
      } finally {
        if (mountedRef.current) setFactBusy(fact.id, false);
      }
    },
    [
      applySearchResultUpdate,
      busyIds,
      editDraft,
      setFactBusy,
      t,
      toast,
      updateMemoryFact,
    ],
  );

  const handleArchive = useCallback(
    async (fact: MemoryFact) => {
      if (busyIds[fact.id]) return;
      setFactBusy(fact.id, true);
      try {
        const res = await updateMemoryFact({ id: fact.id, archived: true });
        if (!mountedRef.current) return;
        if (!res.ok || !res.fact) {
          toast.error(t("memoryFactUpdateFailed"));
          return;
        }
        upsertMemoryFactInCache(res.fact, res.archivedCount);
        applySearchResultUpdate(res.fact);
        if (editingId === fact.id) {
          setEditingId(null);
          setEditDraft("");
        }
        if (archivedLoaded) {
          setArchivedFacts((prev) => [
            res.fact!,
            ...prev.filter((item) => item.id !== res.fact!.id),
          ]);
        }
        toast.show(t("memoryFactArchivedToast"), { variant: "success" });
      } catch {
        if (mountedRef.current) toast.error(t("memoryFactUpdateFailed"));
      } finally {
        if (mountedRef.current) setFactBusy(fact.id, false);
      }
    },
    [
      applySearchResultUpdate,
      archivedLoaded,
      busyIds,
      editingId,
      setFactBusy,
      t,
      toast,
      updateMemoryFact,
    ],
  );

  const handleRestore = useCallback(
    async (fact: MemoryFact) => {
      if (busyIds[fact.id]) return;
      setFactBusy(fact.id, true);
      try {
        const res = await updateMemoryFact({ id: fact.id, archived: false });
        if (!mountedRef.current) return;
        if (!res.ok || !res.fact) {
          toast.error(t("memoryFactUpdateFailed"));
          return;
        }
        upsertMemoryFactInCache(res.fact, res.archivedCount);
        setArchivedFacts((prev) => prev.filter((item) => item.id !== fact.id));
        toast.show(t("memoryFactRestoredToast"), { variant: "success" });
      } catch {
        if (mountedRef.current) toast.error(t("memoryFactUpdateFailed"));
      } finally {
        if (mountedRef.current) setFactBusy(fact.id, false);
      }
    },
    [busyIds, setFactBusy, t, toast, updateMemoryFact],
  );

  const handleForgetArchived = useCallback(
    async (fact: MemoryFact) => {
      if (busyIds[fact.id]) return;
      setFactBusy(fact.id, true);
      try {
        const res = await deleteMemoryFact({ id: fact.id });
        if (!mountedRef.current) return;
        if (!res.ok) {
          toast.error(t("memoryFactDeleteFailed"));
          return;
        }
        removeMemoryFactFromCache(fact.id, { fromArchived: true });
        setArchivedFacts((prev) => prev.filter((item) => item.id !== fact.id));
        toast.show(t("memoryFactDeletedToast"), { variant: "success" });
      } catch {
        if (mountedRef.current) toast.error(t("memoryFactDeleteFailed"));
      } finally {
        if (mountedRef.current) setFactBusy(fact.id, false);
      }
    },
    [busyIds, deleteMemoryFact, setFactBusy, t, toast],
  );

  const handleToggleArchived = useCallback(() => {
    setShowArchived((prev) => {
      const next = !prev;
      if (next && !archivedLoaded && !archivedLoading) {
        void fetchArchivedFacts();
      }
      return next;
    });
  }, [archivedLoaded, archivedLoading, fetchArchivedFacts]);

  const totalBadgeCount = visibleFacts.length;
  const displayedArchivedCount = archivedLoaded
    ? archivedFacts.length
    : cached.archivedCount;

  return (
    <DrawerCard theme={theme} gap={10}>
      <View style={drawerStyles.rowBetween}>
        <View style={[drawerStyles.rowCenterGap6, drawerStyles.flex1]}>
          <Text style={[drawerStyles.title14, { color: theme.colors.foreground }]}>
            {t("memoryFactsTitle")}
          </Text>
          {cached.loaded || totalBadgeCount > 0 ? (
            <PillBadge
              theme={theme}
              bold
              label={t("memoryFactsCount", { count: totalBadgeCount })}
            />
          ) : null}
        </View>
        <SmallBtn
          theme={theme}
          icon="RefreshCw"
          iconSize={12}
          color={theme.colors.foregroundMuted}
          surface="transparent"
          bold
          disabled={refreshing}
          busy={refreshing}
          label={t(refreshing ? "memoryFactsRefreshing" : "memoryFactsRefresh")}
          onPress={() => void fetchFacts(search, { manual: true })}
        />
      </View>

      <DrawerSearchBox
        value={search}
        onChangeText={setSearch}
        placeholder={t("memoryFactsSearchPlaceholder")}
        theme={theme}
        surface="surface2"
      />

      {loading && visibleFacts.length === 0 ? (
        <Text style={[drawerStyles.text12, { color: theme.colors.foregroundMuted }]}>
          {t("memoryFactsLoading")}
        </Text>
      ) : loadFailed && visibleFacts.length === 0 ? (
        <View style={[drawerStyles.rowBetween, { paddingVertical: 4 }]}>
          <Text
            style={[
              drawerStyles.text12,
              drawerStyles.flex1,
              { color: theme.colors.foregroundMuted },
            ]}
          >
            {t("memoryFactsLoadFailed")}
          </Text>
          <SmallBtn
            theme={theme}
            bold
            color={theme.colors.accent}
            label={t("memoryFactsRetry")}
            onPress={() => void fetchFacts(search, { manual: true })}
          />
        </View>
      ) : visibleFacts.length === 0 ? (
        <Text style={[drawerStyles.text12, { color: theme.colors.foregroundMuted }]}>
          {trimmedQuery ? t("memoryFactsNoMatch") : t("memoryFactsEmpty")}
        </Text>
      ) : (
        <View style={{ gap: 8 }}>
          {visibleFacts.map((fact) => (
            <MemoryFactCardItem
              key={fact.id}
              fact={fact}
              busy={Boolean(busyIds[fact.id])}
              editing={editingId === fact.id}
              editDraft={editingId === fact.id ? editDraft : fact.fact}
              entityToProject={entityToProject}
              theme={theme}
              t={t}
              onTogglePin={(item) => void handleTogglePin(item)}
              onStartEdit={handleStartEdit}
              onChangeDraft={setEditDraft}
              onSaveEdit={(item) => void handleSaveEdit(item)}
              onCancelEdit={handleCancelEdit}
              onArchive={(item) => void handleArchive(item)}
            />
          ))}
        </View>
      )}

      {displayedArchivedCount > 0 || showArchived ? (
        <View
          style={[
            localStyles.archivedDivider,
            { borderTopColor: theme.colors.border },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showArchived }}
            onPress={handleToggleArchived}
            style={[
              drawerStyles.rowCenterGap6,
              { alignSelf: "flex-start", paddingVertical: 2 },
            ]}
          >
            <Icon
              name={showArchived ? "ChevronUp" : "ChevronDown"}
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text
              style={[
                drawerStyles.text12Semi,
                { color: theme.colors.foregroundMuted },
              ]}
            >
              {t("memoryFactArchivedToggle", { count: displayedArchivedCount })}
            </Text>
          </Pressable>

          {showArchived ? (
            archivedLoading && archivedFacts.length === 0 ? (
              <Text
                style={[drawerStyles.text12, { color: theme.colors.foregroundMuted }]}
              >
                {t("memoryFactArchivedLoading")}
              </Text>
            ) : archivedFacts.length === 0 ? (
              <Text
                style={[drawerStyles.text12, { color: theme.colors.foregroundMuted }]}
              >
                {t("memoryFactArchivedEmpty")}
              </Text>
            ) : (
              <View style={{ gap: 8 }}>
                {archivedFacts.map((fact) => (
                  <MemoryFactCardItem
                    key={fact.id}
                    fact={fact}
                    archived
                    busy={Boolean(busyIds[fact.id])}
                    editing={false}
                    editDraft={fact.fact}
                    entityToProject={entityToProject}
                    theme={theme}
                    t={t}
                    onRestore={(item) => void handleRestore(item)}
                    onForget={(item) => void handleForgetArchived(item)}
                  />
                ))}
              </View>
            )
          ) : null}
        </View>
      ) : null}
    </DrawerCard>
  );
});

export const MemoryDrawerSection = memo(function MemoryDrawerSection({
  theme,
  t,
  onOpenMemoryModal,
}: {
  theme: PluginTheme;
  t: TranslateFn;
  onOpenMemoryModal: () => void;
}) {
  const slice = useBotSelector((s) => ({
    memoryContent: s.memoryContent,
    memoryPath: s.memoryPath,
  }));
  const [expanded, setExpanded] = useState(false);

  const { previewMd, totalLines, isTruncated } = useMemo(() => {
    const raw = slice.memoryContent.trim();
    if (!raw) {
      return {
        previewMd: "*Memory is currently empty.*",
        totalLines: 0,
        isTruncated: false,
      };
    }
    const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim() || raw;
    const lines = body.split("\n");
    if (lines.length <= 20) {
      return { previewMd: body, totalLines: lines.length, isTruncated: false };
    }
    return {
      previewMd: lines.slice(0, 18).join("\n"),
      totalLines: lines.length,
      isTruncated: true,
    };
  }, [slice.memoryContent]);

  return (
    <View style={{ gap: 12 }}>
      <DrawerCard theme={theme} gap={10}>
        <View style={drawerStyles.rowBetween}>
          <View style={drawerStyles.flex1Gap2}>
            <Text style={[drawerStyles.title14, { color: theme.colors.foreground }]}>
              {t("memorySectionTitle")}
            </Text>
            <Text
              selectable
              style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}
            >
              {shortenPathForDisplay(slice.memoryPath)}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={onOpenMemoryModal}
            style={[drawerStyles.primaryBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Icon name="Pencil" size={12} color={theme.colors.accentForeground} />
            <Text style={[drawerStyles.text12Bold, { color: theme.colors.accentForeground }]}>
              {t("editMemory")}
            </Text>
          </Pressable>
        </View>

        <Markdown>
          {expanded || !isTruncated ? slice.memoryContent || previewMd : previewMd}
        </Markdown>

        {isTruncated ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setExpanded((v) => !v)}
            style={drawerStyles.rowCenterGap6}
          >
            <Icon
              name={expanded ? "ChevronUp" : "ChevronDown"}
              size={13}
              color={theme.colors.accent}
            />
            <Text style={[drawerStyles.text12Semi, { color: theme.colors.accent }]}>
              {expanded
                ? t("memoryCollapse")
                : t("memoryExpandAll", { lines: totalLines })}
            </Text>
          </Pressable>
        ) : null}
      </DrawerCard>

      <RememberedFactsCard theme={theme} t={t} />
    </View>
  );
});
