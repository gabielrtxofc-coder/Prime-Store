import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleAdminApi } from '../../supabase/functions/_shared/handlers/adminApi';
import type { Deps } from '../../supabase/functions/_shared/deps';
import {
  credentialFingerprint,
  decryptText,
  loadSecretMaterial,
  toBase64,
} from '../../supabase/functions/_shared/crypto';
import { handleCreateOrder } from '../../supabase/functions/_shared/handlers/createOrder';
import { handleDelivery } from '../../supabase/functions/_shared/handlers/delivery';
import { handleMpWebhook } from '../../supabase/functions/_shared/handlers/mpWebhook';
import { handleOrderStatus } from '../../supabase/functions/_shared/handlers/orderStatus';
import { createFakeMercadoPago } from '../unit/fakeMp';
import { signWebhook, signedWebhookRequest } from './mpSignature';
import {
  RELAXED_RATE_LIMIT_OVERRIDES,
  connect,
  resetDatabase,
  runSql,
  seedAdmin,
  seedProduct,
  sqlValue,
} from './helpers';
import { createPgRpc } from './pgRpc';

/**
 * Perfil operacional — matriz HTTP da `admin-api` contra o PostgreSQL real.
 *
 * O usuário entra só com e-mail + senha: o JWT tem `aal: 'aal1'` (sem TOTP).
 * Esta suíte comprova, de ponta a ponta (HTTP → handler → RPC → banco):
 *  - `session` informa `is_operator` para o painel escolher a tela;
 *  - operador em AAL1 adiciona/desativa estoque, importa CSV e edita os campos
 *    operacionais de produto;
 *  - campos proibidos, credenciais e ações administrativas são recusados com
 *    403 (o banco é a autoridade; o handler só antecipa a resposta);
 *  - respostas nunca carregam credencial, fingerprint, custo ou pedidos;
 *  - conta autenticada fora da allowlist recebe 403.
 */

const MASTER_KEY = toBase64(randomBytes(32));
const AUTH = { Authorization: 'Bearer jwt-operacional' };

function postJson(body: unknown, headers: Record<string, string> = AUTH): Request {
  return new Request('https://fn.test/admin-api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function fakeAuth(userId: string): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: userId }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
}

interface BuildOptions {
  /** Sem cliente de service role (ambiente mal configurado). */
  noService?: boolean;
  /** Identidade devolvida pelo Auth (/auth/v1/user), se diferente do JWT. */
  authUserId?: string;
  fetchImpl?: typeof fetch;
}

const WEBHOOK_SECRET = 'segredo-de-teste-do-webhook-32';

function buildDeps(client: Client, userId: string, aal: 'aal1' | 'aal2' = 'aal1', options: BuildOptions = {}): Deps {
  const userRpc = createPgRpc(client, { role: 'authenticated', claims: { sub: userId, role: 'authenticated', aal } });
  // Exatamente o que a Edge Function faz em produção: service role via PostgREST.
  const serviceRpc = createPgRpc(client, { role: 'service_role', claims: { role: 'service_role' } });
  const auth = fakeAuth(options.authUserId ?? userId);
  return {
    config: {
      supabaseUrl: 'https://fake-project.supabase.test',
      serviceRoleKey: 'service-role-key',
      anonKey: 'anon-key',
      encryptionKey: MASTER_KEY,
      storeUrl: 'http://localhost:5173',
      rateLimitOverrides: RELAXED_RATE_LIMIT_OVERRIDES,
      mercadoPagoAccessToken: 'TEST-access-token',
      mercadoPagoLegacyEnabled: true,
      mercadoPagoWebhookSecret: WEBHOOK_SECRET,
      mercadoPagoApiBase: 'https://api.mercadopago.test',
      paymentNotificationUrl: 'https://fake-project.supabase.test/functions/v1/mp-webhook',
    },
    rpc: createPgRpc(client),
    rpcForUser: () => userRpc,
    serviceRpc: options.noService ? undefined : serviceRpc,
    resolveEncryptionKey: async () => MASTER_KEY,
    fetchImpl: options.fetchImpl
      ? ((async (input: RequestInfo | URL, init?: RequestInit) =>
          String(input).endsWith('/auth/v1/user') ? auth(input, init) : options.fetchImpl!(input, init)) as typeof fetch)
      : auth,
    now: () => new Date(),
    log: () => undefined,
  };
}

const SENSITIVE = /price|categor|cost_cents|margin_cents|credential_fingerprint|account_email_enc|account_password_enc|sold_order_id|reservation_order_id|"password"|"email"/;

async function newUser(prefix: string): Promise<string> {
  const rows = await runSql<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [
    `${prefix}-${randomBytes(4).toString('hex')}@prime.invalid`,
  ]);
  return rows[0].id;
}

