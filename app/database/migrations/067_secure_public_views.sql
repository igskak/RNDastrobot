-- Legacy installations may have owner-executed views over private tables.
DO $secure$
DECLARE
    v record;
    client_role text;
BEGIN
    PERFORM set_config('lock_timeout', '3s', true);
    FOR v IN
        SELECT relname FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind IN ('v', 'm')
        ORDER BY relname
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v.relname);
        FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
        LOOP
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', v.relname, client_role);
        END LOOP;
    END LOOP;
END
$secure$;
