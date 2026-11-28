import { randomBytes } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  credentialFingerprint,
  encryptText,
  loadSecretMaterial,
  toBase64,
  type SecretMaterial,
} from '../../supabase/functions/_shared/crypto';
import {
  resetDatabase,
  runAs,
  runSql,
  seedAdmin,
  seedProduct,
  sqlValue,
} from './helpers';

/**
 * Missão — simplificação da autenticação operacional.
 *
 * Perfil OPERACIONAL: e-mail + senha (sessão AAL1, sem TOTP) e acesso apenas
 * às funções `ops_*`. Estes testes provam, no próprio PostgreSQL:
 *  - o operador altera estoque e informações autorizadas de produto em AAL1;
 *  - campos/ações não autorizados são recusados (não descartados);
 *  - funções administrativas continuam exigindo allowlist admin + AAL2;
 *  - nenhuma saída operacional contém credenciais, fingerprint, custo,
 *    pedidos ou dados de cliente;
 *  - ninguém se autopromove a operador; tabelas seguem fechadas.
 */

async function seedUser(prefix = 'op'): Promise<string> {
  const rows = await runSql<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [
    `${prefix}-${randomBytes(4).toString('hex')}@prime.invalid`,
  ]);
  return rows[0].id;
}

async function seedOperator(active = true): Promise<string> {
  const userId = await seedUser('operador');
  await runSql(`insert into public.operator_users (user_id, display_name, is_active) values ($1, 'Operador Loja', $2)`, [
    userId,
    active,
  ]);
  return userId;
}

function asUser(userId: string, aal: 'aal1' | 'aal2' = 'aal1') {
  return { role: 'authenticated', claims: { sub: userId, role: 'authenticated', aal } } as const;
}

/** Exatamente o que o PostgREST faz com a service role da Edge Function. */
const AS_SERVER = { role: 'service_role', claims: { role: 'service_role' } } as const;

let material: SecretMaterial;

/** Envelope real (AES-256-GCM, mesmo formato da Edge Function). */
async function sealed(email: string, password: string) {
  return {
    emailEnc: toBase64(await encryptText(material.encryptionKey, email)),
    passwordEnc: toBase64(await encryptText(material.encryptionKey, password)),
    fingerprint: await credentialFingerprint(material, email, password),
  };
}

/** Bytes aleatórios SEM envelope válido (1º byte = 0, nunca a versão 1). */
function garbageB64(): string {
  const bytes = randomBytes(48);
  bytes[0] = 0;
  return bytes.toString('base64');
}

async function serverAdd(actor: string | null, productId: string, email: string, password: string, notes = '') {
  const c = await sealed(email, password);
  const rows = await runAs<{ r: { id: string; status: string } }>(
    `select public.srv_ops_add_stock_unit($1, $2, $3, $4, $5, $6) as r`,
    [actor, productId, c.emailEnc, c.passwordEnc, c.fingerprint, notes],
    AS_SERVER,
  );
  return rows[0].r;
}

async function opsCall<T = unknown>(userId: string, sql: string, values: unknown[] = [], aal: 'aal1' | 'aal2' = 'aal1') {
  const rows = await runAs<{ r: T }>(sql, values, asUser(userId, aal));
  return rows[0]?.r as T;
}

const FORBIDDEN_OUTPUT_KEYS = [
  'cost_cents',
  'margin_cents',
  'account_email_enc',
  'account_password_enc',
  'credential_fingerprint',
  'email',
  'password',
  'sold_order_id',
  'reservation_order_id',
  'customer_email',
  'customer_name',
  'created_by',
  'updated_by',
  // Preço, categoria e histórico de preços: exclusivos do perfil administrativo.
  'price_cents',
  'category_id',
  'category_label',
  'old_price_cents',
  'new_price_cents',
  'old_cost_cents',
  'new_cost_cents',
  'price_history',
];

/** Qualquer chave que lembre preço, categoria, custo, margem ou histórico de preço. */
const FORBIDDEN_KEY_PATTERN = /price|categor|cost|margin|history/i;

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => collectKeys(item, keys));
  else if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      keys.add(key);
      collectKeys(inner, keys);
    }
  }
  return keys;
}

