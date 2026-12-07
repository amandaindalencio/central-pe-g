// Cockpit client — talks MCP (same protocol/tools already validated all
// session via Claude Code), not a raw REST API. The "cockpit" MCP server is
// a real HTTP address (found in this session's own MCP config), so the
// backend can call it directly with the same tool names/params already
// proven to match the dashboard's current numbers:
//   downsells:  25 lançamentos, R$148.274,18 (year=2026, category=Executar)
//   renovações: 21 clientes,   R$130.078,86 (year=2026, category=Executar)
//
// Required env vars (see .env.local.example) — copied by hand from this
// session's own MCP config (mcpServers.cockpit in .claude.json), never
// generated or stored by the agent itself:
//   COCKPIT_MCP_URL            e.g. https://ai-flow.services.collieassociados.com/api/mcp/cockpit-strapi
//   COCKPIT_MCP_AUTHORIZATION  the exact "Authorization" header value (includes "Bearer " if present)
//   COCKPIT_MCP_GATEWAY_KEY    legacy "x-mcp-gateway" header — optional since 23/11 (new gateway
//                              issued by Flow/ai-flow uses a single Authorization bearer token, no
//                              separate gateway key); kept optional instead of removed in case the
//                              old gateway comes back or a future one reintroduces a second header.

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

