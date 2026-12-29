import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { Resend } from "resend";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkSpam, clamp, FIELD_LIMITS } from "@/lib/spam";

const INQUIRY_TYPE_LABELS: Record<string, string> = {
  camp: "Kamp",
  academy: "Akademija",
  course: "Tečaj",
  club: "Klub",
  individual: "Individualni trening",
  general: "Opći upit",
};

const VALID_TYPES = ["camp", "academy", "course", "club", "individual", "general"];

// Max inquiries per IP per hour before we start rejecting.
const RATE_LIMIT_PER_HOUR = 5;

function isValidUUID(str: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function hashIp(ip: string): string {
  // Salted hash so we never store raw IPs (GDPR-friendly).
  const salt = process.env.NEXT_PUBLIC_SUPABASE_URL || "coerver";
  return createHash("sha256").update(`${salt}:${ip}`).digest("hex").slice(0, 32);
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { type, program_id, programName, childAge, website, elapsedMs } = body;

    const name = clamp(body.name, FIELD_LIMITS.name);
    const email = clamp(body.email, FIELD_LIMITS.email);
    const phone = clamp(body.phone, FIELD_LIMITS.phone);
    const message = clamp(body.message, FIELD_LIMITS.message);

    // Basic validation
    if (!name || !email || !type || !VALID_TYPES.includes(type)) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return NextResponse.json({ error: "Invalid email" }, { status: 400 });
    }

    // Spam checks
    const { verdict, reason } = checkSpam({
      name,
      email,
      phone,
      message,
      website,
      elapsedMs: typeof elapsedMs === "number" ? elapsedMs : null,
    });

    // Honeypot hit: pretend success so the bot learns nothing, save nothing.
    if (verdict === "drop") {
      return NextResponse.json({ success: true });
    }

    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      request.headers.get("x-real-ip") ||
      "unknown";
    const ipHash = hashIp(ip);

    const supabase = createAdminClient();

    // Rate limit: max N inquiries per IP per hour.
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count } = await supabase
      .from("inquiries")
      .select("id", { count: "exact", head: true })
      .eq("ip_hash", ipHash)
      .gte("created_at", oneHourAgo);

    if ((count ?? 0) >= RATE_LIMIT_PER_HOUR) {
      return NextResponse.json({ error: "Too many requests" }, { status: 429 });
    }

    // program_id: only a valid UUID goes to the FK column; a slug goes into the message.
    const validProgramId = program_id && isValidUUID(program_id) ? program_id : null;
    const programSlug = program_id && !isValidUUID(program_id) ? program_id : null;
    const fullMessage = programSlug ? `Program: ${programSlug}\n\n${message || ""}` : message;

    const { data: inquiry, error: dbError } = await supabase
      .from("inquiries")
      .insert({
        type,
        name,
        email,
        phone,
        message: fullMessage || null,
        program_id: validProgramId,
        status: verdict === "spam" ? "spam" : "new",
        admin_notes: verdict === "spam" ? `Automatski označeno kao spam (${reason})` : null,
        ip_hash: ipHash,
      })
      .select()
      .single();

    if (dbError) {
      // ip_hash column may not exist yet (migration 015 not applied) — retry without it.
      const { data: retryInquiry, error: retryError } = await supabase
        .from("inquiries")
        .insert({
          type,
          name,
          email,
          phone,
          message: fullMessage || null,
          program_id: validProgramId,
          status: verdict === "spam" ? "spam" : "new",
        })
        .select()
        .single();

      if (retryError) {
        console.error("Database error:", retryError);
        return NextResponse.json({ error: "Failed to save inquiry" }, { status: 500 });
      }
      return await finishRequest(retryInquiry, verdict, {
        type, name, email, phone, message: fullMessage, programName, programSlug, childAge,
      });
    }

    return await finishRequest(inquiry, verdict, {
      type, name, email, phone, message: fullMessage, programName, programSlug, childAge,
    });
  } catch (error) {
    console.error("API error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

interface EmailData {
  type: string;
  name: string;
  email: string;
  phone: string | null;
  message: string | null;
  programName?: string | null;
  programSlug?: string | null;
  childAge?: string | number | null;
}

async function finishRequest(
  inquiry: unknown,
  verdict: "ok" | "spam",
  data: EmailData
) {
  // Spam never triggers a notification email — it only sits quarantined
  // in the admin panel under status "spam".
  if (verdict === "ok") {
    try {
      await sendNotificationEmail(data);
    } catch (emailError) {
      // The inquiry is saved; a failed email must not fail the request.
      console.error("Email error:", emailError);
    }
  }
  return NextResponse.json({ success: true, inquiry });
}

async function sendNotificationEmail(d: EmailData) {
  const resend = new Resend(process.env.RESEND_API_KEY);
  const name = escapeHtml(d.name);
  const email = escapeHtml(d.email);
  const phone = d.phone ? escapeHtml(d.phone) : null;
  const program = d.programName || d.programSlug;
  const programHtml = program ? escapeHtml(String(program)) : null;
  const childAge = d.childAge ? escapeHtml(String(d.childAge)) : null;
  const message = escapeHtml(d.message || "").replace(/\n/g, "<br>");

  await resend.emails.send({
    from: "Coerver Croatia <noreply@coervercroatia.com>",
    to: "info@coervercroatia.com",
    subject: `Novi upit: ${INQUIRY_TYPE_LABELS[d.type] || d.type} - ${d.name}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background-color: #00A651; padding: 20px; text-align: center;">
          <h1 style="color: white; margin: 0;">Novi Upit</h1>
        </div>

        <div style="padding: 30px; background-color: #f9f9f9;">
          <h2 style="color: #1a1a1a; margin-top: 0;">Detalji upita</h2>

          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee; font-weight: bold; width: 140px;">Tip upita:</td>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee;">${INQUIRY_TYPE_LABELS[d.type] || escapeHtml(d.type)}</td>
            </tr>
            <tr>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee; font-weight: bold;">Ime i prezime:</td>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee;">${name}</td>
            </tr>
            <tr>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee; font-weight: bold;">Email:</td>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee;">
                <a href="mailto:${email}" style="color: #00A651;">${email}</a>
              </td>
            </tr>
            ${phone ? `
            <tr>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee; font-weight: bold;">Telefon:</td>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee;">
                <a href="tel:${phone}" style="color: #00A651;">${phone}</a>
              </td>
            </tr>
            ` : ""}
            ${childAge ? `
            <tr>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee; font-weight: bold;">Dob djeteta:</td>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee;">${childAge}</td>
            </tr>
            ` : ""}
            ${programHtml ? `
            <tr>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee; font-weight: bold;">Program:</td>
              <td style="padding: 10px 0; border-bottom: 1px solid #eee;">${programHtml}</td>
            </tr>
            ` : ""}
          </table>

          <div style="margin-top: 20px;">
            <h3 style="color: #1a1a1a; margin-bottom: 10px;">Poruka:</h3>
            <div style="background-color: white; padding: 15px; border-radius: 8px; border: 1px solid #eee;">
              ${message}
            </div>
          </div>
        </div>

        <div style="padding: 20px; background-color: #1a1a1a; text-align: center;">
          <p style="color: #888; margin: 0; font-size: 12px;">
            Ovaj email je automatski generiran putem web stranice coervercroatia.com
          </p>
          <p style="color: #888; margin: 10px 0 0; font-size: 12px;">
            <a href="https://coervercroatia.com/dashboard/admin/inquiries" style="color: #00A651;">
              Pogledaj u admin panelu
            </a>
          </p>
        </div>
      </div>
    `,
  });
}
