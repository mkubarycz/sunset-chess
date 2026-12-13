import type { Database } from './database.js';
import { ConflictError, NotFoundError } from './errors.js';

export interface AccessIdentity {
  tenantId: string;
  userId: string;
}

export type AccessStatus = 'pending' | 'approved' | 'denied' | 'revoked';
export type AccessRole = 'user' | 'admin';

export interface AccessProfile {
  username: string | null;
  email: string | null;
}

export interface AccessRequest extends AccessIdentity, AccessProfile {
  displayName: string;
  status: AccessStatus;
  role: AccessRole;
  requestedAt: string;
  reviewedAt: string | null;
  reviewerTenantId: string | null;
  reviewerUserId: string | null;
}

export interface AccessRequestStore {
  request(identity: AccessIdentity, displayName: string, profile?: AccessProfile): Promise<AccessRequest>;
  refreshProfile(identity: AccessIdentity, displayName: string, profile: AccessProfile): Promise<void>;
  get(identity: AccessIdentity): Promise<AccessRequest | null>;
  list(offset: number): Promise<AccessRequest[]>;
  review(
    identity: AccessIdentity,
    status: Exclude<AccessStatus, 'pending'>,
    reviewer: AccessIdentity,
  ): Promise<void>;
  setRole(identity: AccessIdentity, role: AccessRole, reviewer: AccessIdentity): Promise<void>;
}

const columns = `tenant_id AS "tenantId", user_id AS "userId",
  display_name AS "displayName", username, email, status, role, requested_at AS "requestedAt",
  reviewed_at AS "reviewedAt", reviewer_tenant_id AS "reviewerTenantId",
  reviewer_user_id AS "reviewerUserId"`;

export class PostgresAccessRequestStore implements AccessRequestStore {
  constructor(private readonly db: Database) {}

  async request(
    identity: AccessIdentity,
    displayName: string,
    profile: AccessProfile = { username: null, email: null },
  ): Promise<AccessRequest> {
    const result = await this.db.query<AccessRequest>(`
      INSERT INTO access_requests (tenant_id, user_id, display_name, requested_at, username, email)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET
        display_name = EXCLUDED.display_name, username = EXCLUDED.username, email = EXCLUDED.email
      RETURNING ${columns}
    `, [identity.tenantId, identity.userId, displayName, new Date().toISOString(), profile.username, profile.email]);
    return result.rows[0];
  }

  async refreshProfile(identity: AccessIdentity, displayName: string, profile: AccessProfile): Promise<void> {
    await this.db.query(`
      UPDATE access_requests SET display_name = $3, username = $4, email = $5
      WHERE tenant_id = $1 AND user_id = $2
    `, [identity.tenantId, identity.userId, displayName, profile.username, profile.email]);
  }

  async get(identity: AccessIdentity): Promise<AccessRequest | null> {
    const result = await this.db.query<AccessRequest>(`
      SELECT ${columns} FROM access_requests WHERE tenant_id = $1 AND user_id = $2
    `, [identity.tenantId, identity.userId]);
    return result.rows[0] ?? null;
  }

  async list(offset: number): Promise<AccessRequest[]> {
    const result = await this.db.query<AccessRequest>(`
      SELECT ${columns} FROM access_requests
      ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, requested_at, tenant_id, user_id
      LIMIT 50 OFFSET $1
    `, [offset]);
    return result.rows;
  }

  async review(
    identity: AccessIdentity,
    status: Exclude<AccessStatus, 'pending'>,
    reviewer: AccessIdentity,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const current = await tx.query<{ status: AccessStatus }>(`
        SELECT status FROM access_requests WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE
      `, [identity.tenantId, identity.userId]);
      if (!current.rowCount) throw new NotFoundError('Access request not found.');
      if (status === 'revoked' && current.rows[0].status !== 'approved') {
        throw new ConflictError('Only approved access can be revoked.');
      }
      await tx.query(`
        UPDATE access_requests SET role = CASE
            WHEN $3 = 'approved' AND status <> 'approved' THEN 'user' ELSE role END,
          status = $3, reviewed_at = $4,
          reviewer_tenant_id = $5, reviewer_user_id = $6
        WHERE tenant_id = $1 AND user_id = $2
      `, [
        identity.tenantId, identity.userId, status, new Date().toISOString(),
        reviewer.tenantId, reviewer.userId,
      ]);
    });
  }

  async setRole(identity: AccessIdentity, role: AccessRole, reviewer: AccessIdentity): Promise<void> {
    const updated = await this.db.query(`
      UPDATE access_requests SET role = $3, reviewed_at = $4,
        reviewer_tenant_id = $5, reviewer_user_id = $6
      WHERE tenant_id = $1 AND user_id = $2 AND status = 'approved'
    `, [identity.tenantId, identity.userId, role, new Date().toISOString(), reviewer.tenantId, reviewer.userId]);
    if (!updated.rowCount) throw new ConflictError('Only approved accounts can change role.');
  }
}
