function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const details = error as { code?: unknown; name?: unknown };
  if (typeof details.code === "string") return details.code;
  return typeof details.name === "string" ? details.name : "";
}

export function emailAddressError(value: string, currentEmail: string): string | null {
  const email = value.trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return "Enter a valid email address.";
  }
  if (email.toLowerCase() === currentEmail.trim().toLowerCase()) {
    return "Enter a different email address.";
  }
  return null;
}

export function passwordChangeErrorMessage(error: unknown): string {
  switch (errorCode(error)) {
    case "NotAuthorizedException":
      return "The current password is incorrect, or this account uses an external sign-in provider.";
    case "SessionExpiredException":
      return "Your session has expired. Sign in again to change your password.";
    case "InvalidPasswordException":
      return "The new password does not meet the account requirements.";
    case "LimitExceededException":
      return "Too many attempts. Wait a little while, then try again.";
    default:
      return "Could not change your password. Check your connection and try again.";
  }
}

export function emailChangeErrorMessage(error: unknown): string {
  switch (errorCode(error)) {
    case "AliasExistsException":
      return "That email address is already associated with another account.";
    case "CodeMismatchException":
      return "That verification code is incorrect. Check the email and try again.";
    case "ExpiredCodeException":
      return "That verification code has expired. Request a new email change code.";
    case "LimitExceededException":
    case "TooManyRequestsException":
      return "Too many attempts. Wait a little while, then try again.";
    case "NotAuthorizedException":
    case "SessionExpiredException":
      return "Your session has expired. Sign in again to change your email.";
    default:
      return "Could not update your email. Check your connection and try again.";
  }
}
