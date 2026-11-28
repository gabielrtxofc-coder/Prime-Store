# Perfil operacional — acesso diário com e-mail + senha

> Missão: simplificação definitiva da autenticação operacional (2026-11-28).
> Migração `20261128120000_0048_perfil_operacional.sql`.

## Em uma frase

Para o trabalho do dia a dia (estoque e informações de produto) basta
**e-mail + senha**. Pedidos, pagamentos, reembolsos, credenciais, preços/custos
e auditoria continuam no **acesso administrativo completo**, que segue exigindo
a verificação em duas etapas (TOTP/AAL2).

Sem TOTP, sem passkey, sem PIN próprio do app no perfil operacional.

## Dois perfis, duas allowlists, decididos no banco

| | Perfil operacional | Perfil administrativo |
|---|---|---|
| Entrada | e-mail + senha (AAL1) | e-mail + senha + TOTP (AAL2) |
| Allowlist | `public.operator_users` | `public.admin_users` (inalterada) |
| Guarda no banco | `assert_operator()` | `assert_admin()` (inalterada) |
| Funções | `ops_*` (9) + `is_operator` | `admin_*` (22) + `is_admin` |
| Ações na `admin-api` | `ops.*` | as de sempre |
| Auditoria | `admin_audit_log`, `metadata.profile = 'operational'` | `admin_audit_log` |

As duas guardas são independentes: estar em `operator_users` **não** dá acesso
a nenhuma função `admin_*` (nem em AAL2), e estar em `admin_users` não dispensa
o TOTP do perfil administrativo.

## O que o operador PODE

**Estoque**
- ver o resumo por produto e a lista de unidades (status, observações, motivo);
- cadastrar unidade (a credencial é cifrada no servidor, AES-256-GCM);
- importar CSV (prévia mascarada → gravação; duplicadas são reportadas);
- desativar/reativar unidade disponível, com motivo categorizado.

**Produtos**
- listar (nome, textos, situação e unidades disponíveis — **sem preço nem categoria**, que só o perfil administrativo recebe);
- alterar: nome, resumo, descrição, instruções, condições, imagem, validade
  exibida, limite por pedido, destaque;
- ativar/desativar na loja.

## O que o operador NÃO pode (recusado no banco)

- ler ou editar credenciais de estoque, ou ver a fingerprint;
- ver pedidos, clientes, pagamentos, reembolsos, disputas ou entregas;
- ver indicadores financeiros, custo, margem ou histórico de preços;
- criar produto; alterar preço, custo, slug, categoria, arquivamento;
- ver auditoria, gerenciar usuários ou allowlists, mudar configurações;
- ler qualquer tabela diretamente (RLS ligada, sem políticas, sem grants).

`ops_update_product` **recusa** (erro `operator_field_not_allowed`) qualquer
campo fora da lista — nunca descarta em silêncio. A `admin-api` antecipa a
mesma recusa com `403 field_not_allowed`.

## Como a segurança é garantida

1. `operator_users`: RLS ligada, **nenhuma política**, nenhum grant a
   `anon`/`authenticated`. O cliente não lê, não insere e não se autopromove.
2. Toda função `ops_*` é `SECURITY DEFINER` com `search_path` fixo e começa por
   `assert_operator()` (usuário autenticado + linha ativa em `operator_users`).
3. As projeções de saída são explícitas: nenhuma devolve `account_*_enc`,
   `credential_fingerprint`, `cost_cents`, `sold_order_id`, ids de reserva ou
   autoria.
4. Funções internas (`assert_operator`, `log_operator_action`,
   `ops_product_projection`) não são executáveis pelo cliente.
5. `anon` não executa nenhuma função `ops_*`.
6. A chave de criptografia fica só no servidor (Edge Function); o navegador
   nunca recebe chave privilegiada.
