import { createClient as createSupabaseClient } from "@supabase/supabase-js";

/**
 * Server-only Supabase client.
 *
 * Uses the service role key when available (required once the
 * "Anyone can create inquiries" RLS policy is dropped by migration 015).
 * Falls back to the anon key so the API keeps working until the
 * SUPABASE_SERVICE_ROLE_KEY env var is configured.
 *
 * NEVER import this from client components.
 */
export function createAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

  return createSupabaseClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
