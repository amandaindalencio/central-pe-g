// Testa a lógica de merge "carga inicial + incremento" adicionada em 13/11 (manual de boas
// práticas §3.3 — "o passado não muda: baixe uma vez e guarde") pra Help Flag e NPS/CSAT.
// Puro — não chama o Cockpit, só exercita transformHelpFlag/transformNpsCsat com dado sintético.
const assert = (cond, label) => { console.log((cond ? 'PASS' : 'FAIL') + ' - ' + label); if (!cond) process.exitCode = 1; };
const { transformHelpFlag, transformNpsCsat, transformChurn, transformRenovacao } = require('../lib/transforms');

/* ---- Help Flag ---- */

function hfRow(referenceDate, projectDocumentId, values) {
  return { referenceDate, projectDocumentId, values };
}

// Primeira sincronização (previous=null) — deve se comportar igual à carga completa de antes.
(function () {
  const monthlyRows = [hfRow('2026-01-31', 'p1', { name: 'A', squad: 'Invictus', project_coordinator: 'jefferson.vieira', algorithm_health_avg_score: 15 })];
  const weeklyRows = [[hfRow('2026-10-25', 'p1', { project_coordinator: 'jefferson.vieira', algorithm_health_avg_score: 15 })]];
  const weekEndDates = ['2026-10-25'];
  const result = transformHelpFlag({ monthlyRows, weeklyRows, weekEndDates }, null);
  assert(result.byMonth['2026-01'] && result.byMonth['2026-01'].length === 1, '[helpflag] primeira sync (previous=null) monta byMonth normalmente');
  assert(result.weeklyTrend.weeks.length === 1, '[helpflag] primeira sync monta weeklyTrend normalmente');
})();

// Incremental: mês novo (Nov) chega, mês antigo (Jan) salvo antes continua intacto sem ser buscado de novo.
(function () {
  const previous = {
    byMonth: { '2026-01': [{ name: 'A', squad: 'Invictus', coord: 'jefferson.vieira', am: null, hs: 15 }] },
    weeklyTrend: { weeks: ['2026-10-25'], byCoord: { 'jefferson.vieira': [{ flagged: 1, total: 1, pct: 100 }] } },
  };
  const monthlyRows = [hfRow('2026-11-07', 'p2', { name: 'B', squad: 'Billions', project_coordinator: 'nayaraventura', algorithm_health_avg_score: 25 })];
  const weeklyRows = [[hfRow('2026-11-01', 'p2', { project_coordinator: 'nayaraventura', algorithm_health_avg_score: 25 })]];
  const weekEndDates = ['2026-11-01'];
  const result = transformHelpFlag({ monthlyRows, weeklyRows, weekEndDates }, previous);
  assert(result.byMonth['2026-01'] && result.byMonth['2026-01'][0].name === 'A', '[helpflag] mês antigo (Jan) preservado sem rebuscar');
  assert(result.byMonth['2026-11'] && result.byMonth['2026-11'][0].name === 'B', '[helpflag] mês novo (Nov) incorporado');
  assert(result.weeklyTrend.weeks.length === 2 && result.weeklyTrend.weeks.includes('2026-10-25') && result.weeklyTrend.weeks.includes('2026-11-01'), '[helpflag] semana antiga preservada + semana nova incorporada');
})();

// Janela deslizante: ao ultrapassar 12 semanas, a mais antiga é descartada.
(function () {
  const oldWeeks = Array.from({ length: 12 }, (_, i) => `2026-08-${String(i + 1).padStart(2, '0')}`);
  const previous = {
    byMonth: {},
    weeklyTrend: { weeks: oldWeeks, byCoord: { 'jefferson.vieira': oldWeeks.map(() => ({ flagged: 1, total: 2, pct: 50 })) } },
  };
  const weekEndDates = ['2026-11-08'];
  const weeklyRows = [[hfRow('2026-11-08', 'p1', { project_coordinator: 'jefferson.vieira', algorithm_health_avg_score: 10 })]];
  const result = transformHelpFlag({ monthlyRows: [], weeklyRows, weekEndDates }, previous);
  assert(result.weeklyTrend.weeks.length === 12, '[helpflag] janela deslizante mantém exatamente 12 semanas');
  assert(!result.weeklyTrend.weeks.includes(oldWeeks[0]), '[helpflag] semana mais antiga (13ª) é descartada ao entrar uma nova');
  assert(result.weeklyTrend.weeks.includes('2026-11-08'), '[helpflag] semana nova está presente');
})();

/* ---- NPS & CSAT ---- */

function npsRow(referenceDate, projectDocumentId, values, metricCreatedAt) {
  return { referenceDate, projectDocumentId, values, metricCreatedAt };
}

// Sem signature prévio (primeira sync): 1ª linha de um projeto com métrica preenchida sempre conta como evento — comportamento já validado antes desta correção.
(function () {
  const rows = [npsRow('2026-01-03', 'p1', { name: 'A', csat_nps_value: 9 }, { csat_nps_value: '2026-01-02T00:00:00Z' })];
  const result = transformNpsCsat(rows, null);
  assert(result.responses.length === 1, '[npscsat] primeira sync (sem previous) detecta evento na 1ª linha normalmente');
  assert(result.signatures['p1'] && result.signatures['p1'].csat_nps_value === '2026-01-02T00:00:00Z', '[npscsat] signature do projeto é salvo pra próxima incremental');
})();

