import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const purposes = new Set(["login", "enable", "disable"]);
const encoder = new TextEncoder();

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getSessionId(token: string) {
  const payload = token.split(".")[1];
  if (!payload) throw new Error("Invalid sign-in session.");
  const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
  const claims = JSON.parse(atob(base64));
  const sessionId = claims.session_id;
  if (
    typeof sessionId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)
  ) {
    throw new Error("The sign-in session is missing its identifier.");
  }
  return sessionId;
}

function generateCode() {
  const range = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  while (true) {
    const bytes = crypto.getRandomValues(new Uint32Array(1));
    if (bytes[0] < range) return String(bytes[0] % 1_000_000).padStart(6, "0");
  }
}

async function hashCode(pepper: string, userId: string, sessionId: string, purpose: string, code: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${userId}:${sessionId}:${purpose}:${code}`),
  );
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function maskEmail(email: string) {
  const [name, domain] = email.split("@");
  return `${name.slice(0, 1)}${"*".repeat(Math.max(2, Math.min(name.length - 1, 6)))}@${domain}`;
}

function escapeHtml(value: string) {
  const replacements: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (character) => replacements[character] ?? character);
}

async function sendCode(email: string, code: string) {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("EMAIL_FROM");
  if (!apiKey || !from) {
    throw new Error("Email delivery is not configured. Set RESEND_API_KEY and EMAIL_FROM.");
  }

  const safeCode = escapeHtml(code);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject: "Your Attendify Pro verification code",
      text: `Your Attendify Pro verification code is ${code}. It expires in 10 minutes. If you did not request this code, you can ignore this email.`,
      html: `<p>Your Attendify Pro verification code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${safeCode}</p><p>This code expires in 10 minutes. If you did not request it, you can ignore this email.</p>`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("Email provider rejected the verification message:", response.status, detail);
    throw new Error("Could not deliver the verification email.");
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  let failedStage = "server configuration";
  try {
    const authorization = request.headers.get("Authorization") ?? "";
    const token = authorization.replace(/^Bearer\s+/i, "");
    if (!token || token === authorization) {
      return jsonResponse({ error: "Sign in again to continue." }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const pepper = Deno.env.get("EMAIL_OTP_PEPPER");
    if (!supabaseUrl || !serviceRoleKey || !pepper || pepper.length < 32) {
      throw new Error("Email verification is not configured on the server.");
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    failedStage = "session validation";
    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData.user) {
      return jsonResponse({ error: "Your sign-in session has expired. Sign in again." }, 401);
    }
    const user = userData.user;
    if (!user.email || !user.email_confirmed_at) {
      return jsonResponse({ error: "Confirm your account email before requesting a code." }, 403);
    }
    const sessionId = getSessionId(token);
    const body = await request.json();
    const action = body?.action;
    const purpose = body?.purpose;
    if (!purposes.has(purpose)) {
      return jsonResponse({ error: "Invalid verification request." }, 400);
    }

    failedStage = "profile lookup";
    const { data: profile, error: profileError } = await admin
      .from("profiles")
      .select("is_2fa_enabled")
      .eq("id", user.id)
      .maybeSingle();
    if (profileError) throw profileError;
    if (!profile) return jsonResponse({ error: "Account security settings are unavailable." }, 404);
    const enabled = Boolean(profile.is_2fa_enabled);
    if (
      (purpose === "login" && !enabled)
      || (purpose === "enable" && enabled)
      || (purpose === "disable" && !enabled)
    ) {
      return jsonResponse({ error: "This verification request is no longer valid." }, 409);
    }

    if (action === "start") {
      const code = generateCode();
      const codeHash = await hashCode(pepper, user.id, sessionId, purpose, code);
      failedStage = "database migration";
      const { data: retryAfter, error: issueError } = await admin.rpc(
        "issue_email_mfa_challenge",
        {
          p_user_id: user.id,
          p_session_id: sessionId,
          p_purpose: purpose,
          p_code_hash: codeHash,
        },
      );
      if (issueError) throw issueError;
      if (retryAfter > 0) {
        return jsonResponse({ sent: false, retryAfterSeconds: retryAfter });
      }
      failedStage = "email delivery";
      await sendCode(user.email, code);
      return jsonResponse({ sent: true, email: maskEmail(user.email) });
    }

    if (action === "verify") {
      const code = typeof body.code === "string" ? body.code.trim() : "";
      if (!/^\d{6}$/.test(code)) {
        return jsonResponse({ error: "Enter the 6-digit code from your email." }, 400);
      }
      const codeHash = await hashCode(pepper, user.id, sessionId, purpose, code);
      failedStage = "database migration";
      const { data: verified, error: verifyError } = await admin.rpc(
        "complete_email_mfa_challenge",
        {
          p_user_id: user.id,
          p_session_id: sessionId,
          p_purpose: purpose,
          p_code_hash: codeHash,
        },
      );
      if (verifyError) throw verifyError;
      if (!verified) {
        return jsonResponse({ error: "That code is invalid or expired. Request a new code and try again." }, 400);
      }
      return jsonResponse({ verified: true });
    }

    return jsonResponse({ error: "Invalid verification request." }, 400);
  } catch (error) {
    console.error(`Email verification failed during ${failedStage}:`, error);
    const detail = error instanceof Error ? error.message : "";
    let safeMessage = "Could not complete email verification. Try again or contact support.";
    if (detail.toLowerCase().includes("not configured") || failedStage === "server configuration") {
      safeMessage = "Email verification secrets are missing or invalid. Check RESEND_API_KEY, EMAIL_FROM, and EMAIL_OTP_PEPPER.";
    } else if (failedStage === "database migration") {
      safeMessage = "The email OTP database migration is missing or incomplete. Reapply email_two_factor.sql in Supabase SQL Editor.";
    } else if (failedStage === "profile lookup") {
      safeMessage = "Could not read your email security setting. Check that add_security_settings.sql has been applied.";
    } else if (failedStage === "email delivery" || detail.includes("Could not deliver")) {
      safeMessage = "Resend could not deliver the code. Check the API key, verified sender address, and Resend logs.";
    } else if (failedStage === "session validation") {
      safeMessage = "Could not validate your sign-in session. Sign out and sign in again.";
    }
    return jsonResponse({
      error: safeMessage,
    }, 500);
  }
});
