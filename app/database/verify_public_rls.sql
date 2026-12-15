-- Run after migrations on Supabase. Fail if client access returns.
DO $check$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_class t
        CROSS JOIN (VALUES ('anon'), ('authenticated')) AS client(role_name)
        WHERE t.relnamespace = 'public'::regnamespace AND t.relkind IN ('r', 'p', 'v', 'm')
          AND ((t.relkind IN ('r', 'p') AND NOT t.relrowsecurity) OR
               has_table_privilege(client.role_name, t.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') OR
               has_any_column_privilege(client.role_name, t.oid, 'SELECT,INSERT,UPDATE'))
    ) THEN
        RAISE EXCEPTION 'Missing RLS or direct client access to public tables';
    END IF;
END
$check$;
