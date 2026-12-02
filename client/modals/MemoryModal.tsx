import { useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { saveMemoryRpc } from "../../shared/contracts";
import { isModifierSubmitKey } from "../helpers";
import { modalStyles, type PluginTheme, type TranslateFn } from "./shared";

export const MemoryEditorModal = memo(function MemoryEditorModal({
  initialContent,
  theme,
  t,
  onClose,
}: {
  initialContent: string;
  theme: PluginTheme;
  t: TranslateFn;
  onClose: () => void;
}) {
  const toast = useToast();
  const saveMemory = useRpc(saveMemoryRpc);
  const [memoryDraft, setMemoryDraft] = useState(initialContent);

  const handleSave = useCallback(async () => {
    try {
      await saveMemory({ content: memoryDraft });
      onClose();
      toast.show(t("memorySavedToast"), { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [memoryDraft, onClose, saveMemory, t, toast]);

  return (
    <Modal
      title={t("memorySectionTitle")}
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content>
        <View style={modalStyles.colGap12}>
          <TextInput
            value={memoryDraft}
            onChangeText={setMemoryDraft}
            onKeyPress={(e) => {
              if (isModifierSubmitKey(e)) void handleSave();
            }}
            multiline
            style={[
              modalStyles.memoryTextarea,
              {
                borderColor: theme.colors.border,
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface2,
              },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleSave()}
            style={[modalStyles.primaryFullBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Text style={[modalStyles.text14Bold, { color: theme.colors.accentForeground }]}>
              {t("saveMemory")}
            </Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
});
