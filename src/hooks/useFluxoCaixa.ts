import { useState, useEffect, useCallback, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { toast } from '@/hooks/use-toast';
import { ensureFaturaForLancamento, ensureFaturaForCompetencia, recalcularFatura } from '@/hooks/useFaturas';
import { calcularCompetenciaFatura, toISODate } from '@/utils/faturaCalculator';
import type { ContaDB } from '@/hooks/useContas';
import { parseISO, startOfDay, isBefore, addMonths } from 'date-fns';
import type { TransacaoUnificada, TipoTransacao } from '@/types/fluxoCaixa';
import { anexosDe, limparLixeiraAnexos } from '@/lib/anexosDespesa';
import { buscarTodas } from '@/lib/buscarTodas';
import { agora } from '@/lib/fuso';

// Internal types - different from the exported hook types
interface ReceitaInternal {
  id: string;
  user_id: string;
  cliente_id: string | null;
  categoria_id: string | null;
  conta_id: string | null;
  contrato_id: string | null;
  descricao: string;
  valor: number;
  data_competencia: string;
  data_vencimento: string;
  data_recebimento: string | null;
  status: 'pendente' | 'recebido' | 'atrasado';
  forma_pagamento: string | null;
  recurrence_group_id: string | null;
  created_at: string;
  updated_at: string;
  cliente?: { id: string; nome: string; empresa_fonte?: string | null } | null;
  categoria?: { id: string; nome: string; cor: string } | null;
}

interface DespesaInternal {
  id: string;
  user_id: string;
  categoria_id: string | null;
  conta_id: string | null;
  cliente_id: string | null;
  fornecedor: string | null;
  descricao: string;
  valor: number;
  data_competencia: string;
  data_vencimento: string;
  data_pagamento: string | null;
  status: 'pendente' | 'pago' | 'atrasado';
  tipo: 'fixa' | 'variavel';
  forma_pagamento: string | null;
  recurrence_group_id: string | null;
  created_at: string;
  updated_at: string;
  categoria?: { id: string; nome: string; cor: string } | null;
  cliente?: { id: string; nome: string; empresa_fonte?: string | null } | null;
}

interface CategoriaInternal {
  id: string;
  nome: string;
  tipo: 'receita' | 'despesa';
  cor: string;
  is_padrao: boolean;
  user_id: string | null;
}


// Marcas das linhas de sistema do cartão (despesa-sombra da fatura e pagamento).
const MARCAS_SISTEMA = new Set(['[fatura]', '[pagamento-fatura]']);
export interface ReceitaFormData {
  cliente_id?: string;
  categoria_id?: string;
  conta_id?: string;
  contrato_id?: string;
  descricao: string;
  valor: number;
  data_competencia: string;
  data_vencimento: string;
  data_recebimento?: string;
  status: 'pendente' | 'recebido' | 'atrasado';
  forma_pagamento?: string;
  /** Série recorrente criada junta ("(1/12)", "(2/12)"…). */
  recurrence_group_id?: string;
}

export interface DespesaFormData {
  categoria_id?: string;
  conta_id?: string;
  cliente_id?: string;
  fornecedor?: string;
  descricao: string;
  valor: number;
  data_competencia: string;
  data_vencimento: string;
  data_pagamento?: string;
  status: 'pendente' | 'pago' | 'atrasado';
  tipo: 'fixa' | 'variavel';
  forma_pagamento?: string;
  recurrence_group_id?: string;
}

interface UseFluxoCaixaReturn {
  transacoes: TransacaoUnificada[];
  categorias: CategoriaInternal[];
  categoriasReceita: CategoriaInternal[];
  categoriasDespesa: CategoriaInternal[];
  isLoading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
  
  // Receita operations
  createReceita: (data: ReceitaFormData) => Promise<boolean>;
  updateReceita: (id: string, data: Partial<ReceitaFormData>) => Promise<boolean>;
  deleteReceita: (id: string) => Promise<boolean>;
  deleteMultipleReceitas: (ids: string[]) => Promise<boolean>;
  
  // Despesa operations  
  createDespesa: (data: DespesaFormData) => Promise<boolean>;
  createDespesaParcelada: (data: DespesaFormData, numParcelas: number) => Promise<boolean>;
  updateDespesa: (id: string, data: Partial<DespesaFormData>) => Promise<boolean>;
  deleteDespesa: (id: string) => Promise<boolean>;
  deleteMultipleDespesas: (ids: string[]) => Promise<boolean>;
  
  // Bulk operations
  updateMultipleStatus: (ids: string[], tipo: 'receitas' | 'despesas', status: string) => Promise<boolean>;
  deleteMultiple: (ids: string[], tipo: 'receitas' | 'despesas') => Promise<boolean>;
  updateMultipleCliente: (ids: string[], clienteId: string) => Promise<boolean>;
  updateMultipleFornecedor: (ids: string[], fornecedor: string) => Promise<boolean>;
  updateMultipleConta: (receitaIds: string[], despesaIds: string[], contaId: string) => Promise<boolean>;
  /** Troca a forma de pagamento de vários lançamentos (receitas e/ou despesas). */
  updateMultipleForma: (receitaIds: string[], despesaIds: string[], forma: string) => Promise<boolean>;
  /** Troca a categoria de vários lançamentos do MESMO tipo. */
  updateMultipleCategoria: (ids: string[], tipo: 'receitas' | 'despesas', categoriaId: string) => Promise<boolean>;
}

interface TransferenciaInternal {
  id: string;
  user_id: string;
  conta_origem_id: string;
  conta_destino_id: string;
  valor: number;
  descricao: string | null;
  data_transferencia: string;
  created_at: string;
  conta_origem?: { id: string; nome: string; cor: string } | null;
  conta_destino?: { id: string; nome: string; cor: string } | null;
}

export function useFluxoCaixa(): UseFluxoCaixaReturn {
  const [receitas, setReceitas] = useState<ReceitaInternal[]>([]);
  const [receitasComCobranca, setReceitasComCobranca] = useState<Set<string>>(new Set());
  const [despesas, setDespesas] = useState<DespesaInternal[]>([]);
  const [transferenciasInternas, setTransferenciasInternas] = useState<TransferenciaInternal[]>([]);
  const [categoriasReceita, setCategoriasReceita] = useState<CategoriaInternal[]>([]);
  const [categoriasDespesa, setCategoriasDespesa] = useState<CategoriaInternal[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();

  // Invalida os caches (React Query) que dependem de receitas/despesas: saldo do
  // dashboard, saldos das contas, calendário e análises. Assim o saldo da página
  // inicial atualiza na hora ao dar baixa/editar/excluir — sem recarregar a página.
  const invalidateDerived = useCallback(() => {
    for (const key of ['dashboard', 'contas', 'account-running-balance', 'calendario', 'analises', 'relatorios', 'cartao-faturas']) {
      queryClient.invalidateQueries({ queryKey: [key] });
    }
  }, [queryClient]);

  // Update overdue items
  const updateOverdueReceitas = useCallback(async (items: ReceitaInternal[]) => {
    const today = startOfDay(agora());
    const overdueIds = items
      .filter(item => {
        if (item.status !== 'pendente') return false;
        if (!item.data_vencimento) return false;
        const vencimento = startOfDay(parseISO(item.data_vencimento));
        return isBefore(vencimento, today);
      })
      .map(item => item.id);

    if (overdueIds.length > 0) {
      const { error } = await supabase
        .from('receitas')
        .update({ status: 'atrasado' })
        .in('id', overdueIds);

      if (!error) {
        setReceitas(prev => prev.map(r =>
          overdueIds.includes(r.id) ? { ...r, status: 'atrasado' as const } : r
        ));
      }
    }
  }, []);

  const updateOverdueDespesas = useCallback(async (items: DespesaInternal[]) => {
    const today = startOfDay(agora());
    const overdueIds = items
      .filter(item => {
        if (item.status !== 'pendente') return false;
        if (!item.data_vencimento) return false;
        const vencimento = startOfDay(parseISO(item.data_vencimento));
        return isBefore(vencimento, today);
      })
      .map(item => item.id);

    if (overdueIds.length > 0) {
      const { error } = await supabase
        .from('despesas')
        .update({ status: 'atrasado' })
        .in('id', overdueIds);

      if (!error) {
        setDespesas(prev => prev.map(d =>
          overdueIds.includes(d.id) ? { ...d, status: 'atrasado' as const } : d
        ));
      }
    }
  }, []);

  const fetchData = useCallback(async () => {
    // Anexos de despesas pagas/excluídas saem do Storage (em segundo plano)
    limparLixeiraAnexos();
    try {
      setIsLoading(true);
      setError(null);
      
      const [
        { data: receitasData, error: receitasError },
        { data: despesasData, error: despesasError },
        { data: transferenciasData, error: transferenciasError },
        { data: catReceitaData, error: catReceitaError },
        { data: catDespesaData, error: catDespesaError },
        { data: cobrancasLigadas },
      ] = await Promise.all([
        buscarTodas(() => supabase
          .from('receitas')
          .select('*, cliente:clientes(id, nome, empresa_fonte), categoria:categorias(id, nome, cor)')
          .order('data_vencimento', { ascending: false })),
        buscarTodas(() => supabase
          .from('despesas')
          .select('*, categoria:categorias(id, nome, cor), cliente:clientes(id, nome, empresa_fonte)')
          .is('fatura_id', null)
          .order('data_vencimento', { ascending: false })),
        buscarTodas(() => supabase
          .from('transferencias')
          .select(`
            *,
            conta_origem:contas!transferencias_conta_origem_id_fkey(id, nome, cor),
            conta_destino:contas!transferencias_conta_destino_id_fkey(id, nome, cor)
          `)
          .order('data_transferencia', { ascending: false })),
        supabase
          .from('categorias')
          .select('*')
          .eq('tipo', 'receita')
          .order('nome'),
        supabase
          .from('categorias')
          .select('*')
          .eq('tipo', 'despesa')
          .order('nome'),
        // cobrancas ainda não está nos tipos gerados
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('cobrancas').select('receita_id')
          .not('receita_id', 'is', null).not('status', 'in', '(cancelado,estornado)'),
      ]);

      if (receitasError) throw receitasError;
      if (despesasError) throw despesasError;
      if (transferenciasError) throw transferenciasError;
      if (catReceitaError) throw catReceitaError;
      if (catDespesaError) throw catDespesaError;
      
      // Cast to internal types since we only select specific fields
      setReceitas((receitasData || []) as unknown as ReceitaInternal[]);
      setReceitasComCobranca(new Set(((cobrancasLigadas || []) as { receita_id: string }[]).map((c) => c.receita_id)));
      setDespesas((despesasData || []) as unknown as DespesaInternal[]);
      setTransferenciasInternas((transferenciasData || []) as unknown as TransferenciaInternal[]);
      setCategoriasReceita((catReceitaData || []) as CategoriaInternal[]);
      setCategoriasDespesa((catDespesaData || []) as CategoriaInternal[]);

      // Update overdue items
      if (receitasData?.length) updateOverdueReceitas(receitasData as unknown as ReceitaInternal[]);
      if (despesasData?.length) updateOverdueDespesas(despesasData as unknown as DespesaInternal[]);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao carregar dados';
      setError(message);
      console.error('Error fetching fluxo de caixa:', err);
    } finally {
      setIsLoading(false);
    }
  }, [updateOverdueReceitas, updateOverdueDespesas]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Transform data into unified transactions
  const transacoes = useMemo<TransacaoUnificada[]>(() => {
    const receitasTransformadas: TransacaoUnificada[] = receitas.map(r => ({
      id: r.id,
      tipo: 'entrada' as const,
      tabela_origem: 'receitas' as const,
      descricao: r.descricao,
      valor: Number(r.valor),
      data_competencia: r.data_competencia,
      data_vencimento: r.data_vencimento,
      data_efetivacao: r.data_recebimento,
      status: r.status,
      status_display: r.status === 'recebido' ? 'Recebido' : r.status === 'pendente' ? 'Pendente' : 'Atrasado',
      categoria_id: r.categoria_id,
      categoria: r.categoria || null,
      cliente_id: r.cliente_id,
      cliente: r.cliente || null,
      forma_pagamento: r.forma_pagamento,
      contrato_id: r.contrato_id,
      conta_id: r.conta_id,
      recurrence_group_id: r.recurrence_group_id,
      tem_cobranca: receitasComCobranca.has(r.id),
    }));

    const despesasTransformadas: TransacaoUnificada[] = despesas.map(d => ({
      id: d.id,
      tipo: 'saida' as const,
      tabela_origem: 'despesas' as const,
      descricao: d.descricao,
      valor: Number(d.valor),
      data_competencia: d.data_competencia,
      data_vencimento: d.data_vencimento,
      data_efetivacao: d.data_pagamento,
      status: d.status,
      status_display: d.status === 'pago' ? 'Pago' : d.status === 'pendente' ? 'Pendente' : 'Atrasado',
      categoria_id: d.categoria_id,
      categoria: d.categoria || null,
      cliente_id: d.cliente_id,
      cliente: d.cliente || null,
      fornecedor: d.fornecedor,
      tipo_despesa: d.tipo,
      forma_pagamento: (d as unknown as { forma_pagamento?: string | null }).forma_pagamento ?? null,
      conta_id: d.conta_id,
      recurrence_group_id: d.recurrence_group_id,
      anexos: anexosDe(d as unknown as { anexos?: unknown }),
    }));

    // Transferências geram 2 linhas: saída na origem + entrada no destino
    const transferenciasTransformadas: TransacaoUnificada[] = transferenciasInternas.flatMap(t => {
      const valor = Number(t.valor);
      const baseDescricao = t.descricao?.trim() || 'Transferência entre contas';
      const categoriaTransfer = {
        id: 'transfer-virtual',
        nome: 'Transferência entre contas',
        cor: '#6B7280',
      };
      const saida: TransacaoUnificada = {
        id: t.id,
        tipo: 'saida',
        tabela_origem: 'transferencia',
        descricao: t.conta_destino?.nome
          ? `${baseDescricao} → ${t.conta_destino.nome}`
          : baseDescricao,
        valor,
        data_competencia: t.data_transferencia,
        data_vencimento: t.data_transferencia,
        data_efetivacao: t.data_transferencia,
        status: 'transferido',
        status_display: 'Transferido',
        categoria_id: null,
        categoria: categoriaTransfer,
        conta_id: t.conta_origem_id,
        conta_destino_id: t.conta_destino_id,
        conta_origem: t.conta_origem || null,
        conta_destino: t.conta_destino || null,
      };
      const entrada: TransacaoUnificada = {
        id: t.id,
        tipo: 'entrada',
        tabela_origem: 'transferencia',
        descricao: t.conta_origem?.nome
          ? `${baseDescricao} ← ${t.conta_origem.nome}`
          : baseDescricao,
        valor,
        data_competencia: t.data_transferencia,
        data_vencimento: t.data_transferencia,
        data_efetivacao: t.data_transferencia,
        status: 'transferido',
        status_display: 'Transferido',
        categoria_id: null,
        categoria: categoriaTransfer,
        conta_id: t.conta_destino_id,
        conta_destino_id: t.conta_destino_id,
        conta_origem: t.conta_origem || null,
        conta_destino: t.conta_destino || null,
      };
      return [saida, entrada];
    });

    return [...receitasTransformadas, ...despesasTransformadas, ...transferenciasTransformadas];
  }, [receitas, despesas, transferenciasInternas, receitasComCobranca]);

  const categorias = useMemo(() => [...categoriasReceita, ...categoriasDespesa], [categoriasReceita, categoriasDespesa]);

  // CRUD Operations for Receitas
  const createReceita = async (formData: ReceitaFormData): Promise<boolean> => {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Usuário não autenticado');

      const { data, error } = await supabase
        .from('receitas')
        .insert({
          user_id: user.id,
          cliente_id: formData.cliente_id || null,
          categoria_id: formData.categoria_id || null,
          conta_id: formData.conta_id || null,
          contrato_id: formData.contrato_id || null,
          descricao: formData.descricao,
          valor: formData.valor,
          data_competencia: formData.data_competencia,
          data_vencimento: formData.data_vencimento,
          data_recebimento: formData.data_recebimento || null,
          status: formData.status,
          forma_pagamento: formData.forma_pagamento || null,
          recurrence_group_id: formData.recurrence_group_id || null,
        })
        .select('*, cliente:clientes(id, nome), categoria:categorias(id, nome, cor)')
        .single();

      if (error) throw error;

      setReceitas(prev => [data as unknown as ReceitaInternal, ...prev]);
      invalidateDerived();
      toast({ title: 'Entrada criada com sucesso!' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao criar entrada';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  const updateReceita = async (id: string, formData: Partial<ReceitaFormData>): Promise<boolean> => {
    try {
      // UPDATE PARCIAL: só envia campos explicitamente presentes em formData.
      // Isso evita apagar categoria/conta/cliente/contrato quando o call site
      // manda um update parcial (ex.: "dar baixa" enviando só status+data).
      // "k in formData" distingue chave OMITIDA (baixa → preserva) de chave
      // PRESENTE-mas-vazia (edição limpando o campo → grava null).
      const payload: Record<string, unknown> = {};
      const nullableKeys = ['cliente_id', 'categoria_id', 'conta_id', 'contrato_id', 'data_recebimento', 'forma_pagamento'] as const;
      const directKeys = ['descricao', 'valor', 'data_competencia', 'data_vencimento', 'status'] as const;
      for (const k of nullableKeys) {
        if (k in formData) payload[k] = (formData as Record<string, unknown>)[k] || null;
      }
      for (const k of directKeys) {
        if (k in formData) payload[k] = (formData as Record<string, unknown>)[k];
      }

      const { data, error } = await supabase
        .from('receitas')
        .update(payload as never)
        .eq('id', id)
        .select('*, cliente:clientes(id, nome), categoria:categorias(id, nome, cor)')
        .single();

      if (error) throw error;

      setReceitas(prev => prev.map(r => r.id === id ? data as unknown as ReceitaInternal : r));
      invalidateDerived();

      // Cobrança em aberto ligada a esta receita acompanha a edição (valor, descrição,
      // vencimento) — senão o cliente recebe o boleto/Pix com o valor antigo.
      if ('valor' in formData || 'data_vencimento' in formData || 'descricao' in formData) {
        // cobrancas ainda não está nos tipos gerados
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data: cob } = await (supabase as any).from('cobrancas').select('id, status')
          .eq('receita_id', id).not('status', 'in', '(cancelado,estornado)').limit(1).maybeSingle() as { data: { id: string; status: string } | null };
        if (cob && cob.status !== 'pago') {
          const { data: r, error: errCob } = await supabase.functions.invoke('asaas-cobranca', { body: { action: 'atualizar-de-receita', receita_id: id } });
          const msgErro = errCob ? 'Não consegui atualizar a cobrança no Asaas.' : (r as { error?: string })?.error;
          if (msgErro) {
            toast({ title: 'Entrada salva, mas a cobrança não foi atualizada', description: `${msgErro} Ajuste em Cobranças.`, variant: 'destructive' });
          } else {
            const res = r as { agrupada?: boolean; vencimento_ignorado?: boolean };
            toast({
              title: 'Entrada e cobrança atualizadas',
              description: res?.agrupada
                ? 'A cobrança agrupada passou a ter a soma das receitas; o vencimento dela foi mantido.'
                : res?.vencimento_ignorado
                  ? 'Valor atualizado no Asaas. O vencimento não mudou porque é uma data passada.'
                  : 'O Asaas já está com o novo valor/vencimento.',
            });
          }
          return true;
        }
        if (cob?.status === 'pago') {
          toast({ title: 'Entrada atualizada', description: 'A cobrança ligada a ela já foi paga — não foi alterada.' });
          return true;
        }
      }
      toast({ title: 'Entrada atualizada com sucesso!' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao atualizar entrada';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  const deleteReceita = async (id: string): Promise<boolean> => {
    try {
      const { error } = await supabase.from('receitas').delete().eq('id', id);
      if (error) throw error;

      setReceitas(prev => prev.filter(r => r.id !== id));
      invalidateDerived();
      toast({ title: 'Entrada excluída com sucesso!' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao excluir entrada';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  const deleteMultipleReceitas = async (ids: string[]): Promise<boolean> => {
    try {
      const { error } = await supabase.from('receitas').delete().in('id', ids);
      if (error) throw error;

      setReceitas(prev => prev.filter(r => !ids.includes(r.id)));
      invalidateDerived();
      toast({ title: `${ids.length} entradas excluídas com sucesso!` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao excluir entradas';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  // CRUD Operations for Despesas
  const createDespesa = async (formData: DespesaFormData): Promise<boolean> => {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Usuário não autenticado');

      // Cartão de crédito: a despesa entra na FATURA ABERTA (não é caixa direto).
      let faturaId: string | null = null;
      let faturaVenc: string | null = null;
      if (formData.conta_id) {
        const { data: contaInfo } = await supabase.from('contas').select('*').eq('id', formData.conta_id).single();
        if (contaInfo && (contaInfo as any).tipo === 'cartao_credito') {
          const fatura = await ensureFaturaForLancamento(
            contaInfo as unknown as ContaDB,
            formData.data_competencia || formData.data_vencimento,
            user.id,
          );
          if (fatura) { faturaId = fatura.id; faturaVenc = fatura.data_vencimento; }
        }
      }

      const { data, error } = await supabase
        .from('despesas')
        .insert({
          user_id: user.id,
          categoria_id: formData.categoria_id || null,
          conta_id: formData.conta_id || null,
          cliente_id: formData.cliente_id || null,
          fornecedor: formData.fornecedor || null,
          descricao: formData.descricao,
          valor: formData.valor,
          data_competencia: formData.data_competencia,
          // Cartão: o "vencimento" real é o da FATURA (não a data da compra/importação).
          data_vencimento: faturaVenc ?? formData.data_vencimento,
          // Cartão: sem data_pagamento e sempre 'pendente' (baixa acontece ao pagar a fatura).
          data_pagamento: faturaId ? null : (formData.data_pagamento || null),
          status: faturaId ? 'pendente' : formData.status,
          tipo: formData.tipo,
          forma_pagamento: formData.forma_pagamento || null,
          fatura_id: faturaId,
          recurrence_group_id: formData.recurrence_group_id || null,
        } as never)
        .select('*, categoria:categorias(id, nome, cor), cliente:clientes(id, nome)')
        .single();

      if (error) throw error;

      if (faturaId) await recalcularFatura(faturaId);

      setDespesas(prev => [data as unknown as DespesaInternal, ...prev]);
      invalidateDerived();
      toast({ title: 'Saída criada com sucesso!' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao criar saída';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  // Compra PARCELADA no cartão: cria N despesas, uma por fatura (mês). Parcela 1
  // na fatura atual; 2..N nas faturas seguintes. Se não for cartão ou N<=1, cai
  // no createDespesa normal.
  const createDespesaParcelada = async (formData: DespesaFormData, numParcelas: number): Promise<boolean> => {
    const N = Math.max(1, Math.floor(numParcelas || 1));
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Usuário não autenticado');
      if (!formData.conta_id || N <= 1) return await createDespesa(formData);

      const { data: contaInfo } = await supabase.from('contas').select('*').eq('id', formData.conta_id).single();
      const cartao = contaInfo as unknown as ContaDB | null;
      if (!cartao || (cartao as any).tipo !== 'cartao_credito') return await createDespesa(formData);

      const total = Number(formData.valor);
      const parcelaBase = Math.round((total / N) * 100) / 100;
      const ultima = Math.round((total - parcelaBase * (N - 1)) * 100) / 100;
      const grupo = crypto.randomUUID();
      const dataCompra = formData.data_competencia || formData.data_vencimento;
      const baseComp = calcularCompetenciaFatura(dataCompra, (cartao as any).dia_fechamento);

      const criadas: DespesaInternal[] = [];
      for (let i = 0; i < N; i++) {
        const comp = addMonths(baseComp, i);
        const fatura = await ensureFaturaForCompetencia(cartao, comp, user.id);
        if (!fatura) throw new Error('Não foi possível gerar a fatura da parcela');
        const valorParcela = i === N - 1 ? ultima : parcelaBase;
        const { data, error } = await supabase
          .from('despesas')
          .insert({
            user_id: user.id,
            categoria_id: formData.categoria_id || null,
            conta_id: formData.conta_id,
            cliente_id: formData.cliente_id || null,
            fornecedor: formData.fornecedor || null,
            descricao: `${formData.descricao} (${i + 1}/${N})`,
            valor: valorParcela,
            data_competencia: toISODate(comp),
            data_vencimento: fatura.data_vencimento,
            data_pagamento: null,
            status: 'pendente',
            tipo: formData.tipo,
            forma_pagamento: formData.forma_pagamento || null,
            fatura_id: fatura.id,
            parcela_num: i + 1,
            parcela_total: N,
            parcela_grupo_id: grupo,
          } as never)
          .select('*, categoria:categorias(id, nome, cor), cliente:clientes(id, nome)')
          .single();
        if (error) throw error;
        criadas.push(data as unknown as DespesaInternal);
        await recalcularFatura(fatura.id);
      }

      setDespesas(prev => [...criadas, ...prev]);
      invalidateDerived();
      toast({ title: `Compra parcelada em ${N}x criada!`, description: 'Parcela 1 na fatura atual; as demais nas próximas faturas.' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao parcelar despesa';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  const updateDespesa = async (id: string, formData: Partial<DespesaFormData>): Promise<boolean> => {
    try {
      // UPDATE PARCIAL: só envia campos presentes (não apaga categoria/conta/cliente
      // no "dar baixa", que manda só status+data). Ver updateReceita acima.
      // "k in formData" distingue chave OMITIDA (baixa → preserva) de chave
      // PRESENTE-mas-vazia (edição limpando o campo → grava null).
      const payload: Record<string, unknown> = {};
      const nullableKeys = ['categoria_id', 'conta_id', 'cliente_id', 'fornecedor', 'data_pagamento', 'forma_pagamento'] as const;
      const directKeys = ['descricao', 'valor', 'data_competencia', 'data_vencimento', 'status', 'tipo'] as const;
      for (const k of nullableKeys) {
        if (k in formData) payload[k] = (formData as Record<string, unknown>)[k] || null;
      }
      for (const k of directKeys) {
        if (k in formData) payload[k] = (formData as Record<string, unknown>)[k];
      }

      // Captura a fatura ANTES (se mudar valor/conta, precisa recalcular a fatura).
      const { data: antiga } = await supabase.from('despesas').select('fatura_id, fornecedor, status').eq('id', id).single();
      const faturaAntiga = (antiga as any)?.fatura_id ?? null;
      // Fatura de cartão ('[fatura]') não tem conta: marcar "pago" aqui não tiraria o
      // dinheiro de nenhum banco. O pagamento é pelo "Pagar fatura" (escolhe a conta).
      const atual = antiga as { fornecedor?: string | null; status?: string } | null;
      if (atual?.fornecedor === '[fatura]' && payload.status === 'pago' && atual?.status !== 'pago') {
        throw new Error('Fatura de cartão: use "Pagar fatura" para escolher a conta que pagou.');
      }
      // Linhas de sistema do cartão ('[fatura]' = sombra, '[pagamento-fatura]') nunca
      // perdem a marca na edição — sem ela os relatórios contam o cartão em dobro.
      if (MARCAS_SISTEMA.has((antiga as { fornecedor?: string | null } | null)?.fornecedor ?? '')) delete payload.fornecedor;

      const { data, error } = await supabase
        .from('despesas')
        .update(payload as never)
        .eq('id', id)
        .select('*, categoria:categorias(id, nome, cor), cliente:clientes(id, nome)')
        .single();

      if (error) throw error;

      // Recalcula o total das faturas afetadas (cartão de crédito).
      const faturaNova = (data as any)?.fatura_id ?? null;
      if (faturaAntiga) await recalcularFatura(faturaAntiga);
      if (faturaNova && faturaNova !== faturaAntiga) await recalcularFatura(faturaNova);

      setDespesas(prev => prev.map(d => d.id === id ? data as unknown as DespesaInternal : d));
      invalidateDerived();
      toast({ title: 'Saída atualizada com sucesso!' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao atualizar saída';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  const deleteDespesa = async (id: string): Promise<boolean> => {
    try {
      // Captura a fatura antes de excluir (cartão) pra recalcular o total depois.
      const { data: d0 } = await supabase.from('despesas').select('fatura_id').eq('id', id).single();
      const faturaId = (d0 as any)?.fatura_id ?? null;

      const { error } = await supabase.from('despesas').delete().eq('id', id);
      if (error) throw error;

      if (faturaId) await recalcularFatura(faturaId);

      setDespesas(prev => prev.filter(d => d.id !== id));
      invalidateDerived();
      toast({ title: 'Saída excluída com sucesso!' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao excluir saída';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  const deleteMultipleDespesas = async (ids: string[]): Promise<boolean> => {
    try {
      // Captura as faturas afetadas antes de excluir (cartão) pra recalcular.
      const { data: afetadas } = await supabase.from('despesas').select('fatura_id').in('id', ids);
      const faturaIds = [...new Set((afetadas || []).map((d: any) => d.fatura_id).filter(Boolean))];

      const { error } = await supabase.from('despesas').delete().in('id', ids);
      if (error) throw error;

      for (const fId of faturaIds) await recalcularFatura(fId as string);

      setDespesas(prev => prev.filter(d => !ids.includes(d.id)));
      invalidateDerived();
      toast({ title: `${ids.length} saídas excluídas com sucesso!` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao excluir saídas';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  // Bulk operations
  const updateMultipleStatus = async (ids: string[], tipo: 'receitas' | 'despesas', status: string): Promise<boolean> => {
    try {
      // Fetch due dates for selected items to use as payment dates
      const { data: items } = await supabase
        .from(tipo)
        .select('*')
        .in('id', ids);

      // Fatura de cartão não entra na baixa em lote: sem conta, o saldo não sairia de
      // nenhum banco. Ela é paga pelo "Pagar fatura".
      if (tipo === 'despesas' && status === 'pago') {
        const faturas = (items || []).filter((i) => (i as { fornecedor?: string | null }).fornecedor === '[fatura]').map((i) => i.id);
        if (faturas.length) {
          ids = ids.filter((id) => !faturas.includes(id));
          toast({
            title: `${faturas.length} fatura(s) de cartão ficaram de fora`,
            description: 'Pague cada fatura pelo "Pagar fatura" para escolher a conta que pagou.',
          });
          if (!ids.length) return false;
        }
      }

      // Cada lançamento baixa na data do seu próprio vencimento (agrupado por data abaixo).
      const dateField = tipo === 'receitas' ? 'data_recebimento' : 'data_pagamento';
      const shouldSetDate = (tipo === 'receitas' && status === 'recebido') || (tipo === 'despesas' && status === 'pago');

      // Uma gravação por DATA (não por lançamento): 100 selecionados com 3 vencimentos
      // diferentes = 3 idas ao banco, não 100.
      const porData = new Map<string, string[]>();
      for (const id of ids) {
        const item = items?.find(i => i.id === id);
        const k = shouldSetDate && item ? String(item.data_vencimento) : '';
        porData.set(k, [...(porData.get(k) || []), id]);
      }
      for (const [data, grupo] of porData) {
        const updateData: Record<string, unknown> = { status };
        if (data) updateData[dateField] = data;
        for (let i = 0; i < grupo.length; i += 200) {
          const { error } = await supabase.from(tipo).update(updateData as never).in('id', grupo.slice(i, i + 200));
          if (error) throw error;
        }
      }

      if (tipo === 'receitas') {
        setReceitas(prev => prev.map(r => {
          if (!ids.includes(r.id)) return r;
          const item = items?.find(i => i.id === r.id);
          return { 
            ...r, 
            status: status as 'pendente' | 'recebido' | 'atrasado',
            data_recebimento: status === 'recebido' && item ? item.data_vencimento : r.data_recebimento
          };
        }));
      } else {
        setDespesas(prev => prev.map(d => {
          if (!ids.includes(d.id)) return d;
          const item = items?.find(i => i.id === d.id);
          return { 
            ...d, 
            status: status as 'pendente' | 'pago' | 'atrasado',
            data_pagamento: status === 'pago' && item ? item.data_vencimento : d.data_pagamento
          };
        }));
      }
      
      invalidateDerived();
      toast({ title: `Status atualizado para ${ids.length} itens!` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao atualizar status';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  const deleteMultiple = async (ids: string[], tipo: 'receitas' | 'despesas'): Promise<boolean> => {
    if (tipo === 'receitas') {
      return deleteMultipleReceitas(ids);
    } else {
      return deleteMultipleDespesas(ids);
    }
  };

  // Update multiple receitas with same cliente
  const updateMultipleCliente = async (ids: string[], clienteId: string): Promise<boolean> => {
    try {
      const { error } = await supabase
        .from('receitas')
        .update({ cliente_id: clienteId })
        .in('id', ids);

      if (error) throw error;

      // Refetch to get updated cliente data
      await fetchData();
      invalidateDerived();
      toast({ title: `Cliente atualizado para ${ids.length} entradas!` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao atualizar cliente';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  // Update multiple despesas with same fornecedor
  const updateMultipleFornecedor = async (ids: string[], fornecedor: string): Promise<boolean> => {
    try {
      // Não sobrescreve as linhas de sistema do cartão (sombra/pagamento da fatura).
      const alvo = despesas.filter(d => ids.includes(d.id) && !MARCAS_SISTEMA.has(d.fornecedor ?? '')).map(d => d.id);
      const { error } = await supabase
        .from('despesas')
        .update({ fornecedor })
        .in('id', alvo);

      if (error) throw error;

      setDespesas(prev => prev.map(d =>
        alvo.includes(d.id) ? { ...d, fornecedor } : d
      ));
      
      toast({ title: `Fornecedor atualizado para ${ids.length} saídas!` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao atualizar fornecedor';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  // Update multiple receitas/despesas with same conta
  const updateMultipleConta = async (
    receitaIds: string[],
    despesaIds: string[],
    contaId: string
  ): Promise<boolean> => {
    try {
      if (receitaIds.length > 0) {
        const { error } = await supabase.from('receitas').update({ conta_id: contaId }).in('id', receitaIds);
        if (error) throw error;
      }
      if (despesaIds.length > 0) {
        const { error } = await supabase.from('despesas').update({ conta_id: contaId }).in('id', despesaIds);
        if (error) throw error;
      }
      await fetchData();
      invalidateDerived();
      const total = receitaIds.length + despesaIds.length;
      toast({ title: `Conta atualizada para ${total} ${total === 1 ? 'lançamento' : 'lançamentos'}!` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao atualizar conta';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  // Forma de pagamento em lote. Linhas de sistema do cartão (fatura / pagamento da fatura)
  // não mudam; a regra "cartão de crédito só em conta cartão" é aplicada na tela.
  const updateMultipleForma = async (receitaIds: string[], despesaIds: string[], forma: string): Promise<boolean> => {
    try {
      const despAlvo = despesas.filter(d => despesaIds.includes(d.id) && !MARCAS_SISTEMA.has(d.fornecedor ?? '')).map(d => d.id);
      if (receitaIds.length > 0) {
        const { error } = await supabase.from('receitas').update({ forma_pagamento: forma }).in('id', receitaIds);
        if (error) throw error;
      }
      if (despAlvo.length > 0) {
        const { error } = await supabase.from('despesas').update({ forma_pagamento: forma }).in('id', despAlvo);
        if (error) throw error;
      }
      await fetchData();
      invalidateDerived();
      const total = receitaIds.length + despAlvo.length;
      toast({ title: `Forma de pagamento atualizada em ${total} ${total === 1 ? 'lançamento' : 'lançamentos'}!` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao atualizar forma de pagamento';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  // Categoria em lote (receitas OU despesas). Linhas de sistema do cartão ficam de fora.
  const updateMultipleCategoria = async (ids: string[], tipo: 'receitas' | 'despesas', categoriaId: string): Promise<boolean> => {
    try {
      const alvo = tipo === 'despesas'
        ? despesas.filter(d => ids.includes(d.id) && !MARCAS_SISTEMA.has(d.fornecedor ?? '')).map(d => d.id)
        : ids;
      if (!alvo.length) return false;
      const { error } = await supabase.from(tipo).update({ categoria_id: categoriaId }).in('id', alvo);
      if (error) throw error;
      await fetchData();
      invalidateDerived();
      toast({ title: `Categoria atualizada em ${alvo.length} ${alvo.length === 1 ? 'lançamento' : 'lançamentos'}!` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao atualizar categoria';
      toast({ title: 'Erro', description: message, variant: 'destructive' });
      return false;
    }
  };

  return {
    transacoes,
    categorias,
    categoriasReceita,
    categoriasDespesa,
    isLoading,
    error,
    refetch: fetchData,
    createReceita,
    updateReceita,
    deleteReceita,
    deleteMultipleReceitas,
    createDespesa,
    createDespesaParcelada,
    updateDespesa,
    deleteDespesa,
    deleteMultipleDespesas,
    updateMultipleStatus,
    deleteMultiple,
    updateMultipleCliente,
    updateMultipleFornecedor,
    updateMultipleConta,
    updateMultipleForma,
    updateMultipleCategoria,
  };
}
