import { z } from 'zod';
import {
  CapabilityNotSupportedError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from './errors.js';
import {
  CheckInCreateInputSchema,
  CheckInUpdateInputSchema,
  ClubSessionCreateInputSchema,
  ClubSessionUpdateInputSchema,
  GameCreateInputSchema,
  GameUpdateInputSchema,
  PlayerCreateInputSchema,
  PlayerUpdateInputSchema,
  ResourceEnvelopeSchema,
  ResourceKindSchema,
  sunsetChessResources,
  type ResourceKind,
} from './data-contract/index.js';
import type {
  CheckIn,
  ChessGame,
  ChessRepository,
  ClubSession,
  PairingCohort,
  Player,
  RatingEvent,
} from './repository.js';

export type ResourceEnvelope = z.infer<typeof ResourceEnvelopeSchema>;
export type ResourceQuery = {
  limit?: number;
  eventId?: number;
  playerId?: number;
};

const EPOCH = '1970-01-01T00:00:00.000Z';

function lifecycle(game: ChessGame): 'waiting' | 'playing' | 'started' | 'finished' | 'cancelled' {
  if (game.cancelledAt) return 'cancelled';
  if (game.result) return 'finished';
  if (game.startedAt) return 'started';
  if (game.blackPlayerId !== null && game.whitePlayerId !== null) return 'playing';
  return 'waiting';
}

function parseContractInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map(({ message }) => message).join(' '));
  }
  return parsed.data;
}

export class ResourceService {
  constructor(private readonly repository: ChessRepository) {}

