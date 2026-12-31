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
    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Invalid session" }, 401);
    const userId = authData.user.id;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "get");

    if (action === "get") {
      const { data, error } = await admin.rpc("rm_driver_bank_get", { p_driver_id: userId });
      if (error) throw error;
      return json({ account: data || null });
    }
    if (action === "save") {
      const holder = String(body?.account_holder_name || "").trim();
      const bank = String(body?.bank_name || "").trim();
      const account = String(body?.account_number || "").replace(/\\s+/g, "");
      const confirm = String(body?.confirm_account_number || "").replace(/\\s+/g, "");
      const ifsc = String(body?.ifsc || "").trim().toUpperCase();
      if (holder.length < 2 || holder.length > 120 || bank.length < 2 || bank.length > 120 ||
          !/^[0-9]{9,18}$/.test(account) || account !== confirm ||
          !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
        return json({ error: "Enter valid bank details and make sure both account numbers match." }, 400);
      }
      const { data, error } = await admin.rpc("rm_driver_bank_save", {
        p_driver_id: userId, p_account_holder_name: holder, p_bank_name: bank,
        p_account_number: account, p_ifsc: ifsc
      });
      if (error) return json({ error: "Bank details could not be saved. Please check the details and retry." }, 400);
      return json({ account: data, message: "Bank details saved and sent for admin verification." });
    }

    const { data: adminRow, error: adminError } = await admin.from("admin_users")
      .select("user_id").eq("user_id", userId).maybeSingle();
    if (adminError) throw adminError;
    if (!adminRow) return json({ error: "Admin access required" }, 403);
    if (action === "admin_list") {
      const { data, error } = await admin.rpc("rm_admin_driver_banks_list");
      if (error) throw error;
      return json({ accounts: data || [] });
    }
    if (action === "admin_review") {
      const driverId = String(body?.driver_id || "");
      const status = String(body?.status || "");
      const note = String(body?.note || "").trim().slice(0, 500);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(driverId) ||
          !["verified", "rejected"].includes(status)) return json({ error: "Invalid review details." }, 400);
      const { data, error } = await admin.rpc("rm_admin_driver_bank_review", {
        p_driver_id: driverId, p_status: status, p_admin_id: userId, p_note: note || null
      });
      if (error) throw error;
      const { error: auditError } = await admin.from("admin_audit_logs").insert({
        admin_user_id: userId, action: "driver_bank_account_" + status, target_user_id: driverId,
        details: { status, note: note || null, account_last4: data?.account_last4 || null }
      });
      if (auditError) return json({ error: "Review status changed but audit logging failed. Contact support before further action." }, 500);
      return json({ account: data, message: "Bank account review updated." });
    }
    return json({ error: "Unsupported action" }, 400);
  } catch (error) {
    console.error("driver-bank-account error:", error instanceof Error ? error.message : "unknown");
    return json({ error: "Unable to process bank account request." }, 500);
  }
});