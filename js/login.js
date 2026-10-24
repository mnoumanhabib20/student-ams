import { supabase } from "./supabaseClient.js";
import { formatAuthError } from "./auth.js";

const form = document.querySelector("[data-login-form]");
const loginPanel = document.querySelector("[data-login-panel]");
const verificationPanel = document.querySelector("[data-login-verification-panel]");
const verificationForm = document.querySelector("[data-login-verification-form]");
const passwordInput = document.querySelector("[data-login-password]");
const authMessage = document.querySelector("[data-auth-message]");
const verificationMessage = document.querySelector("[data-verification-message]");
const verificationDescription = document.querySelector("[data-verification-description]");

function isMissingTwoFactorPreference(error) {
  const message = String(error?.message || "").toLowerCase();
  return error?.code === "42703" ||
    error?.code === "PGRST204" ||
    (message.includes("is_2fa_enabled") && (message.includes("column") || message.includes("schema cache")));
}

function setMessage(element, message, isError = true) {
  element.textContent = message;
  element.hidden = !message;
  element.classList.toggle("auth-message-error", isError);
  element.classList.toggle("auth-message-success", !isError);
}

async function edgeErrorMessage(error, fallback) {
  const response = error?.context instanceof Response ? error.context : null;
  if (response?.status === 404 || response?.headers.get("sb-error-code") === "NOT_FOUND") {
    return "The email-mfa function is not deployed to Supabase yet. Contact the administrator to deploy it.";
  }
  if (response?.status === 401) {
    return "Your sign-in session expired. Sign in again to request a new code.";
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

function setBusy(formElement, isBusy, busyLabel) {
  const button = formElement.querySelector('button[type="submit"]');
  if (!button) return;
  if (isBusy) {
    button.dataset.originalLabel = button.textContent;
    button.textContent = busyLabel;
    button.disabled = true;
  } else {
    button.textContent = button.dataset.originalLabel || button.textContent;
    button.disabled = false;
  }
}

function getPostLoginDestination() {
  const requested = new URLSearchParams(window.location.search).get("next");
  if (!requested || !requested.startsWith("/") || requested.startsWith("//")) {
    return "dashboard.html";
  }

  const destination = new URL(requested, window.location.origin);
  const privatePages = new Set([
    "index.html",
    "dashboard.html",
    "classes.html",
    "students.html",
    "attendance.html",
    "reports.html",
    "settings.html",
  ]);
  const page = destination.pathname.split("/").pop();
  return destination.origin === window.location.origin && privatePages.has(page)
    ? `${destination.pathname}${destination.search}${destination.hash}`
    : "dashboard.html";
}

async function getTwoFactorPreference(userId) {
  const { data: profile, error } = await supabase
    .from("profiles")
    .select("is_2fa_enabled")
    .eq("id", userId)
    .maybeSingle();
  if (error && isMissingTwoFactorPreference(error)) {
    console.error("The email two-factor migrations are not applied; refusing sign-in without checking the preference.");
    throw new Error("Apply sql/migrations/add_security_settings.sql and sql/migrations/email_two_factor.sql in Supabase SQL Editor before signing in.");
  }
  if (error) throw error;
  if (!profile) throw new Error("The account security settings could not be loaded.");
  return Boolean(profile.is_2fa_enabled);
}

async function requestEmailCode() {
  const { data, error } = await supabase.functions.invoke("email-mfa", {
    body: { action: "start", purpose: "login" },
  });
  if (error) throw error;
  verificationForm.reset();
  verificationDescription.textContent = data.sent
    ? `Enter the 6-digit code sent to ${data.email}.`
    : `Check your email for the recent code. You can request another in ${data.retryAfterSeconds} seconds.`;
  setMessage(verificationMessage, "");
  loginPanel.hidden = true;
  verificationPanel.hidden = false;
  verificationPanel.querySelector('input[name="code"]').focus();
}

async function continueSignIn(user) {
  if (!await getTwoFactorPreference(user.id)) {
    window.location.replace(getPostLoginDestination());
    return;
  }
  const { data: verified, error } = await supabase.rpc("has_required_assurance");
  if (error) throw error;
  if (verified) {
    window.location.replace(getPostLoginDestination());
    return;
  }
  await requestEmailCode();
}

function initializePasswordVisibility() {
  const toggle = document.querySelector("[data-password-visibility]");
  if (!toggle || !passwordInput) return;

  toggle.addEventListener("click", () => {
    const isVisible = passwordInput.type === "password";
    passwordInput.type = isVisible ? "text" : "password";
    toggle.setAttribute("aria-pressed", String(isVisible));
    toggle.setAttribute("aria-label", isVisible ? "Hide password" : "Show password");
    toggle.replaceChildren();
    const icon = document.createElement("i");
    icon.dataset.lucide = isVisible ? "eye-off" : "eye";
    toggle.append(icon);
    window.lucide?.createIcons();
  });
}

function initializeLoginForm() {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    setMessage(authMessage, "");
    setBusy(form, true, "Signing in…");
    const formData = new FormData(form);
    const email = String(formData.get("email")).trim();
    const password = String(formData.get("password"));

    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      passwordInput.value = "";
      if (error) {
        setMessage(authMessage, formatAuthError(error, "sign in"));
        return;
      }
      if (!data.user) {
        setMessage(authMessage, "We couldn’t sign you in. Check your details and try again.");
        return;
      }
      await continueSignIn(data.user);
    } catch (error) {
      console.error("Could not complete email sign-in verification:", error);
      const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
      if (signOutError) console.error("Could not clear the incomplete sign-in session:", signOutError);
      const detail = error instanceof Error && error.message.includes("sql/migrations/add_security_settings.sql")
        ? error.message
        : await edgeErrorMessage(
          error,
          "We couldn’t send a verification code. Confirm the email-mfa function is deployed and its Resend secrets are set.",
        );
      setMessage(
        authMessage,
        detail,
      );
    } finally {
      setBusy(form, false);
    }
  });
}

