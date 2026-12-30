// TEST ONLY. Never deploy this entry point. D1 reads and DO SQLite remain available.
import worker, { VaultCoordinator as RealVault, MirrorCoordinator as RealMirror } from '../../src/worker/index';
import type { Env } from '../../src/worker/types';

type TestEnv = Env & { TEST_D1_FAULT: 'none' | 'all' | 'links' | 'state' | 'reads'; TEST_NOW_MS: string };
const quotaError = () => new Error('D1_ERROR: exceeded daily write quota (code 7500)');
function testEnv(env: TestEnv): Env {
  // Date.now drives outbox eligibility and quota reset; real ISO timestamps are not asserted.
  Date.now = () => Number(env.TEST_NOW_MS);
  const db = env.DB;
  const statements = new WeakMap<object, { raw: D1PreparedStatement; sql: string }>();
  const blocked = (sql: string) => env.TEST_D1_FAULT === 'all'
    ? /^(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql.trim())
    : env.TEST_D1_FAULT === 'links' ? /^DELETE FROM links WHERE source=\?/i.test(sql.trim())
    : env.TEST_D1_FAULT === 'state' ? /^(INSERT OR REPLACE INTO state|DELETE FROM state)/i.test(sql.trim())
    : env.TEST_D1_FAULT === 'reads' && /^SELECT (key,value FROM state|sha,active FROM notes)/i.test(sql.trim());
  const wrap = (raw: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(raw, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), sql);
        if (['run', 'first', 'all', 'raw'].includes(String(key))) return async (...args: unknown[]) => {
          if (blocked(sql)) throw quotaError();
          return (target as any)[key](...args);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    statements.set(proxy, { raw, sql });
    return proxy;
  };
  const DB = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
      if (key === 'batch') return async (items: D1PreparedStatement[]) => {
        const batch = items.map(item => statements.get(item)!);
        if (batch.some(item => blocked(item.sql))) throw quotaError();
        return target.batch(batch.map(item => item.raw));
      };
      if (key === 'exec') return async (sql: string) => {
        if (sql.split(';').some(blocked)) throw quotaError();
        return target.exec(sql);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...env, DB };
}
export class VaultCoordinator extends RealVault {
  constructor(ctx: DurableObjectState, env: TestEnv) { super(ctx, testEnv(env)); }
}
export class MirrorCoordinator extends RealMirror {
  constructor(ctx: DurableObjectState, env: TestEnv) { super(ctx, testEnv(env)); }
}
export default {
  fetch(request: Request, env: TestEnv, ctx: ExecutionContext) {
    return worker.fetch(request, testEnv(env), ctx);
  },
  scheduled(event: ScheduledController, env: TestEnv, ctx: ExecutionContext) {
    return worker.scheduled(event, testEnv(env), ctx);
  },
};
