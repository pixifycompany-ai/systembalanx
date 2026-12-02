// "Que dia/hora é agora" para a EMPRESA, não para o servidor nem (só) para o aparelho.
// O fuso vem do estado (UF) cadastrado na empresa; sem UF, usa o fuso do aparelho.
// Use hojeISO() em vez de new Date().toISOString().slice(0, 10) (que dá o dia em UTC: depois das 21h já é "amanhã")
// e agora() no lugar de new Date() sempre que o que importa é o dia/hora de parede da empresa.

/** Fuso (IANA) de cada estado. Só o Acre, o Amazonas e os estados do Centro-Oeste/Norte fogem de Brasília. */
export const FUSO_POR_UF: Record<string, string> = {
  AC: 'America/Rio_Branco',
  AM: 'America/Manaus', MT: 'America/Cuiaba', MS: 'America/Campo_Grande', RO: 'America/Porto_Velho', RR: 'America/Boa_Vista',
  AL: 'America/Maceio', AP: 'America/Belem', BA: 'America/Bahia', CE: 'America/Fortaleza', DF: 'America/Sao_Paulo',
  ES: 'America/Sao_Paulo', GO: 'America/Sao_Paulo', MA: 'America/Fortaleza', MG: 'America/Sao_Paulo', PA: 'America/Belem',
  PB: 'America/Fortaleza', PE: 'America/Recife', PI: 'America/Fortaleza', PR: 'America/Sao_Paulo', RJ: 'America/Sao_Paulo',
  RN: 'America/Fortaleza', RS: 'America/Sao_Paulo', SC: 'America/Sao_Paulo', SE: 'America/Maceio', SP: 'America/Sao_Paulo',
  TO: 'America/Araguaina',
};

export const ESTADOS: { uf: string; nome: string }[] = [
  ['AC', 'Acre'], ['AL', 'Alagoas'], ['AP', 'Amapá'], ['AM', 'Amazonas'], ['BA', 'Bahia'], ['CE', 'Ceará'], ['DF', 'Distrito Federal'],
  ['ES', 'Espírito Santo'], ['GO', 'Goiás'], ['MA', 'Maranhão'], ['MT', 'Mato Grosso'], ['MS', 'Mato Grosso do Sul'], ['MG', 'Minas Gerais'],
  ['PA', 'Pará'], ['PB', 'Paraíba'], ['PR', 'Paraná'], ['PE', 'Pernambuco'], ['PI', 'Piauí'], ['RJ', 'Rio de Janeiro'],
  ['RN', 'Rio Grande do Norte'], ['RS', 'Rio Grande do Sul'], ['RO', 'Rondônia'], ['RR', 'Roraima'], ['SC', 'Santa Catarina'],
  ['SP', 'São Paulo'], ['SE', 'Sergipe'], ['TO', 'Tocantins'],
].map(([uf, nome]) => ({ uf, nome }));

const fusoAparelho = (): string => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo'; } catch { return 'America/Sao_Paulo'; }
};
// Sem UF, o fuso do aparelho é lido a cada chamada (acompanha o aparelho se o fuso dele mudar).
let fusoDaEmpresa: string | null = null;
const fuso = () => fusoDaEmpresa || fusoAparelho();

/** Chamado pelo TenantProvider quando a empresa ativa muda. */
export function definirFusoPorUF(uf: string | null | undefined) {
  fusoDaEmpresa = (uf && FUSO_POR_UF[uf]) || null;
}
export const fusoAtual = () => fuso();

/** Hoje (YYYY-MM-DD) no fuso da empresa. */
export function hojeISO(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: fuso() });
}

/** Um Date cujos campos locais (getHours, getDate…) mostram a hora de parede da empresa: serve para date-fns e comparações de dia. */
export function agora(): Date {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: fuso(), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date()).map((x) => [x.type, x.value])) as Record<string, string>;
  return new Date(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
}
