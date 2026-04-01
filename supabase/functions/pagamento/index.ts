// ══════════════════════════════════════════════════════════════════
//  Score Map — Edge Function: Pagamento via Mercado Pago
//  Supabase Edge Functions (Deno)
//
//  Rotas:
//    POST /pagamento/pix      → gera cobrança PIX
//    POST /pagamento/cartao   → processa cartão de crédito
//    POST /pagamento/boleto   → gera boleto
//    GET  /pagamento/status/:id → consulta status de um pagamento
//    POST /pagamento/webhook  → recebe notificações do Mercado Pago
// ══════════════════════════════════════════════════════════════════

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// ── Variáveis de ambiente (configurar no painel do Supabase) ──────
// Secrets: MP_ACCESS_TOKEN, SUPABASE_SERVICE_KEY
// Env vars: SUPABASE_URL (automático)
const MP_ACCESS_TOKEN  = Deno.env.get("MP_ACCESS_TOKEN")  ?? "";
const SUPABASE_URL     = Deno.env.get("SUPABASE_URL")     ?? "";
const SUPABASE_SERVICE = Deno.env.get("SUPABASE_SERVICE_KEY") ?? "";

const MP_BASE = "https://api.mercadopago.com";

// ── Planos disponíveis ────────────────────────────────────────────
const PLANOS: Record<string, { nome: string; preco: number; meses: number }> = {
  "1": { nome: "Score Map — Acesso 1 Mês",   preco: 27.00, meses: 1 },
  "2": { nome: "Score Map — Acesso 2 Meses", preco: 43.20, meses: 2 },
  "3": { nome: "Score Map — Acesso 3 Meses", preco: 44.97, meses: 3 },
};

// ── CORS ──────────────────────────────────────────────────────────
const CORS = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function err(msg: string, status = 400) {
  return json({ error: msg }, status);
}

// ── Supabase admin (service key — acesso total) ───────────────────
function supabaseAdmin() {
  return createClient(SUPABASE_URL, SUPABASE_SERVICE, {
    auth: { persistSession: false },
  });
}

// ── Atualiza expira_em na tabela aprovacoes ───────────────────────
// Se já tem data futura, SOMA os meses em cima dela (acumula)
async function ativarAcesso(userId: string, meses: number) {
  const db = supabaseAdmin();

  // Lê data atual
  const { data } = await db
    .from("aprovacoes")
    .select("expira_em")
    .eq("user_id", userId)
    .limit(1)
    .single();

  const agora = new Date();
  const base = data?.expira_em && new Date(data.expira_em) > agora
    ? new Date(data.expira_em)   // ainda válido → soma em cima
    : agora;                      // expirado/sem data → começa agora

  const novaExpiracao = new Date(base);
  novaExpiracao.setMonth(novaExpiracao.getMonth() + meses);

  await db
    .from("aprovacoes")
    .update({ expira_em: novaExpiracao.toISOString(), aprovado: true })
    .eq("user_id", userId);

  return novaExpiracao;
}

// ── Recupera user_id a partir do external_reference ──────────────
// O external_reference é: scoremap_{plano}_{userId}_{timestamp}
function parseRef(ref: string): { planoId: string; userId: string } | null {
  const parts = ref.split("_");
  // formato: scoremap_<planoId>_<userId>_<ts>
  if (parts.length < 4 || parts[0] !== "scoremap") return null;
  return { planoId: parts[1], userId: parts[2] };
}

