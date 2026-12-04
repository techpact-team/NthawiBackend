BEGIN;
-- Non-members cannot write the target tenant's audit log via ordinary tenant
-- services. This insert-only function records one fixed event and returns no
-- tenant data. The existing migration-role directory policy resolves the slug.
CREATE FUNCTION record_credential_access_denial(sid uuid, workspace text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
DECLARE actor uuid; target uuid; previous_scope text := current_setting('app.organisation_id',true);
BEGIN
  SELECT s.user_id INTO actor FROM public.sessions s JOIN public.users u ON u.id=s.user_id
  WHERE s.id=sid AND s.audience='ordinary' AND s.revoked_at IS NULL
    AND s.expires_at>clock_timestamp() AND u.status='ACTIVE';
  IF actor IS NULL THEN RETURN; END IF;
  SELECT o.id INTO target FROM public.organisations o
  WHERE o.slug=workspace OR o.id::text=workspace LIMIT 1;
  IF target IS NULL THEN RETURN; END IF;
  PERFORM set_config('app.organisation_id',target::text,true);
  INSERT INTO public.audit_logs(organisation_id,actor_user_id,action,resource_id)
  VALUES(target,actor,'credential.workspace_access_denied',target);
  PERFORM set_config('app.organisation_id',coalesce(previous_scope,''),true);
END $$;
REVOKE ALL ON FUNCTION record_credential_access_denial(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_credential_access_denial(uuid,text) TO worksure_app;
COMMIT;
