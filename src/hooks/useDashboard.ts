import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { startOfMonth, endOfMonth, subMonths, format, addMonths, parseISO, isAfter, isBefore, addDays, startOfDay, endOfDay } from 'date-fns';
import { isContratoAtivoHoje, isContratoAtivoNoPeriodo, getValorMensalNaData, getValorMensalEquivalente, getMesesRelacionamento, getClientesAtivosHoje } from '@/utils/contractUtils';
import { ptBR } from 'date-fns/locale';
import type { Alert } from '@/components/dashboard/AlertsWidget';
import type { ContractsWidgetData } from '@/components/dashboard/ContractsWidget';
import type { CategoryExpense } from '@/components/dashboard/ExpensesByCategoryChart';
import type { UpcomingItem } from '@/components/dashboard/UpcomingDueWidget';
import type { LTVData } from '@/components/dashboard/LTVWidget';
import type { DashboardData, TopCliente, FaturamentoVsDespesas, MRRHistorico } from '@/types/finance';
import type { AccountBalance } from '@/components/dashboard/ConsolidatedBalanceCard';
import type { CreditCardData } from '@/components/dashboard/CreditCardsWidget';
import { getFaturaAtual } from '@/utils/faturaCalculator';
import { buscarTodas } from '@/lib/buscarTodas';
import { agora } from '@/lib/fuso';

export type EmpresaFonte = 'PIXIFY' | 'REVVUE' | 'CLARIO' | 'TABELIO';

export interface ReceitaPorEmpresa {
  empresa: EmpresaFonte;
  valor_mes: number;
  valor_anterior: number;
  delta_percent: number;
}

interface DashboardResult {
  dashboardData: DashboardData;
  contractsData: ContractsWidgetData;
  expensesByCategory: CategoryExpense[];
  alerts: Alert[];
  upcomingItems: UpcomingItem[];
  ltvData: LTVData;
  accountBalances: AccountBalance[];
  consolidatedHistory: { mes: string; valor: number }[];
  revenueData3m: FaturamentoVsDespesas[];
  revenueData6m: FaturamentoVsDespesas[];
  revenueData12m: FaturamentoVsDespesas[];
  receitaPorEmpresa: ReceitaPorEmpresa[];
  creditCardsData: CreditCardData[];
  /** Vencimentos do mês escolhido (receitas, despesas e faturas), com a situação. */
  monthItems: UpcomingItem[];
  /** O mês escolhido é o mês atual (comparações "até hoje"). */
  ehMesAtual: boolean;
  isLoading: boolean;
  error: string | null;
}

/**
 * @param mesRef mês de referência "yyyy-MM". Sem ele (ou no mês atual) o cálculo é o
 * de sempre. Em outro mês, só os números DO MÊS mudam (recebido, pago, lucro, a receber/
 * pagar, categorias, receita por marca, saldo no fim do mês); caixa de hoje, MRR, LTV,
 * alertas e próximos 7 dias continuam olhando para hoje.
 */
