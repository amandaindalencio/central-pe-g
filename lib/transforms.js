// Ported from central-wbr-peg.html (transformDownsell/transformRenovacao) and
// from this session's Python NPS/CSAT extraction script (extractNpsCsatResponses)
// — same logic already validated against the Cockpit MCP tools:
//   25 downsells / R$148.274,18; 21 renovações / R$130.078,86;
//   NPS/CSAT: 226 projects / 435 response events (Jan–Set/2026 window).
// Operates on the JSON shape cockpit_query_*/cockpit_query_history return via MCP.

const MONTHS = ['2026-01','2026-02','2026-03','2026-04','2026-05','2026-06','2026-07','2026-08','2026-09'];

function teamRole(team, role) {
  const t = (team || []).find(x => x.squadRole === role);
  return t ? t.user.username : null;
}
function squadName(project) {
  const s = project.squad;
  return (s && s[0] && s[0].name) || 'Sem squad';
}
function ddmm(iso) {
  const d = (iso || '').slice(0, 10).split('-');
  return d.length === 3 ? d[2] + '/' + d[1] : '';
}
function ddmmyyyy(iso) {
  const d = (iso || '').slice(0, 10).split('-');
  return d.length === 3 ? d[2] + '/' + d[1] + '/' + d[0] : '';
}
function addDays(iso, days) {
  const dt = new Date((iso || '').slice(0, 10) + 'T00:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// Pedido 16/11 (Renovação): mostrar o produto sendo renovado em cada linha, pra deixar claro sobre o
// que cada renovação é. Confirmado ao vivo que o campo `product` do Cockpit vem em 2 formatos
// diferentes: slugs técnicos antigos (ex. "sdr_ai", "assessoria_byline") e, em cadastros mais
// recentes, já um texto legível separado por vírgula (ex. "Profissional de Social Media,
// Profissional de Designer Gráfico"). Mapeia os slugs conhecidos pra um rótulo legível; texto que já
// vem legível (sem "_") passa direto; qualquer slug desconhecido vira um fallback mecânico
// (underscore→espaço, capitaliza) em vez de arriscar um rótulo errado por slug não mapeado.
const PRODUCT_LABEL = {
  sdr_ai: 'SDR com IA',
  assessoria_byline: 'Assessoria Byline',
};
function productLabel(raw) {
  if (!raw) return 'Não informado';
  if (PRODUCT_LABEL[raw]) return PRODUCT_LABEL[raw];
  if (!raw.includes('_')) return raw;
  return raw.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
function daysBetween(isoA, isoB) {
  const a = new Date((isoA || '').slice(0, 10) + 'T00:00:00Z');
  const b = new Date((isoB || '').slice(0, 10) + 'T00:00:00Z');
  return Math.round((b - a) / 86400000);
}

function transformDownsell(payload) {
  const byMonth = {};
  ((payload && payload.data) || []).forEach(row => {
    const p = row.project || {};
    const mk = (row.effectiveDate || '').slice(0, 7);
    if (!MONTHS.includes(mk)) return;
    (byMonth[mk] = byMonth[mk] || []).push({
      name: p.name, squad: squadName(p),
      coord: teamRole(p.projectTeam, 'project_coordinator'),
      am: teamRole(p.projectTeam, 'account_manager'),
      prev: row.previousFee, novo: row.newFee, delta: row.deltaFee,
      motivo: row.notes, data: ddmm(row.effectiveDate),
    });
  });
  return byMonth;
}

// Deriva o mês (YYYY-MM) de um item já transformado, a partir do campo "renewalDate" (DD/MM, sem
// ano — ver fetchRenovacoes em lib/cockpit.js). Assume ano 2026, mesma limitação já documentada em
// MONTHS/fetchHistoryAllPages — revisar junto quando o dashboard passar pra 2027.
function renovacaoMonthKey(r) { return '2026-' + (r.renewalDate || '').slice(3, 5); }

// CORREÇÃO 07/12: carga inicial + incremento (manual §3.3), mesmo padrão de transformHelpFlag/
// transformNpsCsat — ver fetchRenovacoes em lib/cockpit.js. Sem "previous" (1ª sincronização de
// sempre), processa o payload inteiro. Com "previous", o payload só tem os últimos 3 meses
// (payload.incrementalMonths); substitui esses meses no array salvo e preserva os mais antigos.
function transformRenovacao(payload, previous) {
  const freshItems = ((payload && payload.data) || []).map(p => ({
    name: p.name, squad: squadName(p),
    coord: teamRole(p.projectTeam, 'project_coordinator'),
    am: teamRole(p.projectTeam, 'account_manager'),
    product: productLabel(p.product),
    renewalDate: ddmm(p.renewalDateIso), bookingMonths: p.effectiveBookingMonths,
    fee: p.fee, daysUntil: p.daysUntilRenewal,
  }));
  if (!previous || !Array.isArray(previous) || !payload || !payload.incrementalMonths) return freshItems;
  const refreshed = payload.incrementalMonths;
  const keep = previous.filter((r) => !refreshed.includes(renovacaoMonthKey(r)));
  return [...keep, ...freshItems];
}

/* ---- Revenue Churn ---- */

// Confirmado ao vivo nesta sessão: distintos valores reais de churnReason
// (fora null) são exatamente estes 7 — mapeados pros rótulos já usados no
// dashboard (MOTIVO_COLOR). Qualquer valor novo/desconhecido cai em "Não
// informado" em vez de aparecer com o código técnico cru.
const CHURN_REASON_LABEL = {
  qualidade_operacao: 'Qualidade da Operação',
  financeiro: 'Financeiro',
  interno_cliente: 'Interno Cliente',
  produto_inadequado: 'Produto Inadequado',
  cliente_nao_ativado: 'Cliente Não Ativado',
  falha_na_venda: 'Falha na Venda',
  demissao_cliente: 'Demissão Cliente',
};

// Linha vem de cockpit_entradas_saidas_saidas_query (ver nota em lib/cockpit.js, correção 03/11) —
// coordenador/AM vêm em projectTeam (mesmo formato de Downsell/Renovação), não mais como campo plano
// project_coordinator (isso só existia na versão anterior via cockpit_query_table).
//
// CORREÇÃO 07/12: carga inicial + incremento (manual §3.3), mesmo padrão de transformRenovacao
// acima/transformHelpFlag/transformNpsCsat — ver fetchChurnedProjects em lib/cockpit.js. Sem
// "previous", processa o ano inteiro (1ª sincronização). Com "previous", o payload só tem os
// últimos 3 meses (payload.incrementalMonths); esses meses SUBSTITUEM o que já estava salvo
// (inclusive ficando vazios, se um projeto saiu do filtro — ex. mudou de "churned" pra "finished",
// caso BUBLU) e os meses mais antigos continuam como estavam.
function transformChurn(payload, previous) {
  const byMonth = {};
  ((payload && payload.data) || []).forEach((row) => {
    if (!row.churnDate) return;
    // Reportado 13/11 (caso BUBLU): a tool devolve qualquer projeto com churnDate preenchido, sem
    // olhar o status ATUAL — um projeto que já saiu do churn (reclassificado pra "finished", um
    // desfecho DIFERENTE de churn — conclusão normal, não cancelamento) continua tendo
    // churnDate/churnReason com o valor antigo de quando foi marcado "churned", e sem esse filtro
    // ficaria aparecendo pra sempre no Revenue Churn. Confirmado ao vivo: só existem 3 statuses
    // nesse dataset (churned/finished/active) — exclui só "finished" (e qualquer outro status que
    // não seja churned/active, por segurança). "active" continua incluído SEM checar se a Data de
    // Churn já passou ou não — um projeto ainda ativo com Data de Churn agendada que só passou e o
    // Flow ainda não atualizou o status é exatamente o caso que o fix de 03/11 queria pegar, não
    // deve desaparecer só porque a data já passou.
    if (row.statuses !== 'churned' && row.statuses !== 'active') return;
    const mk = row.churnDate.slice(0, 7);
    const squad = Array.isArray(row.squad) ? (row.squad[0] && row.squad[0].name) : null;
    (byMonth[mk] = byMonth[mk] || []).push({
      name: row.name,
      documentId: row.documentId,
      lt: row.lt,
      coord: teamRole(row.projectTeam, 'project_coordinator') || 'Sem coordenador',
      squad: squad || 'Sem squad',
      motivo: CHURN_REASON_LABEL[row.churnReason] || 'Não informado',
      churnDetail: row.churnDetail || 'Não informado',
      valor: row.fee,
      data: ddmm(row.churnDate),
      // status real do projeto hoje — distingue "já churnou de fato" (statuses==='churned') de "tem
      // Data de Churn agendada mas ainda ativo" (statuses==='active'); usado no insight de novos
      // pedidos x confirmações (09/11).
      statuses: row.statuses || null,
    });
  });
  if (!previous || !payload || !payload.incrementalMonths) return byMonth;
  const merged = { ...previous };
  payload.incrementalMonths.forEach((mk) => { merged[mk] = byMonth[mk] || []; });
  return merged;
}

/* ---- Previsão de Churn ---- */

// Período de aviso prévio contratual padrão da V4 — confirmado ao vivo:
// as 6 projeções atuais batem exatamente (R$41.116 total) usando este
// valor fixo, igual ao já publicado no dashboard. Não é um número
// inventado — é a mesma regra de negócio já usada antes.
const NOTICE_PERIOD_DAYS = 30;

function transformPrevisao({ activeProjects, previsao }) {
  const today = new Date().toISOString().slice(0, 10);

  const allActive = (activeProjects && activeProjects.data) || [];
  // MRR total ativo (Executar) — soma do fee de toda a carteira ativa já
  // trazida por fetchPrevisaoData (mesma fonte, sem chamada extra). Usado
  // pelo card "% Churn do mês" no Revenue Churn: valor de churn do mês /
  // este total = % do MRR perdido no mês vigente.
  const activeMrrTotal = allActive.reduce((acc, p) => acc + (p.fee || 0), 0);

  const withRequest = allActive.filter((p) => p.churnRequestDate);
  const forecastItems = [];
  const forecastIncomplete = [];

  withRequest.forEach((p) => {
    const squad = Array.isArray(p.squad) ? (p.squad[0] && p.squad[0].name) : null;
    const coord = p.project_coordinator || null;
    if (!p.fee || !squad) {
      forecastIncomplete.push({
        name: p.name, squad: squad || 'Sem squad', coord: coord || 'Sem coordenador',
        issue: !p.fee ? 'sem fee cadastrado' : 'sem squad cadastrado',
      });
      return;
    }
    const requestIso = p.churnRequestDate.slice(0, 10);
    // Reportado 03/11: quando o projeto já tem uma Data de Churn real cadastrada (campo churnDate —
    // confirmado ao vivo que todo projeto com churnRequestDate que já chegou nesse ponto também tem
    // churnDate preenchido), usa ela em vez do cálculo de 30 dias — reflete o aviso prévio REAL da
    // contratação (pode ser diferente de 30, e é exatamente o que já é usado no Revenue Churn pro
    // mesmo projeto), em vez de uma estimativa genérica. Isso também corrige projeções que a conta de
    // 30 dias simplesmente não alcançava (ex.: Dezembro ficava sempre vazio na Previsão mesmo já
    // existindo projeto real projetado pra lá).
    const hasConfirmedDate = !!p.churnDate;
    const projectedIso = hasConfirmedDate ? p.churnDate.slice(0, 10) : addDays(requestIso, NOTICE_PERIOD_DAYS);
    forecastItems.push({
      name: p.name, squad, coord,
      am: p.account_manager || null,
      requestDate: ddmmyyyy(requestIso),
      noticeDays: hasConfirmedDate ? daysBetween(requestIso, projectedIso) : NOTICE_PERIOD_DAYS,
      projectedDate: ddmmyyyy(projectedIso),
      projectedMonth: projectedIso.slice(0, 7),
      overdue: projectedIso < today,
      fee: p.fee,
      confirmed: hasConfirmedDate, // true = data real do projeto; false = estimativa de 30 dias
    });
  });

  const previsaoRiskPool = ((previsao && previsao.data) || [])
    .filter((p) => p.customerCareStatus === 'Antecipação')
    .map((p) => ({
      name: p.name,
      squad: squadName(p),
      coord: teamRole(p.projectTeam, 'project_coordinator') || 'Sem coordenador',
      am: teamRole(p.projectTeam, 'account_manager'),
      healthMedio: p.healthMedio != null ? +p.healthMedio : null,
      flag: p.flag || null,
      fee: p.fee,
    }));

  // Mesma base de "aviso prévio formal" (withRequest), só que exibida na
  // tabela de recuperação: quem já passou do prazo sem sair de fato (sinal
  // de retenção) vs quem ainda está dentro do prazo.
  const recoveryItems = forecastItems.map((f) => ({
    name: f.name, squad: f.squad, coord: f.coord, am: f.am,
    requestDate: f.requestDate, projectedDate: f.projectedDate, avisoVencido: f.overdue,
  }));

  return { forecastItems, forecastIncomplete, previsaoRiskPool, recoveryItems, activeMrrTotal };
}

/* ---- Help Flag ---- */

// Mesma lista usada no dashboard (dashboard.html's ACTIVE_COORDS) — duplicada
// aqui de propósito (mesmo padrão já usado pra MONTHS): o heatmap semanal só
// faz sentido pra quem coordena gente de verdade hoje, não pra quem só
// aparece no histórico por ter coordenado alguém que já churnou.
// melissa.pessoa removida em 09/11 — não é mais coordenadora (pedido do usuário).
// leonardopereira removido em 09/11 (não é mais coordenador, mesmo pedido de melissa.pessoa).
const ACTIVE_COORDS = ['Guilhermeduarte.coord','gustavosmarito.coord','gustavosmarito.tech','jefferson.vieira','lucas_isaque','nayaraventura','thaina.gomes','thiago.almeida','ueliton.pereira','vitor.neres'];

// Confirmado ao vivo (05/10): project_coordinator normalmente vem como string,
// mas pelo menos 1 projeto ativo tem 2 coordenadores cadastrados e o campo
// volta como array nesse caso — sem isso, o dashboard quebra ao tentar
// formatar um array como nome (formatName espera string).
function firstCoord(v) { return Array.isArray(v) ? (v[0] || null) : (v || null); }

// monthlyRows: raw `data` do cockpit_query_history (granularity=weekly,
// filterByStatus=active, SEM filtro de categoria — um filtro Executar-only
// aqui foi o bug que subcontava risco nesta sessão). Pra cada projeto, pega
// o HS da última semana de cada mês como o "snapshot" daquele mês — mesma
// lógica (LOCF semanal) já usada antes. squad/coord/am são o cadastro
// atual (a própria natureza do LOCF), não o histórico de quem geria a
// conta naquele mês — mesma ressalva já documentada no rodapé do dashboard.
function groupHelpFlagByMonth(rows) {
  const byProject = {};
  rows.forEach((r) => {
    (byProject[r.projectDocumentId] = byProject[r.projectDocumentId] || []).push(r);
  });

  const byMonth = {};
  Object.keys(byProject).forEach((pid) => {
    const list = byProject[pid].slice().sort((a, b) => (a.referenceDate < b.referenceDate ? -1 : 1));
    const lastOfMonth = {};
    list.forEach((row) => {
      const mk = row.referenceDate.slice(0, 7);
      lastOfMonth[mk] = row; // sobrescreve até sobrar a última semana do mês
    });
    Object.keys(lastOfMonth).forEach((mk) => {
      const v = lastOfMonth[mk].values || {};
      const squad = Array.isArray(v.squad) ? (v.squad[0] || null) : (v.squad || null);
      const hsRaw = v.algorithm_health_avg_score;
      (byMonth[mk] = byMonth[mk] || []).push({
        documentId: pid, // adicionado 13/11 — permite cruzar com RAW.churnByMonth por id em vez de
        // nome (string), que foi a causa real do insight "Help Flag prediz churn" ter dado 0% em
        // 05/10 (nome não bate exato entre as duas fontes: acento, sufixo em parênteses, etc.).
        name: v.name,
        squad: squad || 'Sem squad',
        coord: firstCoord(v.project_coordinator) || 'Sem coordenador',
        am: firstCoord(v.account_manager),
        hs: hsRaw != null ? +hsRaw : null,
      });
    });
  });
  return byMonth;
}

// weeklyRows: array de 12 arrays (um por semana/sábado em weekEndDates, mesma
// ordem), cada um já a resposta de uma janela de 7 dias (1 sábado). Produz o
// heatmap "Efetividade por coordenação — % HS≤21 semana a semana" que antes
// ficava de fora do sync (travado na última coleta manual).
function buildHelpFlagWeeklyTrend(weeklyRows, weekEndDates) {
  const byCoord = {};
  ACTIVE_COORDS.forEach((c) => { byCoord[c] = weekEndDates.map(() => ({ flagged: 0, total: 0, pct: null })); });

  weeklyRows.forEach((rows, i) => {
    const counts = {};
    (rows || []).forEach((r) => {
      const v = r.values || {};
      const coord = firstCoord(v.project_coordinator);
      if (!ACTIVE_COORDS.includes(coord)) return;
      const hsRaw = v.algorithm_health_avg_score;
      if (hsRaw == null) return;
      const hs = +hsRaw;
      const e = counts[coord] = counts[coord] || { flagged: 0, total: 0 };
      e.total++;
      if (hs <= 21) e.flagged++;
    });
    ACTIVE_COORDS.forEach((c) => {
      const e = counts[c];
      if (e && e.total) byCoord[c][i] = { flagged: e.flagged, total: e.total, pct: +(100 * e.flagged / e.total).toFixed(1) };
    });
  });

  return { weeks: weekEndDates, byCoord };
}

// CORREÇÃO 13/11: merge com o payload anterior (carga inicial + incremento, ver nota em
// fetchHelpFlagHistory no lib/cockpit.js) — monthlyRows/weeklyRows/weekEndDates aqui já vêm só com
// o que é NOVO (mês corrente + semanas ainda não salvas); meses/semanas antigos vêm de `previous`.
function transformHelpFlag({ monthlyRows, weeklyRows, weekEndDates }, previous) {
  const newByMonth = groupHelpFlagByMonth(monthlyRows);
  const newWeeklyTrend = buildHelpFlagWeeklyTrend(weeklyRows, weekEndDates);

  if (!previous) {
    return { byMonth: newByMonth, weeklyTrend: newWeeklyTrend };
  }

  // Meses: junta o que já tinha com o que acabou de chegar — mês corrente (sempre buscado de novo)
  // sobrescreve a versão antiga dele; meses fechados não tocados continuam como estavam.
  const byMonth = { ...(previous.byMonth || {}), ...newByMonth };

  // Semanas: junta a janela antiga (previous.weeklyTrend) com a nova, por data — se uma mesma
  // semana vier nos dois (não deveria, mas por segurança), a nova prevalece — depois ordena e
  // mantém só as 12 mais recentes (janela deslizante do heatmap).
  const prevWeeks = (previous.weeklyTrend && previous.weeklyTrend.weeks) || [];
  const prevByCoord = (previous.weeklyTrend && previous.weeklyTrend.byCoord) || {};
  const byWeek = {};
  prevWeeks.forEach((w, i) => {
    byWeek[w] = {};
    ACTIVE_COORDS.forEach((c) => { byWeek[w][c] = (prevByCoord[c] || [])[i] || { flagged: 0, total: 0, pct: null }; });
  });
  weekEndDates.forEach((w, i) => {
    byWeek[w] = {};
    ACTIVE_COORDS.forEach((c) => { byWeek[w][c] = (newWeeklyTrend.byCoord[c] || [])[i] || { flagged: 0, total: 0, pct: null }; });
  });
  const weeks = Object.keys(byWeek).sort().slice(-12);
  const weeklyTrend = { weeks, byCoord: {} };
  ACTIVE_COORDS.forEach((c) => { weeklyTrend.byCoord[c] = weeks.map((w) => byWeek[w][c]); });

  return { byMonth, weeklyTrend };
}

/* ---- NPS & CSAT: per-response event extraction from weekly LOCF-dense history ---- */

const NPSCSAT_METRIC_COLS = [
  'csat_nps_value', 'csat_v4_score', 'csat_service_score', 'csat_campaigns_score',
  'csat_copy_score', 'csat_design_score', 'csat_deadlinae_score', 'csat_results_score',
  'csat_observations', 'nps_observations',
];

function cleanComment(s) {
  if (!s) return null;
  let out = String(s);
  out = out.replace(/Card da pesquisa:\s*\S+/gi, '');
  out = out.replace(/Nota CSAT:\s*\d+(\.\d+)?/gi, '');
  out = out.trim();
  out = out.replace(/^[\s.-]+|[\s.-]+$/g, '');
  return out || null;
}

// rows: raw `data` array from cockpit_query_history (granularity=weekly,
// includeMetricTimestamps=true). Detects a new response event whenever any
// of the 10 metric columns' metricCreatedAt changes from the previous
// week's row for that project — the same technique validated by hand this
// session (18 pages / 8814 rows -> 226 projects / 435 events).
//
// prevSignatures (opcional, CORREÇÃO 13/11 — carga incremental): mapa
// {projectId: {coluna: metricCreatedAt}} com o último estado conhecido de
// cada projeto, vindo da sincronização anterior. Sem isso, toda primeira
// linha de QUALQUER janela (mesmo uma janela estreita de só 4 semanas)
// seria tratada como "mudou" mesmo que o valor já fosse conhecido há
// meses — prevSig começaria vazio, então até valor antigo pareceria novo.
// Semear prevSig com o signature salvo evita esse falso positivo e é o
// que permite buscar só as últimas semanas em vez do ano inteiro
// (ver fetchNpsCsatHistory em lib/cockpit.js).
function extractNpsCsatResponses(rows, prevSignatures) {
  const byProject = {};
  rows.forEach((r) => {
    (byProject[r.projectDocumentId] = byProject[r.projectDocumentId] || []).push(r);
  });

  const projects = {};
  const responses = [];
  const signatures = {};

  Object.keys(byProject).forEach((pid) => {
    const list = byProject[pid].slice().sort((a, b) => (a.referenceDate < b.referenceDate ? -1 : 1));
    const prevSig = { ...((prevSignatures && prevSignatures[pid]) || {}) };

    list.forEach((row) => {
      const mc = row.metricCreatedAt || {};
      const curSig = {};
      NPSCSAT_METRIC_COLS.forEach((k) => { curSig[k] = mc[k] || null; });

      const changedKeys = NPSCSAT_METRIC_COLS.filter((k) => curSig[k] && curSig[k] !== prevSig[k]);
      if (changedKeys.length) {
        const v = row.values || {};
        const eventDate = changedKeys.reduce((max, k) => (curSig[k] > max ? curSig[k] : max), changedKeys[0] && curSig[changedKeys[0]]).slice(0, 10);
        responses.push({
          project_id: pid,
          csat_date: eventDate,
          nps: v.csat_nps_value ?? null,
          v4: v.csat_v4_score ?? null,
          service: v.csat_service_score ?? null,
          campaigns: v.csat_campaigns_score ?? null,
          copy: v.csat_copy_score ?? null,
          design: v.csat_design_score ?? null,
          deadlines: v.csat_deadlinae_score ?? null,
          results: v.csat_results_score ?? null,
          comment: cleanComment(v.csat_observations || v.nps_observations),
        });
      }
      NPSCSAT_METRIC_COLS.forEach((k) => { if (curSig[k]) prevSig[k] = curSig[k]; });

      const v = row.values || {};
      if (v.name) {
        const squad = Array.isArray(v.squad) ? (v.squad[0] || null) : (v.squad || null);
        projects[pid] = {
          id: pid, name: v.name, squad, coordinator: v.project_coordinator || null, status: 'active',
        };
      }
    });

    signatures[pid] = prevSig; // estado final desse projeto depois desta janela — salvo pra semear a próxima incremental
  });

  return { projects: Object.values(projects), responses, signatures };
}

// CORREÇÃO 13/11: merge com o payload anterior (carga inicial + incremento, ver nota em
// fetchNpsCsatHistory no lib/cockpit.js). `rows` aqui já vem só da janela nova (~4 semanas quando
// já existe previous); extractNpsCsatResponses é semeada com previous.signatures pra detectar
// resposta nova corretamente sem falso positivo na primeira linha da janela estreita.
function transformNpsCsat(rows, previous) {
  const fresh = extractNpsCsatResponses(rows, previous && previous.signatures);
  if (!previous) return fresh;

  // responses: concatena com o que já tinha, removendo duplicata exata (mesmo projeto + mesma data
  // de evento) — não deveria acontecer com o signature certo, mas é uma rede de segurança barata.
  const seen = new Set();
  const responses = [];
  [...(previous.responses || []), ...fresh.responses].forEach((r) => {
    const key = r.project_id + '|' + r.csat_date;
    if (seen.has(key)) return;
    seen.add(key);
    responses.push(r);
  });

  // projects: projeto reprocessado nesta janela (ativo, apareceu nas linhas novas) sobrescreve o
  // cadastro antigo dele (squad/coordenador podem ter mudado); quem não apareceu na janela estreita
  // mantém o cadastro já salvo.
  const projectsById = {};
  (previous.projects || []).forEach((p) => { projectsById[p.id] = p; });
  fresh.projects.forEach((p) => { projectsById[p.id] = p; });

  // signatures: idem — só quem apareceu na janela nova tem o signature atualizado; os demais
  // mantêm o estado antigo (vão ser reprocessados quando aparecerem de novo numa janela futura).
  const signatures = { ...(previous.signatures || {}), ...fresh.signatures };

  return { projects: Object.values(projectsById), responses, signatures };
}

module.exports = {
  transformDownsell, transformRenovacao, transformChurn, transformPrevisao,
  transformHelpFlag, transformNpsCsat,
  extractNpsCsatResponses, cleanComment, MONTHS,
};