// IMPORTANT: one MCP connection (handshake) is reused for every tool call
// made within a single request — opening a fresh connection per call (the
// original version of this file) was the root cause of 504 timeouts on
// Help Flag/Previsão: paginated fetches issue a dozen-plus tool calls, and
// paying a full connect/close cycle for each one blew past the 60s ceiling.
async function withCockpitClient(fn) {
  const url = process.env.COCKPIT_MCP_URL;
  const auth = process.env.COCKPIT_MCP_AUTHORIZATION;
  const gatewayKey = process.env.COCKPIT_MCP_GATEWAY_KEY;

  if (!url || !auth) {
    throw new Error('COCKPIT_MCP_URL / COCKPIT_MCP_AUTHORIZATION não configurados (ver .env.local.example)');
  }

  const headers = { Authorization: auth };
  if (gatewayKey) headers['x-mcp-gateway'] = gatewayKey;

  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  const client = new Client({ name: 'central-pe-g', version: '1.0.0' });

  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

// Chama fn(item) pra cada item da lista, UM DE CADA VEZ (não Promise.all) — orientação direta do time
// de tech do Flow em 09/11, depois de detectarem sobrecarga no Cockpit/Flow causada por volume de
// chamadas simultâneas: "Uma consulta de cada vez. Se o agente estiver disparando várias chamadas ao
// mesmo tempo, peça para ele fazer em sequência." Usado em todo fetch que antes paginava ou buscava
// várias janelas de data em paralelo (NPS/CSAT, Help Flag, Previsão) — mais lento por chamada, mas sem
// o pico de chamadas simultâneas que estava derrubando a performance do Flow pra todo mundo.
async function sequentially(items, fn) {
  const results = [];
  for (const item of items) { results.push(await fn(item)); }
  return results;
}

async function callOnClient(client, toolName, args) {
  const result = await client.callTool({ name: toolName, arguments: args || {} });
  if (result.isError) {
    const text = (result.content || []).map((c) => c.text || '').join(' ');
    throw new Error(`Cockpit MCP (${toolName}) retornou erro: ${text || 'sem detalhe'}`);
  }
  if (result.structuredContent) return result.structuredContent;
  const textBlock = (result.content || []).find((c) => c.type === 'text');
  if (textBlock) {
    try { return JSON.parse(textBlock.text); } catch { return textBlock.text; }
  }
  return result;
}

// Convenience for a single, standalone call (Downsell/Renovação/Churn —
// each needs just one tool call, so a dedicated connection per call is fine).
async function callCockpitTool(toolName, args) {
  return withCockpitClient((client) => callOnClient(client, toolName, args));
}

async function fetchDownsells({ year = 2026, globalCategory = 'Executar' } = {}) {
  return callCockpitTool('cockpit_entradas_saidas_downsells_query', {
    filterBy: 'year', year, globalCategory, pageSize: 250, includeSummary: true,
  });
}

// CORREÇÃO 07/12: igual ao caso de Churn logo abaixo — filterBy:'year' buscando o ano inteiro toda
// vez deu timeout (confirmado ao vivo: nem minha própria sessão, sem o limite de 60s da Vercel,
// completou a chamada — "operation timed out"). Mesma solução já usada em Help Flag/NPS (manual
// §3.3, carga inicial + incremento): só a 1ª sincronização de sempre (sem "previous" salvo) busca o
// ano inteiro de uma vez; depois disso, cada sync busca só os últimos 3 meses (mês atual + 2
// anteriores, filterBy:'month') e MESCLA com os meses mais antigos já salvos em transformRenovacao —
// nunca refaz o ano inteiro de novo. A janela de 3 meses (não só o mês atual) existe porque o status
// de um projeto pode mudar com atraso depois do fato (mesmo padrão de lag visto no Revenue Churn,
// casos BUBLU/ALQUIPHARMA).
function incrementalMonthWindow(monthsBack) {
  const now = new Date();
  const months = [];
  for (let i = monthsBack - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, key: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}` });
  }
  return months;
}

async function fetchRenovacoes(previous, { globalCategory = 'Executar' } = {}) {
  if (!previous) {
    return callCockpitTool('cockpit_entradas_saidas_renovacoes_query', {
      filterBy: 'year', year: new Date().getFullYear(), globalCategory, pageSize: 250, includeSummary: true,
    });
  }
  const months = incrementalMonthWindow(3);
  return withCockpitClient(async (client) => {
    const perMonth = await sequentially(months, ({ year, month }) => callOnClient(client, 'cockpit_entradas_saidas_renovacoes_query', {
      filterBy: 'month', year, month, globalCategory, pageSize: 250, includeSummary: false,
    }));
    const data = [];
    perMonth.forEach((r) => { if (r && Array.isArray(r.data)) data.push(...r.data); });
    return { data, incrementalMonths: months.map((m) => m.key) };
  });
}

const NPSCSAT_COLUMNS = [
  'csat_nps_value', 'csat_v4_score', 'csat_service_score', 'csat_campaigns_score',
  'csat_copy_score', 'csat_design_score', 'csat_deadlinae_score', 'csat_results_score',
  'csat_observations', 'nps_observations', 'name', 'squad', 'project_coordinator',
];

// Busca todas as páginas de uma consulta cockpit_query_history reaproveitando uma conexão MCP já
// aberta (client passado de fora) — extraído de fetchHistoryAllPages pra permitir mais de uma
// consulta (ex.: weekly + daily) na MESMA conexão, sem abrir/fechar handshake de novo a cada uma.
async function fetchPagesOnClient(client, baseParams) {
  const first = await callOnClient(client, 'cockpit_query_history', { ...baseParams, page: 1 });
  const pageCount = (first.meta && first.meta.pagination && first.meta.pagination.pageCount) || 1;

  const rows = [...(first.data || [])];
  if (pageCount > 1) {
    const pageNums = Array.from({ length: pageCount - 1 }, (_, i) => i + 2);
    const rest = await sequentially(pageNums, (page) =>
      callOnClient(client, 'cockpit_query_history', { ...baseParams, page })
    );
    rest.forEach((r) => rows.push(...(r.data || [])));
  }
  return rows;
}

// Fetches every page of a cockpit_query_history query over ONE shared MCP
// connection (see withCockpitClient above).
// TODO: startDate fixo em 2026-01-01 casa com o resto do dashboard (MONTHS
// hardcoded em 2026-01..09 no dashboard.html) — cockpit_query_history aceita
// no máximo 366 dias por chamada, então isso quebra sozinho a partir de
// 2027-01-02. Quando o dashboard passar a rolar pra 2027, revisar os dois
// juntos (aqui e o array MONTHS no dashboard).
async function fetchHistoryAllPages(baseParams) {
  return withCockpitClient((client) => fetchPagesOnClient(client, baseParams));
}

// CORREÇÃO 13/11: carga inicial + incremento (manual de boas práticas §3.3), mesma lógica aplicada
// em fetchHelpFlagHistory. Buscar o ano inteiro semana a semana (~18 páginas) toda sincronização
// era exatamente o anti-padrão que causou o incidente de 09/11 — e mesmo sequencial (09/11)
// continuava estourando os 60s (504 reportado 13/11). Recebe o payload transformado anterior
// (previous, null na primeira vez): se já existe `previous.signatures` (ver
// extractNpsCsatResponses/transformNpsCsat em lib/transforms.js), busca só as últimas ~4 semanas —
// a detecção de resposta nova não depende de reprocessar o ano inteiro, só precisa do "último
// metricCreatedAt visto por projeto" já salvo (signatures) pra comparar contra. 4 semanas é margem
// de segurança (cobre até sync perdido por algumas semanas), não o mínimo teórico (1 semana).
// Sem previous (primeira sincronização, ou payload de antes dessa correção ainda sem signatures):
// cai na carga inicial completa (ano inteiro), igual ao comportamento anterior.
//
// CORREÇÃO 07/12: a janela incremental usava só granularity:'weekly'. Confirmado ao vivo (testando
// cockpit_query_history direto): granularity weekly é um LOCF por semana — se um projeto responde
// mais de uma vez dentro da MESMA janela de 7 dias, só a resposta mais recente sobrevive na amostra
// semanal; a(s) anterior(es) somem silenciosamente da detecção de "resposta nova" (metricCreatedAt
// diff). Sintoma relatado: "aparecem menos respostas de dezembro do que de fato existe". Correção:
// a janela incremental agora busca weekly nos 28 dias de sempre (mantém o signature-seeding barato)
// E, além disso, daily só nos últimos 7 dias (bem mais pesado por dia, por isso a janela curta) —
// a granularidade diária não perde nenhuma resposta dentro desse período recente. As duas consultas
// usam a MESMA conexão MCP (fetchPagesOnClient), uma de cada vez. extractNpsCsatResponses já lida
// bem com linhas duplicadas/sobrepostas (ordena por referenceDate e só registra diffs de verdade).
async function fetchNpsCsatHistory(previous) {
  const today = new Date().toISOString().slice(0, 10);
  if (!previous || !previous.signatures) {
    return fetchHistoryAllPages({
      columns: NPSCSAT_COLUMNS,
      startDate: '2026-01-01', endDate: today,
      granularity: 'weekly',
      includeMetricTimestamps: true,
      filterByStatus: 'active',
      filterByCategory: 'Executar',
      pageSize: 500,
    });
  }
  const startWide = new Date(Date.now() - 28 * 86400000).toISOString().slice(0, 10);
  const startNarrow = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  return withCockpitClient(async (client) => {
    const wide = await fetchPagesOnClient(client, {
      columns: NPSCSAT_COLUMNS, startDate: startWide, endDate: today,
      granularity: 'weekly', includeMetricTimestamps: true,
      filterByStatus: 'active', filterByCategory: 'Executar', pageSize: 500,
    });
    const narrow = await fetchPagesOnClient(client, {
      columns: NPSCSAT_COLUMNS, startDate: startNarrow, endDate: today,
      granularity: 'daily', includeMetricTimestamps: true,
      filterByStatus: 'active', filterByCategory: 'Executar', pageSize: 500,
    });
    return [...wide, ...narrow];
  });
}

// Help Flag: Health Score semanal (LOCF) de TODA a carteira ativa hoje — sem
// filtro de categoria (ao contrário de NPS/CSAT). Um filtro Executar-only
// aqui foi o bug que subcontava o risco nesta sessão (ver memória/rodapé:
// "cada mês usa a pontuação que o cliente tinha registrada naquele momento,
// mas só entram clientes ativos hoje").
//
// transformHelpFlag só usa, de cada mês, a última semana (LOCF) — então em
// vez de puxar o ano inteiro semana a semana (29 páginas, 14k linhas), pedimos
// direto uma janela de 7 dias terminando no fim de cada mês (garante
// exatamente 1 sábado — a carteira ativa tem ~390 clientes, menos que o
// pageSize — então vira 1 chamada pequena por mês).
//
// CORREÇÃO 09/11: as chamadas (meses + semanas) eram feitas em paralelo —
// até 23 chamadas simultâneas numa única sincronização. O time de tech do
// Flow identificou essa central entre as maiores origens de carga no
// Cockpit/Flow num pico de sobrecarga da plataforma, com instrução direta de
// "uma consulta de cada vez". Trocado pra sequencial (sequentially(), acima)
// — mais lento por sync (a soma dos tempos, não o máximo), mas sem o pico de
// concorrência. Se isso não couber mais nos 60s da Vercel em carteiras
// maiores, a resposta certa é reduzir o pedido (menos meses/semanas), não
// voltar a paralelizar.
async function fetchOneWeekSnapshot(client, columns, endDate) {
  const startDate = new Date(new Date(endDate + 'T00:00:00Z').getTime() - 6 * 86400000).toISOString().slice(0, 10);
  // includeMetricTimestamps:false (09/11, manual de boas práticas do Flow) — Help Flag só usa o
  // último valor LOCF de cada semana (RAW.helpFlagByMonth/hfWeeklyTrend nunca leem um timestamp de
  // métrica), então não precisa do metricCreatedAt por coluna que o default (true) traria — isso
  // quase dobra o tamanho de cada resposta à toa. NPS/CSAT é a exceção documentada que precisa de
  // true (ver lib/transforms.js e a memória feedback_csat_nps_history).
  const params = { columns, startDate, endDate, granularity: 'weekly', filterByStatus: 'active', pageSize: 500, includeMetricTimestamps: false };
  const first = await callOnClient(client, 'cockpit_query_history', { ...params, page: 1 });
  const pageCount = (first.meta && first.meta.pagination && first.meta.pagination.pageCount) || 1;
  const rows = [...(first.data || [])];
  if (pageCount > 1) {
    const pageNums = Array.from({ length: pageCount - 1 }, (_, i) => i + 2);
    const rest = await sequentially(pageNums, (page) => callOnClient(client, 'cockpit_query_history', { ...params, page }));
    rest.forEach((r) => rows.push(...(r.data || [])));
  }
  return rows;
}

function mostRecentSaturday(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  const diff = (d.getUTCDay() - 6 + 7) % 7; // dias desde o último sábado (0 se hoje já é sábado)
  return new Date(d.getTime() - diff * 86400000).toISOString().slice(0, 10);
}

// CORREÇÃO 13/11: carga inicial + incremento (manual de boas práticas §3.3 — "o passado não muda:
// baixe uma vez e guarde"), não mais o ano inteiro toda sincronização. Mesmo sequencial (09/11), ~21
// chamadas (9-11 meses + 12 semanas) continuavam estourando os 60s da Vercel (504 reportado 13/11).
// Recebe o payload JÁ TRANSFORMADO da sincronização anterior (previous, pode ser null na primeira
// vez) e só busca o que realmente pode ter mudado:
//  - meses: só o mês corrente (ainda "em andamento", pode mudar até fechar) + qualquer mês que ainda
//    não esteja em previous.byMonth (cobre lacuna se um sync for perdido). Meses já fechados e já
//    salvos não são buscados de novo — não mudam mais (LOCF do sábado já fixado).
//  - semanas: só as datas do heatmap de 12 semanas que ainda não estão em
//    previous.weeklyTrend.weeks — normalmente só a mais nova (1 chamada), mais se algum sync tiver
//    sido perdido.
// Primeira sincronização (previous null/vazio): nenhum mês/semana já salvo, então o filtro não
// exclui nada — cai naturalmente na carga inicial completa (mesmo comportamento de antes).
// O merge de verdade (juntar essas poucas linhas novas com o que já estava salvo) é feito em
// transformHelpFlag (lib/transforms.js), que recebe `previous` também.
async function fetchHelpFlagHistory(previous) {
  const monthlyColumns = ['algorithm_health_avg_score', 'name', 'squad', 'project_coordinator', 'account_manager'];
  const weeklyColumns = ['algorithm_health_avg_score', 'project_coordinator'];
  const today = new Date().toISOString().slice(0, 10);
  const months = ['2026-01','2026-02','2026-03','2026-04','2026-05','2026-06','2026-07','2026-08','2026-09','2026-10','2026-11','2026-12']
    .filter((m) => m <= today.slice(0, 7));

  const lastSaturday = mostRecentSaturday(today);
  const weekEndDates = Array.from({ length: 12 }, (_, i) =>
    new Date(new Date(lastSaturday + 'T00:00:00Z').getTime() - (11 - i) * 7 * 86400000).toISOString().slice(0, 10)
  );

  const currentMonth = months[months.length - 1];
  const prevMonths = (previous && previous.byMonth) ? Object.keys(previous.byMonth) : [];
  const prevWeeks = (previous && previous.weeklyTrend && previous.weeklyTrend.weeks) || [];
  const monthsToFetch = months.filter((m) => m === currentMonth || !prevMonths.includes(m));
  const weeksToFetch = weekEndDates.filter((w) => !prevWeeks.includes(w));

  return withCockpitClient(async (client) => {
    const perMonth = await sequentially(monthsToFetch, (m) => {
      const [y, mo] = m.split('-').map(Number);
      const lastDayOfMonth = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
      const endDate = lastDayOfMonth < today ? lastDayOfMonth : today;
      return fetchOneWeekSnapshot(client, monthlyColumns, endDate);
    });
    const perWeek = await sequentially(weeksToFetch, (endDate) => fetchOneWeekSnapshot(client, weeklyColumns, endDate));

    const monthlyRows = [];
    perMonth.forEach((r) => monthlyRows.push(...r));

    // weekEndDates aqui é só o recorte NOVO (weeksToFetch) — bate 1:1 com perWeek — não as 12 datas
    // inteiras; o merge com as semanas antigas já salvas acontece em transformHelpFlag.
    return { monthlyRows, weeklyRows: perWeek, weekEndDates: weeksToFetch };
  });
}

// CORREÇÃO 03/11: trocado de volta pro cockpit_entradas_saidas_saidas_query (tool dedicada, ver
// paridade com a aba Saídas) — a versão anterior usava cockpit_query_table com
// filterByStatus:'all'+applyColumnFiltersOnClient por causa de um bug conhecido do
// excludeChurnM0 (default true) que derrubava o total sem aviso (ver memória
// reference_cockpit_saidas_query_bug). Só que isso trazia TODO projeto Executar (ativo + churned +
// qualquer status) com o healthScoreTable completo (162 colunas!) em cada linha — ~9,4KB/linha,
// ~5,8MB no total — e estourava os 60s da função na Vercel (504 reportado 03/11 nas 5 áreas).
// Confirmado ao vivo (03/11): o bug do excludeChurnM0 tem, sim, um parâmetro pra desligar — passando
// excludeChurnM0:false direto nesta tool dedicada, ela já filtra churned=true no próprio Strapi (sem
// precisar do workaround "pega tudo e filtra depois"), devolve 202 registros Jan-Dez/2026 (bate com
// os R$1.455.378,18 do próprio meta.summary) e cada linha tem ~4,3KB (sem healthScoreTable) — menos
// da metade do tamanho por linha, e sem a sobra de centenas de projetos ativos que não interessam
// aqui. Resultado: ~1,8MB no total em vez de ~5,8MB.
// CORREÇÃO 07/12: o pedido do ano inteiro (único desde 03/11) cresceu junto com o ano — em dezembro
// já são ~2MB/224 linhas, e o gateway novo (ver cabeçalho do arquivo, migração 23/11) ficou mais
// lento que o antigo pra devolver isso, resultando em 504 nas duas áreas (Revenue Churn e Renovação,
// ver fetchRenovacoes acima) ao mesmo tempo. Mesma correção aplicada nos dois: carga inicial (sem
// "previous" salvo) busca o ano inteiro de uma vez só; toda sync seguinte busca só os últimos 3
// meses via filterBy:'month' e mescla com os meses mais antigos (transformChurn faz a mescla).
async function fetchChurnedProjects(previous, { globalCategory = 'Executar' } = {}) {
  if (!previous) {
    return callCockpitTool('cockpit_entradas_saidas_saidas_query', {
      filterBy: 'year', year: new Date().getFullYear(), globalCategory,
      excludeChurnM0: false, pageSize: 250, includeSummary: false,
    });
  }
  const months = incrementalMonthWindow(3);
  return withCockpitClient(async (client) => {
    const perMonth = await sequentially(months, ({ year, month }) => callOnClient(client, 'cockpit_entradas_saidas_saidas_query', {
      filterBy: 'month', year, month, globalCategory,
      excludeChurnM0: false, pageSize: 250, includeSummary: false,
    }));
    const data = [];
    perMonth.forEach((r) => { if (r && Array.isArray(r.data)) data.push(...r.data); });
    return { data, incrementalMonths: months.map((m) => m.key) };
  });
}

// Previsão de Churn combina 2 fontes reais (sem inventar mês/data como a
// base antiga fazia):
//  (a) todos os projetos ativos Executar, de onde filtramos quem tem
//      churnRequestDate preenchido (aviso prévio formal) — mesmo campo já
//      usado pela tabela de recuperação. Confirmado ao vivo: 6 clientes,
//      R$41.116 — idêntico ao valor já publicado.
//  (b) cockpit_entradas_saidas_previsao_query, filtrando customerCareStatus
//      "Antecipação" (85 registros) pro "risco antecipado, sem aviso formal".
// CORREÇÃO 09/11: as 2 chamadas eram feitas em paralelo (Promise.all) — trocado pra sequencial, mesma
// orientação do time de tech do Flow aplicada em todo o arquivo (ver nota em fetchOneWeekSnapshot).
async function fetchPrevisaoData() {
  return withCockpitClient(async (client) => {
    // ~230 projetos ativos Executar cabem numa página só (pageSize 250) —
    // fetchAllPages:true forçava a tool a paginar internamente e isso
    // estava estourando os 60s da Vercel; sem essa flag, 1 chamada só.
    const activeProjects = await callOnClient(client, 'cockpit_query_table', {
      filterByStatus: 'active',
      filterByCategory: 'Executar',
      pageSize: 250,
    });
    const previsao = await callOnClient(client, 'cockpit_entradas_saidas_previsao_query', {
      globalCategory: 'Executar',
      applyColumnFiltersOnClient: true,
      pageSize: 250,
      includeSummary: false,
    });
    return { activeProjects, previsao };
  });
}

module.exports = {
  fetchDownsells, fetchRenovacoes, fetchNpsCsatHistory, fetchChurnedProjects,
  fetchPrevisaoData, fetchHelpFlagHistory, callCockpitTool, incrementalMonthWindow,
};
