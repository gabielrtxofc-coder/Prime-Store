/**
 * Script de provisionamento do perfil operacional (`scripts/provision-operator.sql`).
 *
 * Executa o ARQUIVO REAL, sem alterações, contra o PostgreSQL local de testes.
 * As contas com os UUIDs do script são criadas aqui como contas FICTÍCIAS do
 * banco local (e-mails `.invalid`); nenhuma conta real é tocada.
 *
 * Cenários exigidos pela auditoria da PR #17:
 *   - 2 contas não provisionadas
 *   - contas já provisionadas
 *   - conta existente inativa (is_active = false) -> reativada
 *   - UUID inexistente -> erro explícito, nada gravado
 *   - execução repetida -> idempotente, sem duplicidade
 *   - nunca toca senha, MFA, sessões nem allowlist administrativa
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Client, Notification } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connect, resetDatabase, runSql, sqlValue } from './helpers';

const SCRIPT = readFileSync(resolve(__dirname, '../../scripts/provision-operator.sql'), 'utf8');
const OWNER = '84e44688-e71e-4818-b25d-f2a62864bffd';
const ADMIN = 'fbe0d5af-e6ff-48c0-a7cb-b75a0dc449c4';

let client: Client;
let notices: string[] = [];

async function runScript(): Promise<Array<{ user_id: string; display_name: string; is_active: boolean; email_mascarado: string; tambem_admin: boolean }>> {
  notices = [];
  const results = await client.query(SCRIPT);
  const list = Array.isArray(results) ? results : [results];
  const select = list.filter((result) => result.command === 'SELECT').pop();
  return (select?.rows ?? []) as never;
}

async function createAuthUser(id: string, label: string) {
  await runSql(
    `insert into auth.users (id, email, encrypted_password, email_confirmed_at)
     values ($1, $2, $3, now())`,
    [id, `${label}@prime.invalid`, `hash-ficticio-${label}`],
  );
}

/** Retrato de tudo que o script NÃO pode alterar. */
async function untouchedSnapshot() {
  return runSql(
    `select
       (select coalesce(jsonb_agg(to_jsonb(u) order by u.id), '[]') from auth.users u) as users,
       (select coalesce(jsonb_agg(to_jsonb(f) order by f.id), '[]') from auth.mfa_factors f) as factors,
       (select coalesce(jsonb_agg(to_jsonb(a) order by a.user_id), '[]') from public.admin_users a) as admins`,
  );
}

async function operatorRows() {
  return runSql<{ user_id: string; display_name: string; is_active: boolean; created_by: string | null }>(
    `select user_id::text, display_name, is_active, created_by::text from public.operator_users order by display_name`,
  );
}

beforeAll(async () => {
  client = await connect();
  client.on('notice', (msg: Notification & { message?: string }) => notices.push(String(msg.message)));
});

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await resetDatabase();
});

