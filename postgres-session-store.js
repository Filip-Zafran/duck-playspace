import session from 'express-session';
import { getPool } from './db.js';

export class PostgresSessionStore extends session.Store {
  constructor({ ttlMs = 60 * 60 * 1000 } = {}) {
    super();
    this.pool = getPool();
    this.ttlMs = ttlMs;
  }

  getExpiry(sessionData) {
    const cookieExpiry = sessionData?.cookie?.expires;
    const expiry = cookieExpiry
      ? new Date(cookieExpiry)
      : new Date(Date.now() + (sessionData?.cookie?.originalMaxAge ?? this.ttlMs));
    return Number.isNaN(expiry.getTime()) ? new Date(Date.now() + this.ttlMs) : expiry;
  }

  get(sid, callback) {
    this.pool.query(
      'SELECT sess FROM app_sessions WHERE sid = $1 AND expire > NOW()',
      [sid]
    ).then(({ rows }) => callback(null, rows[0]?.sess ?? null)).catch(callback);
  }

  set(sid, sessionData, callback = () => {}) {
    this.pool.query(
      `INSERT INTO app_sessions (sid, sess, expire)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
      [sid, JSON.stringify(sessionData), this.getExpiry(sessionData)]
    ).then(() => callback(null)).catch(callback);
  }

  touch(sid, sessionData, callback = () => {}) {
    this.pool.query(
      'UPDATE app_sessions SET expire = $2 WHERE sid = $1',
      [sid, this.getExpiry(sessionData)]
    ).then(() => callback(null)).catch(callback);
  }

  destroy(sid, callback = () => {}) {
    this.pool.query('DELETE FROM app_sessions WHERE sid = $1', [sid])
      .then(() => callback(null))
      .catch(callback);
  }
}