function expectNoSensitiveKeys(value: unknown) {
  const keys = collectKeys(value);
  for (const forbidden of FORBIDDEN_OUTPUT_KEYS) {
    expect(keys.has(forbidden), `saída operacional expôs "${forbidden}"`).toBe(false);
  }
  for (const key of keys) {
    expect(FORBIDDEN_KEY_PATTERN.test(key), `saída operacional expôs a chave ${key}`).toBe(false);
  }
}

beforeAll(async () => {
  await resetDatabase();
  material = await loadSecretMaterial(toBase64(randomBytes(32)));
});

describe('perfil operacional — estrutura e isolamento', () => {
  it('operator_users tem RLS, nenhuma política e nenhum grant para anon/authenticated', async () => {
    const rls = await sqlValue<boolean>(
      `select relrowsecurity from pg_class where oid = 'public.operator_users'::regclass`,
    );
    expect(rls).toBe(true);
    const policies = await sqlValue<number>(
      `select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'operator_users'`,
    );
    expect(policies).toBe(0);
    for (const role of ['anon', 'authenticated']) {
      for (const privilege of ['select', 'insert', 'update', 'delete']) {
        const allowed = await sqlValue<boolean>(
          `select has_table_privilege($1, 'public.operator_users', $2)`,
          [role, privilege],
        );
        expect(allowed, `${role} ${privilege}`).toBe(false);
      }
    }
  });

  it('anon não executa nenhuma função ops_* nem is_operator', async () => {
    const rows = await runSql<{ proname: string; allowed: boolean }>(
      `select p.proname, has_function_privilege('anon', p.oid, 'execute') as allowed
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and (p.proname like 'ops\\_%' or p.proname like '%operator%')`,
    );
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) expect(row.allowed, row.proname).toBe(false);
  });

  it('funções internas (assert/log/projeção/servidor) não são executáveis pelo cliente', async () => {
    for (const fn of [
      'assert_operator',
      'assert_operator_actor',
      'assert_server_role',
      'stock_envelope_valid',
      'log_operator_action',
      'ops_product_projection',
      'srv_ops_add_stock_unit',
      'srv_ops_import_stock_units',
    ]) {
      const allowed = await sqlValue<boolean>(
        `select bool_or(has_function_privilege('authenticated', p.oid, 'execute'))
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = $1`,
        [fn],
      );
      expect(allowed, fn).toBe(false);
    }
  });

  it('toda função ops_* exposta começa por assert_operator() e é SECURITY DEFINER com search_path fixo', async () => {
    const rows = await runSql<{ proname: string; src: string; secdef: boolean; config: string[] | null }>(
      `select p.proname, p.prosrc as src, p.prosecdef as secdef, p.proconfig as config
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'ops\\_%' and p.proname <> 'ops_product_projection'`,
    );
    // 7 funções do navegador. As de gravação de credencial são srv_ops_*.
    expect(rows.length).toBe(7);
    for (const row of rows) {
      expect(row.src, row.proname).toContain('assert_operator()');
      expect(row.secdef, row.proname).toBe(true);
      expect((row.config ?? []).join(','), row.proname).toContain('search_path=public, pg_temp');
    }
  });

  it('ninguém se autopromove a operador (insert direto negado)', async () => {
    const userId = await seedUser('intruso');
    await expect(
      runAs(
        `insert into public.operator_users (user_id, display_name) values ($1, 'Eu mesmo')`,
        [userId],
        asUser(userId),
      ),
    ).rejects.toThrow(/permission denied/);
    const count = await sqlValue<number>(
      `select count(*)::int from public.operator_users where user_id = $1`,
      [userId],
    );
    expect(count).toBe(0);
  });

  it('operador não lê tabelas diretamente (produtos, estoque, pedidos, admin_users)', async () => {
    const operator = await seedOperator();
    for (const table of ['products', 'stock_units', 'orders', 'payments', 'admin_users', 'operator_users', 'admin_audit_log']) {
      await expect(runAs(`select * from public.${table} limit 1`, [], asUser(operator)), table).rejects.toThrow(
        /permission denied/,
      );
    }
  });
});

