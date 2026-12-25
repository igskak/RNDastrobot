-- PostgreSQL. Signup cohorts, UTC, equal follow-up within each window.
-- Count distinct accounts, not events. Unknown includes consent gaps.
-- Positive Stripe invoices require the corresponding webhooks to be retained.
WITH periods AS (
    SELECT stop - interval '28 days' AS start_at, stop AS end_at
    FROM (VALUES (current_date - 2), (current_date - 30)) AS windows(stop)
), cohorts AS (
    SELECT a.id, a.created_at, p.end_at,
        CASE WHEN signup_gclid IS NOT NULL OR signup_promo_code IS NOT NULL
                   OR signup_attribution ?| ARRAY['gclid','gbraid','wbraid']
                   OR lower(coalesce(signup_attribution->>'utm_medium','organic')) <> 'organic'
             THEN 'campaign/other'
             WHEN signup_attribution->>'referrer' ~* '^https?://(www[.])?(google[.]([a-z]{2,3}|co[.][a-z]{2}|com[.][a-z]{2})|bing[.]com|duckduckgo[.]com)/?$'
             THEN 'search referrer'
             WHEN signup_attribution IS NULL THEN 'unknown'
             ELSE 'other' END AS channel
    FROM astrologers a JOIN periods p ON a.created_at >= p.start_at AND a.created_at < p.end_at
)
SELECT end_at - 1 AS through_date, channel, count(*) AS accounts,
    count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM audit_events ev WHERE ev.actor_id = c.id AND ev.action = 'chart.create'
          AND ev.result = 'success' AND ev.created_at >= c.created_at AND ev.created_at < c.end_at
    )) AS created_chart,
    count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM billing_customers bc JOIN billing_events be ON bc.provider = be.provider
          AND bc.provider_customer_id = be.raw_payload #>> '{data,object,customer}'
        WHERE bc.astrologer_id = c.id AND bc.provider = 'stripe' AND be.status = 'processed'
          AND be.event_type IN ('invoice.paid','invoice.payment_succeeded')
          AND (be.raw_payload #>> '{data,object,amount_paid}')::numeric > 0
          AND be.raw_payload->>'livemode' = 'true'
          AND be.received_at >= c.created_at AND be.received_at < c.end_at
    )) AS paid
FROM cohorts c GROUP BY 1,2 ORDER BY 1,2;
