# Correções da auditoria — PR #17 (perfil operacional)

Registro do que a auditoria independente reprovou na PR #17 e de como foi
corrigido, sem reconstruir a implementação nem ampliar permissões do operador.

## 1. Integridade do estoque (crítico)

**Achado.** `ops_add_stock_unit` e `ops_import_stock_units` eram executáveis
por `authenticated` e recebiam do chamador o ciphertext e o fingerprint. Um
operador podia chamar `/rest/v1/rpc/...` direto do navegador e gravar lixo,
envelopes de outra chave ou fingerprints forjados (burlando a deduplicação). Na
entrega, o comprador receberia uma credencial impossível de decifrar.

**Correção** (migração `20261128120000_0048_perfil_operacional.sql`, ainda não
aplicada em nenhum ambiente — por isso corrigida no próprio arquivo, sem
criar uma 0049):

| Antes | Depois |
|---|---|
| `ops_add_stock_unit` (authenticated) | `srv_ops_add_stock_unit(p_actor, …)` — **EXECUTE só para `service_role`** |
| `ops_import_stock_units` (authenticated) | `srv_ops_import_stock_units(p_actor, …)` — **EXECUTE só para `service_role`** |
| ator = `auth.uid()` do JWT do navegador | ator = `p_actor`, preenchido pela Edge Function com o `id` da sessão validada no Auth |
| nenhuma validação do envelope | `stock_envelope_valid`: versão 1, tamanho mínimo iv+tag; fingerprint `^[0-9a-f]{64}$` |

Barreiras independentes, todas testadas:

1. **GRANT:** `authenticated`, `anon` e `PUBLIC` não têm EXECUTE → `permission denied`.
2. **Papel no JWT:** `assert_server_role()` exige `auth.role() = 'service_role'`
   dentro da função (protege mesmo se um GRANT escapar no futuro).
3. **Allowlist reconferida:** `assert_operator_actor(p_actor)` exige linha
   ATIVA em `operator_users` — o banco não confia no servidor às cegas.
4. **Edge Function (`opsActions.ts`):**
   - abre com `ops_session` usando o JWT do próprio usuário;
   - exige que esse usuário seja o mesmo devolvido pelo Auth (`/auth/v1/user`);
   - recusa (422 `unexpected_field`) qualquer campo fora da lista fechada
     (`email_enc`, `password_enc`, `fingerprint`, `p_actor`, `userId`…);
   - cifra, **decifra de volta para conferir** e calcula o HMAC;
   - só então chama `srv_ops_*` com a service role (`deps.serviceRpc`), que
     nunca sai do servidor;
   - sem service role configurada, falha fechada (503) sem gravar.

As demais `ops_*` (listar, resumo, ativar/desativar produto e unidade, editar
campos operacionais) continuam executáveis pelo operador: não recebem material
criptográfico.

Por que não um schema privado: o PostgREST só expõe os schemas configurados; a
Edge Function chama o banco por `/rest/v1/rpc`. Manter as funções em `public`
com GRANT restrito a `service_role` + checagem interna dá a mesma garantia sem
mudar a configuração da API.

## 2. Script de provisionamento

**Achados.** `ON CONFLICT DO NOTHING` não reativava `is_active = false`; um
UUID inexistente era ignorado em silêncio (o `join auth.users` descartava a
linha); nada confirmava que as duas contas tinham sido encontradas.

**Correção** (`scripts/provision-operator.sql`): bloco `DO` atômico que

- valida as duas contas em `auth.users` antes de gravar — senão
  `conta_nao_encontrada: <uuid> (<nome>)` e nada é gravado;
- faz upsert que reativa só `is_active` (sem trocar nome nem `created_by`);
- confere no fim que as duas estão ativas (`provisionamento_incompleto`);
- informa `contas_encontradas / inseridas / reativadas / sem_alteracao`;
- não toca senha, MFA, sessões nem `admin_users`; rodar de novo não muda nada.

## 3. Recuperação de senha

**Achados.** O resultado de `resetPasswordForEmail` era ignorado (o Supabase
devolve `{ error }` sem lançar exceção) e a tela dizia "enviamos" mesmo com
rede fora, serviço indisponível ou limite atingido. O link expirado ou
inválido caía no login sem explicação. A sessão aberta pelo link continuava
valendo depois da troca de senha.

**Correção:**

