import { supabase } from "./supabaseClient.js";

const form = document.querySelector("[data-settings-form]");
const nameInput = document.querySelector("[data-settings-name]");
const institutionInput = document.querySelector("[data-settings-institution]");
const attendanceTargetInput = document.querySelector("[data-settings-attendance-target]");
const submitButton = document.querySelector("[data-settings-submit]");
const twoFactorToggle = document.querySelector("[data-security-2fa]");
const twoFactorHelp = document.querySelector("[data-security-2fa-help]");
const emailOtpDialog = document.querySelector("[data-email-otp-dialog]");
const emailOtpForm = document.querySelector("[data-email-otp-form]");
const passwordChangeButton = document.querySelector("[data-start-password-change]");
let teacherId = null;
let accountEmail = "";
let toastTimer = 0;
let profileAvailable = true;
let twoFactorPreferenceAvailable = true;
let pendingEmailOtpChange = null;

function attendanceTargetStorageKey(userId) {
  return `attendify:attendance-target:${userId}`;
}

function getSavedAttendanceTarget(userId) {
  const stored = window.localStorage.getItem(attendanceTargetStorageKey(userId));
  if (stored === null) return 75;
  const target = Number(stored);
  return Number.isFinite(target) && target >= 0 && target <= 100 ? target : 75;
}

function formatAccountCreatedAt(createdAt) {
  if (!createdAt) return "Not available";
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "Not available";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

function showToast(message, isError = false) {
  const toast = document.querySelector("[data-settings-toast]");
  toast.textContent = message;
  toast.classList.toggle("is-error", isError);
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 4500);
}

function setError(message = "") {
  const error = document.querySelector("[data-settings-error]");
  error.textContent = message;
  error.hidden = !message;
}

async function edgeErrorMessage(error, fallback) {
  const response = error?.context instanceof Response ? error.context : null;
  if (response?.status === 404 || response?.headers.get("sb-error-code") === "NOT_FOUND") {
    return "The email-mfa function is not deployed to Supabase yet. Deploy it, then try again.";
  }
  if (response?.status === 401) {
    return "Your sign-in session expired. Sign out and sign in again.";
  }
  if (response) {
    try {
      const body = await response.clone().json();
      if (typeof body?.error === "string") return body.error;
    } catch (parseError) {
      console.error("Could not read the email verification error response:", parseError);
    }
  }
  return fallback;
}

async function loadSettings() {
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError) throw authError;
  if (!user) {
    window.location.replace("login.html");
    return false;
  }
  teacherId = user.id;
  accountEmail = user.email || "";
  document.querySelector("[data-settings-email]").textContent = accountEmail || "Not available";
  document.querySelector("[data-settings-id]").textContent = user.id;
  document.querySelector("[data-settings-created]").textContent =
    formatAccountCreatedAt(user.created_at);

  const { data: profile, error } = await supabase
    .from("profiles")
    .select("full_name, institution_name")
    .eq("id", teacherId)
    .maybeSingle();
  if (error) {
    profileAvailable = false;
    console.warn("Could not load teacher profile; using account metadata:", error.message);
  } else {
    profileAvailable = Boolean(profile);
  }

  const { data: securityProfile, error: securityError } = await supabase
    .from("profiles")
    .select("is_2fa_enabled")
    .eq("id", teacherId)
    .maybeSingle();
  if (securityError) {
    twoFactorPreferenceAvailable = false;
    twoFactorToggle.disabled = true;
    const message = String(securityError.message || "").toLowerCase();
    const missingPreference = securityError.code === "42703" ||
      securityError.code === "PGRST204" ||
      (message.includes("is_2fa_enabled") &&
        (message.includes("column") || message.includes("schema cache")));
    twoFactorHelp.textContent = missingPreference
      ? "Apply sql/migrations/add_security_settings.sql and sql/migrations/email_two_factor.sql in Supabase SQL Editor to enable this setting."
      : "The security preference could not be loaded. Check your connection and reload settings.";
    console.error(
      missingPreference
        ? "The two-factor database migration is not applied:"
        : "Could not load the two-factor preference:",
      securityError,
    );
  } else {
    twoFactorPreferenceAvailable = Boolean(securityProfile);
    twoFactorToggle.checked = Boolean(securityProfile?.is_2fa_enabled);
    twoFactorToggle.disabled = !twoFactorPreferenceAvailable;
    if (!securityProfile) {
      twoFactorHelp.textContent = "A teacher profile is required to manage this preference.";
    } else {
      twoFactorHelp.textContent = securityProfile.is_2fa_enabled
        ? "A code sent to your email is required at sign-in."
        : "Require a 6-digit email code when signing in.";
    }
  }
  nameInput.value =
    profile?.full_name?.trim() ||
    user.user_metadata?.full_name?.trim() ||
    user.user_metadata?.name?.trim() ||
    "";
  institutionInput.value =
    profile?.institution_name?.trim() ||
    user.user_metadata?.institution_name?.trim() ||
    "";
  attendanceTargetInput.value = String(getSavedAttendanceTarget(user.id));
  return true;
}

