// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ApplicationContractSchema,
  CheckInCreateInputSchema,
  ClubSessionCreateInputSchema,
  ClubSessionUpdateInputSchema,
  GameCreateInputSchema,
  GameUpdateInputSchema,
  PlayerCreateInputSchema,
  PlayerUpdateInputSchema,
  ResourceEnvelopeSchema,
  sunsetChessContract,
  type ResourceKind,
} from './data-contract/index.js';
import { ChessRepository } from './repository.js';
import { ResourceService } from './resources.js';

import { testDatabase } from './testDatabase.js';

async function fixture() {
  const { db, path } = await testDatabase();
  const repository = new ChessRepository(db, () => 0);
  return { db, repository, resources: new ResourceService(repository), path };
}







describe('Sunset Chess application contract', () => {
  it.each(['player', 'check-in', 'pairing-cohort'] as const)(
    'enriches only the limited ordered %s rows after relationship filtering', async (kind) => {
      const { repository, resources } = await fixture();
      for (let id = 1000; id < 1003; id++) await repository.upsertPlayer(id, `Player ${id}`);
      const firstSession = await repository.createClubSession('First synthetic session');
      for (let id = 1000; id < 1003; id++) {
        await repository.checkInPlayer({ id, name: `Player ${id}` }, undefined, undefined, firstSession.id);
      }
      await repository.closeClubSession(firstSession.id, 'cancel');
      const secondSession = await repository.createClubSession('Second synthetic session');
      for (let id = 1000; id < 1003; id++) {
        await repository.checkInPlayer({ id, name: `Player ${id}` }, undefined, undefined, secondSession.id);
      }
      const eventId = kind === 'check-in' ? firstSession.id : secondSession.id;
      const query = kind === 'player' ? {} : { eventId };
      const expected = await resources.query(kind, { ...query, limit: 3 });
      expect(expected).toHaveLength(3);
      const enrichment = kind === 'player' ? vi.spyOn(repository, 'listRatingEvents')
        : kind === 'check-in' ? vi.spyOn(repository, 'getPlayer')
          : vi.spyOn(repository, 'getClubSession');
      const limited = await resources.query(kind, { ...query, limit: 1 });
      expect(limited).toEqual(expected.slice(0, 1));
      expect(enrichment).toHaveBeenCalledTimes(1);
      if (kind !== 'player') expect(limited[0].relationships.session).toBe(String(eventId));
    },
  );

  it('advertises and applies empty-session soft deletion without exposing retained cohorts', async () => {
    const { db, resources } = (await fixture());
    (await resources.create('player', { id: 1000, name: 'Alice' }));
    const session = (await resources.create('club-session', { name: 'Unused session' })).resource;
    expect(sunsetChessContract.resources['club-session'].capabilities.delete).toBe(true);
    const deleted = (await resources.delete('club-session', session.metadata.id));
    expect(ResourceEnvelopeSchema.parse(deleted)).toEqual(deleted);
    expect(deleted.status).toMatchObject({ lifecycle: 'deleted', deletedAt: expect.any(String) });
    expect((await resources.query('club-session'))).toEqual([]);
    expect((await resources.query('pairing-cohort'))).toEqual([]);
    await expect((async () => (await resources.get('club-session', session.metadata.id)))()).rejects.toThrow('was not found');
    await expect((async () => (await resources.get('pairing-cohort', `${session.metadata.id}:1000`)))()).rejects.toThrow('was not found');
    (await db.close());
  });

  it('is self-describing and declares every common-envelope resource concern', () => {
    expect(ApplicationContractSchema.parse(sunsetChessContract)).toEqual(sunsetChessContract);
    expect(sunsetChessContract.envelope.fields).toEqual([
      'kind', 'metadata', 'spec', 'status', 'relationships',
    ]);
    expect(Object.keys(sunsetChessContract.resources).sort()).toEqual([
      'check-in', 'club-session', 'game', 'pairing-cohort', 'player', 'rating-event',
    ]);
    for (const resource of Object.values(sunsetChessContract.resources)) {
      expect(resource.description).not.toBe('');
      expect(resource.schemas.spec).toMatchObject({ $schema: expect.any(String) });
      expect(resource.schemas.status).toMatchObject({ $schema: expect.any(String) });
      expect(resource.constraints.length).toBeGreaterThan(0);
      expect(resource.lifecycle.length).toBeGreaterThan(0);
      expect(resource.effects.length).toBeGreaterThan(0);
    }
    expect(sunsetChessContract.errors.map(({ code }) => code)).toContain('conflict');
    expect(sunsetChessContract.events.map(({ type }) => type)).toContain('check-in.placed');
  });

  it('advertises the exact generic game inputs and generated/mutable fields', () => {
    const game = sunsetChessContract.resources.game;
    expect(game.schemas.createInput).toEqual(z.toJSONSchema(GameCreateInputSchema));
    expect(game.schemas.updateInput).toEqual(z.toJSONSchema(GameUpdateInputSchema));
    expect(Object.keys((game.schemas.createInput as {
      properties: Record<string, unknown>;
    }).properties).sort()).toEqual(['blackPlayerId', 'eventId', 'whitePlayerId']);
    expect(Object.keys((game.schemas.updateInput as {
      properties: Record<string, unknown>;
    }).properties).sort()).toEqual([
      'blackPlayerId', 'cancel', 'cancellationReason', 'overrideStarted', 'result', 'start', 'swapSides', 'whitePlayerId',
    ]);
    expect(game.fields.generated).toContain('spec.tableNumber');
    expect(game.fields.generated).toEqual(expect.arrayContaining([
      'status.finishedAt',
      'status.cancelledAt',
    ]));
    expect(game.fields.mutable).toEqual(expect.arrayContaining([
      'relationships.blackPlayer',
      'relationships.whitePlayer',
      'status.result',
      'status.cancellationReason',
    ]));
    expect(game.fields.mutable).not.toContain('status.cancelledAt');
    expect(game.fields.immutable).toContain('relationships.session');
    expect(() => GameCreateInputSchema.parse({ blackPlayerId: 1000 })).toThrow();
    expect(() => GameUpdateInputSchema.parse({
      cancel: false,
      cancellationReason: 'No show',
    })).toThrow();
  });

  it('advertises the exact Club Session create input and intentional pairing default', () => {
    const session = sunsetChessContract.resources['club-session'];
    expect(session.schemas.createInput).toEqual(
      z.toJSONSchema(ClubSessionCreateInputSchema),
    );
    expect(Object.keys((session.schemas.createInput as {
      properties: Record<string, unknown>;
    }).properties).sort()).toEqual(['name', 'pairingMode']);
    expect(ClubSessionCreateInputSchema.parse({})).toEqual({});
    expect(ClubSessionCreateInputSchema.parse({
      name: 'Friday Club',
      pairingMode: 'club-session-pairing-1',
    })).toEqual({
      name: 'Friday Club',
      pairingMode: 'club-session-pairing-1',
    });
    expect(() => ClubSessionCreateInputSchema.parse({
      name: 'Friday Club',
      unsupported: true,
    })).toThrow();
  });

  it('keeps every supported runtime operation conformant with its advertised schema', async () => {
    type OperationCase = {
      kind: ResourceKind;
      operation: 'create' | 'update';
      schema: z.ZodType;
      valid: Record<string, unknown>;
      invalid: Record<string, unknown>;
      setup?: (resources: ResourceService) => Promise<string>;
    };
    const cases: OperationCase[] = [
      {
        kind: 'player',
        operation: 'create',
        schema: PlayerCreateInputSchema,
        valid: { id: 1000, name: 'Alice' },
        invalid: { id: 1000, name: 'Alice', unsupported: true },
      },
      {
        kind: 'player',
        operation: 'update',
        schema: PlayerUpdateInputSchema,
        valid: { name: 'Alicia' },
        invalid: { name: 'Alicia', unsupported: true },
        setup: async (resources) =>
          (await resources.create('player', { id: 1000, name: 'Alice' })).resource.metadata.id,
      },
      {
        kind: 'club-session',
        operation: 'create',
        schema: ClubSessionCreateInputSchema,
        valid: { name: 'Friday Club', pairingMode: 'club-session-pairing-1' },
        invalid: { name: 'Friday Club', unsupported: true },
      },
      {
        kind: 'club-session',
        operation: 'update',
        schema: ClubSessionUpdateInputSchema,
        valid: { name: 'Renamed Club', pairingMode: 'club-session-pairing-1' },
        invalid: { name: 'Renamed Club', unsupported: true },
        setup: async (resources) =>
          (await resources.create('club-session', { name: 'Friday Club' })).resource.metadata.id,
      },
      {
        kind: 'check-in',
        operation: 'create',
        schema: CheckInCreateInputSchema,
        valid: { playerId: 1000, name: 'Alice' },
        invalid: { playerId: 1000, name: 'Alice', unsupported: true },
      },
      {
        kind: 'game',
        operation: 'create',
        schema: GameCreateInputSchema,
        valid: {},
        invalid: { unsupported: true },
      },
      {
        kind: 'game',
        operation: 'update',
        schema: GameUpdateInputSchema,
        valid: { blackPlayerId: 1000 },
        invalid: { blackPlayerId: 1000, unsupported: true },
        setup: async (resources) => {
          (await resources.create('player', { id: 1000, name: 'Alice' }));
          return (await resources.create('game', {})).resource.metadata.id;
        },
      },
    ];

    for (const operationCase of cases) {
      const advertised = sunsetChessContract.resources[operationCase.kind]
        .schemas[`${operationCase.operation}Input`];
      expect(advertised, `${operationCase.kind}.${operationCase.operation}`).not.toBeNull();
      expect(advertised).toEqual(z.toJSONSchema(operationCase.schema));
      const advertisedSchema = z.fromJSONSchema(
        advertised as Parameters<typeof z.fromJSONSchema>[0],
      );
      expect(operationCase.schema.safeParse(operationCase.valid).success).toBe(true);
      expect(advertisedSchema.safeParse(operationCase.valid).success).toBe(true);
      expect(operationCase.schema.safeParse(operationCase.invalid).success).toBe(false);
      expect(advertisedSchema.safeParse(operationCase.invalid).success).toBe(false);

      const { db, resources } = (await fixture());
      const id = await operationCase.setup?.(resources);
      if (operationCase.operation === 'create') {
        await resources.create(operationCase.kind, operationCase.valid);
      } else {
        await resources.update(operationCase.kind, id as string, operationCase.valid);
      }
      await expect((async () => operationCase.operation === 'create'
        ? (await resources.create(operationCase.kind, operationCase.invalid))
        : (await resources.update(operationCase.kind, id as string, operationCase.invalid)))()).rejects.toThrow();
      (await db.close());
    }

    for (const resource of Object.values(sunsetChessContract.resources)) {
      expect(resource.schemas.createInput === null).toBe(!resource.capabilities.create);
      expect(resource.schemas.updateInput === null).toBe(!resource.capabilities.update);
    }
  });

  it('initializes first-class PostgreSQL resource tables at the latest schema', async () => {
    const { db } = (await fixture());
    expect((await db.query('SELECT MAX(version) AS version FROM postgres_migrations', [])).rows[0])
      .toEqual({ version: 1 });
    const tables = ((await db.query(`
      SELECT tablename AS name FROM pg_tables
      WHERE schemaname = current_schema() AND tablename LIKE '%Resource'
      ORDER BY tablename
    `, [])).rows as Array<{ name: string }>).map(({ name }) => name);
    expect(tables).toEqual([
      'CheckInResource',
      'ClubSessionResource',
      'GameResource',
      'PairingCohortResource',
      'PlayerResource',
      'RatingEventResource',
    ]);
    expect((await db.query(`
      SELECT tablename AS name FROM pg_tables
      WHERE schemaname = current_schema() AND tablename IN (
        'Player', 'ChessGame', 'PlayerRatingEvent',
        'ClubEvent', 'ClubEventPlayer', 'ClubEventPairingCohort'
      )
    `, [])).rows).toEqual([]);
    expect((await db.query(`SELECT conname FROM pg_constraint
      WHERE connamespace = current_schema()::regnamespace AND NOT convalidated`)).rows).toEqual([]);
    (await db.close());
  });



  it('conforms generic CRUD/query and atomically records check-in placement effects', async () => {
    const { db, resources } = (await fixture());
    const alice = (await resources.create('player', { id: 1000, name: 'Alice' })).resource;
    expect(ResourceEnvelopeSchema.parse(alice)).toMatchObject({
      kind: 'player',
      metadata: { id: '1000' },
      spec: { name: 'Alice' },
      status: { rating: 700 },
    });
    const session = (await resources.create('club-session', { name: 'Friday Club' })).resource;
    const checkedIn = (await resources.create('check-in', { playerId: 1001, name: 'Bob' }));
    expect(ResourceEnvelopeSchema.parse(checkedIn.resource)).toMatchObject({
      kind: 'check-in',
      spec: { playerId: 1001, name: 'Bob' },
      status: { placement: 'waiting', side: expect.stringMatching(/^(black|white)$/) },
      relationships: {
        player: '1001',
        session: session.metadata.id,
        game: expect.any(String),
        cohort: `${session.metadata.id}:1001`,
      },
    });
    expect(checkedIn.effects?.map(({ kind }) => kind).sort()).toEqual(['game', 'player']);
    expect((await resources.query('check-in', { eventId: Number(session.metadata.id) }))).toHaveLength(1);
    expect((await resources.query('pairing-cohort', { playerId: 1001 }))).toHaveLength(1);
    expect((await db.query(`
      SELECT
        (SELECT COUNT(*) FROM "CheckInResource" WHERE "playerId" = 1001) AS "checkIns",
        (SELECT COUNT(*) FROM "PairingCohortResource" WHERE "playerId" = 1001) AS cohorts,
        (SELECT COUNT(*) FROM "GameResource"
          WHERE "blackPlayerId" = 1001 OR "whitePlayerId" = 1001) AS games
    `, [])).rows[0]).toEqual({ checkIns: 1, cohorts: 1, games: 1 });
    (await db.close());
  });

  it('rolls back an earlier generic seat update when a later seat is invalid', async () => {
    const { db, resources } = (await fixture());
    (await resources.create('player', { id: 1000, name: 'Alice' }));
    const game = (await resources.create('game', {})).resource;
    await expect((async () => (await resources.update('game', game.metadata.id, {
      blackPlayerId: 1000,
      whitePlayerId: 1000,
    })))()).rejects.toThrow('A player cannot occupy both seats.');
    expect((await resources.get('game', game.metadata.id))).toMatchObject({
      relationships: { blackPlayer: null, whitePlayer: null },
      status: { lifecycle: 'waiting', result: null },
    });
    expect((await db.query(`
      SELECT "blackPlayerId", "whitePlayerId" FROM "GameResource" WHERE id = $1
    `, [Number(game.metadata.id)])).rows[0]).toEqual({
      blackPlayerId: null,
      whitePlayerId: null,
    });
    (await db.close());
  });

  it('commits seats, result, and rating effects in one generic update', async () => {
    const { db, resources } = (await fixture());
    (await resources.create('player', { id: 1000, name: 'Alice' }));
    (await resources.create('player', { id: 1001, name: 'Bob' }));
    const game = (await resources.create('game', {})).resource;
    const updated = (await resources.update('game', game.metadata.id, {
      blackPlayerId: 1000,
      whitePlayerId: 1001,
      result: '1-0',
    }));
    expect(updated).toMatchObject({
      relationships: { blackPlayer: '1000', whitePlayer: '1001' },
      status: { lifecycle: 'finished', result: '1-0' },
    });
    expect((await db.query(`
      SELECT COUNT(*) AS count FROM "RatingEventResource"
      WHERE "gameId" = $1 AND reason = 'game'
    `, [Number(game.metadata.id)])).rows[0]).toEqual({ count: 2 });
    (await db.close());
  });
});