// ════════════════════════════════════════════════════════════════
//  ROTEADOR PRINCIPAL
// ════════════════════════════════════════════════════════════════
serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  const url  = new URL(req.url);
  const path = url.pathname.replace(/.*\/pagamento/, ""); // ex: /pix, /webhook

  // ── Extrai user_id do JWT do Supabase (para rotas autenticadas) ─
  async function getUserId(): Promise<string | null> {
    const auth = req.headers.get("Authorization") ?? "";
    const jwt  = auth.replace("Bearer ", "").trim();
    if (!jwt) return null;
    try {
      const db   = supabaseAdmin();
      const { data } = await db.auth.getUser(jwt);
      return data?.user?.id ?? null;
    } catch { return null; }
  }

  // ────────────────────────────────────────────────────────────────
  //  GET /status/:paymentId — consulta status de um pagamento
  // ────────────────────────────────────────────────────────────────
  if (req.method === "GET" && path.startsWith("/status/")) {
    const paymentId = path.replace("/status/", "");
    const r = await fetch(`${MP_BASE}/v1/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
    });
    const data = await r.json();
    return json({ status: data.status, detail: data.status_detail });
  }

  // ────────────────────────────────────────────────────────────────
  //  POST /pix — gera cobrança PIX
  // ────────────────────────────────────────────────────────────────
  if (req.method === "POST" && path === "/pix") {
    const userId = await getUserId();
    if (!userId) return err("Não autorizado", 401);

    const body   = await req.json();
    const planoId = String(body.plano ?? "1");
    const plano  = PLANOS[planoId];
    if (!plano) return err("Plano inválido");

    const ref  = `scoremap_${planoId}_${userId}_${Date.now()}`;
    const email = body.email ?? "cliente@scoremap.app";

    const r = await fetch(`${MP_BASE}/v1/payments`, {
      method: "POST",
      headers: {
        "Content-Type":    "application/json",
        Authorization:     `Bearer ${MP_ACCESS_TOKEN}`,
        "X-Idempotency-Key": ref,
      },
      body: JSON.stringify({
        transaction_amount: plano.preco,
        description:        plano.nome,
        payment_method_id:  "pix",
        payer:              { email },
        external_reference: ref,
        notification_url:   `${SUPABASE_URL}/functions/v1/pagamento/webhook`,
      }),
    });

    if (!r.ok) {
      const e = await r.json();
      console.error("MP PIX error:", e);
      return err("Erro ao gerar PIX", 502);
    }

    const data = await r.json();
    return json({
      id:       data.id,
      qr_code:  data.point_of_interaction?.transaction_data?.qr_code,
      qr_base64: data.point_of_interaction?.transaction_data?.qr_code_base64,
      status:   data.status,
    });
  }

  // ────────────────────────────────────────────────────────────────
  //  POST /cartao — processa cartão de crédito
  // ────────────────────────────────────────────────────────────────
  if (req.method === "POST" && path === "/cartao") {
    const userId = await getUserId();
    if (!userId) return err("Não autorizado", 401);

    const body     = await req.json();
    const planoId  = String(body.plano ?? "1");
    const plano    = PLANOS[planoId];
    if (!plano) return err("Plano inválido");

    const ref   = `scoremap_${planoId}_${userId}_${Date.now()}`;
    const email = body.email ?? "cliente@scoremap.app";

    const r = await fetch(`${MP_BASE}/v1/payments`, {
      method: "POST",
      headers: {
        "Content-Type":    "application/json",
        Authorization:     `Bearer ${MP_ACCESS_TOKEN}`,
        "X-Idempotency-Key": ref,
      },
      body: JSON.stringify({
        transaction_amount: plano.preco,
        description:        plano.nome,
        installments:       body.installments ?? 1,
        token:              body.token,          // card token gerado pelo SDK MP no frontend
        payment_method_id:  body.payment_method_id ?? undefined,
        payer:              { email },
        external_reference: ref,
        notification_url:   `${SUPABASE_URL}/functions/v1/pagamento/webhook`,
      }),
    });

    if (!r.ok) {
      const e = await r.json();
      console.error("MP Cartão error:", e);
      return err("Erro ao processar cartão", 502);
    }

    const data = await r.json();

    // Se aprovado imediatamente, ativa o acesso já
    if (data.status === "approved") {
      await ativarAcesso(userId, plano.meses);
    }

    return json({ status: data.status, detail: data.status_detail, id: data.id });
  }

  // ────────────────────────────────────────────────────────────────
  //  POST /boleto — gera boleto bancário
  // ────────────────────────────────────────────────────────────────
  if (req.method === "POST" && path === "/boleto") {
    const userId = await getUserId();
    if (!userId) return err("Não autorizado", 401);

    const body    = await req.json();
    const planoId = String(body.plano ?? "1");
    const plano   = PLANOS[planoId];
    if (!plano) return err("Plano inválido");

    const ref   = `scoremap_${planoId}_${userId}_${Date.now()}`;
    const email = body.email ?? "cliente@scoremap.app";

    const r = await fetch(`${MP_BASE}/v1/payments`, {
      method: "POST",
      headers: {
        "Content-Type":    "application/json",
        Authorization:     `Bearer ${MP_ACCESS_TOKEN}`,
        "X-Idempotency-Key": ref,
      },
      body: JSON.stringify({
        transaction_amount: plano.preco,
        description:        plano.nome,
        payment_method_id:  "bolbradesco",
        payer: {
          email,
          first_name:     body.first_name ?? "Cliente",
          last_name:      body.last_name  ?? "Score Map",
          identification: {
            type:   "CPF",
            number: body.cpf ?? "00000000000",
          },
        },
        external_reference: ref,
        notification_url:   `${SUPABASE_URL}/functions/v1/pagamento/webhook`,
      }),
    });

    if (!r.ok) {
      const e = await r.json();
      console.error("MP Boleto error:", e);
      return err("Erro ao gerar boleto", 502);
    }

    const data = await r.json();
    return json({
      id:           data.id,
      boleto_url:   data.transaction_details?.external_resource_url,
      linha_digitavel: data.barcode?.content,
      status:       data.status,
    });
  }

  // ────────────────────────────────────────────────────────────────
  //  POST /webhook — recebe notificações do Mercado Pago
  //  O MP chama este endpoint automaticamente quando o status muda
  // ────────────────────────────────────────────────────────────────
  if (req.method === "POST" && path === "/webhook") {
    let body: Record<string, unknown> = {};
    try { body = await req.json(); } catch { /* body vazio é normal no MP */ }

    const topic = (body.type ?? url.searchParams.get("topic")) as string;
    const paymentId = body.data?.id ?? url.searchParams.get("id");

    // MP envia vários tipos — só nos interessa "payment"
    if (topic !== "payment" || !paymentId) {
      return new Response("ok", { status: 200, headers: CORS });
    }

    // Consulta o pagamento no MP para obter status real
    const r = await fetch(`${MP_BASE}/v1/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
    });

    if (!r.ok) {
      console.error("Webhook: falha ao consultar pagamento", paymentId);
      return new Response("erro", { status: 200, headers: CORS }); // sempre 200 pro MP
    }

    const payment = await r.json();
    console.log(`Webhook payment ${paymentId}: status=${payment.status} ref=${payment.external_reference}`);

    if (payment.status === "approved") {
      const parsed = parseRef(payment.external_reference ?? "");
      if (parsed) {
        const plano = PLANOS[parsed.planoId];
        if (plano) {
          const novaData = await ativarAcesso(parsed.userId, plano.meses);
          console.log(`✅ Acesso ativado: user=${parsed.userId} expira=${novaData.toISOString()}`);
        }
      }
    }

    // Sempre retorna 200 — MP retentar se receber outro status
    return new Response("ok", { status: 200, headers: CORS });
  }

  return err("Rota não encontrada", 404);
});
