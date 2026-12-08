import type { Database } from './database.js';
import { DatabaseError } from 'pg';
import { randomInt } from 'node:crypto';
import { ConflictError, NotFoundError, StartedGameError, ValidationError } from './errors.js';
import { calculateElo, INITIAL_RATING } from './ratings.js';
import { ensurePairingCohort } from './pairingCohorts.js';

export interface PlayerResource {
  id: number;
  name: string;
  rating: number;
  scanningIdentifier: string | null;
}
export type Player = PlayerResource;

export type GameResult = '1-0' | '0-1' | '1/2-1/2';
export type PairingMode = 'club-session-pairing-1';
type PairingCohortCode = 'A' | 'B' | 'C' | 'D';

export interface GameResource {
  id: number;
  tableNumber: number;
  createdAt: string;
  startedAt: string | null;
  blackPlayerId: number | null;
  whitePlayerId: number | null;
  finishedAt: string | null;
  result: GameResult | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  eventId: number | null;
}
export type ChessGame = GameResource;

export interface JoinedChessGame extends GameResource {
  canCancel: boolean;
  blackPlayer: Omit<PlayerResource, 'scanningIdentifier'> | null;
  whitePlayer: Omit<PlayerResource, 'scanningIdentifier'> | null;
  blackStartingRating: number | null;
  whiteStartingRating: number | null;
  blackRatingDelta: number | null;
  whiteRatingDelta: number | null;
}

export interface LeaderboardEntry {
  rank: number;
  cohort?: PairingCohortCode | null;
  id: number;
  name: string;
  currentRating: number;
  gamesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  lastPlayedAt: string | null;
  checkInStatus: 'not-checked-in' | 'waiting' | 'paired' | 'playing' | 'available' | 'checked-out';
  tableNumber: number | null;
  opponentName: string | null;
  sessionGamesPlayed: number;
  sessionWins: number;
  sessionLosses: number;
  sessionDraws: number;
  scanningIdentifier: string | null;
}

export interface ClubSession {
  id: number;
  type: 'club-session';
  name: string;
  createdAt: string;
  closedAt: string | null;
  deletedAt: string | null;
  active: boolean;
  playerCount: number;
  gameCount: number;
  activeGameCount: number;
  pairingMode: PairingMode;
}

export interface RatingEvent {
  id: number;
  gameId: number | null;
  previousRating: number;
  rating: number;
  delta: number;
  recordedAt: string;
  reason: 'baseline' | 'game' | 'migration' | 'compensation';
  opponentId: number | null;
  result: GameResult | null;
}

export interface PairingCohort {
  eventId: number;
  playerId: number;
  cohort: PairingCohortCode;
  snapshotRating: number;
}

export interface PlayerProfile extends LeaderboardEntry {
  ongoingGames: JoinedChessGame[];
  recentGames: Array<{
    id: number;
    tableNumber: number;
    opponent: { id: number; name: string; rating: number; delta: number };
    color: 'black' | 'white';
    result: GameResult;
    outcome: 'W' | 'L' | 'D';
    finishedAt: string;
    ratingBefore: number;
    ratingAfter: number;
    delta: number;
  }>;
  ratingHistory: Array<RatingEvent & {
    opponentName: string | null;
    opponentRatingBefore: number | null;
    opponentDelta: number | null;
    outcome: 'win' | 'draw' | 'loss' | null;
  }>;
}

export type RandomIndex = (maxExclusive: number) => number;
export type CheckInSide = 'black' | 'white';
export interface CheckIn {
  id: number;
  eventId: number | null;
  playerId: number;
  checkedInAt: string;
  checkedOutAt: string | null;
  gameId: number | null;
  placement: 'paired' | 'waiting' | 'already-checked-in' | null;
  side: CheckInSide | null;
}
export type CheckInResult = {
  status: 'paired' | 'waiting' | 'already-checked-in';
  game: JoinedChessGame;
  side: CheckInSide;
  checkIn: CheckIn;
};
export type GameResourceUpdate = {
  swapSides?: boolean;
  blackPlayerId?: number | null;
  whitePlayerId?: number | null;
  result?: GameResult;
  cancel?: boolean;
  cancellationReason?: string;
  start?: boolean;
  overrideStarted?: boolean;
};

function playerRow(row: unknown): PlayerResource {
  return row as PlayerResource;
}

function gameRow(row: unknown): GameResource {
  return row as GameResource;
}

function validateSessionName(rawName: string): string {
  const name = rawName.trim();
  if (!name || name.length > 120) {
    throw new ValidationError('Club session name must contain 1 to 120 characters.');
  }
  return name;
}

function databaseError(error: unknown, code: string, constraint?: string): boolean {
  return error instanceof DatabaseError && error.code === code
    && (constraint === undefined || error.constraint === constraint);
}

function validatePlayerInput(id: number, rawName: string): string {
  const name = rawName.trim();
  if (!Number.isInteger(id) || id < 1000 || id > 2000) {
    throw new ValidationError('Player id must be between 1000 and 2000.');
  }

  if (!name || name.length > 80) throw new ValidationError('Player name must contain 1 to 80 characters.');
  return name;
}

function validateScanningIdentifier(value: string): string {
  if (value.length < 1 || value.length > 2048) {
    throw new ValidationError('Scanning identifier must contain 1 to 2048 characters.');
  }
  return value;
}

export class ChessRepository {
  constructor(
    private readonly db: Database,
    private readonly randomIndex: RandomIndex = randomInt,
  ) {}

  async listClubSessions(): Promise<ClubSession[]> {
    return ((await this.db.query(`
      SELECT e.id, e.type, e.name, e."createdAt", e."closedAt", e."deletedAt", e.active, e."pairingMode",
        COUNT(DISTINCT ep."playerId") AS "playerCount",
        COUNT(DISTINCT g.id) AS "gameCount",
        COUNT(DISTINCT CASE
          WHEN g.result IS NULL AND g."cancelledAt" IS NULL THEN g.id
        END) AS "activeGameCount"
      FROM "ClubSessionResource" AS e
      LEFT JOIN "CheckInResource" AS ep ON ep."eventId" = e.id
      LEFT JOIN "GameResource" AS g ON g."eventId" = e.id
      WHERE e.type = 'club-session' AND e."deletedAt" IS NULL
      GROUP BY e.id
      ORDER BY e.active DESC, e."createdAt" DESC, e.id DESC
    `, [])).rows as unknown as Array<Omit<ClubSession, 'active'> & { active: number }>)
      .map((session) => ({ ...session, active: session.active === 1 }));
  }

  async listCheckIns(eventId?: number, playerId?: number): Promise<CheckIn[]> {
    const conditions: string[] = [];
    const parameters: number[] = [];
    if (eventId !== undefined) {
      conditions.push(`"eventId" = $${parameters.length + 1}`);
      parameters.push(eventId);
    }
    if (playerId !== undefined) {
      conditions.push(`"playerId" = $${parameters.length + 1}`);
      parameters.push(playerId);
    }
    return (await this.db.query(`
      SELECT id, "eventId", "playerId", "checkedInAt", "checkedOutAt", "gameId", placement, side
      FROM "CheckInResource"
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY "checkedInAt" DESC, id DESC
    `, [...parameters])).rows as unknown as CheckIn[];
  }

  async getCheckIn(id: number): Promise<CheckIn> {
    const checkIn = (await this.db.query(`
      SELECT id, "eventId", "playerId", "checkedInAt", "checkedOutAt", "gameId", placement, side
      FROM "CheckInResource" WHERE id = $1
    `, [id])).rows[0] as unknown as CheckIn | undefined;
    if (!checkIn) throw new NotFoundError(`Check-in ${id} was not found.`);
    return checkIn;
  }

  async getActiveClubSession(): Promise<ClubSession | null> {
    return (await this.listClubSessions()).find((session) => session.active) ?? null;
  }

  async getClubSession(id: number): Promise<ClubSession> {
    const session = (await this.listClubSessions()).find((candidate) => candidate.id === id);
    if (!session) throw new NotFoundError(`Club session ${id} was not found.`);
    return session;
  }

  async softDeleteClubSession(id: number, now = () => new Date().toISOString()): Promise<ClubSession> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const deletedAt = now();
    if (typeof deletedAt !== 'string' || Number.isNaN(Date.parse(deletedAt))) {
      throw new Error('Clock source returned an invalid ISO timestamp.');
    }


      const session = (await tx.getClubSession(id));
      if (session.playerCount !== 0 || session.gameCount !== 0) {
        throw new ConflictError('Only a session with zero check-ins and zero games can be deleted.');
      }
      const closedAt = session.closedAt ?? deletedAt;
      (await tx.db.query(`
        UPDATE "ClubSessionResource" SET "deletedAt" = $1, active = 0, "closedAt" = $2 WHERE id = $3
      `, [deletedAt, closedAt, id]));

