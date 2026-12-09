-- Retention must continue after an organisation is suspended or cancelled.
-- The runtime role receives only organisation UUIDs, then scopes each cleanup
-- transaction through the existing FORCE RLS policies.
CREATE FUNCTION ws_retention_directory() RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER STABLE
SET search_path=pg_catalog,public AS $$
  SELECT id FROM public.organisations WHERE status <> 'ACTIVE'
$$;
REVOKE ALL ON FUNCTION ws_retention_directory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ws_retention_directory() TO worksure_app;