  async query(rawKind: string, query: ResourceQuery = {}): Promise<ResourceEnvelope[]> {
    const kind = ResourceKindSchema.parse(rawKind);
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 200);
    let resources: ResourceEnvelope[];
    switch (kind) {
      case 'player':
        resources = await Promise.all((await this.repository.listPlayers())
          .slice(0, limit).map((player) => this.player(player)));
        break;
      case 'club-session':
        resources = (await this.repository.listClubSessions()).map((session) => this.session(session));
        break;
      case 'check-in':
        resources = await Promise.all((await this.repository.listCheckIns(query.eventId, query.playerId))
          .slice(0, limit).map((checkIn) => this.checkIn(checkIn)));
        break;
      case 'game':
        resources = (await this.repository.listGames())
          .filter((game) => query.eventId === undefined || game.eventId === query.eventId)
          .map((game) => this.game(game));
        break;
      case 'rating-event':
        resources = (await this.repository.listRatingEvents(query.playerId))
          .map((event) => this.ratingEvent(event));
        break;
      case 'pairing-cohort':
        resources = await Promise.all((await this.repository.listPairingCohorts(query.eventId, query.playerId))
          .slice(0, limit).map((cohort) => this.pairingCohort(cohort)));
        break;
    }
    return resources.slice(0, limit);
  }

  async get(rawKind: string, id: string): Promise<ResourceEnvelope> {
    const kind = ResourceKindSchema.parse(rawKind);
    if (kind === 'pairing-cohort') {
      const match = id.match(/^(\d+):(\d+)$/);
      if (!match) throw new ValidationError('Pairing cohort id must be sessionId:playerId.');
      const cohort = (await this.repository.listPairingCohorts(Number(match[1]), Number(match[2])))[0];
      if (!cohort) throw new NotFoundError(`Pairing cohort ${id} was not found.`);
      return (await this.pairingCohort(cohort));
    }
    const numericId = this.numericId(id);
    switch (kind) {
      case 'player': return (await this.player((await this.repository.getPlayer(numericId))));
      case 'club-session': return this.session((await this.repository.getClubSession(numericId)));
      case 'check-in': return (await this.checkIn((await this.repository.getCheckIn(numericId))));
      case 'game': return this.game((await this.repository.getGame(numericId)));
      case 'rating-event': return this.ratingEvent((await this.repository.getRatingEvent(numericId)));
      default: throw new NotFoundError(`${kind} ${id} was not found.`);
    }
  }

  async create(rawKind: string, input: unknown): Promise<{ resource: ResourceEnvelope; effects?: ResourceEnvelope[] }> {
    const kind = ResourceKindSchema.parse(rawKind);
    this.assertCapability(kind, 'create');
    const record = this.record(input);
    switch (kind) {
      case 'player': {
        const parsed = parseContractInput(PlayerCreateInputSchema, record);
        let player = parsed.id === undefined
          ? (await this.repository.createPlayer(parsed.name))
          : (await this.repository.upsertPlayer(parsed.id, parsed.name));
        if (parsed.scanningIdentifier !== undefined && parsed.scanningIdentifier !== null) {
          player = (await this.repository.assignPlayerScanningIdentifier(
            player.id,
            parsed.scanningIdentifier,
          )).player;
        }
        return { resource: (await this.player(player)) };
      }
      case 'club-session': {
        const parsed = parseContractInput(ClubSessionCreateInputSchema, record);
        return { resource: this.session((await this.repository.createClubSession(parsed.name))) };
      }
      case 'check-in': {
        const parsed = parseContractInput(CheckInCreateInputSchema, record);
        const result = (await this.repository.checkInPlayer(
          { id: parsed.playerId, name: parsed.name }, undefined, undefined, parsed.eventId,
        ));
        return {
          resource: (await this.checkIn(result.checkIn)),
          effects: [(await this.player((await this.repository.getPlayer(parsed.playerId)))), this.game(result.game)],
        };
      }
      case 'game': {
        const parsed = parseContractInput(GameCreateInputSchema, record);
        const game = parsed.blackPlayerId !== undefined && parsed.whitePlayerId !== undefined
          && parsed.blackPlayerId !== null && parsed.whitePlayerId !== null
          ? (await this.repository.createGame(parsed.blackPlayerId, parsed.whitePlayerId, parsed.eventId))
          : (await this.repository.createEmptyGame(() => new Date().toISOString(), parsed.eventId));
        return { resource: this.game(game) };
      }
      default:
        throw new ConflictError(`${kind} creation is not supported.`);
    }
  }

  async update(rawKind: string, id: string, input: unknown): Promise<ResourceEnvelope> {
    const kind = ResourceKindSchema.parse(rawKind);
    this.assertCapability(kind, 'update');
    const numericId = this.numericId(id);
    const record = this.record(input);
    if (kind === 'check-in') {
      parseContractInput(CheckInUpdateInputSchema, record);
      const attendance = (await this.repository.getCheckIn(numericId));
      if (attendance.eventId === null) throw new ConflictError('Checkout requires a Club Session.');
      return (await this.checkIn((await this.repository.checkOutPlayer(attendance.eventId, attendance.playerId))));
    }
    if (kind === 'player') {
      const parsed = parseContractInput(PlayerUpdateInputSchema, record);
      let player = (await this.repository.getPlayer(numericId));
      if (parsed.name !== undefined) {
        player = (await this.repository.updatePlayerName(numericId, parsed.name));
      }
      if (parsed.scanningIdentifier !== undefined) {
        if (parsed.scanningIdentifier === null) {
          (await this.repository.clearPlayerScanningIdentifier(numericId));
          player = (await this.repository.getPlayer(numericId));
        } else {
          player = (await this.repository.assignPlayerScanningIdentifier(
            numericId,
            parsed.scanningIdentifier,
          )).player;
        }
      }
      return (await this.player(player));
    }
    if (kind === 'club-session') {
      const parsed = parseContractInput(ClubSessionUpdateInputSchema, record);
      let session = (await this.repository.getClubSession(numericId));
      if (parsed.name !== undefined) session = (await this.repository.updateClubSessionName(numericId, parsed.name));
      if (parsed.pairingMode !== undefined) {
        session = (await this.repository.updateClubSessionPairingMode(numericId, parsed.pairingMode));
      }
      return this.session(session);
    }
    if (kind === 'game') {
      const parsed = parseContractInput(GameUpdateInputSchema, record);
      return this.game((await this.repository.updateGameResource(numericId, parsed)));
    }
    throw new ConflictError(`${kind} update is not supported.`);
  }

  async delete(rawKind: string, id: string): Promise<ResourceEnvelope> {
    const kind = ResourceKindSchema.parse(rawKind);
    this.assertCapability(kind, 'delete');
    const numericId = this.numericId(id);
    if (kind === 'player') return (await this.player((await this.repository.deletePlayer(numericId))));
    if (kind === 'game') return this.game((await this.repository.deleteGame(numericId)));
    if (kind === 'club-session') return this.session((await this.repository.softDeleteClubSession(numericId)));
    throw new ConflictError(`${kind} deletion is not supported.`);
  }

  private async player(player: Player): Promise<ResourceEnvelope> {
    const createdAt = (await this.repository.listRatingEvents(player.id))[0]?.recordedAt ?? EPOCH;
    return this.envelope('player', String(player.id), createdAt, {
      name: player.name,
      scanningIdentifier: player.scanningIdentifier,
    }, {
      rating: player.rating,
    }, {});
  }

  private session(session: ClubSession): ResourceEnvelope {
    return this.envelope('club-session', String(session.id), session.createdAt, {
      name: session.name,
      pairingMode: session.pairingMode,
    }, {
      lifecycle: session.deletedAt ? 'deleted' : session.active ? 'active' : 'closed',
      closedAt: session.closedAt,
      deletedAt: session.deletedAt,
      playerCount: session.playerCount,
      gameCount: session.gameCount,
      activeGameCount: session.activeGameCount,
    }, {});
  }

  private async checkIn(checkIn: CheckIn): Promise<ResourceEnvelope> {
    const player = (await this.repository.getPlayer(checkIn.playerId));
    return this.envelope('check-in', String(checkIn.id), checkIn.checkedInAt, {
      playerId: checkIn.playerId,
      name: player.name,
    }, {
      placement: checkIn.placement ?? (checkIn.checkedOutAt !== null
        ? 'checked-out'
        : checkIn.eventId !== null && (await this.repository.getClubSession(checkIn.eventId)).active
          ? 'available' : 'migrated'),
      side: checkIn.side,
      checkedInAt: checkIn.checkedInAt,
      checkedOutAt: checkIn.checkedOutAt,
      attendance: checkIn.checkedOutAt === null ? 'checked-in' : 'checked-out',
    }, {
      player: String(checkIn.playerId),
      session: checkIn.eventId === null ? null : String(checkIn.eventId),
      game: checkIn.gameId === null ? null : String(checkIn.gameId),
      cohort: checkIn.eventId === null ? null : `${checkIn.eventId}:${checkIn.playerId}`,
    });
  }

  private game(game: ChessGame): ResourceEnvelope {
    return this.envelope('game', String(game.id), game.createdAt, {
      tableNumber: game.tableNumber,
    }, {
      lifecycle: lifecycle(game),
      startedAt: game.startedAt,
      result: game.result,
      finishedAt: game.finishedAt,
      cancelledAt: game.cancelledAt,
      cancellationReason: game.cancellationReason,
    }, {
      blackPlayer: game.blackPlayerId === null ? null : String(game.blackPlayerId),
      whitePlayer: game.whitePlayerId === null ? null : String(game.whitePlayerId),
      session: game.eventId === null ? null : String(game.eventId),
    });
  }

  private ratingEvent(event: RatingEvent & { playerId: number }): ResourceEnvelope {
    return this.envelope('rating-event', String(event.id), event.recordedAt, {
      previousRating: event.previousRating,
      rating: event.rating,
      delta: event.delta,
      reason: event.reason,
      result: event.result,
    }, { recordedAt: event.recordedAt }, {
      player: String(event.playerId),
      game: event.gameId === null ? null : String(event.gameId),
      opponent: event.opponentId === null ? null : String(event.opponentId),
    });
  }

  private async pairingCohort(cohort: PairingCohort): Promise<ResourceEnvelope> {
    const session = (await this.repository.getClubSession(cohort.eventId));
    return this.envelope('pairing-cohort', `${cohort.eventId}:${cohort.playerId}`, session.createdAt, {
      cohort: cohort.cohort,
      snapshotRating: cohort.snapshotRating,
    }, { frozen: true }, {
      player: String(cohort.playerId),
      session: String(cohort.eventId),
    });
  }

  private envelope(
    kind: ResourceKind,
    id: string,
    createdAt: string,
    spec: Record<string, unknown>,
    status: Record<string, unknown>,
    relationships: Record<string, string | string[] | null>,
  ): ResourceEnvelope {
    sunsetChessResources[kind].spec.parse(spec);
    sunsetChessResources[kind].status.parse(status);
    return ResourceEnvelopeSchema.parse({
      kind,
      metadata: { id, createdAt, version: 1 },
      spec,
      status,
      relationships,
    });
  }

  private assertCapability(kind: ResourceKind, capability: 'create' | 'update' | 'delete'): void {
    if (!sunsetChessResources[kind].capabilities[capability]) {
      throw new CapabilityNotSupportedError(`${kind} does not support ${capability}.`);
    }
  }

  private numericId(id: string): number {
    if (!/^\d+$/.test(id) || Number(id) < 1) throw new ValidationError('Resource id must be a positive integer.');
    return Number(id);
  }

  private record(input: unknown): Record<string, unknown> {
    const parsed = z.record(z.string(), z.unknown()).safeParse(input);
    if (!parsed.success) throw new ValidationError('Resource input must be an object.');
    return parsed.data;
  }
}
