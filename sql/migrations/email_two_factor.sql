-- Replace authenticator AAL2 enforcement with a server-verified email OTP
-- bound to the authenticated Supabase session.
CREATE TABLE IF NOT EXISTS public.email_mfa_challenges (
    user_id uuid NOT NULL
        REFERENCES auth.users (id) ON DELETE CASCADE,
    session_id uuid NOT NULL,
    purpose text NOT NULL
        CHECK (purpose IN ('login', 'enable', 'disable')),
    code_hash text,
    expires_at timestamptz NOT NULL,
    attempts_remaining integer NOT NULL DEFAULT 5
        CHECK (attempts_remaining BETWEEN 0 AND 5),
    last_sent_at timestamptz NOT NULL DEFAULT now(),
    verified_until timestamptz,
    PRIMARY KEY (user_id, session_id, purpose)
);

ALTER TABLE public.email_mfa_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.email_mfa_challenges
    FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.email_mfa_challenges TO service_role;
GRANT USAGE ON SCHEMA public TO service_role;
GRANT SELECT, UPDATE ON TABLE public.profiles TO service_role;
CREATE INDEX IF NOT EXISTS email_mfa_challenges_expiry_idx
    ON public.email_mfa_challenges (expires_at, verified_until);

CREATE OR REPLACE FUNCTION public.issue_email_mfa_challenge(
    p_user_id uuid,
    p_session_id uuid,
    p_purpose text,
    p_code_hash text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    previous_sent_at timestamptz;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role'
       OR p_user_id IS NULL
       OR p_session_id IS NULL
       OR p_purpose IS NULL
       OR p_code_hash IS NULL
       OR p_purpose NOT IN ('login', 'enable', 'disable')
       OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid email verification request';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
            p_user_id::text || ':' || p_session_id::text || ':' || p_purpose,
            0
        )
    );

    DELETE FROM public.email_mfa_challenges
    WHERE expires_at < now()
      AND (verified_until IS NULL OR verified_until < now());

    SELECT challenge.last_sent_at
    INTO previous_sent_at
    FROM public.email_mfa_challenges AS challenge
    WHERE challenge.user_id = p_user_id
      AND challenge.session_id = p_session_id
      AND challenge.purpose = p_purpose
    FOR UPDATE;

    IF FOUND AND previous_sent_at > now() - interval '60 seconds' THEN
        RETURN greatest(
            1,
            ceil(extract(epoch FROM (interval '60 seconds' - (now() - previous_sent_at))))::integer
        );
    END IF;

    INSERT INTO public.email_mfa_challenges (
        user_id,
        session_id,
        purpose,
        code_hash,
        expires_at,
        attempts_remaining,
        last_sent_at,
        verified_until
    )
    VALUES (
        p_user_id,
        p_session_id,
        p_purpose,
        p_code_hash,
        now() + interval '10 minutes',
        5,
        now(),
        NULL
    )
    ON CONFLICT (user_id, session_id, purpose)
    DO UPDATE SET
        code_hash = EXCLUDED.code_hash,
        expires_at = EXCLUDED.expires_at,
        attempts_remaining = EXCLUDED.attempts_remaining,
        last_sent_at = EXCLUDED.last_sent_at,
        verified_until = NULL;

    RETURN 0;
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_email_mfa_challenge(
    p_user_id uuid,
    p_session_id uuid,
    p_purpose text,
    p_code_hash text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    challenge public.email_mfa_challenges%ROWTYPE;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role'
       OR p_user_id IS NULL
       OR p_session_id IS NULL
       OR p_purpose IS NULL
       OR p_code_hash IS NULL
       OR p_purpose NOT IN ('login', 'enable', 'disable')
       OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid email verification request';
    END IF;

    SELECT *
    INTO challenge
    FROM public.email_mfa_challenges
    WHERE user_id = p_user_id
      AND session_id = p_session_id
      AND purpose = p_purpose
    FOR UPDATE;

    IF NOT FOUND
       OR challenge.expires_at <= now()
       OR challenge.attempts_remaining <= 0
       OR challenge.code_hash IS NULL THEN
        RETURN false;
    END IF;

    IF challenge.code_hash <> p_code_hash THEN
        UPDATE public.email_mfa_challenges
        SET attempts_remaining = attempts_remaining - 1
        WHERE user_id = p_user_id
          AND session_id = p_session_id
          AND purpose = p_purpose;
        RETURN false;
    END IF;

    UPDATE public.email_mfa_challenges
    SET code_hash = NULL,
        verified_until = now() + interval '12 hours'
    WHERE user_id = p_user_id
      AND session_id = p_session_id
      AND purpose = p_purpose;

    IF p_purpose = 'enable' THEN
        UPDATE public.profiles
        SET is_2fa_enabled = true
        WHERE id = p_user_id;
    ELSIF p_purpose = 'disable' THEN
        UPDATE public.profiles
        SET is_2fa_enabled = false
        WHERE id = p_user_id;
    END IF;

    IF p_purpose <> 'login' AND NOT FOUND THEN
        RAISE EXCEPTION 'The account security preference could not be updated';
    END IF;

    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.has_required_assurance()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
    SELECT COALESCE(
        (
            SELECT CASE
                WHEN profile.is_2fa_enabled THEN EXISTS (
                    SELECT 1
                    FROM public.email_mfa_challenges AS challenge
                    WHERE challenge.user_id = profile.id
                      AND challenge.session_id::text = (auth.jwt() ->> 'session_id')
                      AND challenge.verified_until > now()
                )
                ELSE true
            END
            FROM public.profiles AS profile
            WHERE profile.id = auth.uid()
        ),
        false
    );
$function$;

REVOKE ALL ON FUNCTION public.has_required_assurance()
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_required_assurance()
    TO authenticated;
REVOKE ALL ON FUNCTION public.issue_email_mfa_challenge(uuid, uuid, text, text)
    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_email_mfa_challenge(uuid, uuid, text, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_email_mfa_challenge(uuid, uuid, text, text)
    TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_email_mfa_challenge(uuid, uuid, text, text)
    TO service_role;

DROP FUNCTION IF EXISTS public.set_profile_two_factor(boolean);
REVOKE UPDATE (is_2fa_enabled) ON TABLE public.profiles
    FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS profiles_update_requires_aal2 ON public.profiles;
DROP POLICY IF EXISTS profiles_update_requires_email_otp ON public.profiles;
CREATE POLICY profiles_update_requires_email_otp
    ON public.profiles
    AS RESTRICTIVE
    FOR UPDATE
    TO authenticated
    USING (public.has_required_assurance())
    WITH CHECK (public.has_required_assurance());

DO $block$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'classes',
        'subjects',
        'students',
        'class_sessions',
        'attendance_records',
        'class_schedules',
        'holidays'
    ]
    LOOP
        EXECUTE pg_catalog.format(
            'DROP POLICY IF EXISTS require_aal2_for_enabled_2fa ON public.%I',
            table_name
        );
        EXECUTE pg_catalog.format(
            'DROP POLICY IF EXISTS require_email_otp_for_enabled_2fa ON public.%I',
            table_name
        );
        EXECUTE pg_catalog.format(
            'CREATE POLICY require_email_otp_for_enabled_2fa ON public.%I '
            'AS RESTRICTIVE FOR ALL TO authenticated '
            'USING (public.has_required_assurance()) '
            'WITH CHECK (public.has_required_assurance())',
            table_name
        );
    END LOOP;
END;
$block$;

NOTIFY pgrst, 'reload schema';
