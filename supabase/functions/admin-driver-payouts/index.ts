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
    const token = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7).trim() : authorization.trim();
    if (!token) return json({ error: "Authentication required" }, 401);
    const url = Deno.env.get("SUPABASE_URL") || "";
    const secretMapRaw = Deno.env.get("SUPABASE_SECRET_KEYS");
    const secretMap = secretMapRaw ? JSON.parse(secretMapRaw) : {};
    const serviceKey = secretMap.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!url || !serviceKey) return json({ error: "Server configuration is incomplete" }, 500);
    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Invalid session" }, 401);
    const { data: adminRow, error: adminError } = await admin.from("admin_users")
      .select("user_id").eq("user_id", authData.user.id).maybeSingle();
    if (adminError) return json({ error: "Admin verification failed" }, 500);
    if (!adminRow) return json({ error: "Admin access required" }, 403);

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "list");

    if (action === "list") {
      const { data: bookings, error: bookingError } = await admin.from("booking_requests")
        .select("id,ride_id,status,passenger_name,passenger_confirmed_at,completed_at,gst_amount,platform_commission,total_fare")
        .not("passenger_confirmed_at", "is", null).order("passenger_confirmed_at", { ascending: false }).limit(1000);
      if (bookingError) throw bookingError;
      const bookingIds = (bookings || []).map((b: any) => b.id);
      if (bookingIds.length) {
        const rideIds = [...new Set((bookings || []).map((b: any) => b.ride_id))];
        const [{ data: rides, error: rideError }, { data: payments, error: paymentError }] = await Promise.all([
          admin.from("rides").select("id,owner_id").in("id", rideIds),
          admin.from("payment_transactions").select("booking_id,amount_paise,currency,status,razorpay_payment_id")
            .in("booking_id", bookingIds).eq("status", "captured")
        ]);
        if (rideError) throw rideError;
        if (paymentError) throw paymentError;
        const rideMap = new Map((rides || []).map((r: any) => [Number(r.id), r]));
        const paymentMap = new Map<number, any>();
        for (const p of (payments || [])) if (!paymentMap.has(Number(p.booking_id))) paymentMap.set(Number(p.booking_id), p);
        for (const b of (bookings || []) as any[]) {
          const ride: any = rideMap.get(Number(b.ride_id));
          const payment = paymentMap.get(Number(b.id));
          if (!ride?.owner_id || !payment) continue;
          const gross = Number(payment.amount_paise || 0) / 100;
          const net = Math.max(0, Number((gross - Number(b.gst_amount || 0) - Number(b.platform_commission || 0)).toFixed(2)));
          const confirmedAt = new Date(b.passenger_confirmed_at);
          const deadline = new Date(confirmedAt.getTime() + 24 * 60 * 60 * 1000);
          const { error: insertError } = await admin.from("driver_payouts").upsert({
            booking_id: b.id,
            driver_id: ride.owner_id,
            passenger_confirmed_at: b.passenger_confirmed_at,
            dispute_deadline: deadline.toISOString(),
            amount: net,
            currency: payment.currency || "INR"
          }, { onConflict: "booking_id", ignoreDuplicates: true });
          if (insertError) throw insertError;
        }
      }
      const { error: refreshError } = await admin.rpc("refresh_driver_payout_eligibility");
      if (refreshError) throw refreshError;
      const { data: payouts, error: payoutError } = await admin.from("driver_payouts")
        .select("id,booking_id,driver_id,passenger_confirmed_at,dispute_deadline,amount,currency,status,dispute_reason,admin_note,payout_reference,processing_started_at,paid_at,created_at")
        .order("created_at", { ascending: false }).limit(1000);
      if (payoutError) throw payoutError;
      const ids = [...new Set((payouts || []).map((p: any) => p.booking_id))];
      const { data: relatedBookings } = ids.length
        ? await admin.from("booking_requests").select("id,passenger_name,ride_id").in("id", ids)
        : { data: [] };
      const relatedRideIds = [...new Set((relatedBookings || []).map((b: any) => b.ride_id))];
      const { data: relatedRides } = relatedRideIds.length
        ? await admin.from("rides").select("id,owner_id,from_city,to_city").in("id", relatedRideIds)
        : { data: [] };
      const { data: bankAccounts, error: bankError } = await admin.rpc("rm_admin_driver_banks_list");
      if (bankError) throw bankError;
      const bookingMap = new Map((relatedBookings || []).map((b: any) => [Number(b.id), b]));
      const rideMap = new Map((relatedRides || []).map((r: any) => [Number(r.id), r]));
      const bankMap = new Map((bankAccounts || []).map((b: any) => [b.driver_id, b]));
      return json({
        policy: { dispute_window_hours: 24, payout_processing_days_min: 1, payout_processing_days_max: 3, manual_admin_transfer: true },
        payouts: (payouts || []).map((p: any) => {
          const b: any = bookingMap.get(Number(p.booking_id)) || {};
          const ride: any = rideMap.get(Number(b.ride_id)) || {};
          return { ...p, passenger_name: b.passenger_name || "Passenger", from_city: ride.from_city || null, to_city: ride.to_city || null, bank_account: bankMap.get(ride.owner_id) || null };
        })
      });
    }

    const payoutId = Number(body?.payout_id);
    if (!Number.isInteger(payoutId) || payoutId <= 0) return json({ error: "Valid payout_id is required" }, 400);
    const { data: current, error: currentError } = await admin.from("driver_payouts")
      .select("id,status,dispute_deadline,driver_id").eq("id", payoutId).maybeSingle();
    if (currentError) throw currentError;
    if (!current) return json({ error: "Payout not found" }, 404);

    let update: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (action === "mark_processing") {
      if (current.status !== "payable") return json({ error: "Only payable payouts can be moved to processing" }, 409);
      const { data: bankAccount, error: bankError } = await admin.rpc("rm_driver_bank_get", { p_driver_id: current.driver_id });
      if (bankError) throw bankError;
      if (!bankAccount || bankAccount.status !== "verified") {
        return json({ error: "Driver bank account must be verified before payout processing." }, 409);
      }
      update = { ...update, status: "processing", processing_started_at: new Date().toISOString() };
    } else if (action === "mark_paid") {
      if (current.status !== "processing") return json({ error: "Only processing payouts can be marked paid" }, 409);
      const payoutReference = String(body?.payout_reference || "").trim();
      if (!payoutReference) return json({ error: "Bank/UPI transaction reference is required before marking Paid" }, 400);
      update = { ...update, status: "paid", paid_at: new Date().toISOString(),
        payout_reference: payoutReference,
        admin_note: String(body?.admin_note || "").trim() || null };
    } else if (action === "mark_disputed") {
      if (["paid", "disputed_on_hold"].includes(current.status)) return json({ error: "Payout cannot be placed on hold from its current status" }, 409);
      update = { ...update, status: "disputed_on_hold", dispute_reason: String(body?.dispute_reason || "").trim() || "Admin review required" };
    } else if (action === "resolve_dispute") {
      if (current.status !== "disputed_on_hold") return json({ error: "Payout is not on dispute hold" }, 409);
      update = { ...update, status: new Date(current.dispute_deadline).getTime() <= Date.now() ? "payable" : "24_hours_hold",
        dispute_reason: null, admin_note: String(body?.admin_note || "").trim() || "Dispute reviewed and resolved" };
    } else {
      return json({ error: "Unsupported action" }, 400);
    }
    // Compare-and-set: only one concurrent admin request can move this payout
    // from the state that was read above. This prevents duplicate processing.
    const { data: saved, error: saveError } = await admin.from("driver_payouts")
      .update(update).eq("id", payoutId).eq("status", current.status).select("*").maybeSingle();
    if (saveError) throw saveError;
    if (!saved) return json({ error: "Payout status changed by another admin. Refresh and try again." }, 409);

    const auditAction = action;
    const auditNote = String(body?.admin_note || body?.dispute_reason || "").trim() || null;
    const { error: auditError } = await admin.from("driver_payout_audit").insert({
      payout_id: payoutId,
      admin_user_id: authData.user.id,
      action: auditAction,
      previous_status: current.status,
      new_status: saved.status,
      payout_reference: saved.payout_reference || null,
      note: auditNote
    });
    if (auditError) {
      console.error("Payout updated but audit insert failed:", auditError.message);
      return json({ error: "Payout status changed but audit log failed. Contact support and do not repeat the transfer." }, 500);
    }
    return json({ success: true, payout: saved });
  } catch (error) {
    console.error("admin-driver-payouts error:", error instanceof Error ? error.message : "unknown");
    return json({ error: "Unable to process driver payout request" }, 500);
  }
});