function initializeVerificationForm() {
  verificationForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    setMessage(verificationMessage, "");
    setBusy(verificationForm, true, "Verifying…");
    const code = String(new FormData(verificationForm).get("code")).trim();
    try {
      const { data, error } = await supabase.functions.invoke("email-mfa", {
        body: { action: "verify", purpose: "login", code },
      });
      if (error) throw error;
      if (!data?.verified) throw new Error("Email verification was not completed.");
      window.location.replace(getPostLoginDestination());
    } catch (error) {
      console.error("Could not verify email code:", error);
      setMessage(
        verificationMessage,
        await edgeErrorMessage(error, "That email code could not be verified. Check it and try again."),
      );
      verificationForm.querySelector('input[name="code"]').select();
    } finally {
      setBusy(verificationForm, false);
    }
  });

  document.querySelector("[data-resend-login-code]")?.addEventListener("click", async () => {
    const resendButton = document.querySelector("[data-resend-login-code]");
    resendButton.disabled = true;
    try {
      await requestEmailCode();
    } catch (error) {
      console.error("Could not resend the email verification code:", error);
      setMessage(
        verificationMessage,
        await edgeErrorMessage(error, "Could not send another code yet. Try again shortly."),
      );
    } finally {
      resendButton.disabled = false;
    }
  });

  document.querySelector("[data-cancel-login-verification]")?.addEventListener("click", async () => {
    const { error } = await supabase.auth.signOut({ scope: "local" });
    if (error) {
      console.error("Could not clear the incomplete sign-in session:", error);
      setMessage(verificationMessage, "Could not safely restart sign-in. Reload this page and try again.");
      return;
    }
    verificationForm.reset();
    verificationPanel.hidden = true;
    loginPanel.hidden = false;
    setMessage(verificationMessage, "");
    form.querySelector('input[name="email"]').focus();
  });
}

async function restoreSession() {
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error) throw error;
  if (!session) return;
  await continueSignIn(session.user);
}

function initialize() {
  if (!form || !loginPanel || !verificationPanel || !verificationForm || !passwordInput || !verificationDescription) return;

  initializePasswordVisibility();
  initializeLoginForm();
  initializeVerificationForm();
  window.lucide?.createIcons();

  if (new URLSearchParams(window.location.search).has("passwordChanged")) {
    window.sessionStorage.removeItem("attendify:password-changed");
    setMessage(authMessage, "Your password has been updated. Sign in with your new password.", false);
  }

  void restoreSession().catch((error) => {
    console.error("Could not restore the sign-in session:", error);
    void supabase.auth.signOut({ scope: "local" }).then(({ error: signOutError }) => {
      if (signOutError) console.error("Could not clear the unverified session:", signOutError);
    }).catch((signOutError) => {
      console.error("Could not clear the unverified session:", signOutError);
    });
    setMessage(
      authMessage,
      "Your sign-in security status could not be checked. Reload this page or contact support.",
    );
  });
}

initialize();