describe('admin-api (HTTP) — perfil operacional com e-mail + senha (AAL1)', () => {
  let client: Client;
  let operatorId: string;
  let strangerId: string;
  let productId: string;
  let deps: Deps;

  const call = async (body: unknown, useDeps: Deps = deps) => {
    const response = await handleAdminApi(postJson(body), useDeps);
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
  };

  beforeAll(async () => {
    await resetDatabase();
    client = await connect();
    operatorId = await newUser('operador');
    strangerId = await newUser('estranho');
    await runSql(`insert into public.operator_users (user_id, display_name) values ($1, 'Operador Loja')`, [operatorId]);
    productId = (await seedProduct({ stockUnits: 1, costCents: 999 })).productId;
    deps = buildDeps(client, operatorId, 'aal1');
  }, 60000);

  afterAll(async () => {
    await client?.end();
  });

  it('session informa is_operator=true e is_admin=false (sem MFA)', async () => {
    const { status, body } = await call({ action: 'session' });
    expect(status).toBe(200);
    expect(body).toMatchObject({ is_operator: true, is_admin: false, mfa_satisfied: false });
  });

  it('ops.session confirma o perfil operacional', async () => {
    const { status, body } = await call({ action: 'ops.session' });
    expect(status).toBe(200);
    expect(body).toMatchObject({ user_id: operatorId, profile: 'operational' });
  });

  it('lista produtos e estoque sem dados sensíveis', async () => {
    const products = await call({ action: 'ops.products.list' });
    expect(products.status).toBe(200);
    expect(products.text).not.toMatch(SENSITIVE);

    const summary = await call({ action: 'ops.stock.summary' });
    expect(summary.status).toBe(200);
    expect(summary.text).not.toMatch(SENSITIVE);

    const list = await call({ action: 'ops.stock.list', payload: { productId } });
    expect(list.status).toBe(200);
    expect(list.text).not.toMatch(SENSITIVE);
    expect((list.body.items as unknown[]).length).toBe(1);
  });

  it('adiciona estoque (cifrado no servidor) e o banco guarda só ciphertext', async () => {
    const { status, text } = await call({
      action: 'ops.stock.add',
      payload: { productId, email: 'cliente.novo@exemplo.com', password: 'Senha#Forte1', notes: 'lote' },
    });
    expect(status).toBe(201);
    expect(text).not.toContain('Senha#Forte1');
    const plain = await sqlValue<number>(
      `select count(*)::int from public.stock_units
        where product_id = $1
          and (position(convert_to('Senha#Forte1', 'UTF8') in account_password_enc) > 0
               or position(convert_to('cliente.novo@exemplo.com', 'UTF8') in account_email_enc) > 0)`,
      [productId],
    );
    expect(plain).toBe(0);
    const available = await sqlValue<number>(
      `select count(*)::int from public.stock_units where product_id = $1 and status = 'available'`,
      [productId],
    );
    expect(available).toBe(2);
  });

  it('mesma credencial de novo é recusada (409), sem duplicar estoque', async () => {
    const { status } = await call({
      action: 'ops.stock.add',
      payload: { productId, email: 'cliente.novo@exemplo.com', password: 'Senha#Forte1' },
    });
    expect(status).toBe(409);
  });

  it('desativa e reativa unidade com motivo', async () => {
    const list = await call({ action: 'ops.stock.list', payload: { productId, status: 'available' } });
    const unitId = (list.body.items as Array<{ id: string }>)[0].id;
    const off = await call({
      action: 'ops.stock.setStatus',
      payload: { stockUnitId: unitId, status: 'disabled', reason: 'invalid_credential' },
    });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ status: 'disabled' });
    const noReason = await call({ action: 'ops.stock.setStatus', payload: { stockUnitId: unitId, status: 'disabled' } });
    expect(noReason.status).toBe(422);
    const on = await call({ action: 'ops.stock.setStatus', payload: { stockUnitId: unitId, status: 'available' } });
    expect(on.status).toBe(200);
  });

  it('importação CSV: pré-visualização mascarada e gravação com relatório', async () => {
    const csv = 'email,senha\nimport1@exemplo.com,Abc12345\nimport2@exemplo.com,Abc12346\nnao-e-email,xx\n';
    const preview = await call({ action: 'ops.stock.import.preview', payload: { productId, csv } });
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Abc12345');
    expect(preview.body.valid_rows).toBe(2);

    const commit = await call({ action: 'ops.stock.import.commit', payload: { productId, csv, fileName: 'lote.csv' } });
    expect(commit.status).toBe(201);
    expect((commit.body.report as { imported: number }).imported).toBe(2);
    expect(commit.text).not.toMatch(SENSITIVE);
  });

  it('edita campos operacionais do produto', async () => {
    const { status, body, text } = await call({
      action: 'ops.products.update',
      payload: { productId, patch: { name: 'Nome pelo operador', max_quantity_per_order: 2 } },
    });
    expect(status).toBe(200);
    expect((body.product as { name: string }).name).toBe('Nome pelo operador');
    expect(text).not.toMatch(SENSITIVE);
  });

  it('respostas operacionais (HTTP) não trazem preço, categoria, custo, margem nem histórico de preços', async () => {
    const forbidden = /"[^"]*(price|categor|cost|margin|history)[^"]*"\s*:/i;
    const responses = [
      await call({ action: 'ops.products.list' }),
      await call({ action: 'ops.products.update', payload: { productId, patch: { short_description: 'Sem preço na resposta' } } }),
      await call({ action: 'ops.stock.summary' }),
      await call({ action: 'ops.stock.list', payload: { productId } }),
      await call({ action: 'ops.session' }),
    ];
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.text).not.toMatch(forbidden);
    }
    // O valor do preço (5000) também não aparece como número em nenhuma resposta de produto.
    const numbers = (value: unknown): number[] =>
      Array.isArray(value)
        ? value.flatMap(numbers)
        : value && typeof value === 'object'
          ? Object.values(value).flatMap(numbers)
          : typeof value === 'number'
            ? [value]
            : [];
    expect(numbers(responses[0].body)).not.toContain(5000);
    expect(numbers(responses[1].body)).not.toContain(5000);
  });

  it('edita TODOS os campos operacionais permitidos via HTTP', async () => {
    const patch = {
      name: 'Nome HTTP',
      short_description: 'Resumo HTTP',
      description: 'Descrição HTTP',
      instructions: 'Instruções HTTP',
      conditions: ['Condição HTTP'],
      image_url: 'https://cdn.exemplo.com/http.png',
      access_validity_label: '45 dias',
      max_quantity_per_order: 3,
      is_featured: true,
      is_active: true,
    };
    const { status, body } = await call({ action: 'ops.products.update', payload: { productId, patch } });
    expect(status).toBe(200);
    expect(body.product).toMatchObject(patch);
    const stored = await runSql<{ price_cents: number; name: string }>(
      `select price_cents, name from public.products where id = $1`,
      [productId],
    );
    expect(stored[0]).toEqual({ price_cents: 5000, name: 'Nome HTTP' });
  });

  it('campo proibido (preço/custo/slug) → 403 field_not_allowed, nada é gravado', async () => {
    for (const patch of [{ price_cents: 1 }, { cost_cents: 0 }, { slug: 'x-y' }, { name: 'ok', category_id: 'games' }]) {
      const { status, body } = await call({ action: 'ops.products.update', payload: { productId, patch } });
      expect(status, JSON.stringify(patch)).toBe(403);
      expect(body.error).toBe('field_not_allowed');
    }
    const price = await sqlValue<number>(`select price_cents from public.products where id = $1`, [productId]);
    expect(price).toBe(5000);
  });

  it('pedir credenciais na listagem é recusado (403)', async () => {
    const { status } = await call({ action: 'ops.stock.list', payload: { productId, includeCredentials: true } });
    expect(status).toBe(403);
  });

  it.each([
    'indicators',
    'orders.list',
    'refunds.list',
    'audit.list',
    'products.create',
    'products.get',
    'stock.list',
    'stock.update',
    'deliveries.revoke',
    'reservations.expire',
  ])('ação administrativa %s é recusada para o operador (403)', async (action) => {
    // Payload válido o bastante para chegar ao banco: a recusa vem de
    // assert_admin(), não de validação de entrada.
    const unitId = await sqlValue<string>(`select id::text from public.stock_units where product_id = $1 limit 1`, [
      productId,
    ]);
    const before = await sqlValue<number>(`select count(*)::int from public.products`);
    const { status } = await call({
      action,
      payload: {
        productId,
        orderId: productId,
        deliveryId: productId,
        stockUnitId: unitId,
        notes: 'tentativa',
        product: { name: 'Produto pirata', slug: 'produto-pirata', price_cents: 100, category_id: 'music' },
      },
    });
    expect(status).toBe(403);
    expect(await sqlValue<number>(`select count(*)::int from public.products`)).toBe(before);
  });

  it('conta autenticada fora da allowlist operacional recebe 403 em ops.*', async () => {
    const strangerDeps = buildDeps(client, strangerId, 'aal1');
    for (const action of ['ops.session', 'ops.stock.summary', 'ops.products.list']) {
      const { status } = await call({ action }, strangerDeps);
      expect(status, action).toBe(403);
    }
    const session = await call({ action: 'session' }, strangerDeps);
    expect(session.body).toMatchObject({ is_operator: false, is_admin: false });
  });

  it('não-operador não chega a cifrar nada (ops.stock.add → 403 antes do banco gravar)', async () => {
    const strangerDeps = buildDeps(client, strangerId, 'aal1');
    const before = await sqlValue<number>(`select count(*)::int from public.stock_units`);
    const { status } = await call(
      { action: 'ops.stock.add', payload: { productId, email: 'x@exemplo.com', password: 'Senha123' } },
      strangerDeps,
    );
    expect(status).toBe(403);
    expect(await sqlValue<number>(`select count(*)::int from public.stock_units`)).toBe(before);
  });

  it('administrador em AAL2 continua com o painel completo (controle positivo)', async () => {
    const adminId = await seedAdmin('owner');
    const adminDeps = buildDeps(client, adminId, 'aal2');
    const { status, body } = await call({ action: 'session' }, adminDeps);
    expect(status).toBe(200);
    expect(body).toMatchObject({ is_admin: true, mfa_satisfied: true, is_operator: false });
    const indicators = await call({ action: 'indicators' }, adminDeps);
    expect(indicators.status).toBe(200);
  });

  it('payload com ciphertext/fingerprint/ator do cliente é recusado (422) e nada é gravado', async () => {
    const before = await sqlValue<number>(`select count(*)::int from public.stock_units`);
    for (const extra of [
      { email_enc: 'AQ==' },
      { password_enc: 'AQ==' },
      { fingerprint: 'a'.repeat(64) },
      { p_actor: strangerId },
      { userId: strangerId },
    ]) {
      const { status, body } = await call({
        action: 'ops.stock.add',
        payload: { productId, email: 'extra@exemplo.com', password: 'Senha#Extra1', ...extra },
      });
      expect(status, JSON.stringify(extra)).toBe(422);
      expect(body.error).toBe('unexpected_field');
    }
    const commit = await call({
      action: 'ops.stock.import.commit',
      payload: { productId, csv: 'email,senha\na@exemplo.com,Abc12345\n', rows: [{ email_enc: 'AQ==' }] },
    });
    expect(commit.status).toBe(422);
    expect(await sqlValue<number>(`select count(*)::int from public.stock_units`)).toBe(before);
  });

  it('sem cliente de service role a gravação falha fechada (503), sem gravar', async () => {
    const before = await sqlValue<number>(`select count(*)::int from public.stock_units`);
    const { status } = await call(
      { action: 'ops.stock.add', payload: { productId, email: 'semsrv@exemplo.com', password: 'Senha#123' } },
      buildDeps(client, operatorId, 'aal1', { noService: true }),
    );
    expect(status).toBe(503);
    expect(await sqlValue<number>(`select count(*)::int from public.stock_units`)).toBe(before);
  });

  it('JWT de um operador com identidade divergente no Auth é recusado (403)', async () => {
    const { status } = await call(
      { action: 'ops.stock.add', payload: { productId, email: 'diverge@exemplo.com', password: 'Senha#123' } },
      buildDeps(client, operatorId, 'aal1', { authUserId: strangerId }),
    );
    expect(status).toBe(403);
  });

  it('integridade criptográfica: o que foi gravado decifra com a chave do servidor e o fingerprint é o HMAC do servidor', async () => {
    const email = 'integridade@exemplo.com';
    const password = 'Senha#Integridade9';
    const { status, body } = await call({ action: 'ops.stock.add', payload: { productId, email, password } });
    expect(status).toBe(201);
    const unitId = (body.unit as { id: string }).id;
    const rows = await runSql<{ e: Buffer; p: Buffer; fp: string; created_by: string }>(
      `select account_email_enc as e, account_password_enc as p, credential_fingerprint as fp, created_by::text
         from public.stock_units where id = $1`,
      [unitId],
    );
    const material = await loadSecretMaterial(MASTER_KEY);
    expect(await decryptText(material.encryptionKey, new Uint8Array(rows[0].e))).toBe(email);
    expect(await decryptText(material.encryptionKey, new Uint8Array(rows[0].p))).toBe(password);
    expect(rows[0].fp).toBe(await credentialFingerprint(material, email, password));
    expect(rows[0].created_by).toBe(operatorId);
  });

  it('importação CSV legítima grava envelopes decifráveis e fingerprints do servidor', async () => {
    const csv = 'email,senha\ncsv-ok-1@exemplo.com,Csv#Senha01\ncsv-ok-2@exemplo.com,Csv#Senha02\n';
    const commit = await call({ action: 'ops.stock.import.commit', payload: { productId, csv, fileName: 'ok.csv' } });
    expect(commit.status).toBe(201);
    expect((commit.body.report as { imported: number }).imported).toBe(2);
    const material = await loadSecretMaterial(MASTER_KEY);
    const rows = await runSql<{ e: Buffer; p: Buffer; fp: string }>(
      `select su.account_email_enc as e, su.account_password_enc as p, su.credential_fingerprint as fp
         from public.stock_units su
         join public.import_batches b on b.id = su.import_batch_id
        where b.file_name = 'ok.csv'`,
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const email = await decryptText(material.encryptionKey, new Uint8Array(row.e));
      const password = await decryptText(material.encryptionKey, new Uint8Array(row.p));
      expect(email).toMatch(/^csv-ok-[12]@exemplo\.com$/);
      expect(row.fp).toBe(await credentialFingerprint(material, email, password));
    }
    // Reimportar o mesmo arquivo: tudo duplicado, nada novo.
    const again = await call({ action: 'ops.stock.import.commit', payload: { productId, csv, fileName: 'ok-2.csv' } });
    expect(again.body.report).toMatchObject({ imported: 0, duplicates: 2 });
  });

  it('entrega real: unidade cadastrada pelo operador é vendida e entregue decifrada ao comprador', async () => {
    // Produto isolado com UMA unidade, cadastrada pela Edge Function (perfil operacional).
    const deliveryProduct = (await seedProduct({ stockUnits: 0 })).productId;
    const email = 'entrega-operador@exemplo.com';
    const password = 'Entrega#Operador7';
    const added = await call({ action: 'ops.stock.add', payload: { productId: deliveryProduct, email, password } });
    expect(added.status).toBe(201);

    const mp = createFakeMercadoPago();
    const shopDeps = buildDeps(client, operatorId, 'aal1', { fetchImpl: mp.fetchImpl });
    const created = await handleCreateOrder(
      new Request('https://fn.test/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product_id: deliveryProduct,
          quantity: 1,
          payer_email: 'comprador@teste.com',
          idempotency_key: 'checkout-operador-0001',
        }),
      }),
      shopDeps,
    );
    expect(created.status).toBe(201);
    const order = (await created.json()) as { order: { order_id: string }; client_token: string };

    const paymentId = mp.lastPayment?.id as string;
    mp.setStatus('approved');
    const signed = signWebhook({
      dataId: paymentId,
      requestId: 'req-op-1',
      secret: WEBHOOK_SECRET,
      notificationId: 'notif-op-1',
      action: 'payment.updated',
    });
    const webhook = await handleMpWebhook(
      signedWebhookRequest(signed, `https://fn.test/mp-webhook?data.id=${paymentId}`),
      shopDeps,
    );
    expect(webhook.status).toBe(200);

    const statusResponse = await handleOrderStatus(
      new Request('https://fn.test/order-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: order.order.order_id, client_token: order.client_token }),
      }),
      shopDeps,
    );
    const statusBody = (await statusResponse.json()) as { status: string; delivery: { url: string } };
    expect(statusBody.status).toBe('paid');
    const token = decodeURIComponent(statusBody.delivery.url.split('/entrega/')[1]);

    const delivery = await handleDelivery(
      new Request('https://fn.test/delivery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }),
      shopDeps,
    );
    expect(delivery.status).toBe(200);
    const deliveryBody = (await delivery.json()) as { units: Array<{ email: string; password: string }> };
    expect(deliveryBody.units).toEqual([expect.objectContaining({ email, password })]);
  });

  it('administrador em AAL1 continua bloqueado no perfil administrativo (403 mfa_required)', async () => {
    const adminId = await seedAdmin('admin');
    const adminDeps = buildDeps(client, adminId, 'aal1');
    const { status, body } = await call({ action: 'indicators' }, adminDeps);
    expect(status).toBe(403);
    expect(body.error).toBe('mfa_required');
  });
});