describe('perfil operacional — sessão (e-mail + senha, AAL1)', () => {
  it('operador ativo em AAL1 abre a sessão operacional', async () => {
    const operator = await seedOperator();
    const session = await opsCall<{ user_id: string; profile: string; display_name: string }>(
      operator,
      `select public.ops_session() as r`,
    );
    expect(session.user_id).toBe(operator);
    expect(session.profile).toBe('operational');
    expect(await opsCall<boolean>(operator, `select public.is_operator() as r`)).toBe(true);
  });

  it('usuário autenticado fora da allowlist recebe not_operator', async () => {
    const stranger = await seedUser('estranho');
    await expect(runAs(`select public.ops_session()`, [], asUser(stranger))).rejects.toThrow(/not_operator/);
    expect(await opsCall<boolean>(stranger, `select public.is_operator() as r`)).toBe(false);
  });

  it('operador desativado perde o acesso imediatamente', async () => {
    const operator = await seedOperator(false);
    await expect(runAs(`select public.ops_session()`, [], asUser(operator))).rejects.toThrow(/not_operator/);
  });

  it('sem JWT (sub ausente) a chamada é recusada', async () => {
    await expect(
      runAs(`select public.ops_session()`, [], { role: 'authenticated', claims: { role: 'authenticated' } as never }),
    ).rejects.toThrow(/not_authenticated|not_operator/);
  });

  it('operador NÃO é administrador: admin_* recusam em AAL1 e também em AAL2', async () => {
    const operator = await seedOperator();
    for (const aal of ['aal1', 'aal2'] as const) {
      await expect(runAs(`select public.admin_list_products(null, true)`, [], asUser(operator, aal))).rejects.toThrow(
        /not_admin/,
      );
      await expect(runAs(`select public.admin_indicators()`, [], asUser(operator, aal))).rejects.toThrow(/not_admin/);
      await expect(
        runAs(`select public.admin_list_stock(null, null, null, 10, 0, true)`, [], asUser(operator, aal)),
      ).rejects.toThrow(/not_admin/);
    }
  });

  it('administrador em AAL1 continua bloqueado no perfil administrativo (proteção preservada)', async () => {
    const admin = await seedAdmin('owner');
    await expect(runAs(`select public.admin_indicators()`, [], asUser(admin, 'aal1'))).rejects.toThrow(
      /mfa_required/,
    );
  });
});

