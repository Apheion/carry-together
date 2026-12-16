-- Signed-out visitors get no access to any table; the app always signs in first.
revoke all on all tables in schema public from anon;
alter default privileges in schema public revoke all on tables from anon;