// COM signature prévio: a mesma linha/valor (sem mudança real) NÃO deve ser recontada como evento novo —
// esse é o bug que uma janela estreita teria sem o signature (toda 1ª linha da janela "parece nova").
(function () {
  const previous = {
    projects: [{ id: 'p1', name: 'A', squad: null, coordinator: null, status: 'active' }],
    responses: [{ project_id: 'p1', csat_date: '2026-01-02', nps: 9 }],
    signatures: { p1: { csat_nps_value: '2026-01-02T00:00:00Z' } },
  };
  // janela estreita (incremental) com a MESMA metricCreatedAt de antes — nada mudou de verdade.
  const rows = [npsRow('2026-11-07', 'p1', { name: 'A', csat_nps_value: 9 }, { csat_nps_value: '2026-01-02T00:00:00Z' })];
  const result = transformNpsCsat(rows, previous);
  assert(result.responses.length === 1, '[npscsat] signature prévio evita falso-positivo: nenhum evento novo detectado quando metricCreatedAt não mudou');
  assert(result.responses[0].csat_date === '2026-01-02', '[npscsat] resposta antiga (de previous) continua presente no merge, sem duplicar');
})();

// COM signature prévio e mudança real: um metricCreatedAt novo (resposta de verdade) É detectado e somado ao histórico antigo.
(function () {
  const previous = {
    projects: [{ id: 'p1', name: 'A', squad: null, coordinator: null, status: 'active' }],
    responses: [{ project_id: 'p1', csat_date: '2026-01-02', nps: 9 }],
    signatures: { p1: { csat_nps_value: '2026-01-02T00:00:00Z' } },
  };
  const rows = [npsRow('2026-11-07', 'p1', { name: 'A', csat_nps_value: 7 }, { csat_nps_value: '2026-11-06T00:00:00Z' })];
  const result = transformNpsCsat(rows, previous);
  assert(result.responses.length === 2, '[npscsat] resposta nova (metricCreatedAt mudou de verdade) é detectada e somada à antiga — total 2, não substitui nem perde a antiga');
  assert(result.responses.some((r) => r.csat_date === '2026-01-02') && result.responses.some((r) => r.csat_date === '2026-11-06'), '[npscsat] tanto a resposta antiga quanto a nova aparecem no merge final');
})();

// Projeto que não aparece na janela estreita mantém seu cadastro/signature antigos intactos.
(function () {
  const previous = {
    projects: [{ id: 'p1', name: 'A', squad: 'Invictus', coordinator: 'x', status: 'active' }, { id: 'p2', name: 'B', squad: 'Billions', coordinator: 'y', status: 'active' }],
    responses: [],
    signatures: { p1: { csat_nps_value: '2026-01-02T00:00:00Z' }, p2: { csat_nps_value: '2026-02-01T00:00:00Z' } },
  };
  const rows = [npsRow('2026-11-07', 'p1', { name: 'A', csat_nps_value: 10 }, { csat_nps_value: '2026-11-07T00:00:00Z' })];
  const result = transformNpsCsat(rows, previous);
  assert(result.projects.find((p) => p.id === 'p2'), '[npscsat] projeto ausente da janela estreita (p2) continua no cadastro mesclado');
  assert(result.signatures.p2 && result.signatures.p2.csat_nps_value === '2026-02-01T00:00:00Z', '[npscsat] signature de p2 não é apagado por não ter aparecido nesta janela');
})();

// CORREÇÃO 07/12: granularity 'weekly' sozinha é um LOCF semanal — se o MESMO projeto responde 2x
// dentro de uma mesma semana, só a amostra semanal mais recente sobrevive, e a resposta anterior some
// silenciosamente (sintoma relatado: "aparecem menos respostas de dezembro do que de fato existe").
// Prova abaixo: com só a linha semanal (fim de semana, já no valor mais recente), só 1 evento é
// detectado; incluindo as linhas diárias que fetchNpsCsatHistory agora busca também (últimos 7 dias),
// as DUAS respostas da mesma semana aparecem.
(function () {
  const previous = {
    projects: [{ id: 'p1', name: 'A', squad: null, coordinator: null, status: 'active' }],
    responses: [],
    signatures: { p1: { csat_nps_value: '2026-11-20T00:00:00Z' } },
  };
  // só a amostra semanal (fim de semana), já mostrando a 2ª resposta (a 1ª nunca aparece sozinha aqui)
  const weeklyOnly = [npsRow('2026-12-05', 'p1', { name: 'A', csat_nps_value: 8 }, { csat_nps_value: '2026-12-03T00:00:00Z' })];
  const resultWeeklyOnly = transformNpsCsat(weeklyOnly, previous);
  assert(resultWeeklyOnly.responses.length === 1, '[npscsat] granularity weekly sozinha perde a resposta intermediária da semana (confirma o bug antes da correção)');

  // com as linhas diárias (fetchNpsCsatHistory passa a concatenar weekly + daily de 7 dias) — mesma
  // semana, mas agora com a resposta intermediária (dia 2) visível antes da final (dia 3).
  const weeklyPlusDaily = [
    npsRow('2026-12-02', 'p1', { name: 'A', csat_nps_value: 5 }, { csat_nps_value: '2026-12-01T00:00:00Z' }),
    npsRow('2026-12-05', 'p1', { name: 'A', csat_nps_value: 8 }, { csat_nps_value: '2026-12-03T00:00:00Z' }),
  ];
  const resultWithDaily = transformNpsCsat(weeklyPlusDaily, previous);
  assert(resultWithDaily.responses.length === 2, '[npscsat] com a janela diária de 7 dias somada, as DUAS respostas da mesma semana são detectadas');
  assert(resultWithDaily.responses.some((r) => r.csat_date === '2026-12-01') && resultWithDaily.responses.some((r) => r.csat_date === '2026-12-03'), '[npscsat] datas das duas respostas (01/12 e 03/12) batem com os metricCreatedAt reais, não só a última da semana');
})();

