import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";

import {
  checkPasswordRules,
  PASSWORD_COLORS,
  passwordStrength,
  STRENGTH_META,
} from "@/lib/passwordStrength";
import { tokens } from "@/theme/tokens";
import { useTheme } from "@/theme/useTheme";

type PasswordInputProps = Omit<TextInputProps, "secureTextEntry" | "style"> & {
  /** Outer row style (spacing). The row draws the border and focus ring. */
  style?: StyleProp<ViewStyle>;
  disabled?: boolean;
};

/**
 * Password field with a Show / Hide text toggle inside its right edge. Each
 * field owns its visibility, so confirm fields toggle on their own and every
 * field starts hidden when it mounts.
 */
export function PasswordInput({
  style,
  disabled,
  onFocus,
  onBlur,
  editable,
  ...inputProps
}: PasswordInputProps) {
  const t = useTheme();
  const [visible, setVisible] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <View
      style={[
        styles.row,
        { borderColor: focused ? t.accent : t.line, backgroundColor: t.inset },
        style,
      ]}
    >
      <TextInput
        {...inputProps}
        style={[styles.input, { color: t.text }]}
        placeholderTextColor={t.subtext}
        secureTextEntry={!visible}
        autoCapitalize="none"
        autoCorrect={false}
        editable={editable ?? !disabled}
        onFocus={(e) => {
          setFocused(true);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          onBlur?.(e);
        }}
      />
      <Pressable
        onPress={() => setVisible((v) => !v)}
        accessibilityRole="button"
        accessibilityLabel={visible ? "Hide password" : "Show password"}
        accessibilityState={{ selected: visible, disabled: !!disabled }}
        disabled={disabled}
        style={styles.toggle}
      >
        <Text style={[styles.toggleLabel, { color: t.accent }]}>{visible ? "Hide" : "Show"}</Text>
      </Pressable>
    </View>
  );
}

/**
 * Strength meter (4 segments + label) above the requirements checklist.
 * Shown under every new-password field, before and while typing.
 */
export function PasswordRequirements({ password }: { password: string }) {
  const t = useTheme();
  const strength = passwordStrength(password);
  const meta = STRENGTH_META[strength];
  const rules = checkPasswordRules(password);
  return (
    <View style={styles.wrap}>
      <View style={styles.meter} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {[1, 2, 3, 4].map((i) => (
          <View
            key={i}
            style={[styles.segment, { backgroundColor: i <= meta.segments ? meta.color : t.line }]}
          />
        ))}
      </View>
      <Text
        style={[styles.strengthLabel, { color: t.text }]}
        accessibilityLiveRegion="polite"
        accessibilityLabel={`Password strength: ${strength}`}
      >
        {/* The word stays in the text color: yellow type would not read on the
            light theme. The segments carry the fixed color. */}
        Password strength: <Text style={styles.strengthValue}>{strength}</Text>
      </Text>
      <View style={styles.checkList}>
        {rules.map((rule) => (
          <RequirementRow key={rule.id} label={rule.label} met={rule.met} />
        ))}
      </View>
    </View>
  );
}

/** One checkbox-style row; also used for "Passwords match" under confirm fields. */
export function RequirementRow({ label, met }: { label: string; met: boolean }) {
  const color = met ? PASSWORD_COLORS.green : PASSWORD_COLORS.red;
  return (
    <View
      style={styles.checkRow}
      accessible
      accessibilityLabel={`${label}, ${met ? "met" : "not met"}`}
    >
      <Ionicons name={met ? "checkbox" : "square-outline"} size={18} color={color} />
      <Text style={[styles.checkLabel, { color }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 9,
    marginBottom: tokens.spacing.sm,
  },
  input: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 12,
    paddingHorizontal: 14,
    fontFamily: tokens.font.regular,
    fontSize: 15,
    // The wrapper row carries the focus ring; without this the web build adds
    // the browser's own outline around just the input, stopping at the toggle.
    outlineWidth: 0,
  },
  toggle: {
    minWidth: 56,
    minHeight: 44,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  toggleLabel: {
    fontFamily: tokens.font.bold,
    fontSize: 14,
  },
  wrap: {
    marginBottom: tokens.spacing.md,
  },
  meter: {
    flexDirection: "row",
    gap: 4,
    marginTop: 2,
  },
  segment: {
    flex: 1,
    height: 4,
    borderRadius: 2,
  },
  strengthLabel: {
    fontFamily: tokens.font.regular,
    fontSize: 13,
    marginTop: 6,
    marginBottom: 8,
  },
  strengthValue: {
    fontFamily: tokens.font.bold,
  },
  checkList: {
    gap: 6,
  },
  checkRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  checkLabel: {
    fontFamily: tokens.font.regular,
    fontSize: 13,
  },
});
