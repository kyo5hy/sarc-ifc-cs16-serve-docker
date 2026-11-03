import { api } from '../api.js';
import { el, toast, formatTeam, withLoading, makeSeqGuard } from '../ui.js';

export async function renderLive(root) {
  root.innerHTML = '';
  root.appendChild(el('div', { class: 'page-header' }, [
    el('h1', { class: 'page-title' }, 'Live Match'),
    el('div', { class: 'page-sub' }, 'Painel do operador — 2 partidas por confronto (1 como CT, 1 como TR) · 3ª só se empatar 1x1'),
  ]));
  const body = el('div', { class: 'live-wrap' });
  root.appendChild(body);
  const guard = makeSeqGuard();

  const act = (fn, okMsg) => (e) => withLoading(e.currentTarget || e.target, async () => {
    try { await fn(); if (okMsg) toast(okMsg); await load(); } catch (err) { toast(err.message, 'error'); }
  });

  function banner(cls, title, sub, button) {
    return el('div', { class: `live-banner ${cls}` }, [
      el('div', {}, [el('div', { class: 'lb-title' }, title), el('div', { class: 'lb-sub' }, sub)]),
      button,
    ]);
  }

  function steps(match, maxRounds, overtime) {
    const total = overtime || match.roundHistory.length > maxRounds ? maxRounds + 1 : maxRounds;
    const row = el('div', { class: 'game-steps' });
    for (let i = 0; i < total; i++) {
      const h = match.roundHistory[i];
      const isCurrent = !h && match.status === 'live' && i === match.currentRound;
      const tb = i >= maxRounds;
      const who = h ? (h.winningTeam === 'teamA' ? match.teamA : match.teamB) : null;
      row.appendChild(el('div', { class: `game-step ${h ? 'done' : ''} ${isCurrent ? 'current' : ''} ${tb ? 'tiebreak' : ''}` }, [
        el('b', {}, tb ? 'Desempate' : `Partida ${i + 1}`),
        h ? `✔ ${who?.tag || ''} (${h.winningSide})` : (isCurrent ? '● em andamento' : 'aguardando'),
      ]));
    }
    return row;
  }

  function scoreTeam(team, score, side) {
    return el('div', { class: `score-team ${side || ''}` }, [
      el('div', { class: 'st-name' }, [el('span', {}, formatTeam(team)), side ? el('span', { class: `side-tag big ${side}` }, side) : null]),
      el('div', { class: 'st-score' }, String(score ?? 0)),
    ]);
  }

  function winBtn(match, key) {
    const team = match[key]; const side = match.side?.[key];
    return el('button', {
      class: `win-btn huge ${side}`,
      onclick: (e) => {
        if (!confirm(`Confirmar: ${team.name} (${side}) venceu a partida ${match.currentRound + 1}?`)) return;
        act(() => api.roundWin(match.id, side))(e);
      },
    }, [`✔ ${team.name} venceu`, el('small', {}, `jogando de ${side} — registrar ponto`)]);
  }

  async function load() {
    const seq = guard.start();
    let data;
    try { data = await api.currentMatch(); }
    catch (err) { if (guard.isCurrent(seq)) toast(err.message, 'error'); return; }
    if (!guard.isCurrent(seq)) return;
    body.innerHTML = '';
    const match = data.match;
    if (!match) {
      body.appendChild(el('div', { class: 'empty-state' }, 'Torneio finalizado ou chaveamento ainda não sorteado. Veja o campeão em Bracket View.'));
      return;
    }
    const maxRounds = match.maxRounds || 2;
    const overtime = match.currentRound >= maxRounds && match.status === 'live';

    if (match.status === 'waiting') {
      body.appendChild(banner('', `${match.label}: ${match.teamA?.name || '?'} x ${match.teamB?.name || '?'}`,
        'Chame as duas equipes para a mesa e inicie quando todos estiverem prontos.',
        el('button', { class: 'btn primary huge', onclick: act(() => api.startMatch(match.id), 'Partida iniciada — servidor preparado.') }, '▶ Iniciar Confronto')));
    } else if (match.status === 'live') {
      body.appendChild(banner(overtime ? 'live tiebreak' : 'live', overtime ? '● Desempate — 3ª partida' : `● Ao vivo — partida ${match.currentRound + 1} de ${maxRounds}`,
        `${match.label} · mapa ${match.map || '—'} · cada equipe joga do lado indicado abaixo`, null));
    } else if (match.status === 'finished') {
      const w = match.winnerId === match.teamA?.id ? match.teamA : (match.winnerId === match.teamB?.id ? match.teamB : null);
      body.appendChild(banner('finished', w ? `🏆 ${w.name} venceu o confronto` : 'Confronto encerrado',
        `${match.label} · placar ${match.scoreA} x ${match.scoreB}. Chame as próximas equipes.`,
        el('button', { class: 'btn primary huge', onclick: act(() => api.advance(), 'Próximo confronto liberado.') }, 'Próximo Confronto ➜')));
    } else {
      body.appendChild(banner('', 'Processando…', 'Aguarde alguns segundos.', null));
    }

    body.appendChild(steps(match, maxRounds, overtime));
    const board = el('div', { class: 'scoreboard' }, [
      scoreTeam(match.teamA, match.scoreA, match.side?.teamA),
      scoreTeam(match.teamB, match.scoreB, match.side?.teamB),
    ]);
    body.appendChild(board);

    if (match.status === 'live') {
      body.appendChild(el('div', { class: 'section-title', style: 'margin-bottom:10px' }, 'Quem venceu a partida?'));
      body.appendChild(el('div', { class: 'win-grid' }, [winBtn(match, 'teamA'), winBtn(match, 'teamB')]));
      body.appendChild(el('div', { class: 'text-dim', style: 'font-size:12px;margin-top:10px' },
        'Ao clicar, o sistema já troca os lados e recarrega a sala para a próxima partida (ou encerra o confronto).'));
      body.appendChild(el('details', { class: 'more-actions' }, [
        el('summary', {}, 'Mais ações (uso raro)'),
        el('div', { class: 'gap-8' }, [
          el('button', { class: 'btn secondary small', onclick: (e) => { if (!confirm('Trocar de lado agora? Todos vão reconectar.')) return; act(() => api.swapSides(match.id), 'Lados trocados.')(e); } }, '⇄ Trocar de Lado'),
          el('button', { class: 'btn danger small', onclick: (e) => { if (!confirm('Encerrar o confronto agora (abandono/regra interna)?')) return; act(() => api.finishMatch(match.id), 'Confronto encerrado.')(e); } }, 'Finalizar Confronto'),
        ]),
      ]));
    }
  }

  await load();
  return { onEvent: load };
}