- "Se a conta existir, enviamos…" só aparece quando o Supabase aceita o
  pedido. Como ele responde igual para conta existente e inexistente, a
  proteção contra enumeração continua.
- Rede, 5xx, 429 e e-mail mal formado viram mensagens claras, terminando em
  "Nenhum e-mail foi enviado".
- `error_code` no retorno do link (`otp_expired` e outros) é lido antes de o
  cliente consumir a URL. A URL é limpa e a tela de entrada explica e oferece
  um novo link.
- Link com `type=recovery` mas sem sessão aberta pelo Supabase é tratado como
  inválido, sem tela em branco.
- Depois de salvar a nova senha, a sessão do link é encerrada e a pessoa entra
  com a senha nova. No perfil operacional não há TOTP.
- Retorno que caia fora de `/admin` (fallback do Supabase para `site_url`) é
  encaminhado para `/admin` (`src/services/authRedirect.ts`).
- Redirect conferido em produção (somente leitura): `uri_allow_list` contém
  `https://prime-store-gilt.vercel.app/**`, que cobre `/admin`.

## 4. Testes adicionados ou alterados

| Arquivo | Cobertura |
|---|---|
| `tests/db/31_perfil_operacional.test.ts` | chamada direta de operador, anon, não-operador e claim forjada → recusada; servidor sem ator ou com operador inativo → recusado; barreira `server_only`; ciphertext adulterado (5 formas) e fingerprint adulterado (5 formas) → recusados; duplicada; importação com envelope inválido; nada gravado nas recusas |
| `tests/db/32_perfil_operacional_http.test.ts` | via Edge Function: payload com ciphertext/fingerprint/ator → 422; sem service role → 503; identidade divergente → 403; **o gravado decifra com a chave do servidor** e o fingerprint é o HMAC do servidor; CSV legítimo + reimportação duplicada; **compra real → webhook → entrega devolve a credencial cadastrada pelo operador** |
| `tests/db/33_provisionamento_operador.test.ts` | executa o arquivo real: 2 não provisionadas, já provisionadas, inativa reativada, UUID inexistente (com e sem linhas prévias), 3 execuções idênticas, sem tocar senha/MFA/admin |
| `src/services/adminAuth.test.ts` | pedido aceito/redirect, erro devolvido ≠ sucesso, rede, 429, e-mail inválido, sem enumeração, link expirado/inválido/válido, sessão expirada ao salvar, conta com TOTP verificado |
| `src/pages/admin/operatorPanel.test.tsx` | jornada completa: nova senha → sessão encerrada → senha antiga recusada → senha nova entra sem TOTP; falha de envio sem "enviado"; link expirado/inválido |
| `src/services/authRedirect.test.ts` | encaminhamento do retorno do link para `/admin` |

## 4b. Ajuste final: preço e categoria fora do perfil operacional

- `ops_list_products` e `ops_product_projection` não devolvem mais
  `price_cents`, `category_id` nem `category_label`. Esses campos continuam
  disponíveis só nas funções `admin_*`.
- A tela "Produtos" do operador perdeu a coluna "Preço". O tipo `OpsProduct`
  não tem mais esses campos, e o `tsc` confirma que nenhuma tela dependia
  deles.
- Testes:
  - todas as respostas operacionais, no banco e via HTTP, verificadas contra
    `price|categor|cost|margin|history` e contra uma lista fechada de chaves;
  - o admin continua recebendo preço e categoria;
  - os 10 campos permitidos são editáveis juntos e um a um (banco, HTTP e
    tela), sem alterar preço, categoria, custo ou slug.

## 5. Limitações conhecidas (dependem de produção ou de dispositivo externo)

- O envio real do e-mail e a abertura do link no celular não podem ser testados
  aqui: usam o mailer do Supabase de produção (limite de 2 e-mails/hora, sem
  SMTP próprio).
- Se uma conta tiver TOTP **verificado**, o próprio Supabase exige sessão AAL2
  para trocar a senha. A tela explica o motivo. As duas contas atuais têm só
  fatores não verificados, então a recuperação delas funciona sem TOTP. Uma
  conta só operacional nunca tem TOTP.
- As funções administrativas antigas (`admin_add_stock_unit`,
  `admin_import_stock_units`, `admin_update_stock_unit`, anteriores a esta PR)
  continuam recebendo ciphertext do chamador. Elas exigem administrador da
  allowlist em AAL2 (TOTP). Ficaram fora do escopo para não alterar o acesso
  administrativo, como pedido.
