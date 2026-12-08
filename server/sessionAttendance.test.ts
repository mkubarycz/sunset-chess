// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { testDatabase } from './testDatabase.js';
import { ChessRepository } from './repository.js';
import { ResourceService } from './resources.js';

async function fixture(count = 16) {
  const { db } = await testDatabase();
  const repository = new ChessRepository(db);
  for (let id = 1000; id < 1000 + count; id++) (await repository.upsertPlayer(id, `Player ${id}`));
  const session = (await repository.createClubSession('Attendance'));
  const checkIn = async (id: number) => (await repository.checkInPlayer(
    { id, name: `Player ${id}` }, () => 0, undefined, session.id,
  ));
  return { repository, session, checkIn };
}

describe('session attendance and automatic pairing', () => {
  it('reports both waiting-table participants as paired, including repeated check-in and resource reads', async () => {
    const { repository, session, checkIn } = (await fixture());
    (await checkIn(1000));
    (await checkIn(1001));
    expect((await checkIn(1000)).status).toBe('already-checked-in');
    const resources = new ResourceService(repository);
    for (const attendance of (await repository.listCheckIns(session.id))) {
      expect(attendance.placement).toBe('paired');
      expect((await resources.get('check-in', String(attendance.id)))).toMatchObject({
        status: { attendance: 'checked-in', placement: 'paired' },
      });
    }
  });

  it.each(['draw', 'cancel'] as const)('clears current assignments on session closure (%s)', async (resolution) => {
    const { repository, session, checkIn } = (await fixture());
    (await checkIn(1000));
    (await checkIn(1001));
    (await checkIn(1002));
    (await repository.closeClubSession(session.id, resolution));
    const resources = new ResourceService(repository);
    for (const attendance of (await repository.listCheckIns(session.id))) {
      expect(attendance).toMatchObject({
        checkedOutAt: expect.any(String), gameId: null, placement: null, side: null,
      });
      expect((await resources.get('check-in', String(attendance.id)))).toMatchObject({
        status: { attendance: 'checked-out', placement: 'checked-out' },
      });
    }
  });

  it('keeps attendance after scoring without creating a waiting game or repeating opponents', async () => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await checkIn(1001));
    const attendance = (await repository.listCheckIns(session.id));
    (await repository.finalizeGame(first.game.id, '0-1'));
    expect((await repository.listJoinedGames())).toEqual([]);
    expect((await repository.listLeaderboard(100, session.id)).map(({ checkInStatus }) => checkInStatus))
      .toEqual(['available', 'available']);
    expect((await repository.listCheckIns(session.id))).toEqual(attendance.map((entry) => ({
      ...entry, gameId: null, placement: null, side: null,
    })));
    (await repository.finalizeGame(first.game.id, '0-1'));
    expect((await repository.listCheckIns(session.id))).toHaveLength(2);
    expect((await repository.listJoinedGames())).toEqual([]);
    expect((await repository.listRatingEvents()).filter(({ reason }) => reason === 'game')).toHaveLength(2);
  });

  it('automatically pairs available players by record within cohorts after scoring either API path', async () => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await checkIn(1001));
    const second = (await checkIn(1002));
    (await checkIn(1003));
    (await repository.finalizeGame(first.game.id, '0-1'));
    expect((await repository.listJoinedGames())).toHaveLength(1);
    (await repository.updateGameResource(second.game.id, { result: '0-1' }));
    const games = (await repository.listJoinedGames());
    expect(games).toHaveLength(2);
    expect(games.map((game) => [game.blackPlayerId, game.whitePlayerId].sort()).sort())
      .toEqual([[1000, 1002], [1001, 1003]]);
    for (const attendance of (await repository.listCheckIns(session.id))) {
      expect(attendance.checkedOutAt).toBeNull();
      expect(attendance.placement).toBe('paired');
      expect(games.some((game) => game.id === attendance.gameId)).toBe(true);
    }
  });

  it('fills an eligible waiting table and leaves unmatched players available to check out', async () => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await checkIn(1001));
    const waiting = (await checkIn(1002));
    (await repository.finalizeGame(first.game.id, '1/2-1/2'));
    const games = (await repository.listJoinedGames());
    expect(games).toHaveLength(1);
    expect(games[0].id).toBe(waiting.game.id);
    expect([games[0].blackPlayerId, games[0].whitePlayerId]).toContain(1002);
    const available = (await repository.listLeaderboard(100, session.id))
      .find(({ checkInStatus }) => checkInStatus === 'available')!;
    expect((await repository.checkOutPlayer(session.id, available.id))).toMatchObject({
      playerId: available.id, checkedOutAt: expect.any(String),
    });
  });

  it('releases a waiting seat and hides a checked-out player without completed results', async () => {
    const { repository, session, checkIn } = (await fixture());
    (await checkIn(1000));
    const attendance = (await repository.checkOutPlayer(session.id, 1000));
    expect(attendance).toMatchObject({ checkedOutAt: expect.any(String), gameId: null });
    expect((await repository.listJoinedGames())).toEqual([]);
    expect((await repository.listLeaderboard(100, session.id))).toEqual([]);
    expect((await repository.checkOutPlayer(session.id, 1000))).toEqual(attendance);
    expect((await checkIn(1000)).checkIn.id).toBe(attendance.id);
    expect((await repository.listJoinedGames())).toEqual([
      expect.objectContaining({ blackPlayerId: 1000, whitePlayerId: null }),
    ]);
  });

  it.each([1000, 1001])('releases either paired seat on checkout and keeps the opponent waiting (%i)', async (playerId) => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await checkIn(1001));
    expect((await repository.listLeaderboard(100, session.id)).map(({ checkInStatus }) => checkInStatus))
      .toEqual(['paired', 'paired']);
    (await repository.checkOutPlayer(session.id, playerId));
    const opponentId = playerId === 1000 ? 1001 : 1000;
    expect((await repository.listLeaderboard(100, session.id))).toEqual([
      expect.objectContaining({ id: opponentId, checkInStatus: 'waiting' }),
    ]);
    expect((await repository.listCheckIns(session.id, opponentId))[0]).toMatchObject({
      gameId: first.game.id, placement: 'waiting', checkedOutAt: null,
    });
    const again = (await checkIn(playerId));
    expect(again.game.id).toBe(first.game.id);
    expect((await repository.listJoinedGames())).toHaveLength(1);
    expect((await repository.listCheckIns(session.id, playerId))).toHaveLength(1);
  });

  it('blocks checkout only after the game starts, then allows it after cancellation', async () => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await checkIn(1001));
    (await repository.updateGameResource(first.game.id, { start: true }));
    expect((await repository.listLeaderboard(100, session.id)).map(({ checkInStatus }) => checkInStatus))
      .toEqual(['playing', 'playing']);
    await expect((async () => (await repository.checkOutPlayer(session.id, 1000)))()).rejects.toThrow(/Finish or cancel Table/);
    expect((await repository.getGame(first.game.id)).blackPlayerId).toBe(1000);
    expect((await repository.listCheckIns(session.id, 1000))[0].checkedOutAt).toBeNull();
    (await repository.cancelGame(first.game.id, undefined, undefined, true));
    expect((await repository.listJoinedGames())).toEqual([]);
    const checkedOut = (await repository.checkOutPlayer(session.id, 1000));
    expect(checkedOut.checkedOutAt).toEqual(expect.any(String));
    expect((await repository.checkOutPlayer(session.id, 1000))).toEqual(checkedOut);
    expect((await repository.listLeaderboard(100, session.id)).some(({ id }) => id === 1000)).toBe(false);
  });

  it('excludes checked-out players from automatic pairing and every manual assignment path', async () => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await checkIn(1001));
    (await repository.finalizeGame(first.game.id, '0-1'));
    (await repository.checkOutPlayer(session.id, 1000));
    expect((await repository.listLeaderboard(100, session.id))).toContainEqual(
      expect.objectContaining({ id: 1000, checkInStatus: 'checked-out', sessionGamesPlayed: 1 }),
    );
    const next = (await checkIn(1002));
    (await checkIn(1003));
    expect((await repository.listSeatOptions(next.game.id)).some(({ id }) => id === 1000)).toBe(false);
    await expect((async () => (await repository.createGame(1000, 1004, session.id)))()).rejects.toThrow(/checked out/);
    await expect((async () => (await repository.updateGameSeat(next.game.id, 'white', 1000)))()).rejects.toThrow(/checked out/);
    await expect((async () => (await repository.updateGameResource(next.game.id, { blackPlayerId: 1000 })))()).rejects.toThrow(/checked out/);
    (await repository.finalizeGame(next.game.id, '0-1'));
    expect((await repository.listJoinedGames()).some((game) =>
      game.blackPlayerId === 1000 || game.whitePlayerId === 1000)).toBe(false);
    expect((await repository.listCheckIns(session.id, 1000))[0].checkedOutAt).not.toBeNull();
  });

  it('retains completed standings when checking out of an automatically paired next game', async () => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await checkIn(1001));
    const second = (await checkIn(1002));
    (await checkIn(1003));
    (await repository.finalizeGame(first.game.id, '0-1'));
    (await repository.finalizeGame(second.game.id, '0-1'));
    (await repository.checkOutPlayer(session.id, 1000));
    expect((await repository.listLeaderboard(100, session.id))).toContainEqual(
      expect.objectContaining({ id: 1000, checkInStatus: 'checked-out', sessionGamesPlayed: 1 }),
    );
    expect((await repository.listJoinedGames()).some((game) =>
      game.blackPlayerId === 1000 || game.whitePlayerId === 1000)).toBe(false);
    const paired = (await repository.listJoinedGames()).find((game) =>
      game.blackPlayerId !== null && game.whitePlayerId !== null)!;
    (await repository.finalizeGame(paired.id, '1/2-1/2'));
    expect((await repository.listJoinedGames()).some((game) =>
      game.blackPlayerId === 1000 || game.whitePlayerId === 1000)).toBe(false);
    expect((await repository.listCheckIns(session.id, 1000))[0].checkedOutAt).not.toBeNull();
  });

  it('reactivates a checked-out player only through explicit check-in without duplicating attendance', async () => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await repository.cancelGame(first.game.id));
    const checkedOut = (await repository.checkOutPlayer(session.id, 1000));
    const again = (await checkIn(1000));
    expect(again.checkIn).toMatchObject({ id: checkedOut.id, checkedOutAt: null });
    expect((await repository.listCheckIns(session.id, 1000))).toHaveLength(1);
    expect(again.game.blackPlayerId).toBe(1000);
  });

  it('does not carry attendance into another session or allow a stale session check-in', async () => {
    const { repository, session, checkIn } = (await fixture());
    const first = (await checkIn(1000));
    (await repository.cancelGame(first.game.id));
    (await repository.closeClubSession(session.id, 'cancel'));
    const next = (await repository.createClubSession('Next session'));
    expect((await repository.listLeaderboard(100, next.id))).toEqual([]);
    await expect((async () => (await checkIn(1001)))()).rejects.toThrow(/closed/);
    expect((await repository.listCheckIns(next.id))).toEqual([]);
    await expect((async () => (await repository.checkOutPlayer(session.id, 1000)))()).rejects.toThrow(/closed/);
    await expect((async () => (await repository.createEmptyGame(undefined, session.id)))()).rejects.toThrow(/closed/);
    expect((await repository.checkInPlayer({ id: 1000, name: 'Player 1000' }, () => 0, undefined, next.id))
      .checkIn.eventId).toBe(next.id);
    expect((await repository.listCheckIns(session.id, 1000))[0].checkedOutAt).not.toBeNull();
  });

  it('rejects cross-session game adoption and rolls back player/attendance changes', async () => {
    const { repository, session } = (await fixture());
    (await repository.createGame(1000, 1001, null));
    await expect((async () => (await repository.checkInPlayer(
      { id: 1000, name: 'Unexpected rename' }, () => 0, undefined, session.id,
    )))()).rejects.toThrow(/another session/);
    expect((await repository.getPlayer(1000)).name).toBe('Player 1000');
    expect((await repository.listCheckIns(session.id))).toEqual([]);
  });

  it('records attendance for manual seating and never auto-pairs while closing the session', async () => {
    const { repository, session } = (await fixture());
    (await repository.createGame(1000, 1001, session.id));
    const other = (await repository.createEmptyGame(undefined, session.id));
    (await repository.updateGameSeat(other.id, 'black', 1002));
    (await repository.updateGameSeat(other.id, 'white', 1003));
    expect((await repository.listCheckIns(session.id))).toHaveLength(4);
    (await repository.closeClubSession(session.id, 'draw'));
    expect((await repository.listJoinedGames())).toEqual([]);
    expect((await repository.listGames())).toHaveLength(2);
    expect((await repository.listCheckIns(session.id)).every(({ checkedOutAt }) => checkedOutAt !== null)).toBe(true);
  });
});
