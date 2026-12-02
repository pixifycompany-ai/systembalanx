import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { buscarCandidatas, criarReceita, vincularOuCriarReceita, vincularReceita, type AlvoReceita } from "../_shared/conciliar.ts";
import { buscarCustomer } from "../_shared/asaas.ts";
import { FUSO_PADRAO, fusoDoUsuario, hojeNoFuso } from "../_shared/fuso.ts";
import { assinaturaCompartilhada, hojeSP, sincronizarPausa } from "../_shared/pausa.ts";
import {
  apagarReceitaSeCriada, conciliarGrupoPorTotal, contratosDaAssinatura, inserirCobranca, isPago, lancarJurosMulta,
  lerRegra, linhasDaFatura, mapStatus, registrarFatura, repartir, STATUS_ABERTO, type LinhaCobranca,
} from "../_shared/faturas.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

function asaasBase(env: string) {
  return env === "production" || env === "prod"
    ? "https://api.asaas.com/v3"
    : "https://api-sandbox.asaas.com/v3";
}

// Recorrência do contrato -> cycle do Asaas.
// Asaas aceita: WEEKLY(7d), BIWEEKLY(15d), MONTHLY, BIMONTHLY, QUARTERLY, SEMIANNUALLY, YEARLY.
// Intervalos arbitrários (21d, 28d...) NÃO existem como cycle nativo.
function cicloAsaas(recorrencia: string): string {
  switch (recorrencia) {
    case "semanal": return "WEEKLY";
    case "quinzenal": return "BIWEEKLY";
    case "mensal": return "MONTHLY";
    case "bimestral": return "BIMONTHLY";
    case "trimestral": return "QUARTERLY";
    case "semestral": return "SEMIANNUALLY";
    case "anual": return "YEARLY";
    default: return "MONTHLY";
  }
}

// Multa (fine) e juros ao mês (interest) por atraso — só entram se > 0.
function multaJuros(body: any) {
  const multa = Number(body?.multa_percent) || 0;
  const juros = Number(body?.juros_percent) || 0;
  const extra: Record<string, unknown> = {};
  if (multa > 0) extra.fine = { value: multa, type: "PERCENTAGE" };
  if (juros > 0) extra.interest = { value: juros };
  return extra;
}