describe('perfil operacional — produtos', () => {
  let operator: string;
  let productId: string;

  beforeEach(async () => {
    operator = await seedOperator();
    productId = (await seedProduct({ costCents: 1234, priceCents: 5000, stockUnits: 1 })).productId;
  });

  it('lista produtos sem custo, margem ou autoria', async () => {
    const products = await opsCall<Array<Record<string, unknown>>>(
      operator,
      `select public.ops_list_products(null, true) as r`,
    );
    const found = products.find((item) => item.id === productId);
    expect(found).toBeTruthy();
    expect(found?.available_units).toBe(1);
    expectNoSensitiveKeys(products);
  });

  it('atualiza campos operacionais autorizados em AAL1 e registra auditoria com perfil operacional', async () => {
    const product = await opsCall<Record<string, unknown>>(
      operator,
      `select public.ops_update_product($1, $2::jsonb) as r`,
      [
        productId,
        JSON.stringify({
          name: 'Nome Operacional',
          short_description: 'Resumo novo',
          instructions: 'Novas instruções',
          conditions: ['Uso individual'],
          access_validity_label: '60 dias',
          max_quantity_per_order: 3,
          is_featured: true,
        }),
      ],
    );
    expect(product.name).toBe('Nome Operacional');
    expect(product.max_quantity_per_order).toBe(3);
    expectNoSensitiveKeys(product);

    const stored = await runSql<{ name: string; cost_cents: number; price_cents: number }>(
      `select name, cost_cents, price_cents from public.products where id = $1`,
      [productId],
    );
    expect(stored[0]).toMatchObject({ name: 'Nome Operacional', cost_cents: 1234, price_cents: 5000 });

    const audit = await runSql<{ metadata: Record<string, unknown> }>(
      `select metadata from public.admin_audit_log
        where actor_user_id = $1 and action = 'product_updated' and entity_id = $2::text`,
      [operator, productId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata.profile).toBe('operational');
  });

  it.each([
    ['price_cents', 1],
    ['cost_cents', 0],
    ['slug', 'slug-roubado'],
    ['category_id', 'games'],
    ['archived_at', '2026-01-01T00:00:00Z'],
    ['created_by', '00000000-0000-0000-0000-000000000001'],
  ])('recusa alteração de campo não autorizado: %s', async (field, value) => {
    await expect(
      runAs(
        `select public.ops_update_product($1, $2::jsonb)`,
        [productId, JSON.stringify({ name: 'Ok', [field]: value })],
        asUser(operator),
      ),
    ).rejects.toThrow(/operator_field_not_allowed/);
    const stored = await runSql<{ name: string; price_cents: number; cost_cents: number; slug: string }>(
      `select name, price_cents, cost_cents, slug from public.products where id = $1`,
      [productId],
    );
    expect(stored[0].name).not.toBe('Ok');
    expect(stored[0].price_cents).toBe(5000);
    expect(stored[0].cost_cents).toBe(1234);
  });

  it('nenhuma resposta operacional contém preço, categoria, custo, margem ou histórico de preços', async () => {
    // Histórico de preço real existe no banco (alteração feita fora do perfil operacional).
    await runSql(`update public.products set price_cents = 6100, cost_cents = 1300 where id = $1`, [productId]);
    const outputs: Array<[string, unknown]> = [
      ['ops_session', await opsCall(operator, `select public.ops_session() as r`)],
      ['ops_list_products', await opsCall(operator, `select public.ops_list_products(null, true) as r`)],
      ['ops_list_products(busca)', await opsCall(operator, `select public.ops_list_products('Produto', false) as r`)],
      [
        'ops_update_product',
        await opsCall(operator, `select public.ops_update_product($1, $2::jsonb) as r`, [productId, JSON.stringify({ name: 'Sem preço' })]),
      ],
      ['ops_set_product_active', await opsCall(operator, `select public.ops_set_product_active($1, true) as r`, [productId])],
      ['ops_stock_summary', await opsCall(operator, `select public.ops_stock_summary() as r`)],
      ['ops_list_stock', await opsCall(operator, `select public.ops_list_stock($1, null, null, 50, 0) as r`, [productId])],
    ];
    for (const [name, output] of outputs) {
      expect(output, name).toBeTruthy();
      expectNoSensitiveKeys(output);
    }
    const listed = (outputs[1][1] as Array<Record<string, unknown>>).find((item) => item.id === productId);
    expect(Object.keys(listed ?? {}).sort()).toEqual(
      [
        'access_validity_label', 'available_units', 'conditions', 'description', 'disabled_units', 'id',
        'image_url', 'instructions', 'is_active', 'is_featured', 'max_quantity_per_order', 'name',
        'reserved_units', 'short_description', 'slug', 'sold_units', 'updated_at',
      ].sort(),
    );
    const projected = outputs[3][1] as Record<string, unknown>;
    expect(Object.keys(projected).sort()).toEqual(
      [
        'access_validity_label', 'conditions', 'description', 'id', 'image_url', 'instructions', 'is_active',
        'is_featured', 'max_quantity_per_order', 'name', 'short_description', 'slug', 'updated_at',
      ].sort(),
    );
  });

  it('o perfil administrativo continua recebendo preço e categoria', async () => {
    const admin = await seedAdmin('admin');
    const rows = await runAs<{ r: unknown }>(
      `select public.admin_list_products(null, true) as r`,
      [],
      { role: 'authenticated', claims: { sub: admin, role: 'authenticated', aal: 'aal2' } },
    );
    const keys = collectKeys(rows[0].r);
    expect(keys.has('price_cents')).toBe(true);
    expect(keys.has('category_id')).toBe(true);
  });

  it('edição operacional funciona para TODOS os campos permitidos, sem tocar em preço/categoria/custo', async () => {
    const before = await runSql<{ price_cents: number; cost_cents: number; category_id: string; slug: string }>(
      `select price_cents, cost_cents, category_id, slug from public.products where id = $1`,
      [productId],
    );
    const patch = {
      name: 'Nome Completo Operacional',
      short_description: 'Resumo operacional',
      description: 'Descrição longa operacional',
      instructions: 'Instruções operacionais',
      conditions: ['Uso individual', 'Sem troca de senha'],
      image_url: 'https://cdn.exemplo.com/produto.png',
      access_validity_label: '90 dias',
      max_quantity_per_order: 4,
      is_featured: true,
      is_active: false,
    };
    const result = await opsCall<Record<string, unknown>>(
      operator,
      `select public.ops_update_product($1, $2::jsonb) as r`,
      [productId, JSON.stringify(patch)],
    );
    expect(result).toMatchObject(patch);
    expectNoSensitiveKeys(result);

    const stored = await runSql<Record<string, unknown>>(
      `select name, short_description, description, instructions, conditions, image_url,
              access_validity_label, max_quantity_per_order, is_featured, is_active,
              price_cents, cost_cents, category_id, slug
         from public.products where id = $1`,
      [productId],
    );
    expect(stored[0]).toMatchObject({ ...patch, ...before[0] });

    // Cada campo também pode ser alterado sozinho.
    const single: Array<[string, unknown]> = [
      ['name', 'Só o nome'],
      ['short_description', 'Só o resumo'],
      ['description', 'Só a descrição'],
      ['instructions', 'Só as instruções'],
      ['conditions', ['Só uma condição']],
      ['image_url', 'https://cdn.exemplo.com/outra.png'],
      ['access_validity_label', '30 dias'],
      ['max_quantity_per_order', 2],
      ['is_featured', false],
      ['is_active', true],
    ];
    for (const [field, value] of single) {
      const updated = await opsCall<Record<string, unknown>>(
        operator,
        `select public.ops_update_product($1, $2::jsonb) as r`,
        [productId, JSON.stringify({ [field]: value })],
      );
      expect(updated[field], field).toEqual(value);
    }
    const after = await runSql(`select price_cents, cost_cents, category_id, slug from public.products where id = $1`, [productId]);
    expect(after[0]).toEqual(before[0]);
  });

  it('respeita as restrições do produto (quantidade máxima válida)', async () => {
    await expect(
      runAs(
        `select public.ops_update_product($1, $2::jsonb)`,
        [productId, JSON.stringify({ max_quantity_per_order: 0 })],
        asUser(operator),
      ),
    ).rejects.toThrow();
  });

  it('ativa e desativa produto', async () => {
    const off = await opsCall<Record<string, unknown>>(
      operator,
      `select public.ops_set_product_active($1, false) as r`,
      [productId],
    );
    expect(off.is_active).toBe(false);
    const on = await opsCall<Record<string, unknown>>(
      operator,
      `select public.ops_set_product_active($1, true) as r`,
      [productId],
    );
    expect(on.is_active).toBe(true);
  });

  it('não existe função operacional para criar produto, alterar preço ou ver histórico', async () => {
    const names = await runSql<{ proname: string }>(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'ops\\_%'`,
    );
    const list = names.map((row) => row.proname);
    for (const missing of ['ops_create_product', 'ops_get_product', 'ops_list_orders', 'ops_indicators', 'ops_audit_log']) {
      expect(list).not.toContain(missing);
    }
  });
});

describe('perfil operacional — estoque', () => {
  let operator: string;
  let productId: string;
  let unitId: string;

  beforeEach(async () => {
    operator = await seedOperator();
    const seed = await seedProduct({ stockUnits: 2 });
    productId = seed.productId;
    unitId = seed.units[0];
  });

  it('resumo e listagem não expõem credencial, fingerprint ou vínculo com pedidos', async () => {
    const summary = await opsCall<{ products: Array<Record<string, unknown>> }>(
      operator,
      `select public.ops_stock_summary() as r`,
    );
    const row = summary.products.find((item) => item.product_id === productId);
    expect(row?.available_units).toBe(2);
    expectNoSensitiveKeys(summary);

    const list = await opsCall<{ items: Array<Record<string, unknown>>; total: number }>(
      operator,
      `select public.ops_list_stock($1, null, null, 50, 0) as r`,
      [productId],
    );
    expect(list.total).toBe(2);
    expectNoSensitiveKeys(list);
  });

  it('servidor grava unidade em nome do operador (ator validado) e audita', async () => {
    const result = await serverAdd(operator, productId, 'nova@exemplo.com', 'senha-nova', 'lote do dia');
    expect(result.status).toBe('available');
    const stored = await runSql<{ created_by: string; fp: string }>(
      `select created_by::text, credential_fingerprint as fp from public.stock_units where id = $1`,
      [result.id],
    );
    expect(stored[0].created_by).toBe(operator);
    expect(stored[0].fp).toBe(await credentialFingerprint(material, 'nova@exemplo.com', 'senha-nova'));
    const audit = await sqlValue<number>(
      `select count(*)::int from public.admin_audit_log
        where actor_user_id = $1 and action = 'stock_unit_added' and metadata->>'profile' = 'operational'`,
      [operator],
    );
    expect(audit).toBe(1);
  });

  it('credencial duplicada é recusada (duplicate_credential), sem segunda linha', async () => {
    await serverAdd(operator, productId, 'dup@exemplo.com', 'x-123456');
    await expect(serverAdd(operator, productId, 'DUP@exemplo.com ', 'x-123456')).rejects.toThrow(/duplicate_credential/);
    const count = await sqlValue<number>(`select count(*)::int from public.stock_units where product_id = $1`, [productId]);
    expect(count).toBe(3);
  });
});

describe('gravação de credenciais — somente servidor (achado crítico da auditoria)', () => {
  let operator: string;
  let productId: string;

  beforeEach(async () => {
    operator = await seedOperator();
    productId = (await seedProduct()).productId;
  });

  async function unitCount() {
    return sqlValue<number>(`select count(*)::int from public.stock_units where product_id = $1`, [productId]);
  }

  it('não existe mais função ops_* do navegador que grave credenciais', async () => {
    const names = (
      await runSql<{ proname: string }>(
        `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`,
      )
    ).map((row) => row.proname);
    expect(names).not.toContain('ops_add_stock_unit');
    expect(names).not.toContain('ops_import_stock_units');
    expect(names).toContain('srv_ops_add_stock_unit');
    expect(names).toContain('srv_ops_import_stock_units');
  });

  it('srv_ops_* só são executáveis por service_role e checam papel + allowlist por dentro', async () => {
    const rows = await runSql<{ proname: string; src: string; auth: boolean; anon: boolean; pub: boolean; srv: boolean }>(
      `select p.proname, p.prosrc as src,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where a.grantee = 0 and a.privilege_type = 'EXECUTE') as pub,
              has_function_privilege('service_role', p.oid, 'execute') as srv
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'srv\\_ops\\_%'`,
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row, row.proname).toMatchObject({ auth: false, anon: false, pub: false, srv: true });
      expect(row.src.indexOf('assert_server_role()'), row.proname).toBeGreaterThan(-1);
      expect(row.src, row.proname).toContain('assert_operator_actor(p_actor)');
      expect(row.src, row.proname).toContain('stock_envelope_valid');
    }
  });

  it('operador chamando a RPC diretamente (JWT do navegador): RECUSADO', async () => {
    const c = await sealed('direto@exemplo.com', 'senha-direta');
    await expect(
      runAs(
        `select public.srv_ops_add_stock_unit($1, $2, $3, $4, $5, '')`,
        [operator, productId, c.emailEnc, c.passwordEnc, c.fingerprint],
        asUser(operator),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      runAs(
        `select public.srv_ops_import_stock_units($1, $2, $3::jsonb, '[]'::jsonb, 'x.csv')`,
        [operator, productId, JSON.stringify([{ row_number: 2, email_enc: c.emailEnc, password_enc: c.passwordEnc, fingerprint: c.fingerprint }])],
        asUser(operator),
      ),
    ).rejects.toThrow(/permission denied/);
    expect(await unitCount()).toBe(0);
  });

  it('operador forjando claim role=service_role no papel authenticated: RECUSADO', async () => {
    const c = await sealed('forjado@exemplo.com', 'senha-forjada');
    await expect(
      runAs(
        `select public.srv_ops_add_stock_unit($1, $2, $3, $4, $5, '')`,
        [operator, productId, c.emailEnc, c.passwordEnc, c.fingerprint],
        { role: 'authenticated', claims: { sub: operator, role: 'service_role' } },
      ),
    ).rejects.toThrow(/permission denied/);
    expect(await unitCount()).toBe(0);
  });

  it('usuário não autenticado (anon): RECUSADO', async () => {
    const c = await sealed('anon@exemplo.com', 'senha-anon');
    await expect(
      runAs(
        `select public.srv_ops_add_stock_unit($1, $2, $3, $4, $5, '')`,
        [operator, productId, c.emailEnc, c.passwordEnc, c.fingerprint],
        { role: 'anon', claims: { role: 'anon' } },
      ),
    ).rejects.toThrow(/permission denied/);
    expect(await unitCount()).toBe(0);
  });

  it('autenticado que não é operador: RECUSADO (direto e via servidor)', async () => {
    const stranger = await seedUser('estranho');
    const c = await sealed('estranho@exemplo.com', 'senha-estranha');
    await expect(
      runAs(
        `select public.srv_ops_add_stock_unit($1, $2, $3, $4, $5, '')`,
        [stranger, productId, c.emailEnc, c.passwordEnc, c.fingerprint],
        asUser(stranger),
      ),
    ).rejects.toThrow(/permission denied/);
    // Mesmo pela service role, o banco reconfere a allowlist do ator.
    await expect(serverAdd(stranger, productId, 'estranho@exemplo.com', 'senha-estranha')).rejects.toThrow(/not_operator/);
    expect(await unitCount()).toBe(0);
  });

  it('servidor sem ator, ou com operador desativado: RECUSADO', async () => {
    await expect(serverAdd(null, productId, 'semator@exemplo.com', 'senha-1')).rejects.toThrow(/not_authenticated/);
    const inactive = await seedOperator(false);
    await expect(serverAdd(inactive, productId, 'inativo@exemplo.com', 'senha-1')).rejects.toThrow(/not_operator/);
    expect(await unitCount()).toBe(0);
  });

  it('segunda barreira: mesmo com EXECUTE (superusuário), sem papel de serviço no JWT => server_only', async () => {
    const c = await sealed('barreira@exemplo.com', 'senha-barreira');
    await expect(
      runAs(
        `select public.srv_ops_add_stock_unit($1, $2, $3, $4, $5, '')`,
        [operator, productId, c.emailEnc, c.passwordEnc, c.fingerprint],
        { claims: { sub: operator, role: 'authenticated' } },
      ),
    ).rejects.toThrow(/server_only/);
    expect(await unitCount()).toBe(0);
  });

  it('ciphertext adulterado (fora do envelope AES-GCM v1): RECUSADO', async () => {
    const c = await sealed('cifra@exemplo.com', 'senha-cifra');
    const raw = Buffer.from(c.emailEnc, 'base64');
    const wrongVersion = Buffer.from(raw);
    wrongVersion[0] = 2;
    const cases = [
      wrongVersion.toString('base64'), // versão de envelope desconhecida
      raw.subarray(0, 20).toString('base64'), // truncado
      garbageB64(), // bytes aleatórios sem envelope (1º byte != 1)
      'isto não é base64 !!!', // nem base64
      '', // vazio
    ];
    for (const emailEnc of cases) {
      await expect(
        runAs(
          `select public.srv_ops_add_stock_unit($1, $2, $3, $4, $5, '')`,
          [operator, productId, emailEnc, c.passwordEnc, c.fingerprint],
          AS_SERVER,
        ),
        emailEnc.slice(0, 16),
      ).rejects.toThrow(/invalid_ciphertext/);
    }
    expect(await unitCount()).toBe(0);
  });

  it('fingerprint adulterado (fora do formato HMAC-SHA256 hex): RECUSADO', async () => {
    const c = await sealed('fp@exemplo.com', 'senha-fp');
    for (const fingerprint of ['abc', c.fingerprint.toUpperCase(), `${c.fingerprint}00`, 'g'.repeat(64), '']) {
      await expect(
        runAs(
          `select public.srv_ops_add_stock_unit($1, $2, $3, $4, $5, '')`,
          [operator, productId, c.emailEnc, c.passwordEnc, fingerprint],
          AS_SERVER,
        ),
      ).rejects.toThrow(/invalid_fingerprint/);
    }
    expect(await unitCount()).toBe(0);
  });

  it('importação pelo servidor: válidas gravadas, duplicadas e envelopes inválidos reportados', async () => {
    const rows = [];
    for (const [index, n] of [1, 2, 2].entries()) {
      const c = await sealed(`lote${n}@exemplo.com`, `s${n}-senha`);
      rows.push({ row_number: index + 2, email_enc: c.emailEnc, password_enc: c.passwordEnc, fingerprint: c.fingerprint, notes: '' });
    }
    const bad = await sealed('ruim@exemplo.com', 'senha-ruim');
    rows.push({ row_number: 5, email_enc: garbageB64(), password_enc: bad.passwordEnc, fingerprint: bad.fingerprint, notes: '' });
    const result = await runAs<{ r: { imported: number; duplicates: number; invalid: number; failures: Array<{ row_number: number; reason: string }> } }>(
      `select public.srv_ops_import_stock_units($1, $2, $3::jsonb, $4::jsonb, 'lote.csv') as r`,
      [operator, productId, JSON.stringify(rows), JSON.stringify([{ row_number: 9, reason: 'invalid_email' }])],
      AS_SERVER,
    );
    const report = result[0].r;
    expect(report).toMatchObject({ imported: 2, duplicates: 1, invalid: 2 });
    expect(report.failures.map((f) => f.row_number).sort()).toEqual([4, 5, 9]);
    expectNoSensitiveKeys(report);
    expect(await unitCount()).toBe(2);
    const createdBy = await runSql<{ created_by: string }>(
      `select distinct created_by::text from public.stock_units where product_id = $1`,
      [productId],
    );
    expect(createdBy).toEqual([{ created_by: operator }]);
  });

  it('importação: não-operador recusado pelo servidor e nada é gravado (nem lote)', async () => {
    const stranger = await seedUser('estranho');
    const c = await sealed('l@exemplo.com', 'senha-l');
    await expect(
      runAs(
        `select public.srv_ops_import_stock_units($1, $2, $3::jsonb, '[]'::jsonb, 'x.csv')`,
        [stranger, productId, JSON.stringify([{ row_number: 2, email_enc: c.emailEnc, password_enc: c.passwordEnc, fingerprint: c.fingerprint }])],
        AS_SERVER,
      ),
    ).rejects.toThrow(/not_operator/);
    expect(await unitCount()).toBe(0);
    expect(await sqlValue<number>(`select count(*)::int from public.import_batches where product_id = $1`, [productId])).toBe(0);
  });
});

describe('perfil operacional — estoque (status)', () => {
  let operator: string;
  let productId: string;
  let unitId: string;

  beforeEach(async () => {
    operator = await seedOperator();
    const seed = await seedProduct({ stockUnits: 2 });
    productId = seed.productId;
    unitId = seed.units[0];
  });

  it('desativa e reativa unidade com motivo categorizado', async () => {
    const off = await opsCall<{ status: string; reason: string }>(
      operator,
      `select public.ops_set_stock_unit_status($1, 'disabled', 'invalid_credential', '') as r`,
      [unitId],
    );
    expect(off).toMatchObject({ status: 'disabled', reason: 'invalid_credential' });
    const on = await opsCall<{ status: string }>(
      operator,
      `select public.ops_set_stock_unit_status($1, 'available', null, '') as r`,
      [unitId],
    );
    expect(on.status).toBe('available');
  });

  it('desativar sem motivo, ou "other" sem nota, é recusado', async () => {
    await expect(
      runAs(`select public.ops_set_stock_unit_status($1, 'disabled', null, '')`, [unitId], asUser(operator)),
    ).rejects.toThrow(/adjustment_reason_required/);
    await expect(
      runAs(`select public.ops_set_stock_unit_status($1, 'disabled', 'other', 'oi')`, [unitId], asUser(operator)),
    ).rejects.toThrow(/adjustment_reason_note_required/);
  });

  it('unidade reservada (em compra) não pode ser alterada pelo operador', async () => {
    await runSql(`update public.stock_units set status = 'reserved' where id = $1`, [unitId]);
    await expect(
      runAs(
        `select public.ops_set_stock_unit_status($1, 'disabled', 'inventory_adjustment', '')`,
        [unitId],
        asUser(operator),
      ),
    ).rejects.toThrow(/stock_unit_not_toggleable/);
  });

  it('não existe função operacional que revele ou edite credenciais', async () => {
    const names = await runSql<{ proname: string }>(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'ops\\_%'`,
    );
    const list = names.map((row) => row.proname);
    expect(list).not.toContain('ops_update_stock_unit');
    expect(list).not.toContain('ops_stock_fingerprints');
  });

  it('usuário não-operador não altera estoque', async () => {
    const stranger = await seedUser('estranho');
    await expect(
      runAs(
        `select public.ops_set_stock_unit_status($1, 'disabled', 'inventory_adjustment', '')`,
        [unitId],
        asUser(stranger),
      ),
    ).rejects.toThrow(/not_operator/);
    const status = await sqlValue<string>(`select status::text from public.stock_units where id = $1`, [unitId]);
    expect(status).toBe('available');
  });
});
