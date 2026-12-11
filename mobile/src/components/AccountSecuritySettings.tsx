import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { useSyncVerifiedEmail } from "@/api/hooks";
import {
  changePassword,
  confirmEmailChange,
  refreshAuthenticatedSession,
  requestEmailChange,
} from "@/auth/cognito";
import { useAuthStore } from "@/auth/store";
import { GoldButton } from "@/components/GoldButton";
import { emailAddressError, emailChangeErrorMessage, passwordChangeErrorMessage } from "@/lib/accountSecurity";
import { passwordIssues } from "@/lib/passwordStrength";
import { tokens } from "@/theme/tokens";
import { useTheme } from "@/theme/useTheme";

type EmailStep = "edit" | "verify" | "sync";

export function AccountSecuritySettings({ email }: { email: string }) {
  const t = useTheme();
  const sessionEmail = useAuthStore((state) => state.email);
  const syncVerifiedEmail = useSyncVerifiedEmail();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordMessage, setPasswordMessage] = useState("");
  const [passwordError, setPasswordError] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [emailStep, setEmailStep] = useState<EmailStep>("edit");
  const [emailDraft, setEmailDraft] = useState("");
  const [pendingEmail, setPendingEmail] = useState("");
  const [verificationCode, setVerificationCode] = useState("");
  const [emailMessage, setEmailMessage] = useState("");
  const [emailError, setEmailError] = useState(false);
  const [changingEmail, setChangingEmail] = useState(false);

  const passwordIssueList = passwordIssues(newPassword);

  async function submitPasswordChange() {
    if (!currentPassword || changingPassword) return;
    if (passwordIssueList.length > 0) {
      setPasswordError(true);
      setPasswordMessage(`Your new password still needs: ${passwordIssueList.join(", ")}.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError(true);
      setPasswordMessage("The new passwords do not match.");
      return;
    }

    setChangingPassword(true);
    setPasswordMessage("");
    setPasswordError(false);
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordMessage("Password changed.");
    } catch (error) {
      setPasswordError(true);
      setPasswordMessage(passwordChangeErrorMessage(error));
    } finally {
      setChangingPassword(false);
    }
  }

  async function requestEmailVerification() {
    if (changingEmail) return;
    const issue = emailAddressError(emailDraft, email);
    if (issue) {
      setEmailError(true);
      setEmailMessage(issue);
      return;
    }

    const normalizedEmail = emailDraft.trim().toLowerCase();
    setChangingEmail(true);
    setEmailMessage("");
    setEmailError(false);
    try {
      await requestEmailChange(normalizedEmail);
      setPendingEmail(normalizedEmail);
      setEmailStep("verify");
      setEmailMessage(`Enter the verification code sent to ${normalizedEmail}.`);
    } catch (error) {
      setEmailError(true);
      setEmailMessage(emailChangeErrorMessage(error));
    } finally {
      setChangingEmail(false);
    }
  }

  async function syncEmailAfterVerification(expectedEmail = pendingEmail || undefined) {
    setChangingEmail(true);
    setEmailMessage("");
    setEmailError(false);
    try {
      const identity = await refreshAuthenticatedSession();
      const verifiedEmail = identity.email.trim().toLowerCase();
      if (!verifiedEmail || (expectedEmail && verifiedEmail !== expectedEmail)) {
        throw new Error("The verified address has not appeared in the account session yet.");
      }

      const updatedMe = await syncVerifiedEmail.mutateAsync();
      if (updatedMe.email.trim().toLowerCase() !== verifiedEmail) {
        throw new Error("The verified address has not appeared in the account record yet.");
      }

      useAuthStore.setState({ email: updatedMe.email });
      setEmailDraft("");
      setPendingEmail("");
      setVerificationCode("");
      setEmailStep("edit");
      setEmailMessage("Email address changed.");
    } catch {
      setEmailStep("sync");
      setEmailError(true);
      setEmailMessage(
        "Your email is verified, but your account has not synced yet. Retry the sync or contact support.",
      );
    } finally {
      setChangingEmail(false);
    }
  }

  async function verifyEmailCode() {
    if (changingEmail) return;
    const code = verificationCode.trim();
    if (!code) {
      setEmailError(true);
      setEmailMessage("Enter the verification code from your email.");
      return;
    }

    setChangingEmail(true);
    setEmailMessage("");
    setEmailError(false);
    try {
      await confirmEmailChange(code);
      setEmailStep("sync");
      await syncEmailAfterVerification();
    } catch (error) {
      setEmailError(true);
      setEmailMessage(emailChangeErrorMessage(error));
    } finally {
      setChangingEmail(false);
    }
  }

  function startAnotherEmailChange() {
    if (changingEmail) return;
    setEmailStep("edit");
    setEmailDraft("");
    setPendingEmail("");
    setVerificationCode("");
    setEmailMessage("");
    setEmailError(false);
  }

  return (
    <View style={[styles.card, { borderColor: t.line, backgroundColor: t.surface }]}>
      <View style={styles.heading}>
        <Ionicons name="lock-closed-outline" size={18} color={t.accent} />
        <Text accessibilityRole="header" style={[styles.title, { color: t.text }]}>
          Account and security
        </Text>
      </View>

      <View style={styles.section}>
        <Text accessibilityRole="header" style={[styles.sectionTitle, { color: t.text }]}>
          Change password
        </Text>
        <Text style={[styles.description, { color: t.subtext }]}>
          Use your current password and choose a new password with at least 8 characters, including
          uppercase, lowercase, and a number.
        </Text>
        <TextInput
          accessibilityLabel="Current password"
          autoCapitalize="none"
          autoComplete="current-password"
          autoCorrect={false}
          editable={!changingPassword}
          onChangeText={setCurrentPassword}
          placeholder="Current password"
          placeholderTextColor={t.subtext}
          secureTextEntry
          style={[styles.input, { backgroundColor: t.inset, borderColor: t.line, color: t.text }]}
          textContentType="password"
          value={currentPassword}
        />
        <TextInput
          accessibilityLabel="New password"
          autoCapitalize="none"
          autoComplete="new-password"
          autoCorrect={false}
          editable={!changingPassword}
          onChangeText={setNewPassword}
          placeholder="New password"
          placeholderTextColor={t.subtext}
          secureTextEntry
          style={[styles.input, { backgroundColor: t.inset, borderColor: t.line, color: t.text }]}
          textContentType="newPassword"
          value={newPassword}
        />
        <TextInput
          accessibilityLabel="Confirm new password"
          autoCapitalize="none"
          autoComplete="new-password"
          autoCorrect={false}
          editable={!changingPassword}
          onChangeText={setConfirmPassword}
          onSubmitEditing={() => void submitPasswordChange()}
          placeholder="Confirm new password"
          placeholderTextColor={t.subtext}
          returnKeyType="done"
          secureTextEntry
          style={[styles.input, { backgroundColor: t.inset, borderColor: t.line, color: t.text }]}
          textContentType="newPassword"
          value={confirmPassword}
        />
        {passwordMessage ? (
          <Text
            accessibilityLiveRegion="polite"
            accessibilityRole={passwordError ? "alert" : undefined}
            style={[styles.message, { color: passwordError ? t.danger : t.accent }]}
          >
            {passwordMessage}
          </Text>
        ) : null}
        <GoldButton
          label="Update password"
          onPress={() => void submitPasswordChange()}
          disabled={!currentPassword || !newPassword || !confirmPassword}
          busy={changingPassword}
        />
      </View>

      <View style={[styles.section, styles.emailSection, { borderTopColor: t.line }]}>
        <Text accessibilityRole="header" style={[styles.sectionTitle, { color: t.text }]}>
          Email address
        </Text>
        <Text style={[styles.description, { color: t.subtext }]}>
          Current email: {email || "Unavailable"}. We will send a verification code to the new
          address; your current email stays active until verification succeeds.
        </Text>
        {emailStep === "edit" &&
        sessionEmail?.trim().toLowerCase() !== email.trim().toLowerCase() ? (
          <View style={styles.section}>
            <Text style={[styles.description, { color: t.subtext }]}>
              Your signed-in email is different from the address saved to your NILTV account.
              If you already verified this change, sync it here.
            </Text>
            <GoldButton
              label="Sync verified email"
              onPress={() =>
                void syncEmailAfterVerification(sessionEmail?.trim().toLowerCase())
              }
              busy={changingEmail}
            />
          </View>
        ) : null}
        {emailStep === "edit" ? (
          <>
            <TextInput
              accessibilityLabel="New email address"
              autoCapitalize="none"
              autoComplete="email"
              autoCorrect={false}
              editable={!changingEmail}
              keyboardType="email-address"
              onChangeText={setEmailDraft}
              placeholder="New email address"
              placeholderTextColor={t.subtext}
              returnKeyType="done"
              style={[styles.input, { backgroundColor: t.inset, borderColor: t.line, color: t.text }]}
              textContentType="emailAddress"
              value={emailDraft}
            />
            <GoldButton
              label="Send verification code"
              onPress={() => void requestEmailVerification()}
              disabled={!emailDraft.trim()}
              busy={changingEmail}
            />
          </>
        ) : emailStep === "verify" ? (
          <>
            <TextInput
              accessibilityLabel="Email verification code"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!changingEmail}
              keyboardType="number-pad"
              onChangeText={setVerificationCode}
              onSubmitEditing={() => void verifyEmailCode()}
              placeholder="Verification code"
              placeholderTextColor={t.subtext}
              returnKeyType="done"
              style={[styles.input, { backgroundColor: t.inset, borderColor: t.line, color: t.text }]}
              textContentType="oneTimeCode"
              value={verificationCode}
            />
            <Text style={[styles.description, { color: t.subtext }]}>
              Check the inbox for {pendingEmail}.
            </Text>
            <GoldButton
              label="Verify email"
              onPress={() => void verifyEmailCode()}
              disabled={!verificationCode.trim()}
              busy={changingEmail}
            />
            <Pressable
              accessibilityRole="button"
              disabled={changingEmail}
              onPress={startAnotherEmailChange}
              style={({ pressed }) => [styles.cancel, { opacity: pressed ? 0.7 : 1 }]}
            >
              <Text style={[styles.cancelLabel, { color: t.subtext }]}>Use a different email</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Text style={[styles.description, { color: t.subtext }]}>
              Your sign-in provider has verified {pendingEmail}. Retry syncing the verified address
              to your NILTV account.
            </Text>
            <GoldButton
              label="Retry email sync"
              onPress={() => void syncEmailAfterVerification()}
              busy={changingEmail}
            />
          </>
        )}
        {emailMessage ? (
          <Text
            accessibilityLiveRegion="polite"
            accessibilityRole={emailError ? "alert" : undefined}
            style={[styles.message, { color: emailError ? t.danger : t.accent }]}
          >
            {emailMessage}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: tokens.radius,
    padding: tokens.spacing.md,
    gap: tokens.spacing.md,
  },
  heading: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
  },
  title: {
    fontFamily: tokens.font.bold,
    fontSize: tokens.text.section,
  },
  section: {
    gap: tokens.spacing.sm,
  },
  emailSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: tokens.spacing.md,
  },
  sectionTitle: {
    fontFamily: tokens.font.semibold,
    fontSize: tokens.text.body,
  },
  description: {
    fontFamily: tokens.font.regular,
    fontSize: tokens.text.meta,
    lineHeight: 19,
  },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: tokens.radius,
    paddingHorizontal: tokens.spacing.md,
    fontFamily: tokens.font.regular,
    fontSize: tokens.text.body,
  },
  message: {
    fontFamily: tokens.font.regular,
    fontSize: tokens.text.meta,
    lineHeight: 19,
  },
  cancel: {
    alignItems: "center",
    padding: tokens.spacing.sm,
  },
  cancelLabel: {
    fontFamily: tokens.font.semibold,
    fontSize: 14,
  },
});
