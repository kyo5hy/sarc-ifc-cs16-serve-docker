/**
 * Controlador de partida — orquestra a máquina de estados de uma partida:
 *
 *   waiting -> preparing -> live -> processing -> finished
 *
 * Formato (igual em TODAS as fases do chaveamento): cada confronto tem
 * 2 "partidas" de 1 round cada (3 minutos):
 *   Partida 1: equipe A = CT, equipe B = TR
 *   Partida 2: lados trocados (A = TR, B = CT)
 *
 * Quem vencer as duas leva o confronto (2x0). Se cada equipe vencer uma
 * (1x1), joga-se uma 3ª partida de desempate, com lado sorteado. Ao clicar
 * em quem venceu, o sistema já registra, decide os lados da próxima partida
 * e recarrega a sala sozinho — sem precisar de nenhum outro clique.
 *
 * Os rounds podem ser registrados de duas formas:
 *   1) Automaticamente pelo parser de logs (quando os gatilhos de fim de
 *      round do servidor são reconhecidos).
 *   2) Manualmente pelo operador, clicando em "CT venceu o round" / "TR
 *      venceu o round" na tela Live Match — chama exatamente a mesma função
 *      (onRoundEnd), então todo o resto (troca de lado, fim de partida,
 *      cálculo de vencedor) funciona igual não importa a origem.
 */
const store = require('./store');
const serverController = require('../rcon/server-controller');
const config = require('../utils/config');
const logger = require('../utils/logger');

// Total de partidas "regulamentares" do confronto (cada partida = 1 round).
// A 3ª partida só existe se terminar 1x1.

class MatchController {
  constructor() {
    this.io = null; // injetado pelo index.js (broadcast websocket)
  }

  attachBroadcaster(io) {
    this.io = io;
  }

  broadcast(type, payload) {
    if (this.io) this.io.broadcast({ type, payload, ts: Date.now() });
  }

  /** Operador clica em "Iniciar partida": prepara servidor (mapa, rounds). */
  async prepareMatch(matchId, { map } = {}) {
    const match = store.findMatch(matchId);
    if (!match) throw new Error('Partida não encontrada.');
    if (!match.teamA || !match.teamB) {
      throw new Error('Partida ainda não tem as duas equipes definidas.');
    }
    if (match.status !== 'waiting') {
      throw new Error(`Partida não está aguardando (status atual: ${match.status}).`);
    }

    const chosenMap = map || config.DEFAULT_MAP;
    store.updateMatch(matchId, {
      status: 'preparing',
      map: chosenMap,
      maxRounds: config.MATCH_ROUNDS,
      currentRound: 0,
      scoreA: 0,
      scoreB: 0,
      side: { teamA: 'CT', teamB: 'TR' },
      startedAt: null,
      roundHistory: [],
    });
    this.broadcast('match:preparing', store.findMatch(matchId));

    try {
      await serverController.prepareMatch({
        map: chosenMap,
        teamA: match.teamA,
        teamB: match.teamB,
        maxRounds: match.maxRounds || config.MATCH_ROUNDS,
      });
    } catch (err) {
      logger.warn('Falha ao preparar servidor via RCON (continuando mesmo assim):', err.message);
    }

    return store.updateMatch(matchId, { status: 'live', startedAt: new Date().toISOString() });
  }

  /**
   * Chamado pelo parser quando o log indica um jogador real conectado.
   * Não precisamos remover bot manualmente aqui: o sistema de bots do
   * servidor (ver cstrike/server.cfg) já reduz a contagem sozinho conforme
   * jogadores reais ocupam as vagas.
   */
  async onPlayerConnected(nick) {
    this.broadcast('player:connected', { nick });
  }

  /**
   * Registra o vencedor de um round — vem do parser (automático) OU de um
   * clique manual do operador na tela Live Match (fallback confiável,
   * recomendado enquanto o parser não estiver 100% calibrado para o log do
   * seu servidor). "winningSide" é "CT" ou "TR".
   */
  async onRoundEnd(matchId, winningSide) {
    const match = store.findMatch(matchId);
    if (!match || match.status !== 'live') return;

    const winningTeamKey = match.side.teamA === winningSide ? 'teamA' : 'teamB';
    const scoreKey = winningTeamKey === 'teamA' ? 'scoreA' : 'scoreB';
    const newRound = match.currentRound + 1;
    const newScore = match[scoreKey] + 1;

    const roundHistory = [...match.roundHistory, {
      round: newRound,
      winningSide,
      winningTeam: winningTeamKey,
      at: new Date().toISOString(),
    }];

    const updated = store.updateMatch(matchId, {
      currentRound: newRound,
      [scoreKey]: newScore,
      roundHistory,
    });
    this.broadcast('match:round_end', updated);

    const afterUpdate = store.findMatch(matchId);
    const limit = afterUpdate.maxRounds || config.MATCH_ROUNDS;
    const reachedLimit = newRound >= limit;
    const isDecided = afterUpdate.scoreA !== afterUpdate.scoreB;

    // Confronto decidido (2x0, ou 3ª partida de desempate): encerra.
    if (reachedLimit && isDecided) {
      await this.finishMatch(matchId);
      return;
    }

    // Ainda não decidido: já prepara a PRÓXIMA partida automaticamente.
    if (!reachedLimit) {
      // depois da partida 1: lados invertidos (quem era CT vira TR)
      await this._nextGame(matchId, { swap: true });
    } else {
      // 1x1 depois das 2 partidas: 3ª partida de desempate, lado sorteado
      this.broadcast('match:overtime', afterUpdate);
      await this._nextGame(matchId, { swap: Math.random() < 0.5, tiebreak: true });
    }
  }

