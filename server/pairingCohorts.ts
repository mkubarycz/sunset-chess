import type { Database } from './database.js';

export async function ensurePairingCohort(
  db: Database, eventId: number, player: { id: number; rating: number },
): Promise<void> {
  if ((await db.query(`
    SELECT 1 FROM "PairingCohortResource" WHERE "eventId" = $1 AND "playerId" = $2
  `, [eventId, player.id])).rows[0]) return;
  const boundaries = (await db.query(`
    SELECT cohort, MIN("snapshotRating") AS "minimumRating"
    FROM "PairingCohortResource"
    WHERE "eventId" = $1
    GROUP BY cohort
    ORDER BY CASE cohort WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4 END
  `, [eventId])).rows as Array<{
    cohort: 'A' | 'B' | 'C' | 'D';
    minimumRating: number;
  }>;
  const cohort = boundaries.find(({ minimumRating }) => player.rating >= minimumRating)?.cohort
    ?? boundaries.at(-1)?.cohort
    ?? 'A';
  (await db.query(`
    INSERT INTO "PairingCohortResource"("eventId", "playerId", cohort, "snapshotRating")
    VALUES ($1, $2, $3, $4)
  `, [eventId, player.id, cohort, player.rating]));
}
