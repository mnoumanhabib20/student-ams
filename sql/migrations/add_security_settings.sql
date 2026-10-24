-- Native TOTP MFA preference and AAL2 enforcement for enabled accounts.
ALTER TABLE public.profiles
    ADD COLUMN IF NOT EXISTS is_2fa_enabled boolean NOT NULL DEFAULT false;

GRANT UPDATE (is_2fa_enabled) ON TABLE public.profiles TO authenticated;

DROP POLICY IF EXISTS profiles_update_own ON public.profiles;
CREATE POLICY profiles_update_own
    ON public.profiles
    FOR UPDATE
    TO authenticated
    USING (id = (SELECT auth.uid()))
    WITH CHECK (id = (SELECT auth.uid()));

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
                WHEN profile.is_2fa_enabled THEN (auth.jwt() ->> 'aal') = 'aal2'
                ELSE true
            END
            FROM public.profiles AS profile
            WHERE profile.id = auth.uid()
        ),
        false
    );
$function$;

CREATE OR REPLACE FUNCTION public.set_profile_two_factor(p_enabled boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
    IF auth.uid() IS NULL OR (auth.jwt() ->> 'aal') IS DISTINCT FROM 'aal2' THEN
        RAISE EXCEPTION 'A verified second factor is required';
    END IF;

    UPDATE public.profiles
    SET is_2fa_enabled = p_enabled
    WHERE id = auth.uid();

    IF NOT FOUND THEN
        RAISE EXCEPTION 'The account profile does not exist';
    END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.has_required_assurance()
    FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_profile_two_factor(boolean)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_required_assurance()
    TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_profile_two_factor(boolean)
    TO authenticated;

DROP POLICY IF EXISTS profiles_update_requires_aal2 ON public.profiles;
CREATE POLICY profiles_update_requires_aal2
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
            'CREATE POLICY require_aal2_for_enabled_2fa ON public.%I '
            'AS RESTRICTIVE FOR ALL TO authenticated '
            'USING (public.has_required_assurance()) '
            'WITH CHECK (public.has_required_assurance())',
            table_name
        );
    END LOOP;
END;
$block$;
