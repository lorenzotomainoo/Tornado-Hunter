import { onLangChange, t } from '../core/i18n';
import type { PlayerInfo } from '../net/types';

export interface LeaderboardUI {
  sync(visible: boolean, players: readonly PlayerInfo[], selfId: string, roomCode: string): void;
  dispose(): void;
}

function sortPlayers(players: readonly PlayerInfo[]): PlayerInfo[] {
  return [...players].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.connected !== b.connected) return a.connected ? -1 : 1;
    if (a.isHost !== b.isHost) return a.isHost ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function createLeaderboard(): LeaderboardUI {
  const root = document.createElement('aside');
  root.id = 'leaderboard';
  root.hidden = true;
  root.setAttribute('aria-live', 'polite');

  const head = document.createElement('div');
  head.className = 'lb-head';

  const titleEl = document.createElement('span');
  titleEl.className = 'lb-title';
  titleEl.textContent = t('mpLeaderboard');

  const codeEl = document.createElement('span');
  codeEl.className = 'lb-code';

  head.append(titleEl, codeEl);

  const list = document.createElement('ul');
  list.className = 'lb-list';

  root.append(head, list);
  document.body.appendChild(root);

  let lastSignature = '';
  let lastVisible = false;
  let lastPlayers: readonly PlayerInfo[] = [];
  let lastSelfId = '';
  let lastRoomCode = '';

  function render(players: readonly PlayerInfo[], selfId: string, roomCode: string): void {
    titleEl.textContent = t('mpLeaderboard');
    codeEl.textContent = roomCode ? `${t('mpRoomPill')} ${roomCode}` : '';
    codeEl.hidden = !roomCode;

    const sorted = sortPlayers(players);
    list.innerHTML = '';

    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i]!;
      const li = document.createElement('li');
      li.className = 'lb-row';
      if (p.id === selfId) li.classList.add('self');
      if (!p.connected) li.classList.add('off');

      const rank = document.createElement('span');
      rank.className = 'lb-rank';
      rank.textContent = String(i + 1);

      const dot = document.createElement('i');
      dot.className = 'lb-dot';
      dot.style.background = p.colorCss;

      const name = document.createElement('span');
      name.className = 'lb-name';
      name.textContent = p.name;

      const pts = document.createElement('b');
      pts.className = 'lb-pts';
      pts.textContent = String(p.score);

      li.append(rank, dot, name, pts);
      list.appendChild(li);
    }
  }

  const unsubLang = onLangChange(() => {
    lastSignature = '';
    if (lastVisible) {
      render(lastPlayers, lastSelfId, lastRoomCode);
    }
  });

  function sync(visible: boolean, players: readonly PlayerInfo[], selfId: string, roomCode: string): void {
    const show = visible && players.length > 0;
    if (!show) {
      if (lastVisible) {
        lastVisible = false;
        root.hidden = true;
      }
      return;
    }

    const sorted = sortPlayers(players);
    let sig = `${roomCode}|${selfId}`;
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i]!;
      sig += `|${p.id}:${p.name}:${p.colorCss}:${p.score}:${p.connected ? 1 : 0}`;
    }

    if (!lastVisible) {
      lastVisible = true;
      root.hidden = false;
    }

    if (sig === lastSignature) return;
    lastSignature = sig;
    lastPlayers = players;
    lastSelfId = selfId;
    lastRoomCode = roomCode;
    render(sorted, selfId, roomCode);
  }

  function dispose(): void {
    unsubLang();
    root.remove();
  }

  return { sync, dispose };
}