// Próxima data de vencimento a partir do dia (1..31), no formato YYYY-MM-DD.
function proximoVencimento(dia: number): string {
  const hoje = new Date();
  const d = Math.min(Math.max(dia || 10, 1), 28);
  let alvo = new Date(hoje.getFullYear(), hoje.getMonth(), d);
  if (alvo <= hoje) alvo = new Date(hoje.getFullYear(), hoje.getMonth() + 1, d);
  return alvo.toISOString().split("T")[0];
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);
    const token = authHeader.replace("Bearer ", "");
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user } } = await supabase.auth.getUser(token);
    if (!user) return json({ error: "Unauthorized" }, 401);

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    // Config Asaas do usuário
    const { data: cfg } = await admin.from("cobranca_config").select("asaas_api_key, asaas_env").eq("user_id", user.id).maybeSingle();
    if (!cfg?.asaas_api_key) return json({ error: "Conecte sua conta Asaas em Meu Perfil antes de cobrar." }, 400);
    const base = asaasBase(cfg.asaas_env || "production");
    const headers = { "Content-Type": "application/json", access_token: cfg.asaas_api_key as string };

    const body = await req.json().catch(() => ({}));
    const action = body.action as string;

    // Paywall server-side: ações que CRIAM cobrança só com assinatura ativa.
    // Gerir/baixar o que já existe (sincronizar, cancelar, receber-manual...) segue liberado.
    const ACOES_PREMIUM = new Set(["criar-contrato", "criar-avulsa", "criar-avulsa-parcelada", "criar-de-receitas", "agrupar"]);
    if (ACOES_PREMIUM.has(action)) {
      const { data: acesso } = await admin.rpc("user_tem_acesso", { uid: user.id });
      if (acesso === false) {
        return json({ error: "Sua assinatura está inativa. Regularize o plano para criar novas cobranças." }, 402);
      }
    }

    // Garante um customer Asaas para o cliente (cria se faltar)
    async function ensureCustomer(clienteId: string): Promise<string> {
      const { data: cli } = await admin.from("clientes").select("*").eq("id", clienteId).eq("user_id", user.id).maybeSingle();
      if (!cli) throw new Error("Cliente não encontrado.");
      if (cli.asaas_customer_id) return cli.asaas_customer_id as string;
      const cpf = String(cli.cpf_cnpj || "").replace(/\D/g, "");
      const res = await fetch(`${base}/customers`, {
        method: "POST",
        headers,
        // notificationDisabled: true → Asaas NÃO manda email/SMS/WhatsApp. Usamos só o link.
        body: JSON.stringify({ name: cli.nome, cpfCnpj: cpf || undefined, email: cli.email || undefined, externalReference: cli.id, notificationDisabled: true }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j?.errors?.[0]?.description || "Erro ao criar cliente no Asaas.");
      await admin.from("clientes").update({ asaas_customer_id: j.id }).eq("id", cli.id);
      return j.id as string;
    }

    // Nome do cliente no Asaas (cacheado por customer) — pra identificar cobranças
    // que vieram do Asaas sem vínculo no BALANX (ex.: assinaturas de outra plataforma).
    const nomeCustomerCache = new Map<string, string | null>();
    async function nomeCustomer(customerId: string | null | undefined): Promise<string | null> {
      if (!customerId) return null;
      if (nomeCustomerCache.has(customerId)) return nomeCustomerCache.get(customerId)!;
      const c = await buscarCustomer(cfg.asaas_api_key as string, cfg.asaas_env as string, customerId);
      const nome = c?.nome ?? null;
      nomeCustomerCache.set(customerId, nome);
      return nome;
    }

    // Cria a cobrança interna + a receita "a receber" (vincula a já lançada, se houver)
    const registrar = (opts: LinhaCobranca) => inserirCobranca(admin, user.id, opts);

    // Cobrança avulsa/parcelada ligada a um contrato do MESMO cliente: segue a regra
    // de envio dele (se a cobrança não tiver regra própria) e herda PIX/NF.
    async function contratoVinculado(contratoId: unknown, clienteId: string | null) {
      if (!contratoId || typeof contratoId !== "string") return null;
      const { data } = await admin.from("contratos").select("id, cliente_id, envio_pix, exigir_nf")
        .eq("id", contratoId).eq("user_id", user!.id).maybeSingle();
      if (!data) throw new Error("Contrato não encontrado.");
      if (clienteId && data.cliente_id && data.cliente_id !== clienteId) throw new Error("O contrato é de outro cliente.");
      return data as { id: string; cliente_id: string | null; envio_pix: boolean | null; exigir_nf: boolean | null };
    }
    const regraBody = lerRegra(body.regra);

    // Importa TODAS as faturas em aberto de uma assinatura (que o Asaas já gerou)
    // como cobranças + receitas "a receber", sem duplicar. Só as não pagas —
    // as pagas históricas ficam de fora pra não recriar receita já lançada.
    // Assinatura de grupo: cada fatura vira uma linha por contrato.
    async function importarPagamentos(opts: {
      subId: string; contrato_id: string | null; cliente_id: string | null; conta_id: string | null; descricao: string; exigir_nf?: boolean; envio_pix?: boolean;
    }): Promise<number> {
      let novas = 0;
      try {
        const pr = await fetch(`${base}/subscriptions/${opts.subId}/payments`, { headers });
        if (!pr.ok) return 0;
        const pj = await pr.json();
        for (const pay of pj?.data || []) {
          if (!STATUS_ABERTO.includes(pay.status)) continue;
          const criou = await registrarFatura(admin, user.id, pay, opts.subId, {
            conta_id: opts.conta_id,
            customerNome: await nomeCustomer(pay.customer),
            fallback: { contrato_id: opts.contrato_id, cliente_id: opts.cliente_id, descricao: opts.descricao, exigir_nf: opts.exigir_nf, envio_pix: opts.envio_pix },
          });
          if (criou) novas++;
        }
      } catch (_) { /* ignore */ }
      return novas;
    }

    // ===== CRIAR RECORRENTE (a partir de um contrato) =====
    if (action === "criar-contrato") {
      const { contrato_id, forma_pagamento, conta_id } = body;
      const forma = (forma_pagamento || "UNDEFINED") as string;
      const { data: contrato } = await admin.from("contratos").select("*").eq("id", contrato_id).eq("user_id", user.id).maybeSingle();
      if (!contrato) return json({ error: "Contrato não encontrado." }, 404);
      if (!contrato.cliente_id) return json({ error: "Contrato sem cliente vinculado." }, 400);
      // Já tem assinatura ligada? Confirma no Asaas se ela ainda existe.
      // Se existir de verdade → bloqueia (senão cobraria em dobro).
      // Se estiver apagada/inexistente (referência órfã) → limpa e segue criando.
      if (contrato.asaas_subscription_id) {
        const chk = await fetch(`${base}/subscriptions/${contrato.asaas_subscription_id}`, { headers });
        const sj = chk.ok ? await chk.json().catch(() => null) : null;
        const viva = chk.ok && sj && sj.deleted !== true && !["EXPIRED", "INACTIVE"].includes(sj.status);
        if (viva) {
          return json({ error: "Este contrato já tem assinatura ativa no Asaas. Clique em \"Sincronizar cobranças\" (topo) para importar as faturas." }, 400);
        }
        await admin.from("contratos").update({ asaas_subscription_id: null }).eq("id", contrato.id);
        contrato.asaas_subscription_id = null;
      }

      const customer = await ensureCustomer(contrato.cliente_id);
      const nextDueDate = proximoVencimento(Number(contrato.dia_vencimento) || 10);
      const subRes = await fetch(`${base}/subscriptions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          customer,
          billingType: forma,
          value: Number(contrato.valor),
          nextDueDate,
          cycle: cicloAsaas(contrato.recorrencia),
          description: contrato.descricao || "Assinatura",
          externalReference: contrato.id,
          ...multaJuros(body),
        }),
      });
      const sub = await subRes.json();
      if (!subRes.ok) return json({ error: sub?.errors?.[0]?.description || "Erro ao criar assinatura no Asaas." }, 400);
      await admin.from("contratos").update({ asaas_subscription_id: sub.id }).eq("id", contrato.id);

      // Primeira cobrança gerada
      let pay: any = null;
      try {
        const pr = await fetch(`${base}/subscriptions/${sub.id}/payments`, { headers });
        const pj = await pr.json();
        pay = pj?.data?.[0] ?? null;
      } catch (_) { /* ignore */ }

      const cob = await registrar({
        cliente_id: contrato.cliente_id,
        contrato_id: contrato.id,
        conta_id: conta_id || null,
        tipo: "recorrente",
        asaas_payment_id: pay?.id ?? null,
        asaas_subscription_id: sub.id,
        descricao: contrato.descricao || "Assinatura",
        valor: pay ? Number(pay.value) : Number(contrato.valor),
        vencimento: pay?.dueDate || nextDueDate,
        forma,
        status: pay ? mapStatus(pay.status) : "pendente",
        invoice_url: pay?.invoiceUrl ?? null,
        exigir_nf: !!contrato.exigir_nf,
        envio_pix: !!contrato.envio_pix,
      });
      return json({ ok: true, cobranca: cob, invoiceUrl: pay?.invoiceUrl ?? null });
    }

    // ===== CRIAR AVULSA (cobrança única) =====
    if (action === "criar-avulsa") {
      const { cliente_id, valor, vencimento, descricao, forma_pagamento, conta_id } = body;
      if (!cliente_id || !valor || !vencimento) return json({ error: "Informe cliente, valor e vencimento." }, 400);
      const forma = (forma_pagamento || "UNDEFINED") as string;
      let ctv: Awaited<ReturnType<typeof contratoVinculado>>;
      try { ctv = await contratoVinculado(body.contrato_id, cliente_id); } catch (e) { return json({ error: (e as Error).message }, 400); }
      const customer = await ensureCustomer(cliente_id);
      const payRes = await fetch(`${base}/payments`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          customer,
          billingType: forma,
          value: Number(valor),
          dueDate: vencimento,
          description: descricao || "Cobrança",
          externalReference: cliente_id,
          ...multaJuros(body),
        }),
      });
      const pay = await payRes.json();
      if (!payRes.ok) return json({ error: pay?.errors?.[0]?.description || "Erro ao criar cobrança no Asaas." }, 400);
      const cob = await registrar({
        cliente_id, contrato_id: ctv?.id ?? null, conta_id: conta_id || null, tipo: "avulsa",
        asaas_payment_id: pay.id, asaas_subscription_id: null,
        descricao: descricao || "Cobrança", valor: Number(valor), vencimento,
        forma, status: mapStatus(pay.status), invoice_url: pay.invoiceUrl ?? null,
        envio_pix: body.envio_pix !== undefined ? !!body.envio_pix : !!ctv?.envio_pix,
        exigir_nf: !!ctv?.exigir_nf, regra: regraBody,
      });
      return json({ ok: true, cobranca: cob, invoiceUrl: pay.invoiceUrl ?? null });
    }

    // ===== CRIAR AVULSA PARCELADA (datas e valores personalizados) =====
    // Em vez do parcelamento nativo do Asaas (intervalos fixos mensais), cria N
    // cobranças independentes — uma por parcela, com o vencimento e o valor que o
    // usuário informar (ex.: 1.200 em 4x a cada 30 dias, ou 20/40/60/80 dias).
    if (action === "criar-avulsa-parcelada") {
      const { cliente_id, descricao, forma_pagamento, conta_id, parcelas } = body;
      if (!cliente_id || !Array.isArray(parcelas) || parcelas.length < 2) {
        return json({ error: "Informe o cliente e ao menos 2 parcelas." }, 400);
      }
      const items = (parcelas as any[]).map((p) => ({ valor: Number(p?.valor), vencimento: String(p?.vencimento || "") }));
      if (items.some((it) => !(it.valor > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(it.vencimento))) {
        return json({ error: "Cada parcela precisa de valor (> 0) e data de vencimento válida." }, 400);
      }
      const N = items.length;
      const forma = (forma_pagamento || "UNDEFINED") as string;
      const desc = (descricao || "Cobrança") as string;
      let ctv: Awaited<ReturnType<typeof contratoVinculado>>;
      try { ctv = await contratoVinculado(body.contrato_id, cliente_id); } catch (e) { return json({ error: (e as Error).message }, 400); }
      const grupo = crypto.randomUUID();
      const customer = await ensureCustomer(cliente_id);

      // 1) Cria TODAS as cobranças no Asaas primeiro; se alguma falhar, desfaz as já criadas.
      const pays: { pay: any; it: { valor: number; vencimento: string }; i: number }[] = [];
      for (let i = 0; i < N; i++) {
        const it = items[i];
        const r = await fetch(`${base}/payments`, {
          method: "POST", headers,
          body: JSON.stringify({
            customer, billingType: forma, value: it.valor, dueDate: it.vencimento,
            description: `${desc} (${i + 1}/${N})`, externalReference: cliente_id, ...multaJuros(body),
          }),
        });
        const pay = await r.json();
        if (!r.ok) {
          for (const p of pays) { await fetch(`${base}/payments/${p.pay.id}`, { method: "DELETE", headers }).catch(() => {}); }
          return json({ error: `Parcela ${i + 1}: ${pay?.errors?.[0]?.description || "erro ao criar no Asaas."}` }, 400);
        }
        pays.push({ pay, it, i });
      }

      // 2) Registra as cobranças locais + receitas a receber.
      for (const { pay, it, i } of pays) {
        await registrar({
          cliente_id, contrato_id: ctv?.id ?? null, conta_id: conta_id || null, tipo: "avulsa",
          asaas_payment_id: pay.id, asaas_subscription_id: null,
          descricao: `${desc} (${i + 1}/${N})`, valor: it.valor, vencimento: it.vencimento,
          forma, status: mapStatus(pay.status), invoice_url: pay.invoiceUrl ?? null,
          envio_pix: body.envio_pix !== undefined ? !!body.envio_pix : !!ctv?.envio_pix,
          exigir_nf: !!ctv?.exigir_nf, regra: regraBody, grupo_id: grupo,
        });
      }
      return json({ ok: true, parcelas: N });
    }

    // ===== CRIAR A PARTIR DE LANÇAMENTOS já existentes (Fluxo de Caixa) =====
    // Uma cobrança no Asaas por receita selecionada, ligada a ELA (não cria receita
    // nova). Ex.: "Criação de LP (1/4)" + as próximas parcelas. Vencimento passado
    // vira hoje (o Asaas não aceita data retroativa).
    if (action === "criar-de-receitas") {
      const { forma_pagamento, conta_id } = body;
      const ids: string[] = Array.isArray(body.receita_ids) ? [...new Set((body.receita_ids as unknown[]).map(String))] : [];
      if (!ids.length) return json({ error: "Selecione ao menos um lançamento." }, 400);
      if (ids.length > 36) return json({ error: "Máximo de 36 lançamentos por vez." }, 400);

      const { data: recs } = await admin.from("receitas")
        .select("id, cliente_id, contrato_id, descricao, valor, data_vencimento, status, conta_id")
        .eq("user_id", user.id).in("id", ids);
      const grupo = ids.length > 1 ? crypto.randomUUID() : null;
      if (!recs || recs.length !== ids.length) return json({ error: "Lançamento não encontrado." }, 404);
      const { data: jaLigadas } = await admin.from("cobrancas").select("receita_id")
        .eq("user_id", user.id).in("receita_id", ids).not("status", "in", "(cancelado,estornado)");
      if (jaLigadas?.length) return json({ error: "Um ou mais lançamentos já têm cobrança no Asaas." }, 409);
      for (const r of recs) {
        if (!r.cliente_id) return json({ error: `"${r.descricao}" não tem cliente vinculado.` }, 400);
        if (!["pendente", "atrasado"].includes(r.status)) return json({ error: `"${r.descricao}" já foi recebido.` }, 400);
        if (!(Number(r.valor) > 0)) return json({ error: `"${r.descricao}" está com valor inválido.` }, 400);
      }

      const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
      const forma = (forma_pagamento || "UNDEFINED") as string;
      const ordem = [...recs].sort((a: any, b: any) => String(a.data_vencimento).localeCompare(String(b.data_vencimento)));

      // 1) Cria todas no Asaas; se alguma falhar, desfaz as já criadas.
      const criadas: { pay: any; r: any; venc: string }[] = [];
      for (const r of ordem as any[]) {
        const venc = String(r.data_vencimento) < hoje ? hoje : String(r.data_vencimento);
        let erro: string | null = null;
        let pay: any = null;
        try {
          const customer = await ensureCustomer(r.cliente_id);
          const res = await fetch(`${base}/payments`, {
            method: "POST", headers,
            body: JSON.stringify({
              customer, billingType: forma, value: Number(r.valor), dueDate: venc,
              description: r.descricao || "Cobrança", externalReference: r.cliente_id, ...multaJuros(body),
            }),
          });
          pay = await res.json();
          if (!res.ok) erro = pay?.errors?.[0]?.description || "erro ao criar no Asaas.";
        } catch (e) {
          erro = e instanceof Error ? e.message : "erro ao criar no Asaas.";
        }
        if (erro) {
          for (const c of criadas) { await fetch(`${base}/payments/${c.pay.id}`, { method: "DELETE", headers }).catch(() => {}); }
          return json({ error: `"${r.descricao}": ${erro}` }, 400);
        }
        criadas.push({ pay, r, venc });
      }

      // 2) Registra as cobranças ligadas às receitas existentes.
      for (const { pay, r, venc } of criadas) {
        await registrar({
          regra: regraBody, grupo_id: grupo,
          cliente_id: r.cliente_id, contrato_id: (r as any).contrato_id ?? null, conta_id: conta_id || r.conta_id || null, tipo: "avulsa",
          asaas_payment_id: pay.id, asaas_subscription_id: null,
          descricao: r.descricao || "Cobrança", valor: Number(r.valor), vencimento: venc,
          forma, status: mapStatus(pay.status), invoice_url: pay.invoiceUrl ?? null,
          envio_pix: !!body.envio_pix, receita_id: r.id, receita_conta_id: r.conta_id ?? null,
        });
        // Vencimento ajustado p/ hoje: o lançamento deixa de estar "atrasado".
        if (venc !== String(r.data_vencimento) && r.status === "atrasado") {
          await admin.from("receitas").update({ status: "pendente" }).eq("id", r.id).eq("user_id", user.id);
        }
      }
      return json({
        ok: true,
        criadas: criadas.length,
        ajustadas: criadas.filter((c) => c.venc !== String(c.r.data_vencimento)).length,
      });
    }

    // ===== LISTAR ASSINATURAS existentes no Asaas (do cliente) =====
    if (action === "listar-assinaturas") {
      const { cliente_id } = body;
      let customerId: string | null = null;
      if (cliente_id) {
        const { data: cli } = await admin.from("clientes").select("asaas_customer_id, cpf_cnpj").eq("id", cliente_id).eq("user_id", user.id).maybeSingle();
        customerId = (cli?.asaas_customer_id as string) ?? null;
        if (!customerId && cli?.cpf_cnpj) {
          const cpf = String(cli.cpf_cnpj).replace(/\D/g, "");
          if (cpf) {
            const cr = await fetch(`${base}/customers?cpfCnpj=${cpf}`, { headers });
            const cj = await cr.json();
            customerId = cj?.data?.[0]?.id ?? null;
            if (customerId) await admin.from("clientes").update({ asaas_customer_id: customerId }).eq("id", cliente_id);
          }
        }
      }
      const url = customerId ? `${base}/subscriptions?customer=${customerId}&limit=100` : `${base}/subscriptions?limit=100`;
      const r = await fetch(url, { headers });
      const j = await r.json();
      if (!r.ok) return json({ error: j?.errors?.[0]?.description || "Erro ao listar assinaturas." }, 400);
      const subs = (j?.data || []).map((s: any) => ({ id: s.id, value: s.value, cycle: s.cycle, description: s.description, status: s.status, nextDueDate: s.nextDueDate, billingType: s.billingType }));
      const ids = subs.map((s: any) => s.id);
      const { data: usadas } = await admin.from("contratos").select("asaas_subscription_id").eq("user_id", user.id).in("asaas_subscription_id", ids.length ? ids : ["-"]);
      const usadasSet = new Set((usadas || []).map((u: any) => u.asaas_subscription_id));
      return json({ ok: true, assinaturas: subs.map((s: any) => ({ ...s, vinculada: usadasSet.has(s.id) })) });
    }

    // ===== VINCULAR assinatura existente a um contrato =====
    if (action === "vincular-assinatura") {
      const { contrato_id, asaas_subscription_id, conta_id } = body;
      const { data: contrato } = await admin.from("contratos").select("*").eq("id", contrato_id).eq("user_id", user.id).maybeSingle();
      if (!contrato) return json({ error: "Contrato não encontrado." }, 404);
      if (contrato.asaas_subscription_id) return json({ error: "Este contrato já tem cobrança vinculada." }, 400);

      const { data: outro } = await admin.from("contratos").select("id")
        .eq("user_id", user.id).eq("asaas_subscription_id", asaas_subscription_id).neq("id", contrato.id).limit(1).maybeSingle();
      if (outro) return json({ error: "Essa assinatura já cobra outro contrato. Para cobrar vários contratos num boleto só, use 'Cobrar juntos' em Contratos." }, 400);

      const sr = await fetch(`${base}/subscriptions/${asaas_subscription_id}`, { headers });
      const sub = await sr.json();
      if (!sr.ok) return json({ error: sub?.errors?.[0]?.description || "Assinatura não encontrada no Asaas." }, 400);

      // Vincula + puxa o valor do Asaas pro contrato
      await admin.from("contratos").update({ asaas_subscription_id: sub.id, valor: Number(sub.value) }).eq("id", contrato.id);
      if (contrato.cliente_id && sub.customer) {
        await admin.from("clientes").update({ asaas_customer_id: sub.customer }).eq("id", contrato.cliente_id).is("asaas_customer_id", null);
      }
      // Desliga as notificações do Asaas pra esse cliente (email/SMS/WhatsApp)
      if (sub.customer) {
        await fetch(`${base}/customers/${sub.customer}`, { method: "POST", headers, body: JSON.stringify({ notificationDisabled: true }) }).catch(() => {});
      }

      // Importa TODAS as faturas em aberto que o Asaas já gerou (a receber)
      const novas = await importarPagamentos({
        subId: sub.id, contrato_id: contrato.id, cliente_id: contrato.cliente_id,
        conta_id: conta_id || null, descricao: contrato.descricao || sub.description || "Assinatura",
        exigir_nf: !!contrato.exigir_nf, envio_pix: !!contrato.envio_pix,
      });
      return json({ ok: true, valor: Number(sub.value), cobrancas: novas });
    }

    // ===== DESVINCULAR assinatura (desfaz o vínculo no BALANX, não mexe no Asaas) =====
    if (action === "desvincular-assinatura") {
      const { contrato_id } = body;
      const { data: contrato } = await admin.from("contratos").select("id, asaas_subscription_id").eq("id", contrato_id).eq("user_id", user.id).maybeSingle();
      if (!contrato) return json({ error: "Contrato não encontrado." }, 404);
      const subId = contrato.asaas_subscription_id as string | null;
      // Tira o vínculo do contrato.
      await admin.from("contratos").update({ asaas_subscription_id: null }).eq("id", contrato.id);
      // Cancela as cobranças locais NÃO pagas desse contrato/assinatura e remove as
      // receitas criadas pela integração (parcela lançada à mão é preservada).
      let removidas = 0;
      if (subId) {
        const { data: cobs } = await admin.from("cobrancas").select("*")
          .eq("user_id", user.id).eq("asaas_subscription_id", subId).eq("contrato_id", contrato.id)
          .not("status", "in", "(cancelado,estornado)");
        for (const c of cobs || []) {
          if (c.status === "pago") continue; // histórico pago fica
          await apagarReceitaSeCriada(admin, c);
          await admin.from("cobrancas").update({ status: "cancelado", receita_id: null, updated_at: new Date().toISOString() }).eq("id", c.id);
          removidas++;
        }
      }
      // A assinatura continua existindo no Asaas (apenas deixou de ser rastreada aqui).
      return json({ ok: true, removidas });
    }

    // ===== PAUSAR / REATIVAR CONTRATO (assinatura no Asaas) =====
    // Pausa: grava o período; a assinatura é suspensa (INACTIVE) quando a pausa
    // começa — hoje, ou pelo cron diário se a data for futura — e as cobranças
    // aguardando que caem na pausa são canceladas. Reativar: volta a ACTIVE e o
    // trigger do contrato regera as receitas.
    if (action === "pausar-contrato" || action === "reativar-contrato") {
      const { contrato_id } = body;
      const { data: contrato } = await admin.from("contratos").select("*").eq("id", contrato_id).maybeSingle();
      if (!contrato) return json({ error: "Contrato não encontrado." }, 404);
      const { data: podeVer } = await supabase.from("contratos").select("id").eq("id", contrato_id).maybeSingle();
      if (!podeVer) return json({ error: "Contrato não encontrado." }, 404);
      const hoje = hojeSP();

      if (action === "reativar-contrato") {
        const r = await sincronizarPausa(admin, cfg as any, { ...contrato, pausado_desde: null, pausado_ate: null }, hoje);
        if (r.acao === "nada") await admin.from("contratos").update({ pausado_desde: null, pausado_ate: null, asaas_pausado: false }).eq("id", contrato_id);
        return json({ ok: true });
      }

      const desde = String(body.desde || hoje).slice(0, 10);
      const ate = body.ate ? String(body.ate).slice(0, 10) : null;
      if (ate && ate < desde) return json({ error: "A data final da pausa é antes do início." }, 400);
      if (await assinaturaCompartilhada(admin, contrato)) {
        return json({ error: "Este contrato divide a assinatura do Asaas com outro contrato. Para pausar só ele, ajuste o valor da assinatura." }, 400);
      }
      // A pausa substitui o "não gerar receitas": ao reativar, a janela volta a ser lançada.
      const { error: upErr } = await admin.from("contratos").update({ pausado_desde: desde, pausado_ate: ate, gerar_receitas: true }).eq("id", contrato_id);
      if (upErr) return json({ error: upErr.message }, 400);
      const r = await sincronizarPausa(admin, cfg as any, { ...contrato, pausado_desde: desde, pausado_ate: ate }, hoje);
      return json({ ok: true, canceladas: r.canceladas, asaasSuspenso: r.acao === "pausou" || (contrato.asaas_pausado && desde <= hoje) });
    }

    // ===== ENCERRAR CONTRATO: cancela as cobranças AGUARDANDO (pendentes) e
    // PRESERVA as VENCIDAS; para a assinatura no Asaas (se este contrato for o
    // único dono). O status 'encerrado' do contrato é gravado pelo front. =====
    if (action === "encerrar-contrato") {
      const { contrato_id } = body;
      const { data: contrato } = await admin.from("contratos").select("id, asaas_subscription_id").eq("id", contrato_id).eq("user_id", user.id).maybeSingle();
      if (!contrato) return json({ error: "Contrato não encontrado." }, 404);
      const subId = contrato.asaas_subscription_id as string | null;

      // 1) Cancela só as PENDENTES (aguardando). Vencidas/atrasadas/pagas ficam.
      const { data: cobs } = await admin.from("cobrancas").select("*")
        .eq("user_id", user.id).eq("contrato_id", contrato_id).eq("status", "pendente");
      let canceladas = 0;
      for (const c of cobs || []) {
        // Se a fatura é compartilhada (agrupada com outro contrato), não apaga no
        // Asaas pra não prejudicar os outros — só cancela a linha local.
        if (c.asaas_payment_id) {
          const { data: outras } = await admin.from("cobrancas").select("id")
            .eq("user_id", user.id).eq("asaas_payment_id", c.asaas_payment_id).neq("contrato_id", contrato_id).limit(1);
          if (!(outras || []).length) {
            await fetch(`${base}/payments/${c.asaas_payment_id}`, { method: "DELETE", headers }).catch(() => {});
          }
        }
        await apagarReceitaSeCriada(admin, c);
        await admin.from("cobrancas").update({ status: "cancelado", receita_id: null, updated_at: new Date().toISOString() }).eq("id", c.id);
        canceladas++;
      }

      // 2) Para a assinatura no Asaas (só se nenhum outro contrato usa a mesma) e desvincula.
      if (subId) {
        const { data: outrosContr } = await admin.from("contratos").select("id")
          .eq("user_id", user.id).eq("asaas_subscription_id", subId).neq("id", contrato_id).limit(1);
        if (!(outrosContr || []).length) {
          await fetch(`${base}/subscriptions/${subId}`, { method: "DELETE", headers }).catch(() => {});
        }
        await admin.from("contratos").update({ asaas_subscription_id: null }).eq("id", contrato_id);
      }
      return json({ ok: true, canceladas });
    }

    // ===== AGRUPAR: vários contratos do mesmo cliente numa assinatura só =====
    // modo "criar": nova assinatura no Asaas com a soma dos contratos.
    // modo "vincular": usa uma assinatura que já existe; o valor do Asaas vale e,
    // se a soma for diferente, é repartido proporcionalmente entre os contratos.
    // Cada fatura vira uma linha por contrato (uma receita por contrato).
    if (action === "agrupar") {
      const ids: string[] = Array.isArray(body.contrato_ids) ? [...new Set(body.contrato_ids as string[])] : [];
      if (ids.length < 2) return json({ error: "Selecione pelo menos 2 contratos." }, 400);
      const { data: lista } = await admin.from("contratos").select("*")
        .eq("user_id", user.id).in("id", ids).order("created_at", { ascending: true });
      const contratos = lista || [];
      if (contratos.length !== ids.length) return json({ error: "Contrato não encontrado." }, 404);

      const clienteId = contratos[0].cliente_id;
      if (!clienteId || contratos.some((c) => c.cliente_id !== clienteId)) {
        return json({ error: "Os contratos precisam ser do mesmo cliente (a assinatura do Asaas é de um cliente só)." }, 400);
      }
      const recorrencia = contratos[0].recorrencia;
      if (recorrencia === "unico" || contratos.some((c) => c.recorrencia !== recorrencia)) {
        return json({ error: "Os contratos precisam ter a mesma recorrência (ex.: todos mensais)." }, 400);
      }
      const inativos = contratos.filter((c) => c.status !== "ativo");
      if (inativos.length) return json({ error: `Só dá pra agrupar contratos ativos: ${inativos.map((c) => c.descricao).join(", ")}.` }, 400);

      // Contratos que já têm assinatura individual no Asaas. Para unificar, essas
      // assinaturas precisam ser canceladas antes (senão cobraria em duplicidade).
      const jaCobrados = contratos.filter((c) => c.asaas_subscription_id);
      if (jaCobrados.length && !body.cancelar_existentes) {
        return json({
          error: `Estes contratos já têm assinatura no Asaas: ${jaCobrados.map((c) => c.descricao).join(", ")}.`,
          precisaCancelar: jaCobrados.map((c) => c.descricao),
        }, 409);
      }
      // Cancela as assinaturas individuais no Asaas e limpa cobranças/receitas pendentes.
      for (const c of jaCobrados) {
        await fetch(`${base}/subscriptions/${c.asaas_subscription_id}`, { method: "DELETE", headers }).catch(() => {});
        const { data: velhas } = await admin.from("cobrancas").select("id, receita_id")
          .eq("user_id", user.id).eq("asaas_subscription_id", c.asaas_subscription_id).in("status", ["pendente", "vencido"]);
        for (const v of velhas || []) {
          if (v.receita_id) await admin.from("receitas").delete().eq("id", v.receita_id).eq("status", "pendente");
          await admin.from("cobrancas").update({ status: "cancelado", receita_id: null, updated_at: new Date().toISOString() }).eq("id", v.id);
        }
        await admin.from("contratos").update({ asaas_subscription_id: null }).eq("id", c.id);
      }

      let subId: string;
      let total: number;
      const ajustes: { contrato_id: string; descricao: string; de: number; para: number }[] = [];

      if (body.modo === "vincular") {
        const sr = await fetch(`${base}/subscriptions/${body.asaas_subscription_id}`, { headers });
        const sub = await sr.json();
        if (!sr.ok) return json({ error: sub?.errors?.[0]?.description || "Assinatura não encontrada no Asaas." }, 400);
        const { data: outro } = await admin.from("contratos").select("id")
          .eq("user_id", user.id).eq("asaas_subscription_id", sub.id).limit(1).maybeSingle();
        if (outro) return json({ error: "Essa assinatura já cobra outro contrato." }, 400);
        subId = sub.id;
        total = Number(sub.value);

        const soma = contratos.reduce((s, c) => s + (Number(c.valor) || 0), 0);
        if (Math.abs(soma - total) >= 0.01) {
          const novos = repartir(total, contratos.map((c) => Number(c.valor) || 0));
          for (let i = 0; i < contratos.length; i++) {
            ajustes.push({ contrato_id: contratos[i].id, descricao: contratos[i].descricao, de: Number(contratos[i].valor), para: novos[i] });
            await admin.from("contratos").update({ valor: novos[i] }).eq("id", contratos[i].id);
          }
        }
        if (sub.customer) {
          await admin.from("clientes").update({ asaas_customer_id: sub.customer }).eq("id", clienteId).is("asaas_customer_id", null);
          await fetch(`${base}/customers/${sub.customer}`, { method: "POST", headers, body: JSON.stringify({ notificationDisabled: true }) }).catch(() => {});
        }
        const diaSub = Number(String(sub.nextDueDate || "").slice(8, 10));
        if (diaSub) await admin.from("contratos").update({ dia_vencimento: diaSub }).in("id", ids);
      } else {
        const customer = await ensureCustomer(clienteId);
        total = Math.round(contratos.reduce((s, c) => s + (Number(c.valor) || 0), 0) * 100) / 100;
        const dia = Number(body.dia_vencimento) || Number(contratos[0].dia_vencimento) || 10;
        const subRes = await fetch(`${base}/subscriptions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            customer,
            billingType: body.forma_pagamento || "UNDEFINED",
            value: total,
            nextDueDate: proximoVencimento(dia),
            cycle: cicloAsaas(recorrencia),
            description: contratos.map((c) => c.descricao).join(" + ").slice(0, 500),
            externalReference: contratos[0].id,
            ...multaJuros(body),
          }),
        });
        const sub = await subRes.json();
        if (!subRes.ok) return json({ error: sub?.errors?.[0]?.description || "Erro ao criar assinatura no Asaas." }, 400);
        subId = sub.id;
        await admin.from("contratos").update({ dia_vencimento: Math.min(Math.max(dia, 1), 28) }).in("id", ids);
      }

      await admin.from("contratos").update({ asaas_subscription_id: subId }).in("id", ids);

      // Corrida com o webhook: ao criar a assinatura o Asaas dispara o webhook na
      // hora, que pode criar a fatura como UMA linha (sem contrato) antes daqui.
      // Removemos essas linhas prévias para recriar uma por contrato.
      const { data: previas } = await admin.from("cobrancas")
        .select("id, receita_id, contrato_id").eq("user_id", user.id).eq("asaas_subscription_id", subId);
      for (const p of previas || []) {
        if (p.contrato_id) continue; // já está certo
        if (p.receita_id) await admin.from("receitas").delete().eq("id", p.receita_id).eq("status", "pendente");
        await admin.from("cobrancas").delete().eq("id", p.id);
      }

      const faturas = await importarPagamentos({
        subId, contrato_id: null, cliente_id: clienteId, conta_id: body.conta_id || null, descricao: "Assinatura",
      });
      return json({ ok: true, asaas_subscription_id: subId, total, faturas, ajustes });
    }

    // ===== REAJUSTAR: muda o valor da assinatura E das faturas PENDENTES =====
    if (action === "reajustar-assinatura") {
      const { contrato_id, novo_valor } = body;
      const valor = Number(novo_valor);
      if (!valor || valor <= 0) return json({ error: "Valor inválido." }, 400);
      const { data: contrato } = await admin.from("contratos").select("asaas_subscription_id").eq("id", contrato_id).eq("user_id", user.id).maybeSingle();
      if (!contrato?.asaas_subscription_id) return json({ ok: true, updated: false });

      // Grupo: a assinatura cobra a SOMA dos contratos (com o novo valor deste).
      const doGrupo = await contratosDaAssinatura(admin, user.id, contrato.asaas_subscription_id);
      const totalAssinatura = doGrupo.length > 1
        ? Math.round(doGrupo.reduce((s, c) => s + (c.id === contrato_id ? valor : Number(c.valor) || 0), 0) * 100) / 100
        : valor;

      // updatePendingPayments:true → Asaas atualiza a assinatura E as cobranças pendentes.
      const r = await fetch(`${base}/subscriptions/${contrato.asaas_subscription_id}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ value: totalAssinatura, updatePendingPayments: true }),
      });
      const j = await r.json();
      if (!r.ok) return json({ error: j?.errors?.[0]?.description || "Erro ao reajustar no Asaas." }, 400);

      // Reflete localmente: linhas em aberto DESTE contrato + suas receitas a receber
      // (no grupo, as partes dos outros contratos não mudam).
      const { data: cobs } = await admin.from("cobrancas").select("id, receita_id")
        .eq("user_id", user.id).eq("asaas_subscription_id", contrato.asaas_subscription_id)
        .eq("contrato_id", contrato_id).in("status", ["pendente", "vencido"]);
      for (const c of cobs || []) {
        await admin.from("cobrancas").update({ valor, updated_at: new Date().toISOString() }).eq("id", c.id);
        if (c.receita_id) await admin.from("receitas").update({ valor }).eq("id", c.receita_id).in("status", ["pendente", "atrasado"]);
      }
      // Parcelas futuras do contrato ainda sem fatura (ex.: "(5/12)", "(6/12)") seguem o novo valor.
      await admin.from("receitas").update({ valor })
        .eq("user_id", user.id).eq("contrato_id", contrato_id).eq("status", "pendente")
        .is("origem_receita_id", null).gte("data_vencimento", new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }));
      return json({ ok: true, updated: true });
    }

    // ===== ALTERAR UMA COBRANÇA (vencimento e/ou valor) — usado pela IARA =====
    // Atualiza no Asaas e espelha na(s) linha(s) local(is) e nas receitas em aberto
    // vinculadas. Fatura agrupada (vários contratos): só a data muda (o valor é a soma).
    if (action === "alterar-cobranca") {
      const { cobranca_id } = body;
      const novoVenc = typeof body.vencimento === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.vencimento) ? body.vencimento : null;
      const novoValor = body.valor != null ? Math.round(Number(body.valor) * 100) / 100 : null;
      if (!novoVenc && !(novoValor && novoValor > 0)) return json({ error: "Informe o novo vencimento ou o novo valor." }, 400);
      const { data: cob } = await admin.from("cobrancas").select("*").eq("id", cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!cob) return json({ error: "Cobrança não encontrada." }, 404);
      if (!["pendente", "vencido"].includes(cob.status)) return json({ error: "Só dá para alterar cobrança em aberto." }, 400);
      const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
      if (novoVenc && novoVenc < hoje) return json({ error: "O novo vencimento não pode ser no passado." }, 400);
      const linhas = await linhasDaFatura(admin, cob);
      const agrupada = linhas.length > 1;
      if (agrupada && novoValor) return json({ error: "Esta fatura junta vários contratos: o valor só muda pelos contratos. A data dá para mudar." }, 400);
      if (cob.asaas_payment_id) {
        const payload: Record<string, unknown> = {};
        if (novoVenc) payload.dueDate = novoVenc;
        if (novoValor) payload.value = novoValor;
        const r = await fetch(`${base}/payments/${cob.asaas_payment_id}`, { method: "POST", headers, body: JSON.stringify(payload) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return json({ error: (j as any)?.errors?.[0]?.description || "O Asaas não aceitou a alteração." }, 400);
      }
      for (const linha of linhas) {
        const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (novoVenc) { upd.vencimento = novoVenc; if (linha.status === "vencido") upd.status = "pendente"; }
        if (novoValor) upd.valor = novoValor;
        await admin.from("cobrancas").update(upd).eq("id", linha.id);
        if (linha.receita_id) {
          const ur: Record<string, unknown> = {};
          if (novoVenc) { ur.data_vencimento = novoVenc; ur.status = "pendente"; }
          if (novoValor) ur.valor = novoValor;
          await admin.from("receitas").update(ur).eq("id", linha.receita_id).in("status", ["pendente", "atrasado"]);
        }
      }
      return json({ ok: true, agrupada });
    }

    // ===== CANCELAR SÓ ESTA COBRANÇA (sem mexer na assinatura) — usado pela IARA =====
    // Avulsa: some no Asaas e a receita criada por ela sai. De assinatura: cancela só
    // este mês; a assinatura segue e o lançamento "a receber" do mês fica (desvinculado),
    // para a pessoa decidir.
    if (action === "cancelar-parcela") {
      const { cobranca_id } = body;
      const { data: cob } = await admin.from("cobrancas").select("*").eq("id", cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!cob) return json({ error: "Cobrança não encontrada." }, 404);
      if (!["pendente", "vencido"].includes(cob.status)) return json({ error: "Só dá para cancelar cobrança em aberto (paga não)." }, 400);
      if (cob.asaas_payment_id) {
        const r = await fetch(`${base}/payments/${cob.asaas_payment_id}`, { method: "DELETE", headers });
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          return json({ error: (j as any)?.errors?.[0]?.description || "O Asaas não aceitou o cancelamento." }, 400);
        }
      }
      const deAssinatura = !!cob.asaas_subscription_id;
      for (const linha of await linhasDaFatura(admin, cob)) {
        if (!deAssinatura) await apagarReceitaSeCriada(admin, linha);
        await admin.from("cobrancas").update({ status: "cancelado", receita_id: null, updated_at: new Date().toISOString() }).eq("id", linha.id);
      }
      return json({ ok: true, de_assinatura: deAssinatura });
    }

    // ===== CANCELAR / EXCLUIR (some no Asaas também) =====
    if (action === "cancelar" || action === "excluir") {
      const { cobranca_id } = body;
      const { data: cob } = await admin.from("cobrancas").select("*").eq("id", cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!cob) return json({ error: "Cobrança não encontrada." }, 404);

      // Remove no Asaas: assinatura (recorrente) e/ou a cobrança individual
      if (cob.asaas_subscription_id) {
        await fetch(`${base}/subscriptions/${cob.asaas_subscription_id}`, { method: "DELETE", headers }).catch(() => {});
      }
      if (cob.asaas_payment_id) {
        await fetch(`${base}/payments/${cob.asaas_payment_id}`, { method: "DELETE", headers }).catch(() => {});
      }
      // Libera o(s) contrato(s) pra poder recriar (no grupo, desfaz o agrupamento)
      if (cob.asaas_subscription_id) {
        await admin.from("contratos").update({ asaas_subscription_id: null })
          .eq("user_id", user.id).eq("asaas_subscription_id", cob.asaas_subscription_id);
      } else if (cob.contrato_id) {
        await admin.from("contratos").update({ asaas_subscription_id: null }).eq("id", cob.contrato_id);
      }

      // Todas as linhas da mesma fatura (grupo). A receita só é apagada se foi criada
      // pela integração; parcela lançada à mão continua lá, apenas desvinculada.
      for (const linha of await linhasDaFatura(admin, cob)) {
        await apagarReceitaSeCriada(admin, linha);
        if (action === "excluir") {
          await admin.from("cobrancas").delete().eq("id", linha.id);
        } else {
          await admin.from("cobrancas").update({ status: "cancelado", receita_id: null, updated_at: new Date().toISOString() }).eq("id", linha.id);
        }
      }
      return json({ ok: true });
    }

    // ===== ATUALIZAR FORMA de recebimento (billingType no Asaas) =====
    if (action === "atualizar-forma") {
      const { cobranca_id, forma_pagamento } = body;
      const forma = (forma_pagamento || "UNDEFINED") as string;
      const { data: cob } = await admin.from("cobrancas").select("*").eq("id", cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!cob) return json({ error: "Cobrança não encontrada." }, 404);
      if (["pago", "cancelado", "estornado"].includes(cob.status)) {
        return json({ error: "Não dá pra alterar a forma de uma cobrança já paga/cancelada." }, 400);
      }

      if (cob.asaas_subscription_id) {
        // updatePendingPayments:true → altera a assinatura E as faturas pendentes.
        const r = await fetch(`${base}/subscriptions/${cob.asaas_subscription_id}`, {
          method: "POST", headers,
          body: JSON.stringify({ billingType: forma, updatePendingPayments: true }),
        });
        const j = await r.json();
        if (!r.ok) return json({ error: j?.errors?.[0]?.description || "Erro ao alterar forma no Asaas." }, 400);
        const { data: cobs } = await admin.from("cobrancas").select("id")
          .eq("user_id", user.id).eq("asaas_subscription_id", cob.asaas_subscription_id).in("status", ["pendente", "vencido"]);
        for (const c of cobs || []) {
          await admin.from("cobrancas").update({ forma_pagamento: forma, updated_at: new Date().toISOString() }).eq("id", c.id);
        }
      } else if (cob.asaas_payment_id) {
        const r = await fetch(`${base}/payments/${cob.asaas_payment_id}`, {
          method: "POST", headers,
          body: JSON.stringify({ billingType: forma }),
        });
        const j = await r.json();
        if (!r.ok) return json({ error: j?.errors?.[0]?.description || "Erro ao alterar forma no Asaas." }, 400);
        await admin.from("cobrancas").update({ forma_pagamento: forma, updated_at: new Date().toISOString() }).eq("id", cob.id);
      } else {
        await admin.from("cobrancas").update({ forma_pagamento: forma, updated_at: new Date().toISOString() }).eq("id", cob.id);
      }
      return json({ ok: true });
    }

    // ===== ATUALIZAR A PARTIR DA RECEITA (edição no Fluxo de Caixa) =====
    // A receita é editada no app → a cobrança em aberto ligada a ela acompanha no
    // Asaas: valor, descrição e vencimento (se não for data passada). Fatura agrupada
    // (várias receitas numa cobrança): valor = soma das receitas; vencimento mantido.
    if (action === "atualizar-de-receita") {
      const { receita_id } = body;
      const { data: rec } = await admin.from("receitas").select("id, valor, descricao, data_vencimento").eq("id", receita_id).eq("user_id", user.id).maybeSingle();
      if (!rec) return json({ error: "Receita não encontrada." }, 404);
      const { data: cob } = await admin.from("cobrancas").select("*").eq("receita_id", rec.id).eq("user_id", user.id)
        .not("status", "in", "(cancelado,estornado)").order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (!cob) return json({ ok: true, sem_cobranca: true });
      if (cob.status === "pago") return json({ ok: true, ja_paga: true });

      const linhas = await linhasDaFatura(admin, cob);
      const agrupada = linhas.length > 1;
      let valorNovo = Number(rec.valor);
      if (agrupada) {
        const ids = linhas.map((l: any) => l.receita_id).filter(Boolean);
        const { data: recs } = await admin.from("receitas").select("id, valor").in("id", ids);
        valorNovo = (recs || []).reduce((t: number, r: any) => t + Number(r.valor || 0), 0);
      }
      valorNovo = Math.round(valorNovo * 100) / 100;
      const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
      const novoVenc = !agrupada && rec.data_vencimento && rec.data_vencimento >= hoje ? rec.data_vencimento : null;
      const vencIgnorado = !agrupada && rec.data_vencimento && rec.data_vencimento < hoje && rec.data_vencimento !== cob.vencimento;

      if (cob.asaas_payment_id) {
        const payload: Record<string, unknown> = { value: valorNovo };
        if (novoVenc) payload.dueDate = novoVenc;
        if (!agrupada && rec.descricao) payload.description = String(rec.descricao).slice(0, 500);
        const r = await fetch(`${base}/payments/${cob.asaas_payment_id}`, { method: "POST", headers, body: JSON.stringify(payload) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return json({ error: (j as any)?.errors?.[0]?.description || "O Asaas não aceitou a alteração da cobrança." }, 400);
      }
      for (const linha of linhas) {
        const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (linha.id === cob.id || !agrupada) {
          if (!agrupada) upd.valor = valorNovo;
          if (novoVenc) upd.vencimento = novoVenc;
          if (!agrupada && rec.descricao) upd.descricao = rec.descricao;
        }
        if (agrupada) {
          const { data: rl } = await admin.from("receitas").select("valor").eq("id", linha.receita_id).maybeSingle();
          if (rl) upd.valor = Number(rl.valor);
        }
        await admin.from("cobrancas").update(upd).eq("id", linha.id);
      }
      return json({ ok: true, atualizada: true, valor: valorNovo, vencimento_ignorado: !!vencIgnorado, agrupada });
    }

    // ===== ATUALIZAR CONTA de recebimento (cobrança + receita vinculada) =====
    if (action === "atualizar-conta") {
      const { cobranca_id, conta_id } = body;
      const { data: cob } = await admin.from("cobrancas").select("*").eq("id", cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!cob) return json({ error: "Cobrança não encontrada." }, 404);
      // O dinheiro da fatura cai numa conta só: vale para todas as linhas do grupo.
      for (const linha of await linhasDaFatura(admin, cob)) {
        await admin.from("cobrancas").update({ conta_id: conta_id || null, updated_at: new Date().toISOString() }).eq("id", linha.id);
        if (linha.receita_id) await admin.from("receitas").update({ conta_id: conta_id || null }).eq("id", linha.receita_id);
      }
      return json({ ok: true });
    }

    // ===== VINCULAR CLIENTE (cobrança veio do Asaas sem cliente no BALANX) =====
    // Liga a cobrança (e a receita a receber) a um cliente do cadastro. Útil para
    // cobranças criadas direto no Asaas, que sincronizam sem cliente_id.
    if (action === "atualizar-cliente") {
      const { cobranca_id, cliente_id } = body;
      const { data: cob } = await admin.from("cobrancas").select("*").eq("id", cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!cob) return json({ error: "Cobrança não encontrada." }, 404);
      let cli: { id: string } | null = null;
      if (cliente_id) {
        const { data } = await admin.from("clientes").select("id").eq("id", cliente_id).eq("user_id", user.id).maybeSingle();
        if (!data) return json({ error: "Cliente não encontrado." }, 404);
        cli = data;
      }
      // Uma fatura = um cliente: vale para todas as linhas do grupo e suas receitas.
      for (const linha of await linhasDaFatura(admin, cob)) {
        await admin.from("cobrancas").update({ cliente_id: cli?.id ?? null, updated_at: new Date().toISOString() }).eq("id", linha.id);
        if (linha.receita_id) await admin.from("receitas").update({ cliente_id: cli?.id ?? null }).eq("id", linha.receita_id);
      }
      return json({ ok: true });
    }

    // ===== RECEBER MANUAL (pagou por fora, ex.: Pix em outro banco) =====
    // Marca no Asaas como recebido em dinheiro (receiveInCash) e baixa a receita.
    if (action === "receber-manual") {
      const { cobranca_id, data_pagamento } = body;
      // Opcional: valor que de fato entrou (≠ do cobrado) e forma (Pix…). Só para cobrança de uma linha.
      const valorRecebido = Number(body.valor) > 0 ? Math.round(Number(body.valor) * 100) / 100 : null;
      const FORMAS = new Set(["pix", "boleto", "cartao_credito", "cartao_debito", "dinheiro", "transferencia"]);
      const formaRecebida = FORMAS.has(body.forma_pagamento) ? body.forma_pagamento : null;
      const { data: cob } = await admin.from("cobrancas").select("*").eq("id", cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!cob) return json({ error: "Cobrança não encontrada." }, 404);
      if (cob.status === "pago") return json({ ok: true, jaPago: true });
      if (!cob.asaas_payment_id) return json({ error: "Cobrança sem pagamento no Asaas." }, 400);
      // "Hoje" no horário de Brasília (o Asaas valida a data contra Brasília): em UTC, depois das 21h já é "amanhã" e dá erro de data.
      // O Asaas confere a data com o horário de Brasília; empresas em outro fuso (ex.: MT) usam o próprio, limitado a hoje em Brasília.
      const hojeBR = hojeNoFuso(FUSO_PADRAO);
      const hojeEmpresa = hojeNoFuso(await fusoDoUsuario(admin, user.id));
      const dia = data_pagamento || (hojeEmpresa > hojeBR ? hojeBR : hojeEmpresa);
      // Grupo: a fatura é uma só → recebe o total e baixa todas as linhas/receitas.
      const linhas = await linhasDaFatura(admin, cob);
      const total = Math.round(linhas.reduce((s, l) => s + (Number(l.valor) || 0), 0) * 100) / 100;
      if (valorRecebido && linhas.length > 1) return json({ error: "Essa cobrança junta vários lançamentos num pagamento só: registre o valor diferente em Cobranças → Identificar pagamento." }, 400);
      const valorFinal = valorRecebido ?? total;

      const r = await fetch(`${base}/payments/${cob.asaas_payment_id}/receiveInCash`, {
        method: "POST",
        headers,
        body: JSON.stringify({ paymentDate: dia, value: valorFinal, notifyCustomer: false }),
      });
      const j = await r.json();
      if (!r.ok) return json({ error: j?.errors?.[0]?.description || "Erro ao registrar pagamento no Asaas." }, 400);

      for (const linha of linhas) {
        await admin.from("cobrancas").update({ status: "pago", data_pagamento: dia, updated_at: new Date().toISOString(), ...(valorRecebido ? { valor: valorRecebido } : {}) }).eq("id", linha.id);
        if (linha.receita_id) await admin.from("receitas").update({ status: "recebido", data_recebimento: dia,
          ...(valorRecebido ? { valor: valorRecebido } : {}), ...(formaRecebida ? { forma_pagamento: formaRecebida } : {}) }).eq("id", linha.receita_id);
      }
      return json({ ok: true });
    }

    // ===== CONCILIAÇÃO: cobranças sem receita ↔ receitas já lançadas =====
    // deno-lint-ignore no-explicit-any
    const alvoDe = (c: any): AlvoReceita => ({
      user_id: user.id, cliente_id: c.cliente_id, contrato_id: c.contrato_id, conta_id: c.conta_id,
      descricao: c.descricao || "", valor: Number(c.valor), vencimento: c.vencimento,
      pago: c.status === "pago", data_pagamento: c.data_pagamento,
    });

    if (action === "conciliar-listar") {
      const { data: cobs } = await admin.from("cobrancas").select("*")
        .eq("user_id", user.id).is("receita_id", null)
        .not("status", "in", "(cancelado,estornado)")
        .order("vencimento", { ascending: true });
      const itens = [];
      for (const c of cobs || []) {
        itens.push({ cobranca: c, candidatas: await buscarCandidatas(admin, alvoDe(c), 60) });
      }
      return json({ itens });
    }

    if (action === "conciliar-aplicar") {
      const lista = Array.isArray(body.itens) ? body.itens : [];
      let vinculadas = 0, criadas = 0;
      const erros: string[] = [];
      for (const it of lista) {
        const { data: c } = await admin.from("cobrancas").select("*").eq("id", it.cobranca_id).eq("user_id", user.id).maybeSingle();
        if (!c || c.receita_id) continue;
        if (it.receita_id) {
          const { data: rec } = await admin.from("receitas").select("id, conta_id").eq("id", it.receita_id).eq("user_id", user.id).maybeSingle();
          if (!rec) { erros.push("Receita não encontrada."); continue; }
          const { data: jaUsada } = await admin.from("cobrancas").select("id").eq("receita_id", rec.id).limit(1).maybeSingle();
          if (jaUsada) { erros.push("Uma receita escolhida já está ligada a outra cobrança."); continue; }
          await vincularReceita(admin, rec.id, alvoDe(c), rec.conta_id);
          await admin.from("cobrancas").update({ receita_id: rec.id, updated_at: new Date().toISOString() }).eq("id", c.id);
          vinculadas++;
        } else if (it.criar) {
          const id = await criarReceita(admin, alvoDe(c));
          if (!id) { erros.push("Falha ao criar receita."); continue; }
          await admin.from("cobrancas").update({ receita_id: id, updated_at: new Date().toISOString() }).eq("id", c.id);
          criadas++;
        }
      }
      return json({ ok: true, vinculadas, criadas, erros });
    }

    // ===== VÍNCULO MANUAL cobrança ↔ lançamento (vincular, trocar, desfazer) =====
    if (action === "vincular-receita") {
      const agora = new Date().toISOString();
      const { data: c } = await admin.from("cobrancas").select("*").eq("id", body.cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!c) return json({ error: "Cobrança não encontrada." }, 404);
      const { data: rec } = await admin.from("receitas").select("id, conta_id").eq("id", body.receita_id).eq("user_id", user.id).maybeSingle();
      if (!rec) return json({ error: "Lançamento não encontrado." }, 404);
      if (c.receita_id === rec.id) return json({ ok: true });

      // O lançamento escolhido pode estar em outra cobrança: sai de lá e passa para esta
      // (a outra fica "sem vínculo" e aparece na conciliação).
      const { data: soltas } = await admin.from("cobrancas").update({ receita_id: null, updated_at: agora })
        .eq("user_id", user.id).eq("receita_id", rec.id).neq("id", c.id).select("id");

      // O lançamento anterior desta cobrança, se foi criado por ela e segue em aberto,
      // viraria duplicata do escolhido → apaga. Lançado à mão é preservado.
      let anteriorApagado = false;
      if (c.receita_id) {
        await apagarReceitaSeCriada(admin, c);
        const { data: ainda } = await admin.from("receitas").select("id").eq("id", c.receita_id).maybeSingle();
        anteriorApagado = !ainda;
      }
      await vincularReceita(admin, rec.id, alvoDe(c), rec.conta_id);
      await admin.from("cobrancas").update({ receita_id: rec.id, updated_at: agora }).eq("id", c.id);
      return json({ ok: true, anteriorApagado, outrasSoltas: soltas?.length || 0 });
    }

    if (action === "desvincular-receita") {
      const { data: c } = await admin.from("cobrancas").select("id, receita_id").eq("id", body.cobranca_id).eq("user_id", user.id).maybeSingle();
      if (!c) return json({ error: "Cobrança não encontrada." }, 404);
      // O lançamento continua no fluxo de caixa; só deixa de seguir esta cobrança.
      await admin.from("cobrancas").update({ receita_id: null, updated_at: new Date().toISOString() }).eq("id", c.id);
      return json({ ok: true });
    }

    // ===== SINCRONIZAR status (puxa do Asaas) =====
    if (action === "sincronizar") {
      const filtro = admin.from("cobrancas").select("*").eq("user_id", user.id).not("asaas_payment_id", "is", null);
      if (body.contrato_id) filtro.eq("contrato_id", body.contrato_id);
      const { data: cobs } = await filtro;
      // deno-lint-ignore no-explicit-any
      const faturas = new Map<string, any>(); // grupo: várias linhas, uma consulta por fatura
      for (const c of cobs || []) {
        try {
          if (c.status === "cancelado") continue;
          let p = faturas.get(c.asaas_payment_id);
          if (p === undefined) {
            const pr = await fetch(`${base}/payments/${c.asaas_payment_id}`, { headers });
            p = pr.ok ? await pr.json() : null;
            faturas.set(c.asaas_payment_id, p);
          }
          if (!p) continue;
          const novoStatus = mapStatus(p.status);
          if (novoStatus === "cancelado") {
            // Fatura apagada no Asaas: some a receita criada pela integração;
            // parcela lançada à mão fica, só desvinculada.
            await apagarReceitaSeCriada(admin, c);
            await admin.from("cobrancas").update({ status: "cancelado", receita_id: null, updated_at: new Date().toISOString() }).eq("id", c.id);
            continue;
          }
          // Preenche o nome do cliente Asaas quando ainda não temos (cobrança órfã).
          let novoCustomerNome = c.asaas_customer_nome ?? null;
          if (!novoCustomerNome && p.customer) novoCustomerNome = await nomeCustomer(p.customer);
          await admin.from("cobrancas").update({
            status: novoStatus,
            invoice_url: p.invoiceUrl ?? c.invoice_url,
            data_pagamento: isPago(p.status) ? (p.paymentDate || p.clientPaymentDate || null) : null,
            asaas_customer_id: c.asaas_customer_id ?? p.customer ?? null,
            asaas_customer_nome: novoCustomerNome,
            updated_at: new Date().toISOString(),
          }).eq("id", c.id);
          // Baixa a receita conforme o pagamento
          if (c.receita_id && isPago(p.status)) {
            const dp = p.paymentDate || p.clientPaymentDate || c.vencimento;
            await admin.from("receitas").update({ status: "recebido", data_recebimento: dp }).eq("id", c.receita_id);
            await lancarJurosMulta(admin, c, p, dp); // juros/multa de atraso → receita extra (1x por fatura)
          }
        } catch (_) { /* ignore item */ }
      }
      // Descobre faturas NOVAS em aberto de cada assinatura vinculada (ex.: geradas
      // pelo Asaas depois do vínculo, ou anteriores que não foram importadas).
      const subs = new Map<string, any>();
      for (const c of cobs || []) {
        if (c.status === "cancelado") continue;
        if (c.asaas_subscription_id && !subs.has(c.asaas_subscription_id)) subs.set(c.asaas_subscription_id, c);
      }
      // Também as assinaturas ligadas a CONTRATOS que ainda não têm cobrança
      // (assinaturas "órfãs": vinculadas mas sem fatura importada).
      const qContr = admin.from("contratos").select("id, cliente_id, descricao, exigir_nf, envio_pix, asaas_subscription_id")
        .eq("user_id", user.id).not("asaas_subscription_id", "is", null);
      if (body.contrato_id) qContr.eq("id", body.contrato_id);
      const { data: contrsSub } = await qContr;
      for (const ct of contrsSub || []) {
        if (!subs.has(ct.asaas_subscription_id)) {
          subs.set(ct.asaas_subscription_id, { contrato_id: ct.id, cliente_id: ct.cliente_id, conta_id: null, descricao: ct.descricao, exigir_nf: ct.exigir_nf, envio_pix: ct.envio_pix });
        }
      }
      let novas = 0;
      for (const [subId, ctx] of subs) {
        novas += await importarPagamentos({
          subId, contrato_id: ctx.contrato_id, cliente_id: ctx.cliente_id,
          conta_id: ctx.conta_id, descricao: ctx.descricao || "Assinatura",
          exigir_nf: !!ctx.exigir_nf, envio_pix: !!ctx.envio_pix,
        });
      }

      // Concilia sozinho as cobranças ainda sem receita quando é inequívoco
      // (em ordem de vencimento, para a série de parcelas avançar mês a mês).
      const qSem = admin.from("cobrancas").select("*")
        .eq("user_id", user.id).is("receita_id", null)
        .not("status", "in", "(cancelado,estornado)")
        .order("vencimento", { ascending: true });
      if (body.contrato_id) qSem.eq("contrato_id", body.contrato_id);
      const { data: semRec } = await qSem;
      let conciliadas = 0;
      // 1º tenta casar GRUPO pelo total (1 receita combinada); senão, linha a linha.
      const gruposTentados = new Set<string>();
      for (const c of semRec || []) {
        if (c.asaas_payment_id && !gruposTentados.has(c.asaas_payment_id)) {
          gruposTentados.add(c.asaas_payment_id);
          if (await conciliarGrupoPorTotal(admin, user.id, c.asaas_payment_id)) { conciliadas++; continue; }
        }
      }
      for (const c of semRec || []) {
        const { data: ja } = await admin.from("cobrancas").select("receita_id").eq("id", c.id).maybeSingle();
        if (ja?.receita_id) continue; // já ligado pelo grupo acima
        const r = await vincularOuCriarReceita(admin, alvoDe(c));
        if (r.receita_id) {
          await admin.from("cobrancas").update({ receita_id: r.receita_id, updated_at: new Date().toISOString() }).eq("id", c.id);
          conciliadas++;
        }
      }
      return json({ ok: true, sincronizadas: (cobs || []).length, novas, conciliadas });
    }

    return json({ error: "Ação inválida." }, 400);
  } catch (e) {
    console.error("asaas-cobranca error", e);
    return json({ error: e instanceof Error ? e.message : "Erro" }, 500);
  }
});