/* ---- Revenue Churn (correção 07/12: carga inicial + incremento, janela de 3 meses) ---- */

function churnRow(name, documentId, churnDate, statuses) {
  return { name, documentId, churnDate, statuses, fee: 1000, projectTeam: [], squad: [] };
}

// Primeira sincronização (previous=null) — processa o payload inteiro, sem olhar incrementalMonths.
(function () {
  const payload = { data: [churnRow('A', 'd1', '2026-01-10', 'churned')] };
  const result = transformChurn(payload, null);
  assert(Object.keys(result).length === 1 && result['2026-01'].length === 1, '[churn] primeira sync (sem previous) monta byMonth normalmente');
})();

// Sync incremental: mês antigo (fora da janela) preservado sem rebuscar; meses da janela são
// SUBSTITUÍDOS pelo que veio agora — inclusive ficando vazio, se o status mudou e o projeto saiu do
// filtro (caso BUBLU: estava em '2026-10' e sumiu ao refazer o mês).
(function () {
  const previous = {
    '2026-01': [{ name: 'Velho', documentId: 'd0' }],
    '2026-10': [{ name: 'BUBLU', documentId: 'd-bublu' }],
    '2026-11': [{ name: 'Antigo Nov', documentId: 'd-nov' }],
  };
  const payload = {
    data: [churnRow('Novo Dez', 'd-dez', '2026-12-05', 'churned')],
    incrementalMonths: ['2026-10', '2026-11', '2026-12'],
  };
  const result = transformChurn(payload, previous);
  assert(JSON.stringify(result['2026-01']) === JSON.stringify(previous['2026-01']), '[churn] mês fora da janela (Jan) preservado sem rebuscar');
  assert(Array.isArray(result['2026-10']) && result['2026-10'].length === 0, '[churn] mês da janela sem linha nova fica vazio (BUBLU: projeto saiu do filtro ao reprocessar)');
  assert(Array.isArray(result['2026-11']) && result['2026-11'].length === 0, '[churn] Novembro (na janela, sem churn novo) também fica vazio, não preservado do previous');
  assert(result['2026-12'] && result['2026-12'][0].name === 'Novo Dez', '[churn] mês novo (Dez) incorporado com a linha fresca');
})();

/* ---- Renovação (correção 07/12: carga inicial + incremento, janela de 3 meses) ---- */

function renovRow(name, renewalDateIso) {
  return { name, squad: [], projectTeam: [], effectiveBookingMonths: 6, fee: 1000, renewalDateIso, daysUntilRenewal: 10, product: null };
}

(function () {
  const payload = { data: [renovRow('A', '2026-01-10T00:00:00.000Z')] };
  const result = transformRenovacao(payload, null);
  assert(result.length === 1 && result[0].name === 'A', '[renovacao] primeira sync (sem previous) processa o payload inteiro');
})();

(function () {
  const previous = [
    { name: 'Velho Jan', renewalDate: '10/01' },
    { name: 'Antigo Nov', renewalDate: '15/11' },
  ];
  const payload = {
    data: [renovRow('Novo Dez', '2026-12-20T00:00:00.000Z')],
    incrementalMonths: ['2026-10', '2026-11', '2026-12'],
  };
  const result = transformRenovacao(payload, previous);
  assert(result.find((r) => r.name === 'Velho Jan'), '[renovacao] item fora da janela (Jan) preservado sem rebuscar');
  assert(!result.find((r) => r.name === 'Antigo Nov'), '[renovacao] item antigo dentro da janela (Nov) é substituído, não duplicado');
  assert(result.find((r) => r.name === 'Novo Dez'), '[renovacao] item novo (Dez) incorporado');
  assert(result.length === 2, '[renovacao] sem duplicatas: Jan preservado + Dez novo = 2, Nov antigo removido');
})();

console.log('--- done ---');