describe('scripts/provision-operator.sql', () => {
  it('2 contas existentes e não provisionadas: insere as duas ativas e confirma as duas', async () => {
    await createAuthUser(OWNER, 'dono-ficticio');
    await createAuthUser(ADMIN, 'admin-ficticio');
    await runSql(
      `insert into auth.mfa_factors (user_id, factor_type, status) values ($1, 'totp', 'verified'), ($2, 'totp', 'unverified')`,
      [OWNER, ADMIN],
    );
    await runSql(
      `insert into public.admin_users (user_id, display_name, role) values ($1, 'Dono', 'owner'), ($2, 'Adm', 'admin')`,
      [OWNER, ADMIN],
    );
    const before = await untouchedSnapshot();

    const report = await runScript();

    expect(report).toHaveLength(2);
    expect(report.every((row) => row.is_active && row.tambem_admin)).toBe(true);
    expect(report.map((row) => row.email_mascarado).join(' ')).not.toMatch(/dono-ficticio@|admin-ficticio@/);
    expect(notices.join('\n')).toMatch(/contas_encontradas=2, inseridas=2, reativadas=0, sem_alteracao=0/);
    expect(await operatorRows()).toEqual([
      { user_id: ADMIN, display_name: 'Administrador Prime Store', is_active: true, created_by: null },
      { user_id: OWNER, display_name: 'Proprietário Prime Store', is_active: true, created_by: null },
    ]);
    // Senha, MFA e allowlist administrativa intactos.
    expect(await untouchedSnapshot()).toEqual(before);
  });

  it('contas já provisionadas e ativas: nada muda (nem updated_at)', async () => {
    await createAuthUser(OWNER, 'dono-ficticio');
    await createAuthUser(ADMIN, 'admin-ficticio');
    await runScript();
    const stamp = await runSql(`select user_id, updated_at from public.operator_users order by user_id`);

    await runScript();

    expect(notices.join('\n')).toMatch(/inseridas=0, reativadas=0, sem_alteracao=2/);
    expect(await runSql(`select user_id, updated_at from public.operator_users order by user_id`)).toEqual(stamp);
  });

  it('conta existente com is_active = false: é REATIVADA, sem trocar nome nem created_by', async () => {
    await createAuthUser(OWNER, 'dono-ficticio');
    await createAuthUser(ADMIN, 'admin-ficticio');
    await runSql(
      `insert into public.operator_users (user_id, display_name, is_active, created_by)
       values ($1, 'Nome Personalizado', false, $2)`,
      [OWNER, ADMIN],
    );

    const report = await runScript();

    expect(notices.join('\n')).toMatch(/inseridas=1, reativadas=1, sem_alteracao=0/);
    expect(report.every((row) => row.is_active)).toBe(true);
    const owner = (await operatorRows()).find((row) => row.user_id === OWNER);
    expect(owner).toEqual({ user_id: OWNER, display_name: 'Nome Personalizado', is_active: true, created_by: ADMIN });
  });

  it('UUID inexistente em auth.users: erro explícito e NADA é gravado', async () => {
    await createAuthUser(OWNER, 'dono-ficticio');
    // ADMIN não existe no Auth.
    await expect(runScript()).rejects.toThrow(
      new RegExp(`conta_nao_encontrada: ${ADMIN} \\(Administrador Prime Store\\)`),
    );
    expect(await sqlValue<number>(`select count(*)::int from public.operator_users`)).toBe(0);
  });

  it('UUID inexistente não desfaz nem altera linhas que já existiam', async () => {
    await createAuthUser(OWNER, 'dono-ficticio');
    await runSql(`insert into public.operator_users (user_id, display_name, is_active) values ($1, 'Dono', false)`, [OWNER]);
    await expect(runScript()).rejects.toThrow(/conta_nao_encontrada/);
    expect(await operatorRows()).toEqual([{ user_id: OWNER, display_name: 'Dono', is_active: false, created_by: null }]);
  });

  it('execução repetida (3x): idempotente, sem duplicidade e com o mesmo resultado', async () => {
    await createAuthUser(OWNER, 'dono-ficticio');
    await createAuthUser(ADMIN, 'admin-ficticio');
    const first = await runScript();
    const second = await runScript();
    const third = await runScript();
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(await sqlValue<number>(`select count(*)::int from public.operator_users`)).toBe(2);
  });

  it('o script não referencia tabelas de senha/sessão/MFA nem a allowlist administrativa para escrita', () => {
    const code = SCRIPT.split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .toLowerCase();
    expect(code).not.toMatch(/auth\.(sessions|mfa_factors|identities|refresh_tokens)/);
    expect(code).not.toMatch(/(update|insert into|delete from)\s+(auth\.|public\.admin_users)/);
    expect(code).not.toMatch(/encrypted_password|delete\s+from|truncate/);
    expect(code).not.toMatch(/\bbegin;|\bcommit;/); // bloco DO atômico, sem transação pendurada em caso de erro
  });
});
