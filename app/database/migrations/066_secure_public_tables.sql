-- Application data is accessed via the backend. No direct Data API clients.
DO $secure$
DECLARE
    t record;
    client_role text;
BEGIN
    PERFORM set_config('lock_timeout', '3s', true);
    FOR t IN
        SELECT relname FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
        ORDER BY relname
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t.relname);
        FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
        LOOP
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t.relname, client_role);
        END LOOP;
    END LOOP;
    FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
    LOOP
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', client_role);
    END LOOP;
END
$secure$;