async function requestSettingsEmailCode(purpose) {
  const { data, error } = await supabase.functions.invoke("email-mfa", {
    body: { action: "start", purpose },
  });
  if (error) throw error;
  const description = document.querySelector("[data-email-otp-description]");
  description.textContent = data.sent
    ? `A 6-digit code was sent to ${data.email}.`
    : `Check your email for the recent code. You can request another in ${data.retryAfterSeconds} seconds.`;
}

async function startTwoFactorChange() {
  const enabled = twoFactorToggle.checked;
  const previousValue = !enabled;
  twoFactorToggle.disabled = true;
  try {
    await requestSettingsEmailCode(enabled ? "enable" : "disable");
    pendingEmailOtpChange = {
      enabled,
      previousValue,
      purpose: enabled ? "enable" : "disable",
    };
    document.querySelector("[data-email-otp-dialog-title]").textContent =
      enabled ? "Enable email two-factor authentication" : "Turn off two-factor authentication";
    document.querySelector("[data-email-otp-error]").hidden = true;
    emailOtpForm.reset();
    emailOtpDialog.showModal();
    emailOtpForm.querySelector('input[name="code"]').focus();
  } catch (error) {
    console.error("Could not start email verification:", error);
    twoFactorToggle.checked = previousValue;
    showToast(
      await edgeErrorMessage(
        error,
        "Couldn’t send a verification code. Confirm the email-mfa function is deployed and its Resend secrets are set.",
      ),
      true,
    );
  } finally {
    twoFactorToggle.disabled = !twoFactorPreferenceAvailable || Boolean(pendingEmailOtpChange);
  }
}

async function resendSettingsEmailCode() {
  if (!pendingEmailOtpChange) return;
  const errorMessage = document.querySelector("[data-email-otp-error]");
  errorMessage.hidden = true;
  try {
    await requestSettingsEmailCode(pendingEmailOtpChange.purpose);
  } catch (error) {
    console.error("Could not resend the email verification code:", error);
    errorMessage.textContent = await edgeErrorMessage(error, "Could not send another code yet. Try again shortly.");
    errorMessage.hidden = false;
  }
}

function cancelTwoFactorChange() {
  if (!pendingEmailOtpChange) return;
  twoFactorToggle.checked = pendingEmailOtpChange.previousValue;
  pendingEmailOtpChange = null;
  twoFactorToggle.disabled = !twoFactorPreferenceAvailable;
}

