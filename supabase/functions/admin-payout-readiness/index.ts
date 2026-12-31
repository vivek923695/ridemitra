import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...corsHeaders, "Content-Type": "application/json" },
});

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const authorization = req.headers.get("Authorization") || "";
    const token = authorization.toLowerCase().startsWith("bearer ")
      ? authorization.slice(7).trim() : authorization.trim();
    if (!token) return json({ error: "Authentication required" }, 401);

    const url = Deno.env.get("SUPABASE_URL") || "";
    const secretMapRaw = Deno.env.get("SUPABASE_SECRET_KEYS");
    const secretMap = secretMapRaw ? JSON.parse(secretMapRaw) : {};
    const serviceKey = secretMap.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!url || !serviceKey) return json({ error: "Server configuration is incomplete" }, 500);

    const admin = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Invalid session" }, 401);

    const { data: adminRow, error: adminError } = await admin.from("admin_users")
      .select("user_id").eq("user_id", authData.user.id).maybeSingle();
    if (adminError) return json({ error: "Admin verification failed" }, 500);
    if (!adminRow) return json({ error: "Admin access required" }, 403);

    const [payoutResult, bankResult] = await Promise.all([
      admin.from("driver_payouts")
        .select("id,booking_id,driver_id,amount,currency,status,dispute_deadline,processing_started_at,paid_at,payout_reference,created_at")
        .order("created_at", { ascending: false }).limit(1000),
      admin.rpc("rm_admin_driver_banks_list"),
    ]);
    if (payoutResult.error || bankResult.error) {
      console.error("Payout readiness query failed", {
        payouts: payoutResult.error?.message, bank_accounts: bankResult.error?.message,
      });
      return json({ error: "Unable to load payout readiness. No payout was initiated." }, 500);
    }

    const profileMap = new Map((bankResult.data || []).map((p: any) => [p.driver_id, p]));
    const now = Date.now();
    const rows = (payoutResult.data || []).map((p: any) => {
      const profile: any = profileMap.get(p.driver_id);
      const verification = profile?.status || "not_submitted";
      const bankVerified = verification === "verified" && !!profile?.verified_at;
      const disputeClear = p.status === "payable" &&
        !!p.dispute_deadline && new Date(p.dispute_deadline).getTime() <= now;
      const transferReady = disputeClear && bankVerified && Number(p.amount) > 0 &&
        p.currency === "INR";
      const blockReasons: string[] = [];
      if (p.status !== "payable") blockReasons.push("payout_not_payable");
      if (!bankVerified) blockReasons.push("bank_account_not_verified");
      if (!(Number(p.amount) > 0) || p.currency !== "INR") blockReasons.push("invalid_amount_or_currency");
      const staleProcessing = p.status === "processing" && p.processing_started_at &&
        now - new Date(p.processing_started_at).getTime() > 15 * 60 * 1000;
      return {
        payout_id: p.id,
        booking_id: p.booking_id,
        driver_id: p.driver_id,
        amount: Number(p.amount || 0),
        currency: p.currency,
        payout_status: p.status,
        dispute_deadline: p.dispute_deadline,
        processing_started_at: p.processing_started_at,
        paid_at: p.paid_at,
        payout_reference: p.payout_reference,
        bank: profile ? {
          beneficiary_name: profile.account_holder_name,
          bank_name: profile.bank_name,
          account_number: profile.account_number,
          ifsc: profile.ifsc,
          account_last4: profile.account_last4,
          ifsc_masked: profile.ifsc_masked,
          verification_status: verification,
          verified_at: profile.verified_at,
          updated_at: profile.updated_at,
        } : {
          beneficiary_name: null, bank_name: null, account_number: null, ifsc: null,
          account_last4: null, ifsc_masked: null,
          verification_status: "not_submitted", verified_at: null, updated_at: null,
        },
        transfer_ready: transferReady,
        block_reasons: blockReasons,
        stale_processing: !!staleProcessing,
      };
    });

    const sum = (items: any[]) => Number(items.reduce((n, p) => n + Number(p.amount || 0), 0).toFixed(2));
    const payable = rows.filter((p: any) => p.payout_status === "payable");
    const ready = rows.filter((p: any) => p.transfer_ready);
    const stale = rows.filter((p: any) => p.stale_processing);
    const bankPending = rows.filter((p: any) => p.bank.verification_status !== "verified");
    return json({
      generated_at: new Date().toISOString(),
      read_only: true,
      transfer_initiated: false,
      policy: {
        dispute_window_hours: 24,
        require_verified_bank_beneficiary: true,
        currency: "INR",
        stale_processing_alert_minutes: 15,
      },
      summary: {
        total_payouts: rows.length,
        payable_count: payable.length,
        payable_amount: sum(payable),
        transfer_ready_count: ready.length,
        transfer_ready_amount: sum(ready),
        bank_verification_pending_count: bankPending.length,
        stale_processing_count: stale.length,
      },
      payouts: rows,
      note: "Readiness assessment only. This endpoint never creates beneficiaries, verifies bank accounts, or transfers money.",
    });
  } catch (error) {
    console.error("admin-payout-readiness error", error instanceof Error ? error.message : "unknown");
    return json({ error: "Unexpected payout readiness error" }, 500);
  }
});