async function fetchDashboardData(mesRef?: string): Promise<Omit<DashboardResult, 'isLoading' | 'error'>> {
  const today = startOfDay(agora());
  const ehMesAtual = !mesRef || mesRef === format(today, 'yyyy-MM');
  // Base dos cálculos do mês: hoje (mês atual) ou o 1º dia do mês escolhido.
  const baseMes = ehMesAtual ? today : parseISO(`${mesRef}-01`);
  const currentMonthStart = startOfMonth(baseMes);
  const currentMonthEnd = endOfMonth(baseMes);

  // Fetch all data in parallel
  const [receitasRes, despesasRes, contratosRes, clientesRes, categoriasRes, contasRes, transferenciasRes, aditivosRes, faturasRes, fatPagRes] = await Promise.all([
    // Em páginas: com mais de 1.000 lançamentos a consulta única cortava os mais recentes
    // (saldo e "pago no mês" da Início saíam diferentes de /contas e do Fluxo de caixa).
    buscarTodas(() => supabase
      .from('receitas')
      .select('*, cliente:clientes(id, nome, empresa_fonte), categoria:categorias(id, nome, empresa_fonte)')
      .order('data_vencimento', { ascending: true })),
    buscarTodas(() => supabase
      .from('despesas')
      .select('*, categoria:categorias(id, nome, cor)')
      .order('data_vencimento', { ascending: true })),
    supabase
      .from('contratos')
      .select('*, cliente:clientes(id, nome)')
      .order('created_at', { ascending: false }),
    supabase
      .from('clientes')
      .select('*'),
    supabase
      .from('categorias')
      .select('*')
      .eq('tipo', 'despesa'),
    supabase
      .from('contas')
      .select('*')
      .eq('ativa', true),
    buscarTodas(() => supabase
      .from('transferencias')
      .select('*')),
    supabase
      .from('contrato_aditivos' as any)
      .select('*')
      .order('data_vigencia', { ascending: false }),
    supabase
      .from('cartao_faturas')
      .select('*'),
    supabase
      .from('cartao_fatura_pagamentos')
      .select('fatura_id, despesa_id'),
  ]);

  const receitas = receitasRes.data || [];
  const despesas = despesasRes.data || [];
  const contratos = contratosRes.data || [];
  const clientes = clientesRes.data || [];
  const categorias = categoriasRes.data || [];
  const contas = contasRes.data || [];
  const transferencias = transferenciasRes.data || [];
  const allAditivos = (aditivosRes.data as any[]) || [];
  const faturas = (faturasRes.data as any[]) || [];

  // Calculate Caixa Total correctly using account balances
  const caixaTotal = contas.reduce((total, conta) => {
    const receitasConta = receitas
      .filter(r => r.conta_id === conta.id && r.status === 'recebido')
      .reduce((sum, r) => sum + Number(r.valor), 0);
    
    const despesasConta = despesas
      .filter(d => d.conta_id === conta.id && d.status === 'pago' && d.fatura_id == null)
      .reduce((sum, d) => sum + Number(d.valor), 0);
    
    const transferenciasEnviadas = transferencias
      .filter(t => t.conta_origem_id === conta.id)
      .reduce((sum, t) => sum + Number(t.valor), 0);
    
    const transferenciasRecebidas = transferencias
      .filter(t => t.conta_destino_id === conta.id)
      .reduce((sum, t) => sum + Number(t.valor), 0);
    
    const saldoConta = Number(conta.saldo_inicial) + receitasConta - despesasConta - transferenciasEnviadas + transferenciasRecebidas;
    return total + saldoConta;
  }, 0);

  // Calculate pending expenses (A Pagar) for current month only
  // Exclude credit-card invoice line items (fatura_id != null) — those are represented
  // in cash flow by the consolidated invoice expense, not by individual line items.
  const despesasPendentes = despesas
    .filter(d => {
      const vencimento = parseISO(d.data_vencimento);
      return (d.status === 'pendente' || d.status === 'atrasado') &&
             d.fatura_id == null &&
             vencimento >= currentMonthStart && vencimento <= currentMonthEnd;
    })
    .reduce((sum, d) => sum + Number(d.valor), 0);

  // Current month metrics
  const faturamentoMes = receitas
    .filter(r => {
      const dataRecebimento = r.data_recebimento ? parseISO(r.data_recebimento) : null;
      return r.status === 'recebido' && dataRecebimento && 
        dataRecebimento >= currentMonthStart && dataRecebimento <= currentMonthEnd;
    })
    .reduce((sum, r) => sum + Number(r.valor), 0);

  const despesasMes = despesas
    .filter(d => {
      const dataPagamento = d.data_pagamento ? parseISO(d.data_pagamento) : null;
      return d.status === 'pago' && dataPagamento &&
        d.fatura_id == null &&
        dataPagamento >= currentMonthStart && dataPagamento <= currentMonthEnd;
    })
    .reduce((sum, d) => sum + Number(d.valor), 0);

  const lucroMensal = faturamentoMes - despesasMes;

  // Mesmo período do mês anterior (dia 1 até o mesmo dia do mês) — comparação justa
  // mesmo no começo do mês. Mesmo critério de caixa dos totais acima.
  // Em outro mês, compara o mês inteiro com o mês anterior inteiro.
  const prevStart = startOfMonth(subMonths(baseMes, 1));
  const prevEnd = ehMesAtual ? endOfDay(subMonths(today, 1)) : endOfMonth(subMonths(baseMes, 1));
  const noPeriodoAnterior = (iso: string | null) => {
    const d = iso ? parseISO(iso) : null;
    return !!d && d >= prevStart && d <= prevEnd;
  };
  const faturamentoMesAnterior = receitas
    .filter(r => r.status === 'recebido' && noPeriodoAnterior(r.data_recebimento))
    .reduce((sum, r) => sum + Number(r.valor), 0);
  const despesasMesAnterior = despesas
    .filter(d => d.status === 'pago' && d.fatura_id == null && noPeriodoAnterior(d.data_pagamento))
    .reduce((sum, d) => sum + Number(d.valor), 0);
  const lucroMensalPercentual = faturamentoMes > 0 
    ? ((lucroMensal / faturamentoMes) * 100).toFixed(2) 
    : '0.00';

  // Pending receitas for current month (A Receber)
  const receitasPendentes = receitas
    .filter(r => {
      const vencimento = parseISO(r.data_vencimento);
      return (r.status === 'pendente' || r.status === 'atrasado') && 
             vencimento >= currentMonthStart && vencimento <= currentMonthEnd;
    })
    .reduce((sum, r) => sum + Number(r.valor), 0);

  // MRR from active contracts (using vigência, not just status)
  const contratosAtivos = contratos.filter(c => isContratoAtivoHoje(c as any));
  const mrrTotal = contratosAtivos
    .reduce((sum, c) => sum + getValorMensalEquivalente(Number(c.valor), c.recorrencia), 0);

  const receitaAnualProjetada = mrrTotal * 12;

  // Contracts data - use vigência-based active clients
  const clientesAtivosSet = getClientesAtivosHoje(contratos as any[]);
  const clientesAtivos = clientesAtivosSet.size;

  // Find next contract due
  const proximoVencimento = contratosAtivos
    .filter(c => c.data_fim)
    .sort((a, b) => new Date(a.data_fim!).getTime() - new Date(b.data_fim!).getTime())
    .find(c => c.data_fim && new Date(c.data_fim) > today);

  const contractsData: ContractsWidgetData = {
    contratosAtivos: contratosAtivos.length,
    clientesAtivos,
    mrrTotal,
    proximoVencimento: proximoVencimento ? {
      cliente: (proximoVencimento.cliente as { nome: string })?.nome || 'Cliente',
      data: format(parseISO(proximoVencimento.data_fim!), 'dd/MM/yyyy'),
      valor: Number(proximoVencimento.valor),
    } : undefined,
  };

  // Despesas por categoria — mesmo critério do card "Despesas do mês": o que foi
  // PAGO no mês (saída do banco). O pagamento da fatura do cartão (ou a fatura
  // marcada como paga) é distribuído pelas categorias dos itens daquela fatura,
  // pra mostrar pra onde o dinheiro foi sem contar o cartão em dobro.
  const expensesByCategory: CategoryExpense[] = [];
  const despesasPorCategoria: Record<string, { valor: number; cor: string; id: string | null }> = {};
  const somaCat = (cat: { id?: string; nome: string; cor: string } | null, valor: number) => {
    const nome = cat?.nome || 'Sem categoria';
    if (!despesasPorCategoria[nome]) despesasPorCategoria[nome] = { valor: 0, cor: cat?.cor || '#6B7280', id: cat?.id ?? null };
    despesasPorCategoria[nome].valor += valor;
  };
  const faturaPorDespesa = new Map<string, string>(); // despesa (pagamento/sombra) -> fatura
  for (const fp of ((fatPagRes.data as unknown as { fatura_id: string; despesa_id: string | null }[]) || [])) {
    if (fp.despesa_id) faturaPorDespesa.set(fp.despesa_id, fp.fatura_id);
  }
  for (const f of faturas) if (f.despesa_id) faturaPorDespesa.set(f.despesa_id, f.id);
  const itensPorFatura = new Map<string, typeof despesas>();
  for (const d of despesas) {
    if (!d.fatura_id) continue;
    const arr = itensPorFatura.get(d.fatura_id) || [];
    arr.push(d);
    itensPorFatura.set(d.fatura_id, arr);
  }

  despesas
    .filter(d => {
      const dp = d.data_pagamento ? parseISO(d.data_pagamento) : null;
      return d.status === 'pago' && d.fatura_id == null && !!dp && dp >= currentMonthStart && dp <= currentMonthEnd;
    })
    .forEach(d => {
      const valor = Number(d.valor);
      const faturaId = faturaPorDespesa.get(d.id);
      const itens = faturaId ? itensPorFatura.get(faturaId) || [] : [];
      const totalItens = itens.reduce((s, i) => s + Number(i.valor), 0);
      if (faturaId && totalItens > 0) {
        // Rateia o pagamento da fatura pela participação de cada item.
        for (const i of itens) {
          somaCat(i.categoria as { id?: string; nome: string; cor: string } | null, valor * (Number(i.valor) / totalItens));
        }
      } else {
        somaCat(d.categoria as { id?: string; nome: string; cor: string } | null, valor);
      }
    });

  Object.entries(despesasPorCategoria).forEach(([categoria, data]) => {
    expensesByCategory.push({
      categoria,
      valor: Math.round(data.valor * 100) / 100,
      cor: data.cor,
      categoria_id: data.id,
    });
  });

  expensesByCategory.sort((a, b) => b.valor - a.valor);

  // Top clients by revenue
  const receitasPorCliente: Record<string, { nome: string; valor: number }> = {};
  
  // Últimos 12 meses (competência) até o fim do mês atual — sem parcelas futuras.
  const rankIni = startOfMonth(subMonths(today, 11));
  receitas.forEach(r => {
    const clienteId = r.cliente_id;
    const clienteNome = (r.cliente as { nome: string })?.nome || 'Sem cliente';
    const comp = r.data_competencia ? parseISO(r.data_competencia) : null;
    if (!comp || comp < rankIni || comp > currentMonthEnd) return;

    if (clienteId) {
      if (!receitasPorCliente[clienteId]) {
        receitasPorCliente[clienteId] = { nome: clienteNome, valor: 0 };
      }
      receitasPorCliente[clienteId].valor += Number(r.valor);
    }
  });

  const topClientes: TopCliente[] = Object.entries(receitasPorCliente)
    .map(([id, data]) => ({
      cliente_id: id,
      cliente: data.nome,
      receita_total: data.valor,
    }))
    .sort((a, b) => b.receita_total - a.receita_total)
    .slice(0, 5);

  // Account balances — exclui cartões de crédito (não compõem caixa)
  const accountBalances: AccountBalance[] = contas
    .filter((c: any) => c.tipo !== 'cartao_credito')
    .map(conta => {
      const receitasConta = receitas
        .filter(r => r.conta_id === conta.id && r.status === 'recebido')
        .reduce((sum, r) => sum + Number(r.valor), 0);
      const despesasConta = despesas
        .filter(d => d.conta_id === conta.id && d.status === 'pago' && d.fatura_id == null)
        .reduce((sum, d) => sum + Number(d.valor), 0);
      const transferenciasEnviadas = transferencias
        .filter(t => t.conta_origem_id === conta.id)
        .reduce((sum, t) => sum + Number(t.valor), 0);
      const transferenciasRecebidas = transferencias
        .filter(t => t.conta_destino_id === conta.id)
        .reduce((sum, t) => sum + Number(t.valor), 0);
      const saldo = Number(conta.saldo_inicial) + receitasConta - despesasConta - transferenciasEnviadas + transferenciasRecebidas;
      return { id: conta.id, nome: conta.nome, saldo, cor: conta.cor };
    });

  // Credit cards data para o widget
  const creditCardsData: CreditCardData[] = contas
    .filter((c: any) => c.tipo === 'cartao_credito')
    .map((c: any) => {
      const fatura = getFaturaAtual(c, faturas);
      const usado = fatura ? Math.max(Number(fatura.valor_total) - Number(fatura.valor_pago), 0) : 0;
      return {
        id: c.id,
        nome: c.nome,
        usado,
        limite: Number(c.limite || 0),
      };
    });

  // Consolidated balance history (last 4 months)
  const consolidatedHistory: { mes: string; valor: number }[] = [];
  for (let i = 3; i >= 0; i--) {
    // Termina no mês escolhido (no mês atual, igual a antes).
    const monthDate = subMonths(baseMes, i);
    const monthEnd = endOfMonth(monthDate);
    const mesNome = format(monthDate, 'MMM', { locale: ptBR });
    
    let totalAteMes = contas.reduce((total, conta) => {
      const recConta = receitas
        .filter(r => r.conta_id === conta.id && r.status === 'recebido' && r.data_recebimento && parseISO(r.data_recebimento) <= monthEnd)
        .reduce((s, r) => s + Number(r.valor), 0);
      const despConta = despesas
        .filter(d => d.conta_id === conta.id && d.status === 'pago' && d.fatura_id == null && d.data_pagamento && parseISO(d.data_pagamento) <= monthEnd)
        .reduce((s, d) => s + Number(d.valor), 0);
      return total + Number(conta.saldo_inicial) + recConta - despConta;
    }, 0);
    consolidatedHistory.push({ mes: mesNome.charAt(0).toUpperCase() + mesNome.slice(1), valor: totalAteMes });
  }

  // Revenue vs Expenses helper
  function buildRevenueData(months: number): FaturamentoVsDespesas[] {
    const result: FaturamentoVsDespesas[] = [];
    for (let i = months - 1; i >= 0; i--) {
      const monthDate = subMonths(today, i);
      const monthStart = startOfMonth(monthDate);
      const monthEnd = endOfMonth(monthDate);
      const mesNome = format(monthDate, 'MMM', { locale: ptBR });

      const receitaMes = receitas
        .filter(r => {
          const dr = r.data_recebimento ? parseISO(r.data_recebimento) : null;
          return r.status === 'recebido' && dr && dr >= monthStart && dr <= monthEnd;
        })
        .reduce((sum, r) => sum + Number(r.valor), 0);

      const despesaMes = despesas
        .filter(d => {
          const dp = d.data_pagamento ? parseISO(d.data_pagamento) : null;
          return d.status === 'pago' && d.fatura_id == null && dp && dp >= monthStart && dp <= monthEnd;
        })
        .reduce((sum, d) => sum + Number(d.valor), 0);

      result.push({ mes: mesNome.charAt(0).toUpperCase() + mesNome.slice(1), chave: format(monthDate, 'yyyy-MM'), receita: receitaMes, despesa: despesaMes });
    }
    return result;
  }

  const revenueData3m = buildRevenueData(3);
  const revenueData6m = buildRevenueData(6);
  const revenueData12m = buildRevenueData(12);
  const faturamentoVsDespesas = revenueData6m;

  // Receita por empresa-fonte (mês atual vs mês anterior)
  const previousMonthStart = startOfMonth(subMonths(baseMes, 1));
  const previousMonthEnd = endOfMonth(subMonths(baseMes, 1));
  const empresas: EmpresaFonte[] = ['PIXIFY', 'REVVUE', 'CLARIO', 'TABELIO'];
  const receitaPorEmpresa: ReceitaPorEmpresa[] = empresas.map((empresa) => {
    const valorMes = receitas
      .filter((r) => {
        const dr = r.data_recebimento ? parseISO(r.data_recebimento) : null;
        const ef = (r as any).empresa_fonte
          || (r.categoria as any)?.empresa_fonte
          || (r.cliente as any)?.empresa_fonte;
        return r.status === 'recebido' && dr && dr >= currentMonthStart && dr <= currentMonthEnd && ef === empresa;
      })
      .reduce((sum, r) => sum + Number(r.valor), 0);
    const valorAnterior = receitas
      .filter((r) => {
        const dr = r.data_recebimento ? parseISO(r.data_recebimento) : null;
        const ef = (r as any).empresa_fonte
          || (r.categoria as any)?.empresa_fonte
          || (r.cliente as any)?.empresa_fonte;
        return r.status === 'recebido' && dr && dr >= previousMonthStart && dr <= previousMonthEnd && ef === empresa;
      })
      .reduce((sum, r) => sum + Number(r.valor), 0);
    const deltaPercent = valorAnterior > 0
      ? ((valorMes - valorAnterior) / valorAnterior) * 100
      : valorMes > 0 ? 100 : 0;
    return { empresa, valor_mes: valorMes, valor_anterior: valorAnterior, delta_percent: deltaPercent };
  });

  // MRR chart (last 6 months + 6 months projection)
  // Calculate MRR based on contracts that were active in each specific month
  const mrrHistorico: MRRHistorico[] = [];
  const mrrProjecao: MRRHistorico[] = [];

  for (let i = 5; i >= 0; i--) {
    const monthDate = subMonths(today, i);
    const monthStart = startOfMonth(monthDate);
    const monthEnd = endOfMonth(monthDate);
    const mesNome = format(monthDate, 'MMM', { locale: ptBR });
    
    // Calculate MRR for this specific month based on contracts that were active (using vigência)
    const mrrDoMes = contratos
      .filter(c => c.recorrencia !== 'unico' && isContratoAtivoNoPeriodo(c as any, monthStart, monthEnd))
      .reduce((sum, c) => {
        const contratoAditivos = allAditivos.filter((a: any) => a.contrato_id === c.id);
        let valorBase = Number(c.valor);
        if (contratoAditivos.length > 0) {
          const monthStr = format(monthStart, 'yyyy-MM-dd');
          const aplicaveis = contratoAditivos
            .filter((a: any) => a.data_vigencia <= monthStr)
            .sort((a: any, b: any) => b.data_vigencia.localeCompare(a.data_vigencia));
          if (aplicaveis.length > 0) {
            valorBase = Number(aplicaveis[0].valor_novo);
          } else {
            // Mês antes de qualquer aditivo — usa o valor_anterior do mais antigo.
            const earliest = [...contratoAditivos].sort((a: any, b: any) => a.data_vigencia.localeCompare(b.data_vigencia))[0];
            valorBase = Number(earliest.valor_anterior);
          }
        }
        // Normaliza para o mensal equivalente (quinzenal ×2, trimestral ÷3, etc.).
        return sum + getValorMensalEquivalente(valorBase, c.recorrencia);
      }, 0);
    
    mrrHistorico.push({
      mes: mesNome.charAt(0).toUpperCase() + mesNome.slice(1),
      valor: mrrDoMes,
    });
  }

  // Get the last historical MRR value for projections
  const lastMrr = mrrHistorico.length > 0 ? mrrHistorico[mrrHistorico.length - 1].valor : 0;

  for (let i = 1; i <= 6; i++) {
    const monthDate = addMonths(today, i);
    const mesNome = format(monthDate, 'MMM', { locale: ptBR });
    
    // Simple projection: 5% growth per month based on current MRR
    const projectedMrr = lastMrr * Math.pow(1.05, i);
    mrrProjecao.push({
      mes: mesNome.charAt(0).toUpperCase() + mesNome.slice(1),
      valor: Math.round(projectedMrr),
    });
  }

  // Generate alerts
  const alerts: Alert[] = [];
  
  // Overdue receitas
  const receitasAtrasadas = receitas.filter(r => 
    (r.status === 'pendente' || r.status === 'atrasado') && 
    parseISO(r.data_vencimento) < today
  );
  
  if (receitasAtrasadas.length > 0) {
    alerts.push({
      id: 'receitas-atrasadas',
      type: 'overdue',
      title: 'Receitas atrasadas',
      description: `${receitasAtrasadas.length} receita(s) passaram do vencimento`,
      link: '/fluxo-caixa?tipo=entrada&status=atrasado',
      count: receitasAtrasadas.length,
    });
  }

  // Despesas due today
  const despesasHoje = despesas.filter(d => {
    const vencimento = parseISO(d.data_vencimento);
    return d.status === 'pendente' && d.fatura_id == null &&
      vencimento.getTime() === today.getTime();
  });

  if (despesasHoje.length > 0) {
    alerts.push({
      id: 'despesas-hoje',
      type: 'due_soon',
      title: 'Vencem hoje',
      description: `${despesasHoje.length} despesa(s) vencem hoje`,
      link: '/fluxo-caixa?tipo=saida&venc=hoje',
      count: despesasHoje.length,
    });
  }

  // Upcoming 7 days
  const in7Days = addDays(today, 7);
  const receitasProximas = receitas.filter(r => {
    const vencimento = parseISO(r.data_vencimento);
    return r.status === 'pendente' && 
      isAfter(vencimento, today) && 
      isBefore(vencimento, in7Days);
  });

  if (receitasProximas.length > 0) {
    alerts.push({
      id: 'receitas-proximas',
      type: 'due_soon',
      title: 'Próximos 7 dias',
      description: `${receitasProximas.length} receita(s) vencem em breve`,
      link: '/fluxo-caixa?tipo=entrada&venc=prox7',
      count: receitasProximas.length,
    });
  }

  // Upcoming items (next 7 days)
  const upcomingItems: UpcomingItem[] = [];

  receitas
    .filter(r => {
      const vencimento = parseISO(r.data_vencimento);
      return r.status === 'pendente' && 
        vencimento >= today && 
        vencimento <= in7Days;
    })
    .forEach(r => {
      upcomingItems.push({
        id: r.id,
        tipo: 'receita',
        descricao: r.descricao,
        valor: Number(r.valor),
        data_vencimento: r.data_vencimento,
        cliente_ou_fornecedor: (r.cliente as { nome: string })?.nome || 'Sem cliente',
      });
    });

  despesas
    .filter(d => {
      const vencimento = parseISO(d.data_vencimento);
      return d.status === 'pendente' &&
        // Itens de fatura de cartão NÃO aparecem individualmente — a fatura
        // fechada entra como 1 item de total (abaixo).
        d.fatura_id == null &&
        vencimento >= today &&
        vencimento <= in7Days;
    })
    .forEach(d => {
      upcomingItems.push({
        id: d.id,
        tipo: 'despesa',
        descricao: d.descricao,
        valor: Number(d.valor),
        data_vencimento: d.data_vencimento,
        cliente_ou_fornecedor: d.fornecedor || 'Sem fornecedor',
      });
    });

  // Faturas de cartão FECHADAS (fechamento já passou) e ainda não quitadas:
  // entram como 1 item = total da fatura (não as parcelas individuais).
  const contaById = new Map(contas.map((c: any) => [c.id, c]));
  faturas
    .filter((f: any) => {
      const restante = Number(f.valor_total || 0) - Number(f.valor_pago || 0);
      const fechada = f.data_fechamento && parseISO(f.data_fechamento) <= today;
      const venc = f.data_vencimento ? parseISO(f.data_vencimento) : null;
      return fechada && f.status !== 'paga' && restante > 0.005 && !!venc && venc <= in7Days;
    })
    .forEach((f: any) => {
      const cartao = contaById.get(f.cartao_id);
      const nome = cartao?.nome || 'Cartão de crédito';
      upcomingItems.push({
        id: `fatura-${f.id}`,
        tipo: 'despesa',
        descricao: `Fatura ${nome}`,
        valor: Number(f.valor_total || 0) - Number(f.valor_pago || 0),
        data_vencimento: f.data_vencimento,
        cliente_ou_fornecedor: nome,
        href: '/contas',
      });
    });

  upcomingItems.sort((a, b) =>
    parseISO(a.data_vencimento).getTime() - parseISO(b.data_vencimento).getTime()
  );

  // Vencimentos do mês escolhido (para a Início quando o mês não é o atual).
  // Mesmos critérios dos próximos 7 dias: itens de fatura não entram soltos — a fatura
  // do cartão entra como 1 item pelo total.
  const noMes = (iso: string | null | undefined) => {
    const d = iso ? parseISO(iso) : null;
    return !!d && d >= currentMonthStart && d <= currentMonthEnd;
  };
  const monthItems: UpcomingItem[] = [];
  if (!ehMesAtual) {
    receitas.filter(r => noMes(r.data_vencimento)).forEach(r => monthItems.push({
      id: r.id,
      tipo: 'receita',
      descricao: r.descricao,
      valor: Number(r.valor),
      data_vencimento: r.data_vencimento,
      cliente_ou_fornecedor: (r.cliente as { nome: string })?.nome || 'Sem cliente',
      status: r.status,
    }));
    despesas.filter(d => d.fatura_id == null && noMes(d.data_vencimento) && !faturaPorDespesa.has(d.id)).forEach(d => monthItems.push({
      id: d.id,
      tipo: 'despesa',
      descricao: d.descricao,
      valor: Number(d.valor),
      data_vencimento: d.data_vencimento,
      cliente_ou_fornecedor: d.fornecedor || 'Sem fornecedor',
      status: d.status,
    }));
    type FaturaMes = { id: string; cartao_id: string; data_vencimento: string; valor_total: number | string | null; status: string };
    (faturas as FaturaMes[]).filter((f) => noMes(f.data_vencimento) && Number(f.valor_total || 0) > 0.005).forEach((f) => {
      const nome = contaById.get(f.cartao_id)?.nome || 'Cartão de crédito';
      monthItems.push({
        id: `fatura-${f.id}`,
        tipo: 'despesa',
        descricao: `Fatura ${nome}`,
        valor: Number(f.valor_total || 0),
        data_vencimento: f.data_vencimento,
        cliente_ou_fornecedor: nome,
        href: '/contas',
        status: f.status === 'paga' ? 'pago' : 'pendente',
      });
    });
    monthItems.sort((a, b) => parseISO(a.data_vencimento).getTime() - parseISO(b.data_vencimento).getTime());
  }

  // Build dashboard data
  const dashboardData: DashboardData = {
    resumo: {
      caixa_total: caixaTotal,
      faturamento_mes: faturamentoMes,
      despesas_mes: despesasMes,
      lucro_mensal: lucroMensal,
      lucro_mensal_percentual: lucroMensalPercentual,
      receitas_pendentes: receitasPendentes,
      despesas_pendentes: despesasPendentes,
      receita_anual_projetada: receitaAnualProjetada,
      faturamento_mes_anterior: faturamentoMesAnterior,
      despesas_mes_anterior: despesasMesAnterior,
      lucro_mensal_anterior: faturamentoMesAnterior - despesasMesAnterior,
    },
    meta_faturamento: {
      valor_meta: 15000, // Default goal - actual value comes from useMetas
      valor_realizado: faturamentoMes,
      percentual_atingido: (faturamentoMes / 15000) * 100,
    },
    mrr: {
      historico: mrrHistorico,
      projecao: mrrProjecao,
    },
    faturamento_vs_despesas: faturamentoVsDespesas,
    top_clientes: topClientes,
  };

  // Calculate LTV (Lifetime Value) based on CONTRACTS, not revenue
  // Group contracts by client
  const ltvPorCliente: Record<string, { valorMensalTotal: number; mesesMax: number; ativo: boolean }> = {};

  contratos.forEach(c => {
    if (c.recorrencia === 'unico') return; // skip one-time contracts for LTV
    const clienteId = c.cliente_id;
    const valorMensal = getValorMensalNaData(c as any, allAditivos, today);
    const meses = getMesesRelacionamento(c as any, today);
    const ativo = isContratoAtivoHoje(c as any);

    if (!ltvPorCliente[clienteId]) {
      ltvPorCliente[clienteId] = { valorMensalTotal: 0, mesesMax: 0, ativo: false };
    }
    ltvPorCliente[clienteId].valorMensalTotal += valorMensal;
    if (meses > ltvPorCliente[clienteId].mesesMax) {
      ltvPorCliente[clienteId].mesesMax = meses;
    }
    if (ativo) ltvPorCliente[clienteId].ativo = true;
  });

  const clientesComContrato = Object.keys(ltvPorCliente).length;
  const clientesAtivosComContrato = Object.values(ltvPorCliente).filter(c => c.ativo).length;

  // LTV per client = valorMensalTotal × mesesMax
  let somaLTV = 0;
  let somaTicketMensal = 0;
  let somaTempoRelacionamento = 0;

  Object.values(ltvPorCliente).forEach(data => {
    somaLTV += data.valorMensalTotal * data.mesesMax;
    somaTicketMensal += data.valorMensalTotal;
    somaTempoRelacionamento += data.mesesMax;
  });

  const ltvMedio = clientesComContrato > 0 ? somaLTV / clientesComContrato : 0;
  const ticketMedio = clientesAtivosComContrato > 0 
    ? Object.values(ltvPorCliente).filter(c => c.ativo).reduce((s, c) => s + c.valorMensalTotal, 0) / clientesAtivosComContrato 
    : 0;
  const tempoMedioMeses = clientesComContrato > 0 ? somaTempoRelacionamento / clientesComContrato : 0;
  const receitaTotalContratos = somaLTV; // total contracted value

  const ltvData: LTVData = {
    ltvMedio,
    ticketMedio,
    tempoMedioMeses,
    totalClientes: clientes.length,
    receitaTotal: receitaTotalContratos,
    clientesComReceita: clientesAtivosComContrato,
  };

  return {
    dashboardData,
    contractsData,
    expensesByCategory,
    alerts,
    upcomingItems,
    ltvData,
    accountBalances,
    consolidatedHistory,
    revenueData3m,
    revenueData6m,
    revenueData12m,
    receitaPorEmpresa,
    creditCardsData,
    monthItems,
    ehMesAtual,
  };
}

