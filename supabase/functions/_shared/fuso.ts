// Fuso horário da empresa (pelo estado/UF do cadastro) para as funções do servidor.
// Sem estado cadastrado: Brasília. Espelha src/lib/fuso.ts do app.
// deno-lint-ignore-file no-explicit-any
export const FUSO_PADRAO = "America/Sao_Paulo";
export const FUSO_POR_UF: Record<string, string> = {
  AC: "America/Rio_Branco", AM: "America/Manaus", MT: "America/Cuiaba", MS: "America/Campo_Grande", RO: "America/Porto_Velho",
  RR: "America/Boa_Vista", AL: "America/Maceio", AP: "America/Belem", BA: "America/Bahia", CE: "America/Fortaleza",
  DF: "America/Sao_Paulo", ES: "America/Sao_Paulo", GO: "America/Sao_Paulo", MA: "America/Fortaleza", MG: "America/Sao_Paulo",
  PA: "America/Belem", PB: "America/Fortaleza", PE: "America/Recife", PI: "America/Fortaleza", PR: "America/Sao_Paulo",
  RJ: "America/Sao_Paulo", RN: "America/Fortaleza", RS: "America/Sao_Paulo", SC: "America/Sao_Paulo", SE: "America/Maceio",
  SP: "America/Sao_Paulo", TO: "America/Araguaina",
};

/** Fuso da empresa ativa do usuário. `db` pode ser o client do usuário (RLS) ou o admin (passe o userId). */
export async function fusoDoUsuario(db: any, userId?: string): Promise<string> {
  try {
    let q = db.from("profiles").select("current_tenant_id");
    if (userId) q = q.eq("user_id", userId);
    const { data: p } = await q.limit(1);
    const tid = p?.[0]?.current_tenant_id;
    if (!tid) return FUSO_PADRAO;
    const { data: t } = await db.from("tenants").select("estado").eq("id", tid).maybeSingle();
    return FUSO_POR_UF[t?.estado] || FUSO_PADRAO;
  } catch { return FUSO_PADRAO; }
}
export const hojeNoFuso = (fuso: string) => new Date().toLocaleDateString("en-CA", { timeZone: fuso });
