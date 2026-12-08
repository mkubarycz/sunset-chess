// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { openDatabase } from './database.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { ChessRepository } from './repository.js';

import { testDatabase } from './testDatabase.js';

async function fixture() {
  const { db, path } = await testDatabase();
  return { db, repository: new ChessRepository(db), path };
}

describe('ChessRepository', () => {
  it.each([true, false])('soft-deletes an empty session, retaining its row and cohorts (active=%s)', async (active) => {
    const { db, repository, path } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    const session = (await repository.createClubSession('Empty session'));
    if (!active) (await repository.closeClubSession(session.id, 'cancel'));
    const deletedAt = '2026-10-22T22:00:00.000Z';
    expect((await repository.softDeleteClubSession(session.id, () => deletedAt))).toMatchObject({
      id: session.id, deletedAt, active: false,
    });
    expect((await db.query('SELECT "deletedAt", active FROM "ClubSessionResource" WHERE id = $1', [session.id])).rows[0])
      .toEqual({ deletedAt, active: 0 });
    expect((await db.query('SELECT COUNT(*) AS count FROM "PairingCohortResource" WHERE "eventId" = $1', [session.id])).rows[0])
      .toEqual({ count: 1 });
    expect((await repository.listClubSessions())).toEqual([]);
    expect((await repository.listPairingCohorts())).toEqual([]);
    await expect((async () => (await repository.getClubSession(session.id)))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.softDeleteClubSession(session.id)))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.updateClubSessionName(session.id, 'Restored')))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.updateClubSessionPairingMode(session.id, 'club-session-pairing-1')))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.closeClubSession(session.id, 'cancel')))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.createEmptyGame(undefined, session.id)))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.listLeaderboard(100, session.id)))()).rejects.toThrow(NotFoundError);
    (await db.close());
    const reopened = (await openDatabase(path));
    const restored = new ChessRepository(reopened);
    expect((await restored.listClubSessions())).toEqual([]);
    expect((await restored.createClubSession('Next session')).id).toBeGreaterThan(session.id);
    (await reopened.close());
  });

  it.each(['check-in', 'empty game', 'completed game', 'cancelled game'])(
    'rejects deletion when a session has a %s, even with stale empty counts', async (kind) => {
      const { db, repository } = (await fixture());
      (await repository.upsertPlayer(1000, 'Alice'));
      (await repository.upsertPlayer(1001, 'Bob'));
      const session = (await repository.createClubSession('No data yet'));
      expect(session).toMatchObject({ playerCount: 0, gameCount: 0 });
      if (kind === 'check-in') {
        (await db.query('INSERT INTO "CheckInResource"("eventId", "playerId", "checkedInAt") VALUES ($1, $2, $3) RETURNING id', [session.id, 1000, session.createdAt]));
      } else if (kind === 'empty game') {
        (await repository.createEmptyGame(undefined, session.id));
      } else {
        const game = (await repository.createGame(1000, 1001, session.id));
        (await repository.finalizeGame(game.id, '1/2-1/2'));
        if (kind === 'cancelled game') (await repository.cancelGame(game.id));
      }
      await expect((async () => (await repository.softDeleteClubSession(session.id)))()).rejects.toThrow('Only a session with zero check-ins and zero games can be deleted.');
      expect((await repository.getClubSession(session.id)).deletedAt).toBeNull();
      expect((await db.query('SELECT 1 AS usable')).rows[0]).toEqual({ usable: 1 });
      (await db.close());
    },
  );

  it('offers every player beyond the leaderboard limit with source table and check-in context', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id <= 1220; id += 1) (await repository.upsertPlayer(id, `Player ${id}`));
    const session = (await repository.createClubSession('Full roster'));
    const table = (await repository.createEmptyGame(undefined, session.id));
    const options = (await repository.listSeatOptions(table.id));
    expect(options).toHaveLength(221);
    expect(options.at(-1)).toMatchObject({ id: 1220, checkedIn: false, assignedGame: null });
    (await repository.updateGameSeat(table.id, 'black', 1220));
    expect((await repository.listSeatOptions(table.id)).at(-1)).toMatchObject({
      id: 1220, checkedIn: true,
      assignedGame: { id: table.id, eventId: session.id, startedAt: null },
    });
    (await db.close());
  });

  it('provides saved cohorts and all-time head-to-head records for both current opponents', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1008; id += 1) (await repository.upsertPlayer(id, `Player ${id}`));
    const previous = (await repository.createClubSession('Historical session'));
    const first = (await repository.createGame(1001, 1000, previous.id));
    (await repository.finalizeGame(first.id, '0-1', () => '2027-01-01T12:00:00.000Z'));
    (await repository.closeClubSession(previous.id, 'draw'));
    const second = (await repository.createGame(1000, 1001, null));
    (await repository.finalizeGame(second.id, '1-0', () => '2027-01-02T12:00:00.000Z'));
    const third = (await repository.createGame(1000, 1001, null));
    (await repository.finalizeGame(third.id, '0-1', () => '2027-01-03T12:00:00.000Z'));
    const fourth = (await repository.createGame(1001, 1000, null));
    (await repository.finalizeGame(fourth.id, '1/2-1/2', () => '2027-01-04T12:00:00.000Z'));
    const cancelled = (await repository.createGame(1001, 1000, null));
    (await repository.finalizeGame(cancelled.id, '0-1', () => '2027-01-05T12:00:00.000Z'));
    (await repository.cancelGame(cancelled.id));

    const session = (await repository.createClubSession('Suggested pairings'));
    const table = (await repository.createGame(1000, 1004, session.id));
    const options = (await repository.listSeatOptions(table.id));
    expect(options.find(({ id }) => id === 1001)).toMatchObject({
      cohort: (await repository.listPairingCohorts(session.id, 1001))[0].cohort,
      headToHead: [
        { opponentId: 1000, wins: 2, losses: 1, draws: 1, lastPlayedAt: '2027-01-04T12:00:00.000Z' },
        { opponentId: 1004, wins: 0, losses: 0, draws: 0, lastPlayedAt: null },
      ],
    });
    expect(options.find(({ id }) => id === 1004)?.headToHead)
      .toContainEqual({ opponentId: 1000, wins: 0, losses: 0, draws: 0, lastPlayedAt: null });
    (await repository.updateGameSeat(table.id, 'white', 1001));
    expect((await repository.listSeatOptions(table.id)).find(({ id }) => id === 1000)?.headToHead)
      .toContainEqual({ opponentId: 1001, wins: 1, losses: 2, draws: 1, lastPlayedAt: '2027-01-04T12:00:00.000Z' });

    const standalone = (await repository.createEmptyGame(undefined, null));
    expect((await repository.listSeatOptions(standalone.id)).every(({ cohort, headToHead }) =>
      cohort === null && headToHead.length === 0)).toBe(true);
    (await db.close());
  });

  it('includes current opponents and the latest noncancelled result across all opponents', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1006; id += 1) (await repository.upsertPlayer(id, `Player ${id}`));
    const first = (await repository.createGame(1000, 1001, null));
    (await repository.finalizeGame(first.id, '1-0', () => '2026-10-01T12:00:00.000Z'));
    const second = (await repository.createGame(1000, 1002, null));
    (await repository.finalizeGame(second.id, '0-1', () => '2026-10-02T12:00:00.000Z'));
    const third = (await repository.createGame(1003, 1000, null));
    (await repository.finalizeGame(third.id, '1/2-1/2', () => '2026-10-02T12:00:00.000Z'));
    const cancelled = (await repository.createGame(1000, 1004, null));
    (await repository.finalizeGame(cancelled.id, '1-0', () => '2026-10-03T12:00:00.000Z'));
    (await repository.cancelGame(cancelled.id));
    const current = (await repository.createGame(1000, 1004, null));
    const target = (await repository.createEmptyGame(undefined, null));
    let options = (await repository.listSeatOptions(target.id));
    expect(options.find(({ id }) => id === 1000)).toMatchObject({
      lastResult: { opponentId: 1003, opponentName: 'Player 1003', outcome: 'draw',
        finishedAt: '2026-10-02T12:00:00.000Z' },
      assignedGame: { id: current.id, startedAt: null, opponent: { id: 1004, name: 'Player 1004' } },
    });
    expect(options.find(({ id }) => id === 1001)?.lastResult)
      .toMatchObject({ outcome: 'win', opponentId: 1000 });
    expect(options.find(({ id }) => id === 1002)?.lastResult)
      .toMatchObject({ outcome: 'loss', opponentId: 1000 });
    expect(options.find(({ id }) => id === 1004)).toMatchObject({
      lastResult: null, assignedGame: { opponent: { id: 1000, name: 'Player 1000' } },
    });
    expect(options.find(({ id }) => id === 1005)).toMatchObject({ lastResult: null, assignedGame: null });
    (await repository.updateGameResource(current.id, { start: true }, () => '2026-10-18T16:00:00.000Z'));
    options = (await repository.listSeatOptions(target.id));
    expect(options.find(({ id }) => id === 1000)?.assignedGame?.startedAt).toBe('2026-10-18T16:00:00.000Z');
    (await repository.updateGameSeat(current.id, 'white', null, true));
    expect((await repository.listSeatOptions(target.id)).find(({ id }) => id === 1000)?.assignedGame?.opponent).toBeNull();
    (await db.close());
  });

  it.each([false, true])('switches colors atomically without changing the matchup or ratings (session: %s)', async (inSession) => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1004; id += 1) (await repository.upsertPlayer(id, `Player ${id}`));
    const eventId = inSession ? (await repository.createClubSession('Switch colors')).id : null;
    const table = (await repository.createEmptyGame(undefined, eventId));
    (await repository.updateGameSeat(table.id, 'black', 1000));
    (await repository.updateGameSeat(table.id, 'white', 1001));
    const other = (await repository.createGame(1002, 1003, eventId));
    const cohorts = eventId === null ? [] : (await repository.listPairingCohorts(eventId));
    const ratings = (await repository.listPlayers());
    const original = (await repository.getGame(table.id));
    const switched = (await repository.updateGameResource(table.id, { swapSides: true }));
    expect(switched).toEqual({ ...original, blackPlayerId: 1001, whitePlayerId: 1000 });
    expect((await repository.getGame(other.id))).toEqual(other);
    expect((await repository.listPlayers())).toEqual(ratings);
    expect(eventId === null ? [] : (await repository.listPairingCohorts(eventId))).toEqual(cohorts);
    expect((await repository.listCheckIns(eventId ?? undefined, 1000))).toEqual([
      expect.objectContaining({ gameId: table.id, side: 'white', placement: 'paired' }),
    ]);
    expect((await repository.listCheckIns(eventId ?? undefined, 1001))).toEqual([
      expect.objectContaining({ gameId: table.id, side: 'black', placement: 'paired' }),
    ]);
    const started = (await repository.updateGameResource(table.id, { start: true }, () => '2026-10-18T16:00:00.000Z'));
    const before = (await repository.listCheckIns(eventId ?? undefined));
    await expect((async () => (await repository.updateGameResource(table.id, { swapSides: true })))()).rejects.toThrow(/already started/);
    expect((await repository.getGame(table.id))).toEqual(started);
    expect((await repository.listCheckIns(eventId ?? undefined))).toEqual(before);
    expect((await repository.updateGameResource(table.id, { swapSides: true, overrideStarted: true })))
      .toEqual({ ...original, startedAt: started.startedAt });
    await expect((async () => (await repository.updateGameResource(table.id, { swapSides: true, blackPlayerId: 1002 })))()).rejects.toThrow(/cannot be combined/);
    (await repository.finalizeGame(table.id, '1-0'));
    await expect((async () => (await repository.updateGameResource(table.id, { swapSides: true, overrideStarted: true })))()).rejects.toThrow(/unfinished/);
    (await repository.cancelGame(table.id));
    await expect((async () => (await repository.updateGameResource(table.id, { swapSides: true, overrideStarted: true })))()).rejects.toThrow(/unfinished/);
    (await db.close());
  });

  it('returns Playing games to Paired without changing seats, check-ins, cohorts or ratings', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    const session = (await repository.createClubSession('Lifecycle'));
    const table = (await repository.createEmptyGame(undefined, session.id));
    (await repository.updateGameSeat(table.id, 'black', 1000));
    (await repository.updateGameSeat(table.id, 'white', 1001));
    const original = (await repository.getGame(table.id));
    const checkIns = (await repository.listCheckIns(session.id));
    const cohorts = (await repository.listPairingCohorts(session.id));
    const players = (await repository.listPlayers());
    (await repository.updateGameResource(table.id, { start: true }, () => '2026-10-18T16:00:00.000Z'));
    expect((await repository.updateGameResource(table.id, { start: false }))).toEqual(original);
    expect((await repository.updateGameResource(table.id, { start: false }))).toEqual(original);
    expect((await repository.listCheckIns(session.id))).toEqual(checkIns);
    expect((await repository.listPairingCohorts(session.id))).toEqual(cohorts);
    expect((await repository.listPlayers())).toEqual(players);
    expect((await repository.updateGameResource(table.id, { start: true }, () => '2026-10-18T17:00:00.000Z')).startedAt)
      .toBe('2026-10-18T17:00:00.000Z');
    (await repository.updateGameSeat(table.id, 'white', null, true));
    expect((await repository.updateGameResource(table.id, { start: false })).startedAt).toBeNull();
    (await repository.updateGameSeat(table.id, 'white', 1001));
    (await repository.finalizeGame(table.id, '1-0'));
    const finished = (await repository.getGame(table.id));
    for (const start of [false, true]) {
      await expect((async () => (await repository.updateGameResource(table.id, { start })))()).rejects.toThrow(/unfinished game/);
      expect((await repository.getGame(table.id))).toEqual(finished);
    }
    (await repository.cancelGame(table.id));
    await expect((async () => (await repository.updateGameResource(table.id, { start: false })))()).rejects.toThrow(/unfinished game/);
    (await db.close());
  });

  it('switches a waiting player to the empty color and refuses a completely empty table', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Waiting player'));
    const table = (await repository.createEmptyGame(undefined, null));
    await expect((async () => (await repository.updateGameResource(table.id, { swapSides: true })))()).rejects.toThrow(/At least one player/);
    (await repository.updateGameSeat(table.id, 'white', 1000));
    await expect((async () => (await repository.updateGameResource(table.id, { swapSides: true, start: true })))()).rejects.toThrow(/Both seats/);
    expect((await repository.getGame(table.id))).toMatchObject({ blackPlayerId: null, whitePlayerId: 1000 });
    expect((await repository.listCheckIns(undefined, 1000))).toEqual([
      expect.objectContaining({ side: 'white', placement: 'waiting', gameId: table.id }),
    ]);
    expect((await repository.updateGameResource(table.id, { swapSides: true })))
      .toMatchObject({ blackPlayerId: 1000, whitePlayerId: null });
    expect((await repository.listCheckIns(undefined, 1000))).toEqual([
      expect.objectContaining({ side: 'black', placement: 'waiting', gameId: table.id }),
    ]);
    (await repository.updateGameResource(table.id, { swapSides: true }));
    expect((await repository.listCheckIns(undefined, 1000))).toEqual([
      expect.objectContaining({ side: 'white', placement: 'waiting', gameId: table.id }),
    ]);
    (await db.close());
  });

  it('starts explicitly, preserves the timestamp, and requires consent for either affected table', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1006; id += 1) (await repository.upsertPlayer(id, `Player ${id}`));
    const session = (await repository.createClubSession('Manual pairings'));
    const source = (await repository.createGame(1000, 1001, session.id));
    const destination = (await repository.createGame(1002, 1003, session.id));
    expect(source.startedAt).toBeNull();
    const startedAt = '2026-10-18T16:00:00.000Z';
    (await repository.updateGameResource(source.id, { start: true }, () => startedAt));
    expect((await repository.updateGameResource(source.id, { start: true })).startedAt).toBe(startedAt);
    const before = (await repository.listGames());
    await expect((async () => (await repository.updateGameSeat(destination.id, 'white', 1000)))()).rejects.toThrow(/already started.*Table 1/);
    expect((await repository.listGames())).toEqual(before);
    expect((await repository.listCheckIns(session.id, 1000))).toEqual([
      expect.objectContaining({ playerId: 1000, gameId: source.id, checkedOutAt: null }),
    ]);
    (await repository.updateGameResource(destination.id, { start: true }));
    await expect((async () => (await repository.updateGameSeat(destination.id, 'white', 1004)))()).rejects.toThrow(/already started.*Table 2/);
    expect((await repository.listCheckIns(session.id, 1004))).toHaveLength(0);
    (await repository.updateGameSeat(destination.id, 'white', 1000, true));
    expect((await repository.getGame(source.id))).toMatchObject({
      blackPlayerId: null, whitePlayerId: 1001, startedAt,
    });
    expect((await repository.listCheckIns(session.id, 1000))).toEqual([
      expect.objectContaining({ gameId: destination.id, side: 'white', placement: 'paired' }),
    ]);
    expect((await repository.listPairingCohorts(session.id, 1000))).toHaveLength(1);
    await expect((async () => (await repository.updateGameSeat(destination.id, 'black', null)))()).rejects.toThrow(/already started/);
    await expect((async () => (await repository.cancelGame(destination.id)))()).rejects.toThrow(/already started/);
    await expect((async () => (await repository.deleteGame(source.id)))()).rejects.toThrow(/already started/);
    await expect((async () => (await repository.updateGameResource(destination.id, { cancel: true })))()).rejects.toThrow(/already started/);
    await expect((async () => (await repository.moveWaitingPlayer(1001, destination.id)))()).rejects.toThrow(/already started/);
    expect((await repository.getPlayer(1000)).rating).toBe(700);
    expect((await db.query(`SELECT COUNT(*) AS count FROM "RatingEventResource" WHERE reason = 'game'`, [])).rows[0])
      .toEqual({ count: 0 });
    const checkedIn = (await repository.checkInPlayer({ id: 1005, name: 'Player 1005' }, () => 0));
    expect(checkedIn.game.id).not.toBe(source.id);
    (await repository.cancelGame(destination.id, undefined, undefined, true));
    await expect((async () => (await repository.getGame(destination.id)))()).rejects.toThrow(NotFoundError);
    (await db.close());
  });

  it('rolls back cross-event moves, invalid players, and later failures after seating', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1005; id += 1) (await repository.upsertPlayer(id, `Player ${id}`));
    const standalone = (await repository.createGame(1000, 1001, null));
    const session = (await repository.createClubSession('Transactional pairing'));
    const target = (await repository.createEmptyGame(undefined, session.id));
    const before = (await repository.listGames());
    await expect((async () => (await repository.updateGameSeat(target.id, 'black', 1000, true)))()).rejects.toThrow(/same event/);
    expect((await repository.listGames())).toEqual(before);
    expect((await repository.listCheckIns(session.id, 1000))).toHaveLength(0);
    await expect((async () => (await repository.updateGameSeat(target.id, 'black', 1999)))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.updateGameResource(target.id, { blackPlayerId: 1002, start: true })))()).rejects.toThrow(/Both seats/);
    expect((await repository.getGame(target.id)).blackPlayerId).toBeNull();
    expect((await repository.listCheckIns(session.id, 1002))).toHaveLength(0);
    await expect((async () => (await repository.updateGameResource(standalone.id, { start: true }, () => 'invalid')))()).rejects.toThrow();
    expect((await repository.getGame(standalone.id)).startedAt).toBeNull();
    (await repository.closeClubSession(session.id, 'cancel'));
    expect((await repository.getGame(standalone.id)).startedAt).toBeNull();
    (await db.close());
  });

  it('moves a previously paired player within the session without deleting the old table or duplicating check-ins', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1004; id += 1) (await repository.upsertPlayer(id, `Player ${id}`));
    const session = (await repository.createClubSession('Organizer pairing'));
    const first = (await repository.checkInPlayer({ id: 1000, name: 'Player 1000' }, () => 0));
    const source = (await repository.createEmptyGame(undefined, session.id));
    (await repository.updateGameSeat(source.id, 'black', 1002));
    (await repository.updateGameSeat(source.id, 'white', 1003));
    (await repository.updateGameSeat(first.game.id, 'white', 1002));
    (await repository.updateGameSeat(first.game.id, 'white', 1002));
    expect((await repository.getGame(source.id))).toMatchObject({ blackPlayerId: null, whitePlayerId: 1003 });
    expect((await repository.listCheckIns(session.id, 1002))).toEqual([
      expect.objectContaining({ gameId: first.game.id, side: 'white', placement: 'paired' }),
    ]);
    (await repository.updateGameSeat(first.game.id, 'white', 1001));
    expect((await repository.listCheckIns(session.id, 1002))).toEqual([
      expect.objectContaining({ gameId: null, placement: null, side: null }),
    ]);
    expect((await repository.listCheckIns(session.id, 1001))).toEqual([
      expect.objectContaining({ gameId: first.game.id, side: 'white' }),
    ]);
    expect((await repository.listClubSessions())[0].playerCount).toBe(4);
    (await db.close());
  });

  it('resolves effective scanning identifiers and atomically transfers collisions', async () => {
    const { repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));

    expect((await repository.getPlayerByScanningIdentifier('1000'))).toMatchObject({
      id: 1000,
      scanningIdentifier: null,
    });
    expect((await repository.assignPlayerScanningIdentifier(1000, 'club-card-a')).player)
      .toMatchObject({ id: 1000, scanningIdentifier: 'club-card-a' });
    await expect((async () => (await repository.getPlayerByScanningIdentifier('1000')))()).rejects.toThrow('No player');
    expect((await repository.getPlayerByScanningIdentifier('club-card-a')).id).toBe(1000);

    await expect((async () => (await repository.assignPlayerScanningIdentifier(1001, 'club-card-a')))()).rejects.toThrow('already assigned to Alice');
    const transferred = (await repository.assignPlayerScanningIdentifier(1001, 'club-card-a', true));
    expect(transferred.player).toMatchObject({ id: 1001, scanningIdentifier: 'club-card-a' });
    expect(transferred.previousOwner).toMatchObject({ id: 1000, scanningIdentifier: '1001' });
    expect((await repository.getPlayerByScanningIdentifier('club-card-a')).id).toBe(1001);
    expect((await repository.getPlayerByScanningIdentifier('1001')).id).toBe(1000);
  });

  it('prevents a new player ID from colliding with an explicit scanning identifier', async () => {
    const { repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.assignPlayerScanningIdentifier(1000, '1001'));
    await expect((async () => (await repository.upsertPlayer(1001, 'Bob')))()).rejects.toThrow('already used as a scanning identifier');
  });

  it('renames a player without changing ID, Elo, or baseline deletion eligibility', async () => {
    const { repository } = (await fixture());
    const created = (await repository.upsertPlayer(1000, 'Alice'));
    expect((await repository.updatePlayerName(1000, '  Alicia  '))).toEqual({
      ...created,
      name: 'Alicia',
    });
    expect((await repository.listPlayers())).toEqual([{
      id: 1000, name: 'Alicia', rating: 700, scanningIdentifier: null,
    }]);
    expect((await repository.deletePlayer(1000)).name).toBe('Alicia');
    await expect((async () => (await repository.updatePlayerName(1000, 'Nobody')))()).rejects.toThrow('was not found');
  });


  it('lists stable Elo rankings and detailed profiles from ledger events', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    (await repository.upsertPlayer(1002, 'Carol'));
    const game = (await repository.createGame(1000, 1001));
    (await repository.finalizeGame(game.id, '1-0', () => '2027-01-02T12:00:00.000Z'));
    const ongoingGame = (await repository.createGame(1001, 1002));
    expect((await repository.listLeaderboard())).toEqual([
      expect.objectContaining({ rank: 1, id: 1001, currentRating: 716, wins: 1, gamesPlayed: 1 }),
      expect.objectContaining({ rank: 2, id: 1002, currentRating: 700, gamesPlayed: 0 }),
      expect.objectContaining({ rank: 3, id: 1000, currentRating: 684, losses: 1 }),
    ]);
    expect((await repository.getPlayerProfile(1001))).toMatchObject({
      rank: 1,
      currentRating: 716,
      ongoingGames: [{
        id: ongoingGame.id,
        blackPlayerId: 1001,
        whitePlayerId: 1002,
      }],
      recentGames: [{
        id: game.id,
        opponent: { id: 1000, name: 'Alice', rating: 684, delta: -16 },
        color: 'white',
        outcome: 'W',
        ratingBefore: 700,
        ratingAfter: 716,
        delta: 16,
      }],
      ratingHistory: [
        { reason: 'baseline', rating: 700 },
        { reason: 'game', gameId: game.id, rating: 716 },
      ],
    });
    (await db.query('UPDATE "PlayerResource" SET rating = 999 WHERE id = 1000', []));
    await expect((async () => (await repository.assertRatingProjectionIntegrity()))()).rejects.toThrow('Rating projection divergence for player 1000');
    (await db.close());
  });

  it('resolves opponents and actual outcomes for the full history beyond the recent-game limit', async () => {
    const { db, repository } = (await fixture());
    try {
      (await repository.upsertPlayer(1000, 'Alice'));
      (await repository.upsertPlayer(1001, 'Bob'));
      (await repository.upsertPlayer(1002, 'Carol'));
      const loss = (await repository.createGame(1000, 1001));
      (await repository.finalizeGame(loss.id, '1-0', () => '2027-01-01T12:00:00.000Z'));
      const win = (await repository.createGame(1000, 1002));
      (await repository.finalizeGame(win.id, '0-1', () => '2027-01-02T12:00:00.000Z'));
      const draw = (await repository.createGame(1001, 1000));
      (await repository.finalizeGame(draw.id, '1/2-1/2', () => '2027-01-03T12:00:00.000Z'));
      expect((await repository.getPlayerProfile(1000)).ratingHistory.at(-1)).toMatchObject({
        outcome: 'draw', delta: 1, opponentName: 'Bob', opponentRatingBefore: 716, opponentDelta: -1,
      });
      expect((await repository.getPlayerProfile(1001)).ratingHistory.at(-1)).toMatchObject({
        outcome: 'draw', delta: -1, opponentName: 'Alice', opponentRatingBefore: 701, opponentDelta: 1,
      });
      (await repository.cancelGame(draw.id, 'Incorrect result', () => '2027-01-04T12:00:00.000Z'));
      const profile = (await repository.getPlayerProfile(1000, 1));
      expect(profile.recentGames.map(({ id }) => id)).toEqual([win.id]);
      expect(profile.ratingHistory).toMatchObject([
        { reason: 'baseline', opponentName: null, outcome: null, opponentRatingBefore: null, opponentDelta: null },
        { reason: 'game', gameId: loss.id, opponentName: 'Bob', outcome: 'loss', opponentRatingBefore: 700, opponentDelta: 16 },
        { reason: 'game', gameId: win.id, opponentName: 'Carol', outcome: 'win' },
        { reason: 'game', gameId: draw.id, opponentName: 'Bob', outcome: 'draw', opponentRatingBefore: 716, opponentDelta: -1 },
        { reason: 'compensation', gameId: draw.id, opponentName: 'Bob', outcome: 'draw', opponentRatingBefore: 715, opponentDelta: 1 },
      ]);
      expect((await repository.getPlayerProfile(1001)).ratingHistory[1]).toMatchObject({
        outcome: 'win', opponentName: 'Alice',
      });
      expect((await repository.getPlayerProfile(1002)).ratingHistory[1]).toMatchObject({
        outcome: 'loss', opponentName: 'Alice',
      });
    } finally {
      (await db.close());
    }
  });

  it('loads authoritative details for an individual ongoing, old finished, or cancelled game', async () => {
    const { db, repository } = (await fixture());
    try {
      (await repository.upsertPlayer(1000, 'Alice'));
      (await repository.upsertPlayer(1001, 'Bob'));
      const game = (await repository.createGame(1000, 1001));
      expect((await repository.getGameDetails(game.id))).toMatchObject({
        id: game.id, createdAt: game.createdAt, result: null, canCancel: true,
        blackPlayer: { id: 1000, name: 'Alice' }, whitePlayer: { id: 1001, name: 'Bob' },
      });
      (await repository.finalizeGame(game.id, '1-0', () => '2027-01-02T12:00:00.000Z'));
      expect((await repository.getGameDetails(game.id))).toMatchObject({
        createdAt: game.createdAt, finishedAt: '2027-01-02T12:00:00.000Z',
        result: '1-0', canCancel: true, blackStartingRating: 700, blackRatingDelta: -16,
        whiteStartingRating: 700, whiteRatingDelta: 16,
      });
      const later = (await repository.createGame(1000, 1001));
      (await repository.finalizeGame(later.id, '1/2-1/2', () => '2027-01-03T12:00:00.000Z'));
      expect((await repository.getGameDetails(game.id))).toMatchObject({ id: game.id, canCancel: false });
      (await repository.cancelGame(later.id, 'Incorrect result', () => '2027-01-04T12:00:00.000Z'));
      expect((await repository.getGameDetails(later.id))).toMatchObject({
        cancelledAt: '2027-01-04T12:00:00.000Z', cancellationReason: 'Incorrect result', canCancel: false,
      });
      await expect((async () => (await repository.getGameDetails(999999)))()).rejects.toThrow(NotFoundError);
    } finally {
      (await db.close());
    }
  });

  it('migrates idempotently and persists players and games', async () => {
    const { db, repository, path } = (await fixture());
    (await repository.upsertPlayer(1000, '  Alice  '));
    (await repository.upsertPlayer(1001, 'Bob'));
    const game = (await repository.createGame(1000, 1001));
    const reopened = (await openDatabase(path));
    const persisted = new ChessRepository(reopened);
    expect((await persisted.listPlayers())).toEqual([
      { id: 1000, name: 'Alice', rating: 700, scanningIdentifier: null },
      { id: 1001, name: 'Bob', rating: 700, scanningIdentifier: null },
    ]);
    expect((await persisted.getGame(game.id))).toEqual(game);
    expect((await reopened.query('SELECT count(*) AS count FROM postgres_migrations', [])).rows[0])
      .toEqual({ count: 1 });
    expect((await db.query('SELECT count(*) AS count FROM postgres_migrations', [])).rows[0])
      .toEqual({ count: 1 });
    (await reopened.close());
    (await db.close());
  });









  it('allocates the lowest free table and rolls back failed game creation', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    (await repository.upsertPlayer(1002, 'Carol'));
    (await repository.upsertPlayer(1003, 'Dan'));
    (await repository.upsertPlayer(1004, 'Eve'));
    (await repository.upsertPlayer(1005, 'Frank'));
    const first = (await repository.createGame(1000, 1001));
    const second = (await repository.createGame(1002, 1003));
    expect([first.tableNumber, second.tableNumber]).toEqual([1, 2]);
    (await repository.deleteGame(first.id));
    expect((await repository.createGame(1000, 1001)).tableNumber).toBe(1);
    await expect((async () => (await repository.createGame(1004, 1999)))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.createGame(1004, 1004)))()).rejects.toThrow(ValidationError);
    expect((await repository.createGame(1004, 1005)).tableNumber).toBe(3);
    (await db.close());
  });

  it('creates players uniformly from the available pool and reports exhaustion', async () => {
    const { db } = (await fixture());
    const limits: number[] = [];
    const repository = new ChessRepository(db, (limit) => {
      limits.push(limit);
      return limit - 1;
    });
    expect((await repository.createPlayer('  Last  '))).toEqual({
      id: 2000, name: 'Last', rating: 700, scanningIdentifier: null,
    });
    expect(limits).toEqual([1001]);
    (await repository.upsertPlayer(1500, 'Taken'));
    expect((await repository.createPlayer('Next'))).toEqual({
      id: 1999, name: 'Next', rating: 700, scanningIdentifier: null,
    });
    expect(limits).toEqual([1001, 999]);

    await db.query(`INSERT INTO "PlayerResource"(id, name)
      SELECT id, 'P' || id FROM generate_series(1000, 2000) AS id
      ON CONFLICT DO NOTHING`);
    await expect((async () => (await repository.createPlayer('Overflow')))()).rejects.toThrow(/No player IDs are available/);
    expect((await repository.listPlayers())).toHaveLength(1001);
    (await db.close());

    const low = (await fixture());
    expect((await new ChessRepository(low.db, () => 0).createPlayer('First')))
      .toEqual({ id: 1000, name: 'First', rating: 700, scanningIdentifier: null });
    await low.db.close();
  });

  it('deletes only unreferenced players with exactly one baseline event atomically', async () => {
    const { db, repository } = (await fixture());
    const removable = (await repository.createPlayer('Removable'));
    expect((await repository.deletePlayer(removable.id))).toEqual(removable);
    await expect((async () => (await repository.getPlayer(removable.id)))()).rejects.toThrow(NotFoundError);
    expect((await db.query('SELECT COUNT(*) AS count FROM "RatingEventResource" WHERE "playerId" = $1', [removable.id])).rows[0]).toEqual({ count: 0 });

    const referenced = (await repository.createPlayer('Referenced'));
    const opponent = (await repository.createPlayer('Opponent'));
    (await repository.createGame(referenced.id, opponent.id));
    await expect((async () => (await repository.deletePlayer(referenced.id)))()).rejects.toThrow(ConflictError);
    expect((await repository.getPlayer(referenced.id))).toEqual(referenced);
    expect((await db.query('SELECT COUNT(*) AS count FROM "RatingEventResource" WHERE "playerId" = $1', [referenced.id])).rows[0]).toEqual({ count: 1 });

    const historical = (await repository.createPlayer('Historical'));
    (await db.query(`
      INSERT INTO "RatingEventResource"(
        "playerId", "previousRating", rating, delta, "recordedAt", reason
      ) VALUES ($1, 700, 700, 0, $2, 'migration')
    `, [historical.id, '2026-01-01T00:00:00.000Z']));
    await expect((async () => (await repository.deletePlayer(historical.id)))()).rejects.toThrow(ConflictError);
    expect((await repository.getPlayer(historical.id))).toEqual(historical);
    expect((await db.query('SELECT COUNT(*) AS count FROM "RatingEventResource" WHERE "playerId" = $1', [historical.id])).rows[0]).toEqual({ count: 2 });
    (await db.close());
  });

  it('enforces player, game, foreign-key, and deletion constraints', async () => {
    const { db, repository } = (await fixture());
    await expect((async () => (await repository.upsertPlayer(999, 'Alice')))()).rejects.toThrow(ValidationError);
    await expect((async () => (await repository.upsertPlayer(1000, '   ')))()).rejects.toThrow(ValidationError);
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    await expect((async () => (await repository.createGame(1000, 1000)))()).rejects.toThrow(ValidationError);
    await expect((async () => (await repository.createGame(1000, 1002)))()).rejects.toThrow(NotFoundError);
    (await repository.createGame(1000, 1001));
    await expect((async () => (await repository.deletePlayer(1000)))()).rejects.toThrow(ConflictError);
    (await db.close());
  });

  it('checks in to a random side, pairs into the oldest waiting game, and is idempotent', async () => {
    const { db, repository } = (await fixture());
    const waiting = (await repository.checkInPlayer(
      { id: 1000, name: 'Alice' },
      () => 0,
      () => '2026-01-02T00:00:00.000Z',
    ));
    expect(waiting).toMatchObject({
      status: 'waiting', side: 'black',
      game: { tableNumber: 1, blackPlayerId: 1000, whitePlayerId: null },
    });
    expect((await repository.checkInPlayer({ id: 1000, name: 'Alice Updated' }))).toMatchObject({
      status: 'already-checked-in', side: 'black', game: { id: waiting.game.id },
    });
    expect((await repository.getPlayer(1000)).name).toBe('Alice Updated');
    expect((await repository.checkInPlayer({ id: 1001, name: 'Bob' }))).toMatchObject({
      status: 'paired', side: 'white', game: { id: waiting.game.id },
    });
    (await repository.upsertPlayer(1003, 'Dave'));
    (await repository.upsertPlayer(1004, 'Eve'));
    (await db.query(`
      INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId")
      VALUES
        (2, '2026-01-03T00:00:00.000Z', 1003, NULL),
        (3, '2026-01-01T00:00:00.000Z', NULL, 1004);
    `));
    const paired = (await repository.checkInPlayer({ id: 1002, name: 'Carol' }));
    expect(paired).toMatchObject({
      status: 'paired', side: 'black',
      game: { tableNumber: 3, blackPlayerId: 1002, whitePlayerId: 1004 },
    });
    expect((await repository.listGames())).toHaveLength(3);
    (await db.close());
  });

  it('uses both random sides, fills the empty side, reuses table gaps, and rolls back errors', async () => {
    const { db, repository } = (await fixture());
    const white = (await repository.checkInPlayer(
      { id: 1000, name: 'White' },
      () => 1,
      () => '2026-01-01T00:00:00.000Z',
    ));
    expect(white).toMatchObject({
      status: 'waiting', side: 'white',
      game: { tableNumber: 1, blackPlayerId: null, whitePlayerId: 1000 },
    });
    expect((await repository.checkInPlayer({ id: 1001, name: 'Black' }))).toMatchObject({
      status: 'paired', side: 'black',
      game: { tableNumber: 1, blackPlayerId: 1001, whitePlayerId: 1000 },
    });
    (await repository.upsertPlayer(1002, 'A'));
    (await repository.upsertPlayer(1003, 'B'));
    const tableTwo = (await repository.createGame(1002, 1003));
    (await repository.deleteGame(white.game.id));
    const gap = (await repository.checkInPlayer({ id: 1004, name: 'Gap' }, () => 0));
    expect(gap.game.tableNumber).toBe(1);
    (await repository.deleteGame(gap.game.id));
    (await repository.deleteGame(tableTwo.id));

    await expect((async () => (await repository.checkInPlayer({ id: 1005, name: 'Rollback' }, () => 2)))()).rejects.toThrow(/Random side/);
    await expect((async () => (await repository.getPlayer(1005)))()).rejects.toThrow(NotFoundError);
    (await db.close());
  });

  it('creates empty games at the lowest available table and rolls back invalid clocks', async () => {
    const { db, repository } = (await fixture());
    const first = (await repository.createEmptyGame(() => '2026-01-01T00:00:00.000Z'));
    const second = (await repository.createEmptyGame(() => '2026-01-01T00:01:00.000Z'));
    expect(first).toMatchObject({
      tableNumber: 1,
      blackPlayerId: null,
      whitePlayerId: null,
      blackPlayer: null,
      whitePlayer: null,
    });
    expect(second.tableNumber).toBe(2);

    (await repository.deleteGame(first.id));
    expect((await repository.createEmptyGame(() => '2026-01-01T00:02:00.000Z')).tableNumber).toBe(1);
    await expect((async () => (await repository.createEmptyGame(() => 'not-a-date')))()).rejects.toThrow(/invalid ISO timestamp/);
    expect((await repository.listJoinedGames('ongoing'))).toHaveLength(2);
    (await db.close());
  });

  it('fills existing empty tables before creating another game', async () => {
    const { db, repository } = (await fixture());
    const first = (await repository.createEmptyGame(() => '2026-01-02T00:00:00.000Z'));
    const second = (await repository.createEmptyGame(() => '2026-01-01T00:00:00.000Z'));

    const alice = (await repository.checkInPlayer({ id: 1000, name: 'Alice' }, () => 1));
    expect(alice).toMatchObject({
      status: 'waiting',
      side: 'white',
      game: { id: first.id, tableNumber: 1, blackPlayerId: null, whitePlayerId: 1000 },
    });
    expect((await repository.listGames())).toHaveLength(2);

    const bob = (await repository.checkInPlayer({ id: 1001, name: 'Bob' }));
    expect(bob).toMatchObject({
      status: 'paired',
      side: 'black',
      game: { id: first.id, tableNumber: 1, blackPlayerId: 1001, whitePlayerId: 1000 },
    });

    const carol = (await repository.checkInPlayer({ id: 1002, name: 'Carol' }, () => 0));
    expect(carol).toMatchObject({
      status: 'waiting',
      side: 'black',
      game: { id: second.id, tableNumber: 2, blackPlayerId: 1002, whitePlayerId: null },
    });
    expect((await repository.listGames())).toHaveLength(2);
    (await db.close());
  });

  it('tracks active club-session check-ins, standings membership, and games', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1002, 'Not checked in'));
    const legacyEmpty = (await repository.createEmptyGame(
      () => '2026-10-02T12:59:00.000Z',
      null,
    ));
    const session = (await repository.createClubSession(
      undefined,
      () => '2026-10-02T13:00:00.000Z',
    ));
    expect(session).toMatchObject({
      name: 'Oct 2 Club Session',
      type: 'club-session',
      active: true,
      playerCount: 0,
      gameCount: 0,
    });

    const alice = (await repository.checkInPlayer(
      { id: 1000, name: 'Alice' },
      () => 0,
      () => '2026-10-02T13:01:00.000Z',
    ));
    expect(alice.game.id).toBe(legacyEmpty.id);
    expect(alice.game.eventId).toBe(session.id);
    expect((await repository.listLeaderboard(100, session.id)).map(({ id }) => id)).toEqual([1000]);
    expect((await repository.listJoinedGames('ongoing', undefined, session.id))).toHaveLength(1);

    const bob = (await repository.checkInPlayer(
      { id: 1001, name: 'Bob' },
      () => 1,
      () => '2026-10-02T13:02:00.000Z',
    ));
    expect(bob).toMatchObject({ status: 'paired', game: { id: alice.game.id, eventId: session.id } });
    expect((await repository.listLeaderboard(100, session.id)).map(({ id }) => id).sort())
      .toEqual([1000, 1001]);

    const renamed = (await repository.updateClubSessionName(session.id, 'Thursday Club Night'));
    expect(renamed).toMatchObject({
      name: 'Thursday Club Night',
      playerCount: 2,
      gameCount: 1,
    });
    await expect((async () => (await repository.updateClubSessionName(session.id, '   ')))()).rejects.toThrow(ValidationError);
    await expect((async () => (await repository.createClubSession('Too Soon')))()).rejects.toThrow(ConflictError);

    const incomplete = (await repository.createEmptyGame(() => '2026-10-02T13:03:00.000Z'));
    const closed = (await repository.closeClubSession(
      session.id,
      'draw',
      () => '2026-10-02T14:00:00.000Z',
    ));
    expect(closed).toMatchObject({
      active: false,
      activeGameCount: 0,
      closedAt: '2026-10-02T14:00:00.000Z',
    });
    expect((await repository.getGame(alice.game.id))).toMatchObject({
      result: '1/2-1/2',
      finishedAt: '2026-10-02T14:00:00.000Z',
    });
    await expect((async () => (await repository.getGame(incomplete.id)))()).rejects.toThrow(NotFoundError);
    expect((await repository.getPlayer(1000)).rating).toBe(700);
    expect((await repository.getPlayer(1001)).rating).toBe(700);
    await expect((async () => (await repository.closeClubSession(session.id, 'cancel')))()).rejects.toThrow(ConflictError);

    const next = (await repository.createClubSession('Next Session', () => '2026-10-03T13:00:00.000Z'));
    expect((await repository.listClubSessions()).filter(({ active }) => active)).toEqual([
      expect.objectContaining({ id: next.id }),
    ]);
    expect((await repository.createEmptyGame(() => '2026-10-03T13:01:00.000Z')).eventId).toBe(next.id);
    expect((await repository.createEmptyGame(() => '2026-10-03T13:02:00.000Z', null)).eventId).toBeNull();
    (await db.close());
  });

  it('exposes frozen, session-specific cohorts in standings even after ratings change', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1008; id += 1) {
      (await repository.upsertPlayer(id, `Player ${id}`));
    }
    const session = (await repository.createClubSession('Cohort standings'));
    const first = (await repository.checkInPlayer({ id: 1000, name: 'Player 1000' }, () => 0));
    for (let id = 1001; id < 1008; id += 1) {
      (await repository.checkInPlayer({ id, name: `Player ${id}` }, () => 0));
    }
    (await repository.finalizeGame(first.game.id, '1-0'));
    const standings = (await repository.listLeaderboard(100, session.id));
    expect(standings).toHaveLength(8);
    expect(standings).toEqual(expect.arrayContaining(
      (await repository.listPairingCohorts(session.id)).map(({ playerId, cohort }) =>
        expect.objectContaining({ id: playerId, cohort })),
    ));
    expect(standings.find(({ id }) => id === 1000)).toMatchObject({
      currentRating: 684, cohort: 'A',
    });
    expect((await repository.listLeaderboard()).every((entry) => !Object.hasOwn(entry, 'cohort'))).toBe(true);

    (await repository.closeClubSession(session.id, 'draw'));
    const next = (await repository.createClubSession('New cohort snapshot'));
    (await repository.checkInPlayer({ id: 1000, name: 'Player 1000' }, () => 0));
    expect((await repository.listLeaderboard(100, next.id))).toEqual([
      expect.objectContaining({ id: 1000, cohort: 'D' }),
    ]);
    expect((await repository.listLeaderboard(100, session.id)).find(({ id }) => id === 1000))
      .toMatchObject({ cohort: 'A' });
    (await db.close());
  });

  it('snapshots balanced Elo cohorts and only pairs eligible players within a cohort', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1008; id += 1) {
      (await repository.upsertPlayer(id, `Player ${id}`));
    }
    const session = (await repository.createClubSession('Pairing Test'));
    expect(session.pairingMode).toBe('club-session-pairing-1');
    expect((await db.query(`
      SELECT cohort, STRING_AGG("playerId"::text, ',' ORDER BY "playerId") AS players
      FROM "PairingCohortResource" WHERE "eventId" = $1
      GROUP BY cohort ORDER BY cohort
    `, [session.id])).rows).toEqual([
      { cohort: 'A', players: '1000,1001' },
      { cohort: 'B', players: '1002,1003' },
      { cohort: 'C', players: '1004,1005' },
      { cohort: 'D', players: '1006,1007' },
    ]);

    const firstA = (await repository.checkInPlayer({ id: 1000, name: 'Player 1000' }, () => 0));
    const firstB = (await repository.checkInPlayer({ id: 1002, name: 'Player 1002' }, () => 0));
    expect(firstB).toMatchObject({ status: 'waiting', game: { tableNumber: 2 } });
    const secondA = (await repository.checkInPlayer({ id: 1001, name: 'Player 1001' }));
    expect(secondA).toMatchObject({ status: 'paired', game: { id: firstA.game.id } });

    (await repository.upsertPlayer(1008, 'Late Player'));
    (await repository.checkInPlayer({ id: 1008, name: 'Late Player' }, () => 0));
    expect((await db.query(`
      SELECT cohort FROM "PairingCohortResource" WHERE "eventId" = $1 AND "playerId" = 1008
    `, [session.id])).rows[0]).toEqual({ cohort: 'A' });
    expect((await repository.listLeaderboard(100, session.id)).find(({ id }) => id === 1008))
      .toMatchObject({ cohort: 'A' });
    (await db.close());
  });

  it('falls back across record preference within the same cohort', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1016; id += 1) {
      (await repository.upsertPlayer(id, `Player ${id}`));
    }
    (await repository.createClubSession('Pairing Fallback'));
    const decisive = (await repository.checkInPlayer({ id: 1000, name: 'Player 1000' }, () => 0));
    (await repository.checkInPlayer({ id: 1001, name: 'Player 1001' }));
    (await repository.finalizeGame(decisive.game.id, '0-1'));
    const evenIncoming = (await repository.checkInPlayer({ id: 1002, name: 'Player 1002' }, () => 0));
    expect(evenIncoming.status).toBe('paired');
    expect([evenIncoming.game.blackPlayerId, evenIncoming.game.whitePlayerId].sort()).toEqual([1000, 1002]);
    const positiveIncoming = (await repository.checkInPlayer({ id: 1000, name: 'Player 1000' }));
    expect(positiveIncoming).toMatchObject({
      status: 'already-checked-in',
      game: { id: evenIncoming.game.id },
    });
    (await db.close());
  });

  it('moves a waiting player atomically and closes the vacated table', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    const source = (await repository.checkInPlayer({ id: 1000, name: 'Alice' }, () => 0));
    const destination = (await repository.createEmptyGame(
      () => '2026-10-02T12:00:00.000Z',
      null,
    ));
    (await repository.updateGameSeat(destination.id, 'white', 1001));

    expect((await repository.moveWaitingPlayer(1000, destination.id))).toMatchObject({
      id: destination.id,
      blackPlayer: { id: 1000, name: 'Alice' },
      whitePlayer: { id: 1001, name: 'Bob' },
    });
    await expect((async () => (await repository.getGame(source.game.id)))()).rejects.toThrow(NotFoundError);
    expect((await repository.listJoinedGames('ongoing'))).toHaveLength(1);
    (await db.close());
  });

  it('offers the full session seat roster and checks in previously unchecked replacements', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1006; id += 1) {
      (await repository.upsertPlayer(id, `Player ${id}`));
    }
    const session = (await repository.createClubSession('Seat Options'));
    const checkedInAt = '2026-10-02T12:00:00.000Z';
    for (const id of [1000, 1001, 1002, 1003, 1005]) {
      await db.query(`INSERT INTO "CheckInResource"("eventId", "playerId", "checkedInAt")
        VALUES ($1, $2, $3)`, [session.id, id, checkedInAt]);
    }
    const target = (await repository.createEmptyGame(() => checkedInAt, session.id));
    (await repository.updateGameSeat(target.id, 'black', 1000));
    const waiting = (await repository.createEmptyGame(() => '2026-10-02T12:01:00.000Z', session.id));
    (await repository.updateGameSeat(waiting.id, 'white', 1001));
    const playing = (await repository.createEmptyGame(() => '2026-10-02T12:02:00.000Z', session.id));
    (await repository.updateGameSeat(playing.id, 'black', 1003));
    (await repository.updateGameSeat(playing.id, 'white', 1005));

    expect((await repository.listSeatOptions(target.id)).map(({ id }) => id)).toEqual(
      expect.arrayContaining([1001, 1002]),
    );
    expect((await repository.listSeatOptions(target.id)).map(({ id }) => id)).toEqual(
      expect.arrayContaining([1003, 1004, 1005]),
    );
    expect((await repository.updateGameSeat(target.id, 'white', 1004)).whitePlayerId).toBe(1004);
    expect((await repository.listCheckIns(session.id, 1004))).toEqual([
      expect.objectContaining({ gameId: target.id, side: 'white', placement: 'paired' }),
    ]);
    expect((await repository.updateGameSeat(target.id, 'white', 1001))).toMatchObject({
      id: target.id,
      blackPlayerId: 1000,
      whitePlayerId: 1001,
    });
    expect((await repository.getGame(waiting.id))).toMatchObject({ blackPlayerId: null, whitePlayerId: null });
    (await db.close());
  });

  it('reports leaderboard readiness and session-only records', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1008; id += 1) {
      (await repository.upsertPlayer(id, id === 1000 ? 'Alice' : id === 1001 ? 'Bob' : `Player ${id}`));
    }
    (await repository.createClubSession('Status Test'));
    const waiting = (await repository.checkInPlayer({ id: 1000, name: 'Alice' }, () => 0));
    expect((await repository.listLeaderboard())).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 1000,
        checkInStatus: 'waiting',
        tableNumber: waiting.game.tableNumber,
        opponentName: null,
      }),
      expect.objectContaining({
        id: 1001,
        checkInStatus: 'not-checked-in',
        tableNumber: null,
      }),
    ]));
    (await repository.checkInPlayer({ id: 1001, name: 'Bob' }));
    expect((await repository.listLeaderboard())).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 1000,
        checkInStatus: 'paired',
        opponentName: 'Bob',
      }),
      expect.objectContaining({
        id: 1001,
        checkInStatus: 'paired',
        opponentName: 'Alice',
      }),
    ]));
    (await repository.finalizeGame(waiting.game.id, '1-0'));
    expect((await repository.listLeaderboard(100, (await repository.getActiveClubSession())!.id)))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 1000,
          checkInStatus: 'available',
          sessionGamesPlayed: 1,
          sessionWins: 0,
          sessionLosses: 1,
          sessionDraws: 0,
        }),
        expect.objectContaining({
          id: 1001,
          sessionGamesPlayed: 1,
          sessionWins: 1,
          sessionLosses: 0,
          sessionDraws: 0,
        }),
      ]));
    (await db.close());
  });

  it('avoids session rematches and prefers the same cumulative record group', async () => {
    const { db, repository } = (await fixture());
    for (let id = 1000; id < 1016; id += 1) {
      (await repository.upsertPlayer(id, `Player ${id}`));
    }
    (await repository.createClubSession('Record Groups'));
    const first = (await repository.checkInPlayer({ id: 1000, name: 'Player 1000' }, () => 0));
    (await repository.checkInPlayer({ id: 1001, name: 'Player 1001' }));
    const second = (await repository.checkInPlayer({ id: 1002, name: 'Player 1002' }, () => 0));
    (await repository.checkInPlayer({ id: 1003, name: 'Player 1003' }));
    (await repository.finalizeGame(first.game.id, '0-1'));
    (await repository.finalizeGame(second.game.id, '0-1'));

    const ongoing = (await repository.listJoinedGames());
    expect(ongoing).toHaveLength(2);
    expect(ongoing.map((game) => [game.blackPlayerId, game.whitePlayerId].sort()).sort())
      .toEqual([[1000, 1002], [1001, 1003]]);
    expect((await repository.checkInPlayer({ id: 1002, name: 'Player 1002' })).status).toBe('already-checked-in');
    (await db.close());
  });

  it('enforces nullable-seat, foreign-key, and global participation constraints in PostgreSQL', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    (await repository.upsertPlayer(1002, 'Carol'));
    (await db.query(`
      INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId")
      VALUES (1, '2026-01-01T00:00:00.000Z', 1000, NULL)
     RETURNING id`, []));
    await expect((async () => (await db.query(`
      INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId")
      VALUES (2, '2026-01-01T00:00:01.000Z', NULL, 1000)
    `)))()).rejects.toMatchObject({ code: '23505', constraint: 'ongoing_game_seats_pkey' });
    await db.query(`
      INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId")
      VALUES (2, '2026-01-01T00:00:01.000Z', NULL, NULL)
    `);
    await expect((async () => (await db.query(`
      INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId")
      VALUES (2, '2026-01-01T00:00:01.000Z', 1001, 1001)
    `)))()).rejects.toMatchObject({ code: '23514' });
    await expect((async () => (await db.query(`
      INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId")
      VALUES (3, '2026-01-01T00:00:01.000Z', 1999, NULL)
    `)))()).rejects.toMatchObject({ code: '23503' });
    (await db.close());
  });

  it('does not count cancelled unfinished games as active during startup checks', async () => {
    const { db, repository, path } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await db.query(`
      INSERT INTO "GameResource"(
        "tableNumber", "createdAt", "blackPlayerId", "cancelledAt", "cancellationReason"
      ) VALUES (
        1, '2026-01-01T00:00:00.000Z', 1000,
        '2026-01-01T01:00:00.000Z', 'legacy cancellation'
      );
      INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId")
      VALUES (1, '2026-01-02T00:00:00.000Z', 1000);
    `));
    (await db.close());
    const reopened = (await openDatabase(path));
    expect((await new ChessRepository(reopened).listJoinedGames('ongoing'))).toHaveLength(1);
    (await reopened.close());
  });

  it('finalizes exactly once, updates Elo atomically, and frees players and tables', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    const game = (await repository.createGame(1000, 1001));
    const finalized = (await repository.finalizeGame(
      game.id,
      '1-0',
      () => '2026-05-01T12:00:00.000Z',
    ));
    expect(finalized).toMatchObject({
      result: '1-0',
      finishedAt: '2026-05-01T12:00:00.000Z',
    });
    expect((await repository.getPlayer(1000)).rating).toBe(684);
    expect((await repository.getPlayer(1001)).rating).toBe(716);
    expect((await repository.finalizeGame(
      game.id,
      '1-0',
      () => { throw new Error('Idempotent finalization must not read the clock.'); },
    ))).toEqual(finalized);
    expect((await db.query('SELECT COUNT(*) AS count FROM "RatingEventResource" WHERE "gameId" = $1', [game.id])).rows[0]).toEqual({ count: 2 });
    expect((await repository.getPlayer(1000)).rating).toBe(684);
    expect((await repository.getPlayer(1001)).rating).toBe(716);
    expect((await repository.listJoinedGames('finished'))).toMatchObject([{
      id: game.id,
      blackPlayer: { id: 1000, rating: 684 },
      whitePlayer: { id: 1001, rating: 716 },
      blackStartingRating: 700,
      whiteStartingRating: 700,
    }]);
    await expect((async () => (await repository.finalizeGame(game.id, '0-1')))()).rejects.toThrow(ConflictError);
    expect((await repository.deleteGame(game.id)).cancelledAt).not.toBeNull();
    expect((await repository.getPlayer(1000)).rating).toBe(700);
    expect((await repository.getPlayer(1001)).rating).toBe(700);

    const next = (await repository.createGame(1000, 1001));
    expect(next.tableNumber).toBe(game.tableNumber);
    expect((await repository.listJoinedGames('ongoing'))).toHaveLength(1);
    expect((await repository.listJoinedGames('finished', 20))).toMatchObject([{ id: game.id }]);
    (await db.close());
  });

  it('rejects finalizing a waiting game or an invalid result without rating changes', async () => {
    const { db, repository } = (await fixture());
    const waiting = (await repository.checkInPlayer({ id: 1000, name: 'Alice' }, () => 0));
    await expect((async () => (await repository.finalizeGame(waiting.game.id, '1-0')))()).rejects.toThrow(ValidationError);
    (await repository.upsertPlayer(1001, 'Bob'));
    (await repository.checkInPlayer({ id: 1001, name: 'Bob' }));
    await expect((async () => (await repository.finalizeGame(waiting.game.id, 'W' as never)))()).rejects.toThrow(ValidationError);
    expect((await repository.getPlayer(1000)).rating).toBe(700);
    expect((await repository.getPlayer(1001)).rating).toBe(700);
    (await db.close());
  });

  it('deletes an active game and supports transactional seat removal and replacement', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    (await repository.upsertPlayer(1002, 'Carol'));
    (await repository.upsertPlayer(1003, 'Dave'));
    const game = (await repository.createGame(1000, 1001));
    expect((await repository.updateGameSeat(game.id, 'black', null)).blackPlayerId).toBeNull();
    const assigned = (await repository.updateGameSeat(game.id, 'black', 1002));
    expect(assigned).toMatchObject({
      id: game.id,
      tableNumber: game.tableNumber,
      createdAt: game.createdAt,
      blackPlayerId: 1002,
      whitePlayerId: 1001,
    });
    expect((await repository.updateGameSeat(game.id, 'black', 1002))).toEqual(assigned);
    expect((await repository.getPlayer(1002)).rating).toBe(700);
    expect((await db.query('SELECT COUNT(*) AS count FROM "RatingEventResource" WHERE "gameId" = $1', [game.id])).rows[0])
      .toEqual({ count: 0 });
    await expect((async () => (await repository.updateGameSeat(game.id, 'white', 1002)))()).rejects.toThrow(ValidationError);
    const occupied = (await repository.createGame(1000, 1003));
    expect((await repository.updateGameSeat(game.id, 'black', 1000)).blackPlayerId).toBe(1000);
    expect((await repository.getGame(occupied.id))).toMatchObject({ blackPlayerId: null, whitePlayerId: 1003 });
    expect((await repository.cancelGame(occupied.id, 'mistake'))).toMatchObject({
      id: occupied.id,
      result: null,
      cancelledAt: null,
    });
    expect((await repository.listJoinedGames('ongoing')).map(({ id }) => id)).toEqual([game.id]);
    await expect((async () => (await repository.getGame(occupied.id)))()).rejects.toThrow(NotFoundError);
    await expect((async () => (await repository.cancelGame(occupied.id)))()).rejects.toThrow(NotFoundError);
    expect((await db.query('SELECT COUNT(*) AS count FROM "RatingEventResource" WHERE "gameId" = $1', [occupied.id])).rows[0])
      .toEqual({ count: 0 });
    (await db.close());
  });

  it('guards immediate unfinished cancellation against a concurrently recorded result', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    const game = (await repository.createGame(1000, 1001));
    (await repository.finalizeGame(game.id, '1-0', () => '2026-06-01T00:00:00.000Z'));
    const finished = (await repository.getGame(game.id));
    const players = (await repository.listPlayers());
    const events = (await db.query('SELECT * FROM "RatingEventResource" ORDER BY id', [])).rows;
    await expect((async () => (await repository.cancelGame(game.id, undefined, undefined, true, true)))()).rejects.toThrow(/result has been recorded/);
    expect((await repository.getGame(game.id))).toEqual(finished);
    expect((await repository.listPlayers())).toEqual(players);
    expect((await db.query('SELECT * FROM "RatingEventResource" ORDER BY id', [])).rows).toEqual(events);
    expect((await repository.cancelGame(game.id)).cancelledAt).not.toBeNull();
    (await db.close());
  });

  it('compensates immutable finished Elo exactly once and excludes cancellation from records', async () => {
    const { db, repository } = (await fixture());
    (await repository.upsertPlayer(1000, 'Alice'));
    (await repository.upsertPlayer(1001, 'Bob'));
    const game = (await repository.createGame(1000, 1001));
    (await repository.finalizeGame(game.id, '1-0', () => '2026-06-01T00:00:00.000Z'));
    const cancelled = (await repository.cancelGame(game.id, undefined, () => '2026-06-02T00:00:00.000Z'));
    expect(cancelled.cancelledAt).toBe('2026-06-02T00:00:00.000Z');
    expect((await repository.getPlayer(1000)).rating).toBe(700);
    expect((await repository.getPlayer(1001)).rating).toBe(700);
    expect((await repository.listLeaderboard())).toEqual([
      expect.objectContaining({ id: 1000, gamesPlayed: 0, wins: 0, losses: 0, draws: 0 }),
      expect.objectContaining({ id: 1001, gamesPlayed: 0, wins: 0, losses: 0, draws: 0 }),
    ]);
    expect((await repository.getPlayerProfile(1000)).recentGames).toEqual([]);
    expect((await repository.getPlayerProfile(1000)).ratingHistory.map(({ reason, delta }) => ({ reason, delta })))
      .toEqual([
        { reason: 'baseline', delta: 0 },
        { reason: 'game', delta: -16 },
        { reason: 'compensation', delta: 16 },
      ]);
    expect((await repository.cancelGame(game.id)).cancelledAt).toBe(cancelled.cancelledAt);
    expect((await db.query(`
      SELECT reason, COUNT(*) AS count FROM "RatingEventResource"
      WHERE "gameId" = $1 GROUP BY reason ORDER BY reason
    `, [game.id])).rows).toEqual([
      { reason: 'compensation', count: 2 },
      { reason: 'game', count: 2 },
    ]);
    (await db.close());
  });

  it('blocks cancellation for either or both players after later ledger-ordered games', async () => {
    const { db, repository } = (await fixture());
    for (const [id, name] of [[1000, 'Alice'], [1001, 'Bob'], [1002, 'Carol'], [1003, 'Dave']] as const) {
      (await repository.upsertPlayer(id, name));
    }
    const first = (await repository.createGame(1000, 1001));
    (await repository.finalizeGame(first.id, '1-0', () => '2026-06-01T00:00:00.000Z'));
    const aliceLater = (await repository.createGame(1000, 1002));
    (await repository.finalizeGame(aliceLater.id, '1/2-1/2', () => '2026-06-01T00:00:00.000Z'));
    expect((await repository.listJoinedGames('finished')).find(({ id }) => id === first.id)?.canCancel).toBe(false);
    expect((await repository.listJoinedGames('finished')).find(({ id }) => id === aliceLater.id)?.canCancel).toBe(true);
    await expect((async () => (await repository.cancelGame(first.id)))()).rejects.toThrow('Alice has played other games. Cancelling this game would affect their Elo and other players’ Elo. Contact your administrator.');
    const bobLater = (await repository.createGame(1001, 1003));
    (await repository.finalizeGame(bobLater.id, '0-1', () => '2026-06-02T00:00:00.000Z'));
    expect((await repository.listJoinedGames('finished')).find(({ id }) => id === bobLater.id)?.canCancel).toBe(true);
    await expect((async () => (await repository.cancelGame(first.id)))()).rejects.toThrow(/Alice and Bob have played other games/);
    expect((await repository.getGame(first.id)).cancelledAt).toBeNull();
    expect((await db.query(`
      SELECT COUNT(*) AS count FROM "RatingEventResource" WHERE "gameId" = $1 AND reason = 'compensation'
    `, [first.id])).rows[0]).toEqual({ count: 0 });
    (await db.close());
  });

  it('maps PGN results to the correct side for wins, draws, and unequal ratings', async () => {
    const { db, repository } = (await fixture());
    const finish = async (
      blackId: number,
      whiteId: number,
      result: '1-0' | '0-1' | '1/2-1/2',
    ) => (await repository.finalizeGame((await repository.createGame(blackId, whiteId)).id, result));
    for (let id = 1000; id <= 1007; id += 1) (await repository.upsertPlayer(id, `Player ${id}`));

    await finish(1000, 1001, '1-0');
    expect([(await repository.getPlayer(1000)).rating, (await repository.getPlayer(1001)).rating])
      .toEqual([684, 716]);

    await finish(1002, 1003, '0-1');
    expect([(await repository.getPlayer(1002)).rating, (await repository.getPlayer(1003)).rating])
      .toEqual([716, 684]);

    await finish(1004, 1005, '1/2-1/2');
    expect([(await repository.getPlayer(1004)).rating, (await repository.getPlayer(1005)).rating])
      .toEqual([700, 700]);

    (await db.query(`
      INSERT INTO "RatingEventResource"(
        "playerId", "previousRating", rating, delta, "recordedAt", reason
      ) VALUES (1006, 700, 900, 200, '2026-01-01T00:00:00.000Z', 'migration')
    `, []));
    (await db.query('UPDATE "PlayerResource" SET rating = 900 WHERE id = 1006', []));
    await finish(1006, 1007, '1-0');
    expect([(await repository.getPlayer(1006)).rating, (await repository.getPlayer(1007)).rating])
      .toEqual([876, 724]);
    (await db.close());
  });

  it('serializes competing result submissions across separate connection pools', async () => {
    const { db, repository, path } = await fixture();
    await repository.upsertPlayer(1000, 'First');
    await repository.upsertPlayer(1001, 'Second');
    const game = await repository.createGame(1000, 1001);
    const otherDatabase = await openDatabase(path);
    try {
      const other = new ChessRepository(otherDatabase);
      const results = await Promise.allSettled([
        repository.finalizeGame(game.id, '1-0'),
        other.finalizeGame(game.id, '0-1'),
      ]);
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
      expect((await repository.listRatingEvents()).filter(({ reason }) => reason === 'game'))
        .toHaveLength(2);
      expect((await repository.listPlayers()).reduce((sum, player) => sum + player.rating, 0))
        .toBe(1400);
    } finally {
      await otherDatabase.close();
      await db.close();
    }
  });
});