async function completeTwoFactorChange(event) {
  event.preventDefault();
  const pending = pendingEmailOtpChange;
  if (!pending) return;
  const errorMessage = document.querySelector("[data-email-otp-error]");
  const submitButton = document.querySelector("[data-submit-email-otp]");
  errorMessage.hidden = true;
  const code = String(new FormData(emailOtpForm).get("code")).trim();
  if (!/^\d{6}$/.test(code)) {
    errorMessage.textContent = "Enter the 6-digit code from your email.";
    errorMessage.hidden = false;
    return;
  }

  submitButton.disabled = true;
  const previousLabel = submitButton.textContent;
  submitButton.textContent = "Verifying…";
  try {
    const { data, error } = await supabase.functions.invoke("email-mfa", {
      body: { action: "verify", purpose: pending.purpose, code },
    });
    if (error) throw error;
    if (!data?.verified) throw new Error("Email verification was not completed.");

    twoFactorToggle.checked = pending.enabled;
    twoFactorHelp.textContent = pending.enabled
      ? "A code sent to your email is required at sign-in."
      : "Require a 6-digit email code when signing in.";
    pendingEmailOtpChange = null;
    twoFactorToggle.disabled = !twoFactorPreferenceAvailable;
    emailOtpDialog.close();
    showToast("Two-factor authentication updated.");
  } catch (error) {
    console.error("Could not verify email two-factor change:", error);
    errorMessage.textContent = await edgeErrorMessage(error, "That code could not be verified. Check your email and try again.");
    errorMessage.hidden = false;
    emailOtpForm.querySelector('input[name="code"]').select();
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = previousLabel;
  }
}

async function startPasswordChange() {
  if (!accountEmail) {
    showToast("Your account email is unavailable. Reload settings and try again.", true);
    return;
  }
  passwordChangeButton.disabled = true;
  const previousLabel = passwordChangeButton.textContent;
  passwordChangeButton.textContent = "Sending link…";
  try {
    const redirectTo = new URL("reset-password.html", window.location.href).href;
    const { error } = await supabase.auth.resetPasswordForEmail(accountEmail, { redirectTo });
    if (error) throw error;
    showToast("Password reset link sent. Check your email.");
  } catch (error) {
    console.error("Could not send password reset link:", error);
    const message = error instanceof Error ? error.message : "";
    showToast(
      message.toLowerCase().includes("smtp") || message.toLowerCase().includes("email")
        ? "Couldn’t send the reset link. Check your Supabase email/SMTP configuration and allowed redirect URLs."
        : "Couldn’t send the password reset link. Check your connection and try again.",
      true,
    );
  } finally {
    passwordChangeButton.disabled = false;
    passwordChangeButton.textContent = previousLabel;
  }
}

async function saveSettings(event) {
  event.preventDefault();
  setError();
  const fullName = nameInput.value.trim();
  const institutionName = institutionInput.value.trim();
  const attendanceTarget = Number(attendanceTargetInput.value);
  if (!fullName) {
    setError("Display name is required.");
    nameInput.focus();
    return;
  }
  if (!Number.isFinite(attendanceTarget) || attendanceTarget < 0 || attendanceTarget > 100) {
    setError("Attendance target must be between 0 and 100.");
    attendanceTargetInput.focus();
    return;
  }

  submitButton.disabled = true;
  const previousText = submitButton.textContent;
  submitButton.textContent = "Saving…";
  try {
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError) throw authError;
    if (!user || user.id !== teacherId) {
      window.location.replace("login.html");
      return;
    }

    let savedName = fullName;
    let savedInstitution = institutionName;
    if (profileAvailable) {
      const { data, error } = await supabase
        .from("profiles")
        .update({ full_name: fullName, institution_name: institutionName })
        .eq("id", teacherId)
        .select("full_name, institution_name")
        .maybeSingle();
      if (error) throw error;
      if (data) {
        savedName = data.full_name || fullName;
        savedInstitution = data.institution_name || "";
      } else {
        profileAvailable = false;
      }
    }

    if (!profileAvailable) {
      const { error } = await supabase.auth.updateUser({
        data: { full_name: fullName, institution_name: institutionName },
      });
      if (error) throw error;
    }

    window.localStorage.setItem(
      attendanceTargetStorageKey(teacherId),
      String(attendanceTarget),
    );
    nameInput.value = savedName;
    institutionInput.value = savedInstitution;
    document.querySelectorAll("[data-user-name]").forEach((element) => {
      element.textContent = savedName;
    });
    document.querySelectorAll("#workspace-teacher-name").forEach((element) => {
      element.textContent = savedName;
    });
    document.querySelectorAll("#workspace-institution-name").forEach((element) => {
      element.textContent = savedInstitution || "School workspace";
    });
    const initials = savedName
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0].toLocaleUpperCase())
      .join("") || "T";
    document.querySelectorAll("#workspace-avatar").forEach((element) => {
      element.textContent = initials;
    });
    showToast("Profile settings saved.");
  } catch (error) {
    console.error("Could not save teacher settings:", error);
    const message = error instanceof Error ? error.message : "Could not save settings.";
    setError(message);
    showToast("Couldn’t save your settings.", true);
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = previousText;
  }
}