7. Revogar é imediato: `is_active = false` derruba a próxima chamada.
8. **Gravação de credenciais só pelo servidor.** Cadastrar e importar unidades
   usam `srv_ops_add_stock_unit` / `srv_ops_import_stock_units`:
   - EXECUTE só para `service_role`, com `assert_server_role()` por dentro;
   - ator (`p_actor`) vindo da sessão validada no Auth e reconferido em
     `operator_users`;
   - envelope AES-GCM e fingerprint validados.

   A Edge Function recusa ciphertext, fingerprint ou ator enviados pelo
   navegador, cifra, confere a decifragem e só então grava. Detalhes em
   `docs/auditoria/autenticacao-operacional/CORRECOES-PR17.md`.

## Fluxo no painel (`/admin`)

```
login (e-mail + senha)
  └─ admin-api "session" → { is_admin, mfa_satisfied, is_operator }
       ├─ is_admin && mfa_satisfied ............ painel completo (inalterado)
       ├─ is_operator .......................... PAINEL OPERACIONAL (Estoque, Produtos)
       │     └─ (se também admin) "Acesso administrativo completo" → portão TOTP
       ├─ is_admin (sem operador) .............. portão TOTP (inalterado)
       └─ nenhum ............................... "Acesso negado"
```

Falha de rede na verificação de permissões continua trancando tudo
(fail-closed): `is_operator` ausente ou erro = sem perfil operacional.

## Recuperação de senha

"Esqueci minha senha" envia o link do Supabase Auth, com redirect para `/admin`.

- "Se a conta existir, enviamos…" só aparece quando o Supabase aceita o pedido.
  A resposta é igual com ou sem conta, então não há enumeração.
- Rede, serviço fora, limite de envio ou e-mail inválido mostram erro claro e
  "Nenhum e-mail foi enviado".
- Link expirado ou inválido: a tela de entrada explica e oferece um novo link.
- Link válido: o painel mostra **somente** "Definir nova senha" (mínimo de 8
  caracteres, com confirmação). Usa `auth.updateUser` com a sessão do próprio
  link, sem chave privilegiada, PIN ou fator extra.
- Depois de salvar, a sessão do link é encerrada e a pessoa entra com e-mail e
  a senha nova, sem TOTP no perfil operacional.

## Provisionamento

A migração **não** cadastra ninguém. Para dar acesso operacional às contas
existentes (sem criar, apagar ou alterar contas e sem tocar em TOTP ou em
`admin_users`):

```
scripts/provision-operator.sql   (idempotente; reativa inativos; erro se UUID não existir)
```

Revogar: `update public.operator_users set is_active = false where user_id = '<uuid>';`

## Testes que comprovam

- `tests/db/31_perfil_operacional.test.ts` (46): estrutura, RLS e grants;
  sessão AAL1; operador ≠ admin (admin_* recusam em AAL1 e AAL2); listagens
  sem dados sensíveis; edição autorizada com auditoria; campos proibidos
  recusados; estoque. **Gravação só pelo servidor:** chamada direta de
  operador, anon, não-operador e claim forjada recusada; ciphertext e
  fingerprint adulterados recusados; duplicadas; importação.
- `tests/db/32_perfil_operacional_http.test.ts` (32): a mesma matriz via HTTP
  (`admin-api` → banco real), mais:
  - payload com ciphertext/fingerprint/ator recusado;
  - o gravado decifra com a chave do servidor;
  - CSV legítimo;
  - **entrega real** de unidade cadastrada pelo operador.
- `tests/db/33_provisionamento_operador.test.ts` (7): o script real em todos os
  cenários (novas, já provisionadas, inativa, UUID inexistente, repetição).
- `src/pages/admin/operatorPanel.test.tsx` (19), `src/services/adminAuth.test.ts`
  (56) e `src/services/authRedirect.test.ts` (3): telas, ausência de chamadas
  administrativas, recuperação de senha completa (pedido, falhas, link
  válido/expirado/inválido, nova senha, entrada com a senha nova).
- Respostas operacionais sem preço, categoria, custo, margem ou histórico de
  preços: `ops_session`, `ops_list_products`, `ops_update_product`,
  `ops_set_product_active`, `ops_stock_summary` e `ops_list_stock`, testadas no
  banco e via HTTP (lista fechada de chaves). Edição de **todos** os 10 campos
  permitidos testada no banco, via HTTP e na tela.
