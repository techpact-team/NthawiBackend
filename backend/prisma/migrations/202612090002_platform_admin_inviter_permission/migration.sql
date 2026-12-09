-- The enrolment upsert records the administrator who issued the invitation.
-- Phase 41 granted UPDATE on other enrolment columns, but omitted invited_by.
-- Keep column-level least privilege: no table-wide UPDATE or DELETE grants.
BEGIN;
GRANT UPDATE ("invited_by") ON TABLE "platform_admins" TO worksure_app;
COMMIT;
