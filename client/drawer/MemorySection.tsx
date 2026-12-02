import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  deleteMemoryFactRpc,
  listMemoryFactsRpc,
  type MemoryEdge,
  type MemoryFact,
  type MemoryFactCategory,
} from "../../shared/contracts";
import type { TranslateFn } from "../ConsoleModals";
import { shortenPathForDisplay } from "../helpers";
import {
  removeMemoryFactFromCache,
  setMemoryFactsCache,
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

const RememberedFactsCard = memo(function RememberedFactsCard({
  theme,
  t,
}: {
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const toast = useToast();
  const listMemoryFacts = useRpc(listMemoryFactsRpc);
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
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});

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
          setMemoryFactsCache(res.facts, res.edges);
          setSearchResult(null);
        } else {
          setSearchResult({
            query: cleanQuery,
            facts: res.facts,
            edges: res.edges,
          });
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
    [listMemoryFacts],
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
      return { visibleFacts: cached.facts, activeEdges: cached.edges };
    }
    if (searchResult && searchResult.query === trimmedQuery) {
      return { visibleFacts: searchResult.facts, activeEdges: searchResult.edges };
    }
    const lower = trimmedQuery.toLowerCase();
    const localFiltered = cached.facts.filter((f) => {
      if (f.fact.toLowerCase().includes(lower)) return true;
      if (f.projectKey && f.projectKey.toLowerCase().includes(lower)) return true;
      return f.entities.some((e) => e.toLowerCase().includes(lower));
    });
    return { visibleFacts: localFiltered, activeEdges: cached.edges };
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

  const handleForget = useCallback(
    async (fact: MemoryFact) => {
      if (deletingIds[fact.id]) return;
      setDeletingIds((prev) => ({ ...prev, [fact.id]: true }));
      try {
        const res = await deleteMemoryFact({ id: fact.id });
        if (!mountedRef.current) return;
        if (!res.ok) {
          toast.error(t("memoryFactDeleteFailed"));
          return;
        }
        removeMemoryFactFromCache(fact.id);
        setSearchResult((prev) =>
          prev
            ? { ...prev, facts: prev.facts.filter((item) => item.id !== fact.id) }
            : prev,
        );
        toast.show(t("memoryFactDeletedToast"), { variant: "success" });
      } catch {
        if (mountedRef.current) {
          toast.error(t("memoryFactDeleteFailed"));
        }
      } finally {
        if (mountedRef.current) {
          setDeletingIds((prev) => {
            if (!prev[fact.id]) return prev;
            const next = { ...prev };
            delete next[fact.id];
            return next;
          });
        }
      }
    },
    [deleteMemoryFact, deletingIds, t, toast],
  );

  const totalBadgeCount = visibleFacts.length;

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
          {visibleFacts.map((fact) => {
            const isDeleting = Boolean(deletingIds[fact.id]);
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
                key={fact.id}
                theme={theme}
                surface="surface2"
                dimmed={isDeleting}
              >
                <View style={drawerStyles.rowBetween}>
                  <View style={[drawerStyles.rowWrapGap6, drawerStyles.flex1]}>
                    <PillBadge
                      theme={theme}
                      surface="surface1"
                      bold
                      color={theme.colors.accent}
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

                  <SmallBtn
                    theme={theme}
                    icon="Trash2"
                    color={theme.colors.statusDanger}
                    surface="surface1"
                    disabled={isDeleting}
                    busy={isDeleting}
                    hitSlop={6}
                    accessibilityLabel={t("memoryFactForgetA11y", { fact: fact.fact })}
                    style={{ paddingHorizontal: 8, paddingVertical: 3.5 }}
                    label={t(isDeleting ? "memoryFactForgetting" : "memoryFactForget")}
                    onPress={() => void handleForget(fact)}
                  />
                </View>

                <Text style={[drawerStyles.text12, { color: theme.colors.foreground }]}>
                  {fact.fact}
                </Text>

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
              </DrawerInsetCard>
            );
          })}
        </View>
      )}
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
