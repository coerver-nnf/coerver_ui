-- ============================================
-- 015: Spam protection for public inquiry forms
-- ============================================
-- VAŽNO: pokrenuti OVU migraciju TEK NAKON ŠTO JE:
--   1. SUPABASE_SERVICE_ROLE_KEY postavljen u Vercel environment varijable
--   2. novi kod (forme šalju kroz /api/inquiries) deployan u produkciju
-- Inače javne forme prestaju spremati upite!

-- Hashirani IP za rate limiting (nikad ne spremamo sirovi IP - GDPR)
ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS ip_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_inquiries_ip_hash_created
  ON inquiries(ip_hash, created_at DESC);

-- Direktni INSERT s javnim anon ključem više nije dozvoljen.
-- Svi upiti sada idu kroz server API (/api/inquiries) sa service role
-- ključem, gdje prolaze honeypot, timing, rate limit i spam provjere.
DROP POLICY IF EXISTS "Anyone can create inquiries" ON inquiries;