      return { ...session, active: false, closedAt, deletedAt };


    });
  }

  async listRatingEvents(playerId?: number): Promise<Array<RatingEvent & { playerId: number }>> {
    return (await this.db.query(`
      SELECT id, "playerId", "gameId", "previousRating", rating, delta, "recordedAt",
             reason, "opponentId", result
      FROM "RatingEventResource"
      ${playerId === undefined ? '' : 'WHERE "playerId" = $1'}
      ORDER BY "recordedAt" ASC, id ASC
    `, [...(playerId === undefined ? [] : [playerId])])).rows as unknown as
      Array<RatingEvent & { playerId: number }>;
  }

  async getRatingEvent(id: number): Promise<RatingEvent & { playerId: number }> {
    const event = (await this.listRatingEvents()).find((candidate) => candidate.id === id);
    if (!event) throw new NotFoundError(`Rating event ${id} was not found.`);
    return event;
  }

  async listPairingCohorts(eventId?: number, playerId?: number): Promise<PairingCohort[]> {
    const conditions: string[] = [
      '"eventId" IN (SELECT id FROM "ClubSessionResource" WHERE "deletedAt" IS NULL)',
    ];
    const parameters: number[] = [];
    if (eventId !== undefined) {
      conditions.push(`"eventId" = $${parameters.length + 1}`);
      parameters.push(eventId);
    }
    if (playerId !== undefined) {
      conditions.push(`"playerId" = $${parameters.length + 1}`);
      parameters.push(playerId);
    }
    return (await this.db.query(`
      SELECT "eventId", "playerId", cohort, "snapshotRating"
      FROM "PairingCohortResource"
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY "eventId", cohort, "snapshotRating" DESC, "playerId"
    `, [...parameters])).rows as unknown as PairingCohort[];
  }

  async createClubSession(
    rawName?: string,
    now: () => string = () => new Date().toISOString(),
  ): Promise<ClubSession> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const createdAt = now();
    if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
      throw new Error('Clock source returned an invalid ISO timestamp.');
    }
    const defaultName = `${new Date(createdAt).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    })} Club Session`;
    const name = validateSessionName(rawName ?? defaultName);


      if ((await tx.db.query('SELECT 1 FROM "ClubSessionResource" WHERE active = 1', [])).rows[0]) {
        throw new ConflictError('Close the active Club Session before creating another one.');
      }
      const result = (await tx.db.query(`
        INSERT INTO "ClubSessionResource"(type, name, "createdAt", active, "pairingMode")
        VALUES ('club-session', $1, $2, 1, 'club-session-pairing-1')
       RETURNING id`, [name, createdAt]));
      const eventId = Number(result.rows[0].id);
      (await tx.db.query(`
        INSERT INTO "PairingCohortResource"("eventId", "playerId", cohort, "snapshotRating")
        SELECT $1, id,
          CASE NTILE(4) OVER (ORDER BY rating DESC, id ASC)
            WHEN 1 THEN 'A' WHEN 2 THEN 'B' WHEN 3 THEN 'C' ELSE 'D'
          END,
          rating
        FROM "PlayerResource"
        ORDER BY rating DESC, id ASC
      `, [eventId]));
      const session = (await tx.listClubSessions()).find(({ id }) => id === eventId);
      if (!session) throw new Error('Created club session disappeared.');

      return session;


    });
  }

  async updateClubSessionName(id: number, rawName: string): Promise<ClubSession> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const name = validateSessionName(rawName);
    const result = (await tx.db.query(`
      UPDATE "ClubSessionResource" SET name = $1
      WHERE id = $2 AND type = 'club-session' AND "deletedAt" IS NULL
    `, [name, id]));
    if (result.rowCount === 0) throw new NotFoundError(`Club session ${id} was not found.`);
    const session = (await tx.listClubSessions()).find((candidate) => candidate.id === id);
    if (!session) throw new Error(`Club session ${id} disappeared after update.`);
    return session;

    });
  }

  async updateClubSessionPairingMode(id: number, pairingMode: PairingMode): Promise<ClubSession> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    if (pairingMode !== 'club-session-pairing-1') {
      throw new ValidationError('Pairing mode must be club-session-pairing-1.');
    }
    const result = (await tx.db.query(`
      UPDATE "ClubSessionResource" SET "pairingMode" = $1
      WHERE id = $2 AND type = 'club-session' AND "deletedAt" IS NULL
    `, [pairingMode, id]));
    if (result.rowCount === 0) throw new NotFoundError(`Club session ${id} was not found.`);
    const session = (await tx.listClubSessions()).find((candidate) => candidate.id === id);
    if (!session) throw new Error(`Club session ${id} disappeared after update.`);
    return session;

    });
  }

  async closeClubSession(
    id: number,
    resolution: 'draw' | 'cancel',
    now: () => string = () => new Date().toISOString(),
  ): Promise<ClubSession> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    if (resolution !== 'draw' && resolution !== 'cancel') {
      throw new ValidationError('Session resolution must be draw or cancel.');
    }
    const closedAt = now();
    if (typeof closedAt !== 'string' || Number.isNaN(Date.parse(closedAt))) {
      throw new Error('Clock source returned an invalid ISO timestamp.');
    }


      const session = (await tx.db.query(`
        SELECT id, active FROM "ClubSessionResource"
        WHERE id = $1 AND type = 'club-session' AND "deletedAt" IS NULL
      `, [id])).rows[0] as { id: number; active: number } | undefined;
      if (!session) throw new NotFoundError(`Club session ${id} was not found.`);
      if (session.active !== 1) throw new ConflictError(`Club session ${id} is already closed.`);
      const games = (await tx.db.query(`
        SELECT id, "blackPlayerId", "whitePlayerId"
        FROM "GameResource"
        WHERE "eventId" = $1 AND result IS NULL AND "cancelledAt" IS NULL
        ORDER BY "tableNumber", id
      `, [id])).rows as unknown as Array<{
        id: number; blackPlayerId: number | null; whitePlayerId: number | null
      }>;
      for (const game of games) {
        if (resolution === 'cancel' || game.blackPlayerId === null || game.whitePlayerId === null) {
          (await tx.db.query('DELETE FROM "GameResource" WHERE id = $1', [game.id]));
        } else {
          (await tx.finalizeGameInTransaction(game.id, '1/2-1/2', closedAt, false));
        }
      }
      (await tx.db.query(`
        UPDATE "ClubSessionResource" SET active = 0, "closedAt" = $1 WHERE id = $2 AND active = 1
      `, [closedAt, id]));
      (await tx.db.query(`
        UPDATE "CheckInResource"
        SET "checkedOutAt" = COALESCE("checkedOutAt", $1), "gameId" = NULL, placement = NULL, side = NULL
        WHERE "eventId" = $2
      `, [closedAt, id]));
      const closed = (await tx.listClubSessions()).find((candidate) => candidate.id === id);
      if (!closed) throw new Error(`Club session ${id} disappeared after close.`);

      return closed;


    });
  }

  async listPlayers(): Promise<PlayerResource[]> {
    (await this.assertRatingProjectionIntegrity());
    return (await this.db.query(`
      SELECT p.id, p.name, p."scanningIdentifier", COALESCE((
        SELECT rating FROM "RatingEventResource"
        WHERE "playerId" = p.id ORDER BY id DESC LIMIT 1
      ), 700) AS rating
      FROM "PlayerResource" p ORDER BY p.id
    `, [])).rows.map(playerRow);
  }

  async listSeatOptions(gameId: number) {
    const game = (await this.getGame(gameId));
    if (game.result !== null || game.cancelledAt !== null) {
      throw new ConflictError('Player options are available only for an ongoing game.');
    }
    const activeGames = (await this.listGames()).filter((candidate) => !candidate.result && !candidate.cancelledAt);
    const attendance = (await this.listCheckIns(game.eventId ?? undefined));
    const checkedIn = new Set(attendance.filter((entry) => entry.checkedOutAt === null).map(({ playerId }) => playerId));
    const checkedOut = new Set(game.eventId === null ? []
      : attendance.filter((entry) => entry.checkedOutAt !== null).map(({ playerId }) => playerId));
    const cohorts = new Map(game.eventId === null ? []
      : (await this.listPairingCohorts(game.eventId)).map(({ playerId, cohort }) => [playerId, cohort]));
    const opponents = [game.blackPlayerId, game.whitePlayerId].filter((id): id is number => id !== null);
    const placeholders = opponents.map((_, index) => `$${index + 1}`).join(', ');
    const history = opponents.length === 0 ? [] : (await this.db.query(`
      WITH encounters AS (
        SELECT "blackPlayerId" AS "playerId", "whitePlayerId" AS "opponentId",
          CASE WHEN result = '0-1' THEN 1 ELSE 0 END AS wins,
          CASE WHEN result = '1-0' THEN 1 ELSE 0 END AS losses,
          CASE WHEN result = '1/2-1/2' THEN 1 ELSE 0 END AS draws,
          "finishedAt"
        FROM "GameResource"
        WHERE result IS NOT NULL AND "cancelledAt" IS NULL
          AND "whitePlayerId" IN (${placeholders})
        UNION ALL
        SELECT "whitePlayerId" AS "playerId", "blackPlayerId" AS "opponentId",
          CASE WHEN result = '1-0' THEN 1 ELSE 0 END AS wins,
          CASE WHEN result = '0-1' THEN 1 ELSE 0 END AS losses,
          CASE WHEN result = '1/2-1/2' THEN 1 ELSE 0 END AS draws,
          "finishedAt"
        FROM "GameResource"
        WHERE result IS NOT NULL AND "cancelledAt" IS NULL
          AND "blackPlayerId" IN (${placeholders})
      )
      SELECT "playerId", "opponentId", SUM(wins) AS wins, SUM(losses) AS losses,
        SUM(draws) AS draws, MAX("finishedAt") AS "lastPlayedAt"
      FROM encounters GROUP BY "playerId", "opponentId"
    `, [...opponents])).rows as Array<{
      playerId: number; opponentId: number; wins: number; losses: number;
      draws: number; lastPlayedAt: string | null;
    }>;
    const matchups = new Map(history.map((record) => [`${record.playerId}:${record.opponentId}`, record]));
    const latestResults = (await this.db.query(`
      WITH outcomes AS (
        SELECT id AS "gameId", "blackPlayerId" AS "playerId", "whitePlayerId" AS "opponentId",
          CASE result WHEN '0-1' THEN 'win' WHEN '1-0' THEN 'loss' ELSE 'draw' END AS outcome,
          "finishedAt"
        FROM "GameResource" WHERE result IS NOT NULL AND "cancelledAt" IS NULL
        UNION ALL
        SELECT id AS "gameId", "whitePlayerId" AS "playerId", "blackPlayerId" AS "opponentId",
          CASE result WHEN '1-0' THEN 'win' WHEN '0-1' THEN 'loss' ELSE 'draw' END AS outcome,
          "finishedAt"
        FROM "GameResource" WHERE result IS NOT NULL AND "cancelledAt" IS NULL
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY "playerId" ORDER BY "finishedAt" DESC, "gameId" DESC
        ) AS position FROM outcomes
      )
      SELECT r."playerId", r."opponentId", p.name AS "opponentName", r.outcome, r."finishedAt"
      FROM ranked r JOIN "PlayerResource" p ON p.id = r."opponentId" WHERE r.position = 1
    `, [])).rows as Array<{
      playerId: number; opponentId: number; opponentName: string;
      outcome: 'win' | 'loss' | 'draw'; finishedAt: string;
    }>;
    const lastResults = new Map(latestResults.map(({ playerId, ...result }) => [playerId, result]));
    const players = (await this.listPlayers());
    const playersById = new Map(players.map((player) => [player.id, player]));
    return players.filter((player) => !checkedOut.has(player.id)).map((player) => {
      const assigned = activeGames.find((candidate) =>
        candidate.blackPlayerId === player.id || candidate.whitePlayerId === player.id);
      const assignedOpponentId = assigned?.blackPlayerId === player.id
        ? assigned.whitePlayerId : assigned?.blackPlayerId;
      const assignedOpponent = assignedOpponentId == null ? null : playersById.get(assignedOpponentId);
      return {
        id: player.id,
        name: player.name,
        currentRating: player.rating,
        cohort: cohorts.get(player.id) ?? null,
        headToHead: opponents.map((opponentId) => {
          const record = matchups.get(`${player.id}:${opponentId}`);
          return {
            opponentId, wins: record?.wins ?? 0, losses: record?.losses ?? 0,
            draws: record?.draws ?? 0, lastPlayedAt: record?.lastPlayedAt ?? null,
          };
        }),
        checkedIn: checkedIn.has(player.id),
        lastResult: lastResults.get(player.id) ?? null,
        assignedGame: assigned ? {
          id: assigned.id, tableNumber: assigned.tableNumber,
          startedAt: assigned.startedAt, eventId: assigned.eventId,
          opponent: assignedOpponent ? { id: assignedOpponent.id, name: assignedOpponent.name } : null,
        } : null,
      };
    });
  }

  async getPlayer(id: number): Promise<PlayerResource> {
    const row = (await this.db.query(`
      SELECT p.id, p.name, p."scanningIdentifier", p.rating AS "cachedRating", COALESCE((
        SELECT rating FROM "RatingEventResource"
        WHERE "playerId" = p.id ORDER BY id DESC LIMIT 1
      ), 700) AS rating
      FROM "PlayerResource" p WHERE p.id = $1
    `, [id])).rows[0] as unknown as (PlayerResource & { cachedRating: number }) | undefined;
    if (!row) throw new NotFoundError(`Player ${id} was not found.`);
    if (row.cachedRating !== row.rating) {
      throw new Error(`Rating projection divergence for player ${id}: cache ${row.cachedRating}, ledger ${row.rating}.`);
    }
    return {
      id: row.id,
      name: row.name,
      rating: row.rating,
      scanningIdentifier: row.scanningIdentifier,
    };
  }

  async getPlayerByScanningIdentifier(scanningIdentifier: string): Promise<PlayerResource> {
    const identifier = validateScanningIdentifier(scanningIdentifier);
    const row = (await this.db.query(`
      SELECT id
      FROM "PlayerResource"
      WHERE "scanningIdentifier" = $1
        OR ("scanningIdentifier" IS NULL AND CAST(id AS TEXT) = $2)
      LIMIT 1
    `, [identifier, identifier])).rows[0] as { id: number } | undefined;
    if (!row) {
      throw new NotFoundError(`No player is assigned to scanning identifier ${identifier}.`);
    }
    return (await this.getPlayer(row.id));
  }

  async assignPlayerScanningIdentifier(
    id: number,
    scanningIdentifier: string,
    transfer = false,
  ): Promise<{ player: PlayerResource; previousOwner: PlayerResource | null }> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const identifier = validateScanningIdentifier(scanningIdentifier);
    const player = (await tx.getPlayer(id));
    let previousOwner: PlayerResource | null = null;
    try {
      previousOwner = (await tx.getPlayerByScanningIdentifier(identifier));
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }

    if (previousOwner?.id === id) return { player, previousOwner: null };
    if (previousOwner && !transfer) {
      throw new ConflictError(
        `Scanning identifier is already assigned to ${previousOwner.name}.`,
      );
    }

    const previousIdentifier = player.scanningIdentifier ?? String(player.id);

    try {
      if (previousOwner) {
        const temporaryIdentifier = `transfer:${crypto.randomUUID()}`;
        (await tx.db.query(`
          UPDATE "PlayerResource" SET "scanningIdentifier" = $1 WHERE id = $2
        `, [temporaryIdentifier, previousOwner.id]));
        (await tx.db.query(`
          UPDATE "PlayerResource" SET "scanningIdentifier" = $1 WHERE id = $2
        `, [identifier, id]));
        (await tx.db.query(`
          UPDATE "PlayerResource" SET "scanningIdentifier" = $1 WHERE id = $2
        `, [previousIdentifier, previousOwner.id]));
      } else {
        (await tx.db.query(`
          UPDATE "PlayerResource" SET "scanningIdentifier" = $1 WHERE id = $2
        `, [identifier, id]));
      }
      const updated = (await tx.getPlayer(id));
      const updatedPreviousOwner = previousOwner ? (await tx.getPlayer(previousOwner.id)) : null;

      return { player: updated, previousOwner: updatedPreviousOwner };
    } catch (error) {

      if (databaseError(error, '23505')) {
        throw new ConflictError('Scanning identifier is already assigned to another player.');
      }
      throw error;
    }

    });
  }

  async clearPlayerScanningIdentifier(id: number): Promise<PlayerResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const player = (await tx.getPlayer(id));
    if (player.scanningIdentifier === null) return player;
    let fallbackOwner: PlayerResource | null = null;
    try {
      fallbackOwner = (await tx.getPlayerByScanningIdentifier(String(id)));
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    if (fallbackOwner && fallbackOwner.id !== id) {
      throw new ConflictError(
        `Player ${id}'s fallback identifier is assigned to ${fallbackOwner.name}.`,
      );
    }
    (await tx.db.query(`
      UPDATE "PlayerResource" SET "scanningIdentifier" = NULL WHERE id = $1
    `, [id]));
    return (await tx.getPlayer(id));

    });
  }

  async assertRatingProjectionIntegrity(): Promise<void> {
    const divergent = (await this.db.query(`
      SELECT p.id, p.rating AS "cachedRating", COALESCE((
        SELECT rating FROM "RatingEventResource"
        WHERE "playerId" = p.id ORDER BY id DESC LIMIT 1
      ), 700) AS "ledgerRating"
      FROM "PlayerResource" p
      WHERE p.rating <> COALESCE((
        SELECT rating FROM "RatingEventResource"
        WHERE "playerId" = p.id ORDER BY id DESC LIMIT 1
      ), 700)
      ORDER BY p.id LIMIT 1
    `, [])).rows[0] as { id: number; cachedRating: number; ledgerRating: number } | undefined;
    if (divergent) {
      throw new Error(
        `Rating projection divergence for player ${divergent.id}: `
        + `cache ${divergent.cachedRating}, ledger ${divergent.ledgerRating}.`,
      );
    }
  }

  private async ensureBaseline(playerId: number, recordedAt = new Date().toISOString()): Promise<void> {
    (await this.db.query(`
      INSERT INTO "RatingEventResource"(
        "playerId", "previousRating", rating, delta, "recordedAt", reason
      )
      SELECT $1, 700, 700, 0, $2, 'baseline'
      WHERE NOT EXISTS (SELECT 1 FROM "RatingEventResource" WHERE "playerId" = $3)
    `, [playerId, recordedAt, playerId]));
  }

  async upsertPlayer(id: number, rawName: string): Promise<PlayerResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const name = validatePlayerInput(id, rawName);
    const identifierOwner = (await tx.db.query(`
      SELECT id FROM "PlayerResource" WHERE "scanningIdentifier" = $1
    `, [String(id)])).rows[0] as { id: number } | undefined;
    if (identifierOwner && identifierOwner.id !== id) {
      throw new ConflictError(`Player ID ${id} is already used as a scanning identifier.`);
    }


      (await tx.db.query(`
        INSERT INTO "PlayerResource"(id, name) VALUES ($1, $2)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name
      `, [id, name]));
      (await tx.ensureBaseline(id));
      const player = (await tx.getPlayer(id));

      return player;


    });
  }

  async createPlayer(rawName: string): Promise<PlayerResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const name = rawName.trim();
    if (!name || name.length > 80) throw new ValidationError('Player name must contain 1 to 80 characters.');


      const used = new Set(
        (await tx.db.query('SELECT id FROM "PlayerResource" WHERE id BETWEEN 1000 AND 2000', [])).rows
          .map((row) => (row as { id: number }).id),
      );
      for (const { scanningIdentifier } of (await tx.db.query(`
        SELECT "scanningIdentifier" FROM "PlayerResource"
        WHERE "scanningIdentifier" ~ '^[0-9]'
      `, [])).rows as unknown as Array<{ scanningIdentifier: string }>) {
        if (/^\d+$/.test(scanningIdentifier)) used.add(Number(scanningIdentifier));
      }
      const available = Array.from({ length: 1001 }, (_, index) => index + 1000)
        .filter((id) => !used.has(id));
      if (available.length === 0) {
        throw new ConflictError('No player IDs are available in the 1000–2000 range.');
      }

      const index = (await tx.randomIndex(available.length));
      if (!Number.isInteger(index) || index < 0 || index >= available.length) {
        throw new Error('Random index source returned an out-of-range value.');
      }
      const id = available[index];
      (await tx.db.query('INSERT INTO "PlayerResource"(id, name) VALUES ($1, $2)', [id, name]));
      (await tx.ensureBaseline(id));

      return { id, name, rating: INITIAL_RATING, scanningIdentifier: null };


    });
  }

  async updatePlayerName(id: number, rawName: string): Promise<PlayerResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const name = validatePlayerInput(id, rawName);
    const player = (await tx.getPlayer(id));
    if (player.name === name) return player;
    (await tx.db.query('UPDATE "PlayerResource" SET name = $1 WHERE id = $2', [name, id]));
    return { ...player, name };

    });
  }

  async deletePlayer(id: number): Promise<PlayerResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    try {
      const player = (await tx.getPlayer(id));
      const gameReference = (await tx.db.query(`
        SELECT 1 FROM "GameResource"
        WHERE "blackPlayerId" = $1 OR "whitePlayerId" = $2
        LIMIT 1
      `, [id, id])).rows[0];
      const history = (await tx.db.query(`
        SELECT COUNT(*) AS count,
               SUM(CASE WHEN reason = 'baseline' THEN 1 ELSE 0 END) AS baselines
        FROM "RatingEventResource" WHERE "playerId" = $1
      `, [id])).rows[0] as { count: number; baselines: number };
      if (gameReference || history.count !== 1 || history.baselines !== 1) {
        throw new ConflictError(
          `Player ${id} cannot be deleted because it has game references or non-baseline rating history.`,
        );
      }
      (await tx.db.query(`
        DELETE FROM "RatingEventResource" WHERE "playerId" = $1 AND reason = 'baseline'
      `, [id]));
      (await tx.db.query('DELETE FROM "PlayerResource" WHERE id = $1', [id]));

      return player;
    } catch (error) {

      if (databaseError(error, '23503')) {
        throw new ConflictError(
          `Player ${id} cannot be deleted while referenced by immutable game or rating history.`,
        );
      }
      throw error;
    }

    });
  }

  async listGames(): Promise<GameResource[]> {
    return (await this.db.query(`SELECT id, "tableNumber", "createdAt", "blackPlayerId", "whitePlayerId", "finishedAt", result,
              "cancelledAt", "cancellationReason", "eventId", "startedAt"
       FROM "GameResource" ORDER BY CASE WHEN result IS NULL AND "cancelledAt" IS NULL THEN 0 ELSE 1 END, "tableNumber"`, [])).rows.map(gameRow);
  }

  async listJoinedGames(
    result: 'ongoing' | 'finished' = 'ongoing',
    limit?: number,
    eventId?: number,
    gameId?: number,
  ): Promise<JoinedChessGame[]> {
    (await this.assertRatingProjectionIntegrity());
    const statusWhere = result === 'ongoing'
      ? 'g.result IS NULL AND g."cancelledAt" IS NULL'
      : '(g.result IS NOT NULL OR g."cancelledAt" IS NOT NULL)';
    const conditions = [statusWhere];
    const parameters: number[] = [];
    if (eventId !== undefined) {
      parameters.push(eventId);
      conditions.push(`g."eventId" = $${parameters.length}`);
    }
    if (gameId !== undefined) {
      parameters.push(gameId);
      conditions.push(`g.id = $${parameters.length}`);
    }
    const where = conditions.join(' AND ');
    const order = result === 'ongoing'
      ? 'g."tableNumber"'
      : 'COALESCE(g."cancelledAt", g."finishedAt", g."createdAt") DESC, g.id DESC';
    const limitSql = limit === undefined ? '' : ` LIMIT $${parameters.push(limit)}`;
    return (await this.db.query(`
      SELECT
        g.id, g."tableNumber", g."createdAt", g."finishedAt", g.result,
        g."cancelledAt", g."cancellationReason", g."eventId", g."startedAt",
        g."blackPlayerId", g."whitePlayerId",
        CASE
          WHEN g."cancelledAt" IS NOT NULL THEN 0
          WHEN g.result IS NULL THEN 1
          WHEN NOT EXISTS (
            SELECT 1 FROM "GameResource" AS later
            WHERE later."cancelledAt" IS NULL AND later.result IS NOT NULL
              AND (later."whitePlayerId" = g."whitePlayerId" OR later."blackPlayerId" = g."whitePlayerId")
              AND (later."finishedAt" > g."finishedAt" OR (later."finishedAt" = g."finishedAt" AND later.id > g.id))
          ) AND NOT EXISTS (
            SELECT 1 FROM "GameResource" AS later
            WHERE later."cancelledAt" IS NULL AND later.result IS NOT NULL
              AND (later."whitePlayerId" = g."blackPlayerId" OR later."blackPlayerId" = g."blackPlayerId")
              AND (later."finishedAt" > g."finishedAt" OR (later."finishedAt" = g."finishedAt" AND later.id > g.id))
          ) THEN 1
          ELSE 0
        END AS "canCancel",
        black.name AS "blackPlayerName", black.rating AS "blackPlayerRating",
        white.name AS "whitePlayerName", white.rating AS "whitePlayerRating",
        COALESCE(blackEvent."previousRating", black.rating) AS "blackStartingRating",
        COALESCE(whiteEvent."previousRating", white.rating) AS "whiteStartingRating",
        blackEvent.delta AS "blackRatingDelta",
        whiteEvent.delta AS "whiteRatingDelta"
      FROM "GameResource" AS g
      LEFT JOIN "PlayerResource" AS black ON black.id = g."blackPlayerId"
      LEFT JOIN "PlayerResource" AS white ON white.id = g."whitePlayerId"
      LEFT JOIN "RatingEventResource" AS blackEvent
        ON blackEvent."gameId" = g.id AND blackEvent."playerId" = g."blackPlayerId"
        AND blackEvent.reason = 'game'
      LEFT JOIN "RatingEventResource" AS whiteEvent
        ON whiteEvent."gameId" = g.id AND whiteEvent."playerId" = g."whitePlayerId"
        AND whiteEvent.reason = 'game'
      WHERE ${where}
      ORDER BY ${order}${limitSql}
    `, [...parameters])).rows.map((row) => {
      const value = row as unknown as GameResource & {
        blackPlayerName: string | null;
        blackPlayerRating: number | null;
        whitePlayerName: string | null;
        whitePlayerRating: number | null;
        blackStartingRating: number | null;
        whiteStartingRating: number | null;
        blackRatingDelta: number | null;
        whiteRatingDelta: number | null;
        canCancel: number;
      };
      return {
        id: value.id,
        tableNumber: value.tableNumber,
        createdAt: value.createdAt,
        startedAt: value.startedAt,
        blackPlayerId: value.blackPlayerId,
        whitePlayerId: value.whitePlayerId,
        finishedAt: value.finishedAt,
        result: value.result,
        cancelledAt: value.cancelledAt,
        cancellationReason: value.cancellationReason,
        eventId: value.eventId,
        canCancel: value.canCancel === 1,
        blackStartingRating: value.blackStartingRating,
        whiteStartingRating: value.whiteStartingRating,
        blackRatingDelta: value.blackRatingDelta,
        whiteRatingDelta: value.whiteRatingDelta,
        blackPlayer: value.blackPlayerId === null
          ? null : {
            id: value.blackPlayerId,
            name: value.blackPlayerName as string,
            rating: value.blackPlayerRating as number,
          },
        whitePlayer: value.whitePlayerId === null
          ? null : {
            id: value.whitePlayerId,
            name: value.whitePlayerName as string,
            rating: value.whitePlayerRating as number,
          },
      };
    });
  }

  async getGame(id: number): Promise<GameResource> {
    const row = (await this.db.query(`SELECT id, "tableNumber", "createdAt", "blackPlayerId", "whitePlayerId", "finishedAt", result,
              "cancelledAt", "cancellationReason", "eventId", "startedAt"
       FROM "GameResource" WHERE id = $1`, [id])).rows[0];
    if (!row) throw new NotFoundError(`Game ${id} was not found.`);
    return gameRow(row);
  }

  async createGame(blackPlayerId: number, whitePlayerId: number, eventId?: number | null): Promise<GameResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    if (blackPlayerId === whitePlayerId) {
      throw new ValidationError('Black and white players must differ.');
    }

    try {
      const table = (await tx.db.query(`
        SELECT candidate AS "tableNumber"
        FROM (
          SELECT 1 AS candidate
          UNION ALL
          SELECT "tableNumber" + 1 FROM "GameResource" WHERE result IS NULL AND "cancelledAt" IS NULL
        )
        WHERE NOT EXISTS (
          SELECT 1 FROM "GameResource" WHERE "tableNumber" = candidate AND result IS NULL AND "cancelledAt" IS NULL
        )
        ORDER BY candidate
        LIMIT 1
      `, [])).rows[0] as { tableNumber: number };
      const resolvedEventId = (await tx.resolveEventId(eventId));
      if (resolvedEventId !== null) {
        (await tx.assertSessionAssignment(resolvedEventId, blackPlayerId));
        (await tx.assertSessionAssignment(resolvedEventId, whitePlayerId));
      }
      const result = (await tx.db.query(`INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId", "eventId")
         VALUES ($1, $2, $3, $4, $5) RETURNING id`, [table.tableNumber, new Date().toISOString(), blackPlayerId, whitePlayerId, resolvedEventId]));
      const game = (await tx.getGame(Number(result.rows[0].id)));
      if (resolvedEventId !== null) {
        for (const [playerId, side] of [[blackPlayerId, 'black'], [whitePlayerId, 'white']] as const) {
          (await tx.ensureSessionPairingCohort(resolvedEventId, playerId));
          (await tx.recordCheckIn(resolvedEventId, playerId, game.createdAt, game.id, 'paired', side));
        }
      }

      return game;
    } catch (error) {

      if (databaseError(error, '23503')) {
        throw new NotFoundError('Both black and white players must exist.');
      }
      if (databaseError(error, '23505', 'ongoing_game_seats_pkey')) {
        throw new ConflictError('A player already belongs to an ongoing game.');
      }
      throw error;
    }

    });
  }

  async createEmptyGame(
    now: () => string = () => new Date().toISOString(),
    eventId?: number | null,
  ): Promise<JoinedChessGame> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);

      const createdAt = now();
      if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
        throw new Error('Clock source returned an invalid ISO timestamp.');
      }
      const resolvedEventId = (await tx.resolveEventId(eventId));
      if (resolvedEventId !== null && !(await tx.getClubSession(resolvedEventId)).active) {
        throw new ConflictError('Cannot create a game in a closed Club Session.');
      }
      const result = (await tx.db.query(`
        INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId", "eventId")
        VALUES ($1, $2, NULL, NULL, $3)
       RETURNING id`, [await tx.lowestAvailableTable(), createdAt, resolvedEventId]));
      const game = (await tx.getJoinedGame(Number(result.rows[0].id)));

      return game;


    });
  }

  async checkInPlayer(
    player: Pick<PlayerResource, 'id' | 'name'>,
    rng: (maxExclusive: number) => number = randomInt,
    now: () => string = () => new Date().toISOString(),
    eventId?: number,
  ): Promise<CheckInResult> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const name = validatePlayerInput(player.id, player.name);


      const checkedInAt = now();
      if (typeof checkedInAt !== 'string' || Number.isNaN(Date.parse(checkedInAt))) {
        throw new Error('Clock source returned an invalid ISO timestamp.');
      }
      (await tx.db.query(`
        INSERT INTO "PlayerResource"(id, name) VALUES ($1, $2)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name
      `, [player.id, name]));
      (await tx.ensureBaseline(player.id, checkedInAt));
      const activeEventId = (await tx.resolveEventId(eventId));
      if (activeEventId !== null) {
        if (!(await tx.getClubSession(activeEventId)).active) {
          throw new ConflictError('Cannot check a player into a closed Club Session.');
        }
        (await tx.ensureSessionPairingCohort(activeEventId, player.id));
        (await tx.db.query(`
          INSERT INTO "CheckInResource"("eventId", "playerId", "checkedInAt")
          VALUES ($1, $2, $3)
          ON CONFLICT DO NOTHING
         RETURNING id`, [activeEventId, player.id, checkedInAt]));
        (await tx.db.query(`
          UPDATE "CheckInResource"
          SET "checkedInAt" = CASE WHEN "checkedOutAt" IS NOT NULL THEN $1 ELSE "checkedInAt" END,
            "checkedOutAt" = NULL
          WHERE "eventId" = $2 AND "playerId" = $3
        `, [checkedInAt, activeEventId, player.id]));
      }

      const existing = (await tx.db.query(`
        SELECT id, "blackPlayerId", "whitePlayerId", "eventId"
        FROM "GameResource"
        WHERE result IS NULL AND "cancelledAt" IS NULL AND ("blackPlayerId" = $1 OR "whitePlayerId" = $2)
        LIMIT 1
      `, [player.id, player.id])).rows[0] as {
        id: number; blackPlayerId: number | null; whitePlayerId: number | null; eventId: number | null
      } | undefined;
      if (existing) {
        if (existing.eventId !== activeEventId
          && (eventId !== undefined || existing.eventId !== null)) {
          throw new ConflictError('This player already has an unfinished game in another session.');
        }
        if (existing.eventId === null && activeEventId !== null) {
          (await tx.db.query('UPDATE "GameResource" SET "eventId" = $1 WHERE id = $2', [activeEventId, existing.id]));
        }
        const side: CheckInSide = existing.blackPlayerId === player.id ? 'black' : 'white';
        const game = (await tx.getJoinedGame(existing.id));
        const checkIn = (await tx.recordCheckIn(
          activeEventId, player.id, checkedInAt, game.id, 'already-checked-in', side,
        ));

        return { status: 'already-checked-in', game, side, checkIn };
      }

      const waiting = activeEventId === null
        ? (await tx.db.query(`
          SELECT id, "blackPlayerId", "whitePlayerId"
          FROM "GameResource"
          WHERE result IS NULL AND "cancelledAt" IS NULL
            AND "startedAt" IS NULL
            AND "eventId" IS NULL
            AND ("blackPlayerId" IS NULL) <> ("whitePlayerId" IS NULL)
          ORDER BY "createdAt" ASC, id ASC
          LIMIT 1
        `, [])).rows[0]
        : (await tx.findClubSessionPairing(activeEventId, player.id, true));
      const typedWaiting = waiting as {
        id: number | null; blackPlayerId: number | null; whitePlayerId: number | null
      } | undefined;
      if (typedWaiting?.id === null && activeEventId !== null) {
        if (typedWaiting.whitePlayerId === null) throw new Error('Session pairing has no opponent.');
        const created = (await tx.createSessionPairing(activeEventId, player.id, typedWaiting.whitePlayerId, checkedInAt, rng));
        const game = (await tx.getJoinedGame(created.id));
        const side: CheckInSide = game.blackPlayerId === player.id ? 'black' : 'white';
        const checkIn = (await tx.recordCheckIn(activeEventId, player.id, checkedInAt, game.id, 'paired', side));

        return { status: 'paired', game, side, checkIn };
      }
      if (typedWaiting && typedWaiting.id !== null) {
        const side: CheckInSide = typedWaiting.blackPlayerId === null ? 'black' : 'white';
        (await tx.db.query(`UPDATE "GameResource" SET ${side === 'black' ? '"blackPlayerId"' : '"whitePlayerId"'} = $1 WHERE id = $2`, [player.id, typedWaiting.id]));
        const game = (await tx.getJoinedGame(typedWaiting.id));
        const checkIn = (await tx.recordCheckIn(
          activeEventId, player.id, checkedInAt, game.id, 'paired', side,
        ));
        (await tx.db.query(`
          UPDATE "CheckInResource" SET placement = 'paired'
          WHERE "gameId" = $1 AND "checkedOutAt" IS NULL
        `, [game.id]));

        return { status: 'paired', game, side, checkIn };
      }

      const empty = (await tx.db.query(`
        SELECT id
        FROM "GameResource"
        WHERE result IS NULL AND "cancelledAt" IS NULL
          AND "startedAt" IS NULL
          AND ("eventId" IS NOT DISTINCT FROM $1::integer OR ("eventId" IS NULL AND $2::integer IS NOT NULL AND $3 = 1))
          AND "blackPlayerId" IS NULL AND "whitePlayerId" IS NULL
        ORDER BY CASE WHEN "eventId" IS NOT DISTINCT FROM $4::integer THEN 0 ELSE 1 END,
          "tableNumber" ASC, "createdAt" ASC, id ASC
        LIMIT 1
      `, [activeEventId, activeEventId, eventId === undefined ? 1 : 0, activeEventId])).rows[0] as { id: number } | undefined;
      const sideIndex = rng(2);
      if (sideIndex !== 0 && sideIndex !== 1) {
        throw new Error('Random side source must return 0 or 1.');
      }
      const side: CheckInSide = sideIndex === 0 ? 'black' : 'white';
      if (empty) {
        (await tx.db.query(`UPDATE "GameResource"
           SET ${side === 'black' ? '"blackPlayerId"' : '"whitePlayerId"'} = $1,
               "eventId" = COALESCE("eventId", $2)
           WHERE id = $3`, [player.id, activeEventId, empty.id]));
        const game = (await tx.getJoinedGame(empty.id));
        const checkIn = (await tx.recordCheckIn(
          activeEventId, player.id, checkedInAt, game.id, 'waiting', side,
        ));

        return { status: 'waiting', game, side, checkIn };
      }

      const table = (await tx.lowestAvailableTable());
      const createdAt = now();
      if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
        throw new Error('Clock source returned an invalid ISO timestamp.');
      }
      const result = (await tx.db.query(`
        INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId", "eventId")
        VALUES ($1, $2, $3, $4, $5)
       RETURNING id`, [table, createdAt, side === 'black' ? player.id : null, side === 'white' ? player.id : null, activeEventId]));
      const game = (await tx.getJoinedGame(Number(result.rows[0].id)));
      const checkIn = (await tx.recordCheckIn(
        activeEventId, player.id, checkedInAt, game.id, 'waiting', side,
      ));

      return { status: 'waiting', game, side, checkIn };


    });
  }

  async checkOutPlayer(eventId: number, playerId: number, now = () => new Date().toISOString()): Promise<CheckIn> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);

      if (!(await tx.getClubSession(eventId)).active) throw new ConflictError('This Club Session is closed.');
      const attendance = (await tx.listCheckIns(eventId, playerId))[0];
      if (!attendance) throw new NotFoundError('This player has not checked into tx Club Session.');
      if (attendance.checkedOutAt !== null) {

        return attendance;
      }
      const game = (await tx.db.query(`
        SELECT * FROM "GameResource"
        WHERE result IS NULL AND "cancelledAt" IS NULL AND ("blackPlayerId" = $1 OR "whitePlayerId" = $2)
        LIMIT 1
      `, [playerId, playerId])).rows[0] as GameResource | undefined;
      if (game?.startedAt) throw new ConflictError(`Finish or cancel Table ${game.tableNumber} before checking tx player out.`);
      if (game?.eventId === eventId) {
        const remaining = (await tx.updateGameSeatInTransaction(
          game.id, game.blackPlayerId === playerId ? 'black' : 'white', null,
        ));
        if (remaining.blackPlayerId === null && remaining.whitePlayerId === null) {
          (await tx.cancelGameInTransaction(game.id, null, now));
        }
      }
      const checkedOutAt = now();
      if (typeof checkedOutAt !== 'string' || Number.isNaN(Date.parse(checkedOutAt))) {
        throw new Error('Clock source returned an invalid ISO timestamp.');
      }
      (await tx.db.query(`
        UPDATE "CheckInResource" SET "checkedOutAt" = $1, "gameId" = NULL, placement = NULL, side = NULL
        WHERE id = $2
      `, [checkedOutAt, attendance.id]));
      const checkedOut = (await tx.getCheckIn(attendance.id));

      return checkedOut;


    });
  }

  private async assertSessionAssignment(eventId: number, playerId: number): Promise<void> {
    if (!(await this.getClubSession(eventId)).active) throw new ConflictError('This Club Session is closed.');
    const attendance = (await this.listCheckIns(eventId, playerId))[0];
    if (attendance?.checkedOutAt != null) {
      throw new ConflictError(`${(await this.getPlayer(playerId)).name} is checked out of this Club Session. Check them in before assigning another game.`);
    }
  }

  private async recordCheckIn(
      eventId: number | null,
      playerId: number,
      checkedInAt: string,
      gameId: number,
      placement: CheckInResult['status'],
      side: CheckInSide,
    ): Promise<CheckIn> {
      const existing = (await this.db.query(`
        SELECT id FROM "CheckInResource"
        WHERE "playerId" = $1 AND (
          ($2::integer IS NOT NULL AND "eventId" = $3)
          OR ($4::integer IS NULL AND "eventId" IS NULL AND "gameId" = $5)
        )
        ORDER BY id LIMIT 1
      `, [playerId, eventId, eventId, eventId, gameId])).rows[0] as { id: number } | undefined;
      let id = existing?.id;
      if (id === undefined) {
        const inserted = (await this.db.query(`
          INSERT INTO "CheckInResource"(
            "eventId", "playerId", "checkedInAt", "gameId", placement, side
          ) VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`, [eventId, playerId, checkedInAt, gameId, placement, side]));
        id = Number(inserted.rows[0].id);
      } else {
        (await this.db.query(`
          UPDATE "CheckInResource"
          SET "gameId" = $1,
              placement = CASE WHEN "gameId" = $2 THEN COALESCE(placement, $3) ELSE $4 END,
              side = $5
          WHERE id = $6
        `, [gameId, gameId, placement, placement, side, id]));
      }
      return (await this.getCheckIn(id));
  }

  private async ensureSessionPairingCohort(eventId: number, playerId: number): Promise<void> {
    (await ensurePairingCohort(this.db, eventId, (await this.getPlayer(playerId))));
  }

  private async findClubSessionPairing(
    eventId: number,
    playerId: number,
    includeAvailable = false,
  ): Promise<{ id: number | null; blackPlayerId: number | null; whitePlayerId: number | null } | undefined> {
    return (await this.db.query(`
      WITH completed AS (
        SELECT "blackPlayerId", "whitePlayerId", result
        FROM "GameResource"
        WHERE "eventId" = $1 AND result IS NOT NULL AND "cancelledAt" IS NULL
      ),
      records AS (
        SELECT p."playerId",
          COUNT(c.result) AS "gamesPlayed",
          COALESCE(SUM(CASE
            WHEN c."blackPlayerId" = p."playerId" AND c.result = '0-1' THEN 1
            WHEN c."whitePlayerId" = p."playerId" AND c.result = '1-0' THEN 1
            WHEN c."blackPlayerId" = p."playerId" AND c.result = '1-0' THEN -1
            WHEN c."whitePlayerId" = p."playerId" AND c.result = '0-1' THEN -1
            ELSE 0
          END), 0) AS score
        FROM "PairingCohortResource" AS p
        LEFT JOIN completed AS c
          ON c."blackPlayerId" = p."playerId" OR c."whitePlayerId" = p."playerId"
        WHERE p."eventId" = $2
        GROUP BY p."playerId"
      ),
      candidates AS (
        SELECT g.id, g."blackPlayerId", g."whitePlayerId", g."createdAt",
          CASE WHEN g."blackPlayerId" IS NULL THEN g."whitePlayerId" ELSE g."blackPlayerId" END AS "opponentId"
        FROM "GameResource" AS g
        WHERE g."eventId" = $3
          AND g.result IS NULL AND g."cancelledAt" IS NULL AND g."startedAt" IS NULL
          AND (g."blackPlayerId" IS NULL) <> (g."whitePlayerId" IS NULL)
        UNION ALL
        SELECT NULL, NULL, attendance."playerId", attendance."checkedInAt", attendance."playerId"
        FROM "CheckInResource" AS attendance
        WHERE attendance."eventId" = $4 AND attendance."checkedOutAt" IS NULL
          AND attendance."playerId" <> $5 AND $6 = 1
          AND NOT EXISTS (
            SELECT 1 FROM "GameResource" AS busy
            WHERE busy.result IS NULL AND busy."cancelledAt" IS NULL
              AND (busy."blackPlayerId" = attendance."playerId" OR busy."whitePlayerId" = attendance."playerId")
          )
      )
      SELECT candidate.id, candidate."blackPlayerId", candidate."whitePlayerId"
      FROM candidates AS candidate
      INNER JOIN "PairingCohortResource" AS incomingCohort
        ON incomingCohort."eventId" = $7 AND incomingCohort."playerId" = $8
      INNER JOIN "PairingCohortResource" AS opponentCohort
        ON opponentCohort."eventId" = incomingCohort."eventId"
        AND opponentCohort."playerId" = candidate."opponentId"
        AND opponentCohort.cohort = incomingCohort.cohort
      INNER JOIN records AS incomingRecord ON incomingRecord."playerId" = $9
      INNER JOIN records AS opponentRecord ON opponentRecord."playerId" = candidate."opponentId"
      INNER JOIN "CheckInResource" AS opponentAttendance
        ON opponentAttendance."eventId" = $10 AND opponentAttendance."playerId" = candidate."opponentId"
        AND opponentAttendance."checkedOutAt" IS NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM completed AS prior
        WHERE (prior."blackPlayerId" = $11 AND prior."whitePlayerId" = candidate."opponentId")
           OR (prior."whitePlayerId" = $12 AND prior."blackPlayerId" = candidate."opponentId")
      )
      ORDER BY CASE WHEN candidate.id IS NULL THEN 1 ELSE 0 END, CASE
        WHEN incomingRecord."gamesPlayed" = 0 THEN 0
        WHEN SIGN(incomingRecord.score) = SIGN(opponentRecord.score) THEN 0
        ELSE 1
      END,
      candidate."createdAt" ASC, candidate.id ASC, candidate."opponentId" ASC
      LIMIT 1
    `, [eventId, eventId, eventId, eventId, playerId, includeAvailable ? 1 : 0, eventId, playerId, playerId, eventId, playerId, playerId])).rows[0] as {
      id: number | null;
      blackPlayerId: number | null;
      whitePlayerId: number | null;
    } | undefined;
  }

  private async createSessionPairing(
    eventId: number, playerId: number, opponentId: number, createdAt: string, rng = randomInt,
  ): Promise<GameResource> {
    (await this.assertSessionAssignment(eventId, playerId));
    (await this.assertSessionAssignment(eventId, opponentId));
    const side = rng(2);
    if (side !== 0 && side !== 1) throw new Error('Random side source must return 0 or 1.');
    const blackPlayerId = side === 0 ? playerId : opponentId;
    const whitePlayerId = side === 0 ? opponentId : playerId;
    const inserted = (await this.db.query(`
      INSERT INTO "GameResource"("tableNumber", "createdAt", "blackPlayerId", "whitePlayerId", "eventId")
      VALUES ($1, $2, $3, $4, $5)
     RETURNING id`, [(await this.lowestAvailableTable()), createdAt, blackPlayerId, whitePlayerId, eventId]));
    const gameId = Number(inserted.rows[0].id);
    (await this.recordCheckIn(eventId, blackPlayerId, createdAt, gameId, 'paired', 'black'));
    (await this.recordCheckIn(eventId, whitePlayerId, createdAt, gameId, 'paired', 'white'));
    return (await this.getGame(gameId));
  }

  private async pairAvailableSessionPlayers(eventId: number): Promise<void> {
    if (!(await this.getClubSession(eventId)).active) return;
    const available = (await this.db.query(`
      SELECT attendance."playerId" FROM "CheckInResource" AS attendance
      WHERE attendance."eventId" = $1 AND attendance."checkedOutAt" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "GameResource" AS game WHERE game.result IS NULL AND game."cancelledAt" IS NULL
            AND (game."blackPlayerId" = attendance."playerId" OR game."whitePlayerId" = attendance."playerId")
        )
      ORDER BY attendance."checkedInAt", attendance.id
    `, [eventId])).rows as Array<{ playerId: number }>;
    for (const { playerId } of available) {
      if ((await this.db.query(`
        SELECT 1 FROM "GameResource" WHERE result IS NULL AND "cancelledAt" IS NULL
          AND ("blackPlayerId" = $1 OR "whitePlayerId" = $2)
      `, [playerId, playerId])).rows[0]) continue;
      const candidate = (await this.findClubSessionPairing(eventId, playerId, true));
      if (!candidate) continue;
      const side: CheckInSide = candidate.blackPlayerId === null ? 'black' : 'white';
      if (candidate.id !== null) {
        (await this.updateGameSeatInTransaction(candidate.id, side, playerId));
      } else {
        const opponentId = candidate.whitePlayerId;
        if (opponentId === null) throw new Error('Automatic pairing has no opponent.');
        (await this.createSessionPairing(eventId, playerId, opponentId, new Date().toISOString()));
      }
    }
  }

  private async lowestAvailableTable(): Promise<number> {
    const row = (await this.db.query(`
      SELECT candidate AS "tableNumber"
      FROM (
        SELECT 1 AS candidate
        UNION ALL
        SELECT "tableNumber" + 1 FROM "GameResource" WHERE result IS NULL AND "cancelledAt" IS NULL
      )
      WHERE NOT EXISTS (
        SELECT 1 FROM "GameResource" WHERE "tableNumber" = candidate AND result IS NULL AND "cancelledAt" IS NULL
      )
      ORDER BY candidate
      LIMIT 1
    `, [])).rows[0] as { tableNumber: number };
    return row.tableNumber;
  }

  private async resolveEventId(eventId: number | null | undefined): Promise<number | null> {
    if (eventId === null) return null;
    if (eventId !== undefined) {
      const exists = (await this.db.query(`
        SELECT 1 FROM "ClubSessionResource"
        WHERE id = $1 AND type = 'club-session' AND "deletedAt" IS NULL
      `, [eventId])).rows[0];
      if (!exists) throw new NotFoundError(`Club session ${eventId} was not found.`);
      return eventId;
    }
    const active = (await this.db.query(`
      SELECT id FROM "ClubSessionResource"
      WHERE type = 'club-session' AND active = 1 AND "deletedAt" IS NULL
    `, [])).rows[0] as { id: number } | undefined;
    return active?.id ?? null;
  }

  private async getJoinedGame(id: number): Promise<JoinedChessGame> {
    const game = (await this.listJoinedGames('ongoing')).find((candidate) => candidate.id === id);
    if (!game) throw new Error(`Game ${id} disappeared during check-in.`);
    return game;
  }

  async getGameDetails(id: number): Promise<JoinedChessGame> {
    const game = (await this.getGame(id));
    const joined = (await this.listJoinedGames(
      game.result !== null || game.cancelledAt !== null ? 'finished' : 'ongoing',
      undefined, undefined, id,
    ))[0];
    if (!joined) throw new NotFoundError(`Game ${id} was not found.`);
    return joined;
  }

  async deleteGame(id: number, overrideStarted = false): Promise<GameResource> {
    return (await this.cancelGame(id, undefined, undefined, overrideStarted));
  }

  async updateGameSeat(id: number, side: CheckInSide, playerId: number | null, overrideStarted = false): Promise<GameResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    if (side !== 'black' && side !== 'white') throw new ValidationError('Side must be black or white.');
    if (playerId !== null && (!Number.isInteger(playerId) || playerId < 1000 || playerId > 2000)) {
      throw new ValidationError('"playerId" must be null or an integer between 1000 and 2000.');
    }

    try {
      const updated = (await tx.updateGameSeatInTransaction(id, side, playerId, overrideStarted));

      return updated;
    } catch (error) {

      if (databaseError(error, '23505', 'ongoing_game_seats_pkey')) {
        throw new ConflictError('Replacement player already belongs to another ongoing game.');
      }
      throw error;
    }

    });
  }

  async updateGameResource(
    id: number,
    update: GameResourceUpdate,
    now = () => new Date().toISOString(),
  ): Promise<GameResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const cancellationReason = update.cancellationReason?.trim() || null;
    if (cancellationReason && cancellationReason.length > 500) {
      throw new ValidationError('Cancellation reason must be at most 500 characters.');
    }
    if (update.swapSides && (update.blackPlayerId !== undefined || update.whitePlayerId !== undefined)) {
      throw new ValidationError('Switching sides cannot be combined with replacement seat assignments.');
    }

    try {
      if (update.swapSides) {
        const game = (await tx.getGame(id));
        if (game.result !== null || game.cancelledAt !== null) {
          throw new ConflictError('Only a non-cancelled unfinished game can switch sides.');
        }
        if (game.blackPlayerId === null && game.whitePlayerId === null) {
          throw new ConflictError('At least one player must be seated before switching sides.');
        }
        tx.assertStartedConsent(game, update.overrideStarted ?? false);
        if (game.eventId !== null && !(await tx.getClubSession(game.eventId)).active) {
          throw new ConflictError('Cannot switch sides in a closed Club Session.');
        }
        (await tx.db.query(`
          UPDATE "GameResource" SET "blackPlayerId" = "whitePlayerId", "whitePlayerId" = "blackPlayerId" WHERE id = $1
        `, [id]));
        (await tx.db.query(`
          UPDATE "CheckInResource" SET side = CASE WHEN "playerId" = $1 THEN 'white' ELSE 'black' END
          WHERE "gameId" = $2 AND "playerId" IN ($3, $4)
        `, [game.blackPlayerId, id, game.blackPlayerId, game.whitePlayerId]));
      }
      if (update.blackPlayerId !== undefined) {
        (await tx.updateGameSeatInTransaction(id, 'black', update.blackPlayerId, update.overrideStarted));
      }
      if (update.whitePlayerId !== undefined) {
        (await tx.updateGameSeatInTransaction(id, 'white', update.whitePlayerId, update.overrideStarted));
      }
      let game = (await tx.getGame(id));
      if (update.start !== undefined) {
        if (game.result || game.cancelledAt) {
          throw new ConflictError('Only a non-cancelled unfinished game can change between Paired and Playing.');
        }
        if (update.start && (game.blackPlayerId === null || game.whitePlayerId === null)) {
          throw new ConflictError('Both seats must be occupied in an unfinished game before starting.');
        }
        if (!update.start) {
          (await tx.db.query('UPDATE "GameResource" SET "startedAt" = NULL WHERE id = $1', [id]));
          game = (await tx.getGame(id));
        } else if (!game.startedAt) {
          const startedAt = now();
          if (typeof startedAt !== 'string' || Number.isNaN(Date.parse(startedAt))) {
            throw new Error('Clock source returned an invalid ISO timestamp.');
          }
          (await tx.db.query('UPDATE "GameResource" SET "startedAt" = $1 WHERE id = $2', [startedAt, id]));
          game = (await tx.getGame(id));
        }
      }
      if (update.result !== undefined) {
        const finishedAt = now();
        if (typeof finishedAt !== 'string' || Number.isNaN(Date.parse(finishedAt))) {
          throw new Error('Clock source returned an invalid ISO timestamp.');
        }
        game = (await tx.finalizeGameInTransaction(id, update.result, finishedAt));
      }
      if (update.cancel) {
        game = (await tx.cancelGameInTransaction(id, cancellationReason, now, update.overrideStarted));
      }

      return game;
    } catch (error) {

      if (databaseError(error, '23505', 'ongoing_game_seats_pkey')) {
        throw new ConflictError('Replacement player already belongs to another ongoing game.');
      }
      throw error;
    }

    });
  }

  private async updateGameSeatInTransaction(
    id: number,
    side: CheckInSide,
    playerId: number | null,
    overrideStarted = false,
  ): Promise<GameResource> {
    const game = (await this.getGame(id));
    if (game.result !== null || game.cancelledAt !== null) {
      throw new ConflictError('Only a non-cancelled unfinished game can have a seat changed.');
    }
    const opponentId = side === 'black' ? game.whitePlayerId : game.blackPlayerId;
    const currentId = side === 'black' ? game.blackPlayerId : game.whitePlayerId;
    if (currentId === playerId) return game;
    this.assertStartedConsent(game, overrideStarted);
    let sourceId: number | null = null;
    if (playerId !== null) {
      (await this.getPlayer(playerId));
      if (playerId === opponentId) throw new ValidationError('A player cannot occupy both seats.');
      if (game.eventId !== null) (await this.assertSessionAssignment(game.eventId, playerId));
      if (game.eventId !== null && !(await this.getClubSession(game.eventId)).active) {
        throw new ConflictError('Cannot check a player into a closed Club Session.');
      }
      const existing = (await this.db.query(`
        SELECT * FROM "GameResource"
        WHERE result IS NULL AND "cancelledAt" IS NULL
          AND ("blackPlayerId" = $1 OR "whitePlayerId" = $2)
        LIMIT 1
      `, [playerId, playerId])).rows[0] as GameResource | undefined;
      if (existing && existing.id !== game.id) {
        if (existing.eventId !== game.eventId) {
          throw new ConflictError('Players can only move between tables in the same event.');
        }
        this.assertStartedConsent(existing, overrideStarted);
        sourceId = existing.id;
        (await this.db.query(`
          UPDATE "GameResource" SET ${existing.blackPlayerId === playerId ? '"blackPlayerId"' : '"whitePlayerId"'} = NULL
          WHERE id = $1
        `, [existing.id]));
        (await this.db.query(`
          UPDATE "CheckInResource" SET "gameId" = NULL, placement = NULL, side = NULL
          WHERE "gameId" = $1 AND "playerId" = $2
        `, [existing.id, playerId]));
      }
    }
    (await this.db.query(`
      UPDATE "GameResource"
      SET ${side === 'black' ? '"blackPlayerId"' : '"whitePlayerId"'} = $1
      WHERE id = $2
    `, [playerId, id]));
    if (currentId !== null) {
      (await this.db.query(`
        UPDATE "CheckInResource" SET "gameId" = NULL, placement = NULL, side = NULL
        WHERE "gameId" = $1 AND "playerId" = $2
      `, [id, currentId]));
    }
    if (playerId !== null) {
      if (game.eventId !== null) (await this.ensureSessionPairingCohort(game.eventId, playerId));
      const checkIn = (await this.recordCheckIn(game.eventId, playerId, new Date().toISOString(), id,
        opponentId === null ? 'waiting' : 'paired', side));
      (await this.db.query(`
        UPDATE "CheckInResource" SET "gameId" = $1, placement = $2, side = $3 WHERE id = $4
      `, [id, opponentId === null ? 'waiting' : 'paired', side, checkIn.id]));
    }
    for (const affectedId of sourceId === null ? [id] : [sourceId, id]) {
      const affected = (await this.getGame(affectedId));
      for (const seat of ['black', 'white'] as const) {
        const seatedId = seat === 'black' ? affected.blackPlayerId : affected.whitePlayerId;
        if (seatedId === null) continue;
        (await this.db.query(`
          UPDATE "CheckInResource" SET placement = $1, side = $2 WHERE "gameId" = $3 AND "playerId" = $4
        `, [affected.blackPlayerId !== null && affected.whitePlayerId !== null ? 'paired' : 'waiting', seat, affectedId, seatedId]));
      }
    }
    return (await this.getGame(id));
  }

  private assertStartedConsent(game: GameResource, overrideStarted: boolean): void {
    if (game.startedAt && !overrideStarted) {
      throw new StartedGameError(`This game has already started (Table ${game.tableNumber}). Confirm an override to modify it.`);
    }
  }

  async moveWaitingPlayer(playerId: number, destinationGameId: number, overrideStarted = false): Promise<JoinedChessGame> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    if (!Number.isInteger(playerId) || playerId < 1000 || playerId > 2000) {
      throw new ValidationError('"playerId" must be an integer between 1000 and 2000.');
    }
    if (!Number.isInteger(destinationGameId) || destinationGameId < 1) {
      throw new ValidationError('destinationGameId must be a positive integer.');
    }

    try {
      (await tx.getPlayer(playerId));
      const source = (await tx.db.query(`
        SELECT * FROM "GameResource"
        WHERE result IS NULL AND "cancelledAt" IS NULL
          AND ("blackPlayerId" = $1 OR "whitePlayerId" = $2)
        LIMIT 1
      `, [playerId, playerId])).rows[0] as GameResource | undefined;
      if (!source) throw new ConflictError('Player is not waiting at a table.');
      if (source.blackPlayerId !== null && source.whitePlayerId !== null) {
        throw new ConflictError('A player in an active game cannot be moved.');
      }
      if (source.id === destinationGameId) {
        throw new ValidationError('Choose a different destination table.');
      }
      const destination = (await tx.getGame(destinationGameId));
      tx.assertStartedConsent(source, overrideStarted);
      tx.assertStartedConsent(destination, overrideStarted);
      if (destination.result !== null || destination.cancelledAt !== null
        || (destination.blackPlayerId === null) === (destination.whitePlayerId === null)) {
        throw new ConflictError('Destination table is not waiting for a player.');
      }
      if (destination.eventId !== source.eventId) {
        throw new ConflictError('Players can only move between tables in the same event.');
      }
      const side: CheckInSide = destination.blackPlayerId === null ? 'black' : 'white';
      (await tx.updateGameSeatInTransaction(destination.id, side, playerId, overrideStarted));
      (await tx.db.query('DELETE FROM "GameResource" WHERE id = $1', [source.id]));
      const moved = (await tx.getJoinedGame(destination.id));

      return moved;
    } catch (error) {

      if (databaseError(error, '23505', 'ongoing_game_seats_pkey')) {
        throw new ConflictError('Player already belongs to another ongoing game.');
      }
      throw error;
    }

    });
  }

  async cancelGame(
    id: number, rawReason?: string, now = () => new Date().toISOString(),
    overrideStarted = false, unfinishedOnly = false,
  ): Promise<GameResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    const reason = rawReason?.trim() || null;
    if (reason && reason.length > 500) throw new ValidationError('Cancellation reason must be at most 500 characters.');


      const cancelled = (await tx.cancelGameInTransaction(id, reason, now, overrideStarted, unfinishedOnly));

      return cancelled;


    });
  }

  private async cancelGameInTransaction(
    id: number,
    reason: string | null,
    now: () => string,
    overrideStarted = false,
    unfinishedOnly = false,
  ): Promise<GameResource> {
    const game = (await this.getGame(id));
    if (unfinishedOnly && game.result !== null) {
      throw new ConflictError('A result has been recorded for this game. Review it before confirming cancellation.');
    }
    if (game.cancelledAt !== null) return game;
    if (game.result === null) {
      this.assertStartedConsent(game, overrideStarted);
      (await this.db.query(`
        UPDATE "CheckInResource" SET "gameId" = NULL, placement = NULL, side = NULL
        WHERE "gameId" = $1 AND "eventId" IS NOT NULL
      `, [id]));
      (await this.db.query('DELETE FROM "GameResource" WHERE id = $1', [id]));
      return game;
    }
    const cancelledAt = now();
    if (typeof cancelledAt !== 'string' || Number.isNaN(Date.parse(cancelledAt))) {
      throw new Error('Clock source returned an invalid ISO timestamp.');
    }
    const players = [
      { id: game.whitePlayerId as number },
      { id: game.blackPlayerId as number },
    ];
    const blocked: string[] = [];
    for (const { id: playerId } of players) {
      const later = (await this.db.query(`
        SELECT 1 FROM "GameResource"
        WHERE "cancelledAt" IS NULL AND result IS NOT NULL
          AND ("whitePlayerId" = $1 OR "blackPlayerId" = $2)
          AND ("finishedAt" > $3 OR ("finishedAt" = $4 AND id > $5))
        LIMIT 1
      `, [playerId, playerId, game.finishedAt, game.finishedAt, game.id])).rows[0];
      if (later) blocked.push((await this.getPlayer(playerId)).name);
    }
    blocked.sort((left, right) => left.localeCompare(right));
    if (blocked.length) {
      const subject = blocked.length === 1 ? blocked[0] : `${blocked[0]} and ${blocked[1]}`;
      throw new ConflictError(
        `${subject} ${blocked.length === 1 ? 'has' : 'have'} played other games. `
        + 'Cancelling this game would affect their Elo and other players’ Elo. Contact your administrator.',
      );
    }
    const originalEvents = (await this.db.query(`
      SELECT "playerId", "opponentId", result, delta
      FROM "RatingEventResource" WHERE "gameId" = $1 AND reason = 'game'
      ORDER BY "playerId"
    `, [id])).rows as unknown as Array<{
      playerId: number; opponentId: number; result: GameResult; delta: number
    }>;
    if (originalEvents.length !== 2) throw new Error(`Game ${id} does not have two original rating events.`);
    const insert = `
      INSERT INTO "RatingEventResource"(
        "playerId", "gameId", "previousRating", rating, delta, "recordedAt", reason, "opponentId", result
      ) VALUES ($1, $2, $3, $4, $5, $6, 'compensation', $7, $8)
    `;
    for (const event of originalEvents) {
      const player = (await this.getPlayer(event.playerId));
      await this.db.query(insert, [
        event.playerId, id, player.rating, player.rating - event.delta, -event.delta,
        cancelledAt, event.opponentId, event.result,
      ]);
      (await this.db.query('UPDATE "PlayerResource" SET rating = $1 WHERE id = $2', [player.rating - event.delta, event.playerId]));
    }
    (await this.db.query(`
      UPDATE "GameResource" SET "cancelledAt" = $1, "cancellationReason" = $2 WHERE id = $3 AND "cancelledAt" IS NULL
    `, [cancelledAt, reason, id]));
    (await this.assertRatingProjectionIntegrity());
    return (await this.getGame(id));
  }

  async finalizeGame(id: number, result: GameResult, now = () => new Date().toISOString()): Promise<GameResource> {
    return this.db.transaction(async (db) => {
      const tx = new ChessRepository(db, this.randomIndex);
    if (!['1-0', '0-1', '1/2-1/2'].includes(result)) {
      throw new ValidationError('Result must be 1-0, 0-1, or 1/2-1/2.');
    }


      const existing = (await tx.getGame(id));
      if (existing.cancelledAt !== null) throw new ConflictError(`Game ${id} is cancelled.`);
      if (existing.result !== null) {
        if (existing.result !== result) {
          throw new ConflictError(`Game ${id} already has a different final result.`);
        }

        return existing;
      }
      const finishedAt = now();
      if (typeof finishedAt !== 'string' || Number.isNaN(Date.parse(finishedAt))) {
        throw new Error('Clock source returned an invalid ISO timestamp.');
      }
      const finalized = (await tx.finalizeGameInTransaction(id, result, finishedAt));

      return finalized;


    });
  }

  private async finalizeGameInTransaction(id: number, result: GameResult, finishedAt: string, pairNext = true): Promise<GameResource> {
    const game = (await this.getGame(id));
    if (game.cancelledAt !== null) throw new ConflictError(`Game ${id} is cancelled.`);
    if (game.result !== null) {
      if (game.result !== result) {
        throw new ConflictError(`Game ${id} already has a different final result.`);
      }
      return game;
    }
    if (game.blackPlayerId === null || game.whitePlayerId === null) {
      throw new ValidationError('Both seats must be occupied before setting a result.');
    }
    const black = (await this.getPlayer(game.blackPlayerId));
    const white = (await this.getPlayer(game.whitePlayerId));
    const updated = (await this.db.query(`
      UPDATE "GameResource" SET result = $1, "finishedAt" = $2
      WHERE id = $3 AND result IS NULL
    `, [result, finishedAt, id]));
    if (updated.rowCount !== 1) throw new ConflictError(`Game ${id} already has a final result.`);
    const { whiteDelta, blackDelta } = calculateElo(white.rating, black.rating, result);
    const insertEvent = `
      INSERT INTO "RatingEventResource"(
        "playerId", "gameId", "previousRating", rating, delta, "recordedAt",
        reason, "opponentId", result
      ) VALUES ($1, $2, $3, $4, $5, $6, 'game', $7, $8)
    `;
    await this.db.query(insertEvent, [
      white.id, id, white.rating, white.rating + whiteDelta,
      whiteDelta, finishedAt, black.id, result,
    ]);
    await this.db.query(insertEvent, [
      black.id, id, black.rating, black.rating + blackDelta,
      blackDelta, finishedAt, white.id, result,
    ]);
    (await this.db.query('UPDATE "PlayerResource" SET rating = $1 WHERE id = $2', [white.rating + whiteDelta, white.id]));
    (await this.db.query('UPDATE "PlayerResource" SET rating = $1 WHERE id = $2', [black.rating + blackDelta, black.id]));
    (await this.assertRatingProjectionIntegrity());
    if (game.eventId !== null) {
      (await this.db.query(`
        UPDATE "CheckInResource" SET "gameId" = NULL, placement = NULL, side = NULL
        WHERE "eventId" = $1 AND "gameId" = $2
      `, [game.eventId, id]));
      if (pairNext) (await this.pairAvailableSessionPlayers(game.eventId));
    }
    return (await this.getGame(id));
  }

  async listLeaderboard(limit = 100, eventId?: number): Promise<LeaderboardEntry[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new ValidationError('Leaderboard limit must be an integer between 1 and 200.');
      }
      (await this.assertRatingProjectionIntegrity());
      if (eventId !== undefined) (await this.resolveEventId(eventId));
      const membershipJoin = eventId === undefined
        ? ''
        : `INNER JOIN "CheckInResource" AS ep ON ep."playerId" = p.id AND ep."eventId" = $1
          LEFT JOIN "PairingCohortResource" AS cohort
            ON cohort."eventId" = ep."eventId" AND cohort."playerId" = p.id`;
      const sessionRecords = eventId === undefined
        ? `SELECT p.id, 0 AS "sessionGamesPlayed", 0 AS "sessionWins",
            0 AS "sessionLosses", 0 AS "sessionDraws"
          FROM "PlayerResource" AS p`
        : `SELECT p.id,
            COUNT(g.id) AS "sessionGamesPlayed",
            SUM(CASE
              WHEN (g."whitePlayerId" = p.id AND g.result = '1-0')
                OR (g."blackPlayerId" = p.id AND g.result = '0-1') THEN 1 ELSE 0 END) AS "sessionWins",
            SUM(CASE
              WHEN (g."whitePlayerId" = p.id AND g.result = '0-1')
                OR (g."blackPlayerId" = p.id AND g.result = '1-0') THEN 1 ELSE 0 END) AS "sessionLosses",
            SUM(CASE WHEN g.result = '1/2-1/2' THEN 1 ELSE 0 END) AS "sessionDraws"
          FROM "PlayerResource" AS p
          LEFT JOIN "GameResource" AS g
            ON g."eventId" = $2 AND g.result IS NOT NULL AND g."cancelledAt" IS NULL
            AND (g."whitePlayerId" = p.id OR g."blackPlayerId" = p.id)
          GROUP BY p.id`;
      return (await this.db.query(`
        WITH records AS (
          SELECT p.id, p.name, p."scanningIdentifier", p.rating AS "currentRating",
            ${eventId === undefined ? '' : 'cohort.cohort, ep."checkedOutAt",'}
            COUNT(g.id) AS "gamesPlayed",
            SUM(CASE
              WHEN (g."whitePlayerId" = p.id AND g.result = '1-0')
                OR (g."blackPlayerId" = p.id AND g.result = '0-1') THEN 1 ELSE 0 END) AS wins,
            SUM(CASE
              WHEN (g."whitePlayerId" = p.id AND g.result = '0-1')
                OR (g."blackPlayerId" = p.id AND g.result = '1-0') THEN 1 ELSE 0 END) AS losses,
            SUM(CASE WHEN g.result = '1/2-1/2' THEN 1 ELSE 0 END) AS draws,
            MAX(g."finishedAt") AS "lastPlayedAt"
          FROM "PlayerResource" p
          ${membershipJoin}
          LEFT JOIN "GameResource" g
            ON g.result IS NOT NULL AND g."cancelledAt" IS NULL
            AND (g."whitePlayerId" = p.id OR g."blackPlayerId" = p.id)
          GROUP BY p.id ${eventId === undefined ? '' : ', cohort.cohort, ep."checkedOutAt"'}
        ),
        session_records AS (
          ${sessionRecords}
        )
        SELECT ROW_NUMBER() OVER (
          ORDER BY r."currentRating" DESC, r."gamesPlayed" DESC,
            lower(r.name) COLLATE "C" ASC, r.id ASC
          ) AS rank,
          r.*,
          CASE
            ${eventId === undefined ? '' : `WHEN r."checkedOutAt" IS NOT NULL THEN 'checked-out'`}
            WHEN ongoing.id IS NULL THEN '${eventId === undefined ? 'not-checked-in' : 'available'}'
            WHEN ongoing."startedAt" IS NOT NULL THEN 'playing'
            WHEN ongoing."blackPlayerId" IS NULL OR ongoing."whitePlayerId" IS NULL THEN 'waiting'
            ELSE 'paired'
          END AS "checkInStatus",
          ongoing."tableNumber",
          opponent.name AS "opponentName",
          sr."sessionGamesPlayed", sr."sessionWins", sr."sessionLosses", sr."sessionDraws"
        FROM records AS r
        INNER JOIN session_records AS sr ON sr.id = r.id
        LEFT JOIN "GameResource" AS ongoing
          ON ongoing.result IS NULL AND ongoing."cancelledAt" IS NULL
          ${eventId === undefined ? '' : 'AND ongoing."eventId" = $3'}
          AND (ongoing."whitePlayerId" = r.id OR ongoing."blackPlayerId" = r.id)
        LEFT JOIN "PlayerResource" AS opponent
          ON opponent.id = CASE
            WHEN ongoing."whitePlayerId" = r.id THEN ongoing."blackPlayerId"
            ELSE ongoing."whitePlayerId"
          END
        ${eventId === undefined ? '' : 'WHERE r."checkedOutAt" IS NULL OR sr."sessionGamesPlayed" > 0'}
        ORDER BY r."currentRating" DESC, r."gamesPlayed" DESC,
          lower(r.name) COLLATE "C" ASC, r.id ASC
        LIMIT ${eventId === undefined ? '$1' : '$4'}
      `, [...(eventId === undefined
        ? [limit]
        : [eventId, eventId, eventId, limit])])).rows as unknown as LeaderboardEntry[];
  }

  async getPlayerProfile(id: number, recentLimit = 10): Promise<PlayerProfile> {
      if (!Number.isInteger(id) || id < 1000 || id > 2000) {
        throw new ValidationError('Player id must be between 1000 and 2000.');
      }
      if (!Number.isInteger(recentLimit) || recentLimit < 1 || recentLimit > 50) {
        throw new ValidationError('Recent game limit must be an integer between 1 and 50.');
      }
      const player = (await this.getPlayer(id));
      const entry = (await this.listLeaderboard(200)).find((candidate) => candidate.id === id);
      if (!entry) throw new NotFoundError(`Player ${id} was not found.`);
      const ratingHistory = (await this.db.query(`
        SELECT event.id, event."gameId", event."previousRating", event.rating, event.delta,
          event."recordedAt", event.reason, event."opponentId", event.result,
          opponent.name AS "opponentName",
          opponentEvent."previousRating" AS "opponentRatingBefore",
          opponentEvent.delta AS "opponentDelta",
          CASE
            WHEN event.result = '1/2-1/2' THEN 'draw'
            WHEN (event.result = '1-0' AND game."whitePlayerId" = event."playerId")
              OR (event.result = '0-1' AND game."blackPlayerId" = event."playerId") THEN 'win'
            WHEN event.result IS NOT NULL AND game.id IS NOT NULL THEN 'loss'
            ELSE NULL
          END AS outcome
        FROM "RatingEventResource" AS event
        LEFT JOIN "PlayerResource" AS opponent ON opponent.id = event."opponentId"
        LEFT JOIN "RatingEventResource" AS opponentEvent ON opponentEvent."gameId" = event."gameId"
          AND opponentEvent."playerId" = event."opponentId" AND opponentEvent.reason = event.reason
        LEFT JOIN "GameResource" AS game ON game.id = event."gameId"
        WHERE event."playerId" = $1
        ORDER BY event.id ASC
      `, [id])).rows as unknown as PlayerProfile['ratingHistory'];
      const recentRows = (await this.db.query(`
        SELECT g.id, g."tableNumber", g."whitePlayerId", g."blackPlayerId", g.result, g."finishedAt",
          opponent.id AS "opponentId", opponent.name AS "opponentName",
          event."previousRating" AS "ratingBefore", event.rating AS "ratingAfter", event.delta,
          opponentEvent.rating AS "opponentRating", opponentEvent.delta AS "opponentDelta"
        FROM "GameResource" g
        JOIN "RatingEventResource" event ON event."gameId" = g.id AND event."playerId" = $1
        JOIN "PlayerResource" opponent ON opponent.id = event."opponentId"
        JOIN "RatingEventResource" opponentEvent ON opponentEvent."gameId" = g.id
          AND opponentEvent."playerId" = opponent.id AND opponentEvent.reason = 'game'
        WHERE g.result IS NOT NULL AND g."cancelledAt" IS NULL AND event.reason = 'game'
        ORDER BY g."finishedAt" DESC, g.id DESC
        LIMIT $2
      `, [id, recentLimit])).rows as unknown as Array<{
        id: number; tableNumber: number; whitePlayerId: number; blackPlayerId: number;
        result: GameResult; finishedAt: string; opponentId: number; opponentName: string;
        ratingBefore: number; ratingAfter: number; delta: number;
        opponentRating: number; opponentDelta: number;
      }>;
      return {
        ...entry,
        name: player.name,
        ongoingGames: (await this.listJoinedGames('ongoing'))
          .filter((game) => game.blackPlayerId === id || game.whitePlayerId === id),
        recentGames: recentRows.map((game) => {
          const color = game.whitePlayerId === id ? 'white' as const : 'black' as const;
          const outcome = game.result === '1/2-1/2'
            ? 'D' as const
            : (color === 'white' && game.result === '1-0')
                || (color === 'black' && game.result === '0-1') ? 'W' as const : 'L' as const;
          return {
            id: game.id,
            tableNumber: game.tableNumber,
            opponent: {
              id: game.opponentId,
              name: game.opponentName,
              rating: game.opponentRating,
              delta: game.opponentDelta,
            },
            color,
            result: game.result,
            outcome,
            finishedAt: game.finishedAt,
            ratingBefore: game.ratingBefore,
            ratingAfter: game.ratingAfter,
            delta: game.delta,
          };
        }),
        ratingHistory,
      };
  }
}