/** @param mesRef "yyyy-MM" (opcional). Sem ele: mês atual — mesmo resultado de sempre. */
export function useDashboard(mesRef?: string): DashboardResult {
  const mesAtual = format(agora(), 'yyyy-MM');
  const ref = mesRef && mesRef !== mesAtual ? mesRef : undefined;
  const { data, isLoading, error } = useQuery({
    queryKey: ref ? ['dashboard', ref] : ['dashboard'],
    queryFn: () => fetchDashboardData(ref),
    staleTime: 30000, // 30 seconds
    refetchInterval: 60000, // Refetch every minute
    // Ao trocar de mês, mantém o mês anterior na tela até o novo chegar (sem esqueleto).
    placeholderData: (anterior) => anterior,
  });

  return {
    dashboardData: data?.dashboardData || {
      resumo: {
        caixa_total: 0,
        faturamento_mes: 0,
        despesas_mes: 0,
        lucro_mensal: 0,
        lucro_mensal_percentual: '0.00',
        receitas_pendentes: 0,
        despesas_pendentes: 0,
        receita_anual_projetada: 0,
      },
      meta_faturamento: {
        valor_meta: 15000,
        valor_realizado: 0,
        percentual_atingido: 0,
      },
      mrr: {
        historico: [],
        projecao: [],
      },
      faturamento_vs_despesas: [],
      top_clientes: [],
    },
    contractsData: data?.contractsData || {
      contratosAtivos: 0,
      clientesAtivos: 0,
      mrrTotal: 0,
    },
    expensesByCategory: data?.expensesByCategory || [],
    alerts: data?.alerts || [],
    upcomingItems: data?.upcomingItems || [],
    ltvData: data?.ltvData || {
      ltvMedio: 0,
      ticketMedio: 0,
      tempoMedioMeses: 0,
      totalClientes: 0,
      receitaTotal: 0,
      clientesComReceita: 0,
    },
    accountBalances: data?.accountBalances || [],
    consolidatedHistory: data?.consolidatedHistory || [],
    revenueData3m: data?.revenueData3m || [],
    revenueData6m: data?.revenueData6m || [],
    revenueData12m: data?.revenueData12m || [],
    creditCardsData: data?.creditCardsData || [],
    receitaPorEmpresa: data?.receitaPorEmpresa || [],
    monthItems: data?.monthItems || [],
    ehMesAtual: data?.ehMesAtual ?? true,
    isLoading,
    error: error?.message || null,
  };
}