  /**
   * Próxima partida — chamada automaticamente após cada vitória registrada OU
   * troca de lado manual pelo operador (botão "Trocar de Lado" na tela Live Match).
   * Usa o MESMO mecanismo de "Iniciar Partida" (recarregar o mapa via
   * RCON cheio) em vez de só alternar o cvar mp_swapteams — isso força
   * todo mundo a reconectar/passar pela tela de escolha de time de novo,
   * o que na prática é mais confiável para garantir que o swap realmente
   * aconteça (mp_swapteams sozinho pode não recolocar todo mundo direito,
   * especialmente com bots do Podbot na sala).
   */
  async _nextGame(matchId, { swap = true, tiebreak = false } = {}) {
    const match = store.findMatch(matchId);
    const newSide = swap
      ? {
          teamA: match.side.teamA === 'CT' ? 'TR' : 'CT',
          teamB: match.side.teamB === 'CT' ? 'TR' : 'CT',
        }
      : match.side;
    const updated = store.updateMatch(matchId, { side: newSide });
    this.broadcast('match:side_swap', updated);

    try {
      const titulo = tiebreak ? 'Partida de desempate!' : 'Próxima partida!';
      await serverController.say(
        `${titulo} ${updated.teamA.name} = ${newSide.teamA} | ${updated.teamB.name} = ${newSide.teamB}. Reconectando...`
      );
      await serverController.changeMap(match.map || config.DEFAULT_MAP);
    } catch (err) {
      logger.warn('Falha ao recarregar o mapa para a próxima partida:', err.message);
    }
  }

  /** Troca de lado forçada (botão manual): inverte os lados e recarrega a sala. */
  async _swapSides(matchId) {
    return this._nextGame(matchId, { swap: true });
  }

  /**
   * Troca de lado sob demanda do operador, fora do fluxo automático de
   * rounds — não mexe em placar/contagem de round, só inverte os lados e
   * recarrega o servidor. Útil se o operador perceber que o swap
   * automático não "colou" direito e quiser forçar de novo manualmente.
   */
  async manualSwapSides(matchId) {
    const match = store.findMatch(matchId);
    if (!match) throw new Error('Partida não encontrada.');
    if (match.status !== 'live') {
      throw new Error('Só é possível trocar de lado com a partida ao vivo.');
    }
    await this._swapSides(matchId);
    return store.findMatch(matchId);
  }

  /** Finaliza a partida (chamado automaticamente ao decidir o placar, ou manualmente pelo operador). */
  async finishMatch(matchId, { forced = false, reason = null } = {}) {
    const match = store.findMatch(matchId);
    if (!match) throw new Error('Partida não encontrada.');

    store.updateMatch(matchId, { status: 'processing' });
    this.broadcast('match:processing', store.findMatch(matchId));

    // Placar igual (inclusive 0x0, ex.: operador clicou "Finalizar" sem
    // nenhum round registrado) nunca define vencedor — fica null mesmo.
    const winnerId = match.scoreA === match.scoreB
      ? null
      : (match.scoreA > match.scoreB ? match.teamA.id : match.teamB.id);
    const loserId = winnerId
      ? (winnerId === match.teamA.id ? match.teamB.id : match.teamA.id)
      : null;

    const finished = store.updateMatch(matchId, {
      status: 'finished',
      winnerId,
      loserId,
      endedAt: new Date().toISOString(),
      forced,
      forcedReason: reason,
    });

    store.archiveMatch(finished);
    if (winnerId) store.propagateWinner(matchId);

    // Se essa era uma partida de fase de grupos e o grupo inteiro acabou
    // de terminar, calcula a classificação e preenche automaticamente as
    // vagas da próxima fase (semifinal/final) — o operador ainda pode
    // corrigir manualmente depois via "Definir Equipes" se discordar.
    if (finished.isGroup && finished.groupName) {
      const result = store.autoAdvanceGroup(finished.groupName);
      if (result?.unresolvedTie) {
        logger.warn(`Empate não resolvido automaticamente na classificação de "${finished.groupName}" — confira manualmente em Matches.`);
      }
    }

    try {
      await serverController.say(
        winnerId
          ? `Vencedor: ${winnerId === match.teamA.id ? match.teamA.name : match.teamB.name} (${match.scoreA} x ${match.scoreB})`
          : 'Partida encerrada.'
      );
      // Recarrega o servidor assim que o resultado é decidido — mesma
      // recarga usada no "Iniciar Partida" e na troca de lado, deixando o
      // servidor pronto (todo mundo na tela de escolha de time) para a
      // próxima partida, sem esperar o clique em "Avançar".
      await serverController.changeMap(match.map || config.DEFAULT_MAP);
    } catch (err) { /* ignora falha de RCON aqui */ }

    this.broadcast('match:finished', finished);
    return finished;
  }

  /**
   * Operador confirma o resultado e libera a próxima partida da fila. O
   * servidor de jogo já foi recarregado em finishMatch() — aqui só damos
   * um sv_restart leve como garantia extra (barato, não tem efeito ruim
   * mesmo se o mapa já estiver limpo).
   */
  async advanceTournament() {
    try {
      await serverController.restartRound(1);
    } catch (err) {
      logger.warn('Falha ao reiniciar o round do servidor ao avançar:', err.message);
    }
    const next = store.advanceToNextMatch();
    this.broadcast('tournament:advanced', next);
    return next;
  }
}

module.exports = new MatchController();

