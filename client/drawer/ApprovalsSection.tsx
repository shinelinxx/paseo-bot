import { memo, useMemo } from "react";
import { Text, View } from "react-native";
import type { ApprovalItem } from "../../shared/contracts";
import type { TranslateFn } from "../ConsoleModals";
import type { RelativeTimeLabels } from "../helpers";
import { InlineApprovalCard } from "../InlineApprovalCard";
import { useBotSelector } from "../store";
import { DrawerEmptyBox, drawerStyles, type PluginTheme } from "./shared";

export const ApprovalsDrawerSection = memo(function ApprovalsDrawerSection({
  theme,
  timeLabels,
  t,
  onOpenAgent,
}: {
  theme: PluginTheme;
  timeLabels: RelativeTimeLabels;
  t: TranslateFn;
  onOpenAgent: (agentId: string) => void;
}) {
  const approvals = useBotSelector((s) => s.approvals);

  const { pending, resolved } = useMemo(() => {
    const pend: ApprovalItem[] = [];
    const res: ApprovalItem[] = [];
    for (const a of approvals) {
      if (a.status === "pending") pend.push(a);
      else if (res.length < 15) res.push(a);
    }
    return { pending: pend, resolved: res };
  }, [approvals]);

  return (
    <View style={{ gap: 12 }}>
      {pending.length === 0 ? (
        <DrawerEmptyBox theme={theme} text={t("emptyApprovals")} />
      ) : (
        pending.map((apr) => (
          <InlineApprovalCard
            key={apr.id}
            approval={apr}
            inDrawer
            timeLabels={timeLabels}
            theme={theme}
            t={t}
            onOpenAgent={onOpenAgent}
          />
        ))
      )}

      {resolved.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text style={[drawerStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("resolvedApprovalsTitle")}
          </Text>
          {resolved.map((apr) => (
            <InlineApprovalCard
              key={apr.id}
              approval={apr}
              inDrawer
              timeLabels={timeLabels}
              theme={theme}
              t={t}
              onOpenAgent={onOpenAgent}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
});
