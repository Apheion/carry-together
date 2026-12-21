// Public values only. The publishable key is safe in the browser: row-level security protects the data.
export const SUPABASE_URL = 'https://hilummdlyzblviruvujq.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_8FNRVbERPQBxU_MyHOiZjA_6HzcAlDx';
// Web Push public key (the private half is the VAPID_PRIVATE_KEY secret of the notify edge function).
export const VAPID_PUBLIC_KEY = 'BDi_IZBSCkbLnKqGQp0epOsvXnLPHbOZ5WCuLRQsJEAmqLp0OWGiE63NXXXUXcUBZaX9Cvr6x67_yy5aeB6hXho';
// Medications (shared dose log) is off for launch: decided Dec 21, 2026, to keep Carry Together from collecting
// health data by design. Circles that already track a medication keep it. Planned as a possible Plus feature after
// the pilot; turning it on for everyone needs the health-data consent screen first.
export const MEDS_FOR_EVERYONE = false;