async function initialize() {
  twoFactorToggle.disabled = true;
  const required = [
    ["[data-settings-form]", form],
    ["[data-settings-name]", nameInput],
    ["[data-settings-institution]", institutionInput],
    ["[data-settings-attendance-target]", attendanceTargetInput],
    ["[data-settings-submit]", submitButton],
    ["[data-security-2fa]", twoFactorToggle],
    ["[data-security-2fa-help]", twoFactorHelp],
    ["[data-email-otp-dialog]", emailOtpDialog],
    ["[data-email-otp-form]", emailOtpForm],
    ["[data-email-otp-description]", document.querySelector("[data-email-otp-description]")],
    ["[data-email-otp-dialog-title]", document.querySelector("[data-email-otp-dialog-title]")],
    ["[data-email-otp-error]", document.querySelector("[data-email-otp-error]")],
    ["[data-submit-email-otp]", document.querySelector("[data-submit-email-otp]")],
    ["[data-start-password-change]", passwordChangeButton],
    ["[data-settings-error]", document.querySelector("[data-settings-error]")],
    ["[data-settings-toast]", document.querySelector("[data-settings-toast]")],
  ];
  const missing = required.filter(([, element]) => !element).map(([selector]) => selector);
  if (missing.length) throw new Error(`Settings page is missing: ${missing.join(", ")}`);
  form.addEventListener("submit", (event) => {
    saveSettings(event).catch((error) => {
      console.error("Could not save teacher settings:", error);
      const message = error instanceof Error ? error.message : "Could not save settings.";
      setError(message);
      showToast("Couldn’t save your settings.", true);
    });
  });
  twoFactorToggle.addEventListener("change", () => {
    void startTwoFactorChange();
  });
  emailOtpForm.addEventListener("submit", (event) => {
    void completeTwoFactorChange(event);
  });
  document.querySelectorAll("[data-close-email-otp-dialog], [data-cancel-email-otp]").forEach((button) => {
    button.addEventListener("click", () => emailOtpDialog.close());
  });
  document.querySelector("[data-resend-email-otp]")?.addEventListener("click", () => {
    void resendSettingsEmailCode();
  });
  emailOtpDialog.addEventListener("close", () => {
    emailOtpForm.reset();
    cancelTwoFactorChange();
  });
  passwordChangeButton.addEventListener("click", () => {
    startPasswordChange().catch((error) => {
      console.error("Could not start password change:", error);
      showToast("We couldn’t start the password change. Try again.", true);
    });
  });
  try {
    const authenticated = await loadSettings();
    if (!authenticated) return;
  } catch (error) {
    console.error("Could not load teacher settings:", error);
    const email = document.querySelector("[data-settings-email]");
    const accountId = document.querySelector("[data-settings-id]");
    const created = document.querySelector("[data-settings-created]");
    if (email.textContent === "Loading…") email.textContent = "Unavailable";
    if (accountId.textContent === "Loading…") accountId.textContent = "Unavailable";
    if (created.textContent === "Loading…") created.textContent = "Unavailable";
    setError("Settings could not be loaded. Check your connection and reload this page.");
    submitButton.disabled = true;
  }
}

void initialize().catch((error) => {
  console.error("Could not initialize teacher settings:", error);
  submitButton.disabled = true;
});
