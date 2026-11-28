-- ============================================================================
-- Provisionamento do PERFIL OPERACIONAL (e-mail + senha, sem TOTP)
-- ============================================================================
--
-- Inclui contas EXISTENTES do Supabase Auth na allowlist operacional
-- (`public.operator_users`). Executar como service_role / SQL Editor, DEPOIS
-- da migração 0048 (perfil operacional).
--
-- Comportamento (corrigido após a auditoria da PR #17):
--   * As DUAS contas esperadas precisam existir em auth.users. Se qualquer
--     UUID não existir, o script PARA com erro explícito
--     (`conta_nao_encontrada: <uuid>`) e NADA é gravado (bloco atômico).
--   * Conta ainda não provisionada  -> inserida ativa.
--   * Conta já provisionada e ativa -> nada muda (nem updated_at).
--   * Conta existente com is_active = false -> REATIVADA (upsert).
--   * Ao final, confere que as duas contas estão ativas; senão, erro e
--     rollback (`provisionamento_incompleto`).
--   * Idempotente: rodar de novo não duplica nem altera nada
--     (user_id é chave primária).
--
-- O que este script NUNCA toca:
--   * auth.users (senha, e-mail, confirmação), auth.sessions, auth.mfa_factors
--     (TOTP), auth.identities — nada do Auth é lido além da existência do id;
--   * public.admin_users (allowlist administrativa) e `mfa_required`: o acesso
--     administrativo completo continua exigindo TOTP, exatamente como antes;
--   * created_by e display_name de linhas já existentes (só is_active).
--
-- As duas contas abaixo são as contas administrativas atuais da loja
-- (Proprietário e Administrador). Com este script elas passam a ter, além do
-- acesso administrativo (TOTP), o acesso operacional diário só com e-mail +
-- senha: estoque e informações de produto.
--
-- Para revogar o acesso operacional de alguém (sem apagar a conta):
--   update public.operator_users set is_active = false where user_id = '<uuid>';
-- (rodar este script de novo reativa as duas contas abaixo).
-- ============================================================================

do $provision$
declare
  v_expected constant jsonb := jsonb_build_array(
    jsonb_build_object('user_id', '84e44688-e71e-4818-b25d-f2a62864bffd', 'display_name', 'Proprietário Prime Store'),
    jsonb_build_object('user_id', 'fbe0d5af-e6ff-48c0-a7cb-b75a0dc449c4', 'display_name', 'Administrador Prime Store')
  );
  v_item jsonb;
  v_user_id uuid;
  v_previous boolean;
  v_inserted int := 0;
  v_reactivated int := 0;
  v_unchanged int := 0;
  v_active int;
begin
  -- 1) Todas as contas esperadas precisam existir no Auth (antes de gravar).
  for v_item in select * from jsonb_array_elements(v_expected) loop
    v_user_id := (v_item ->> 'user_id')::uuid;
    if not exists (select 1 from auth.users where id = v_user_id) then
      raise exception 'conta_nao_encontrada: % (%) não existe em auth.users. Nada foi gravado.',
        v_user_id, v_item ->> 'display_name'
        using errcode = 'P0002';
    end if;
  end loop;

  -- 2) Upsert: insere quem falta, reativa quem está inativo, não mexe no resto.
  for v_item in select * from jsonb_array_elements(v_expected) loop
    v_user_id := (v_item ->> 'user_id')::uuid;
    select is_active into v_previous from public.operator_users where user_id = v_user_id;

    insert into public.operator_users (user_id, display_name, is_active, created_by)
    values (v_user_id, v_item ->> 'display_name', true, null)
    on conflict (user_id) do update
      set is_active = true
      where public.operator_users.is_active is distinct from true;

    if v_previous is null then
      v_inserted := v_inserted + 1;
    elsif v_previous then
      v_unchanged := v_unchanged + 1;
    else
      v_reactivated := v_reactivated + 1;
    end if;
  end loop;

  -- 3) Conferência final: as duas contas esperadas ativas, sem duplicidade.
  select count(*) into v_active
    from public.operator_users o
   where o.is_active
     and o.user_id in (select (e ->> 'user_id')::uuid from jsonb_array_elements(v_expected) e);

  if v_active <> jsonb_array_length(v_expected) then
    raise exception 'provisionamento_incompleto: % de % contas ativas.', v_active, jsonb_array_length(v_expected)
      using errcode = 'P0001';
  end if;

  raise notice 'provisionamento_ok: contas_encontradas=%, inseridas=%, reativadas=%, sem_alteracao=%',
    jsonb_array_length(v_expected), v_inserted, v_reactivated, v_unchanged;
end;
$provision$;

-- Conferência (não exibe e-mail completo).
select o.user_id,
       o.display_name,
       o.is_active,
       regexp_replace(u.email, '^(.{3}).*(@.*)$', '\1***\2') as email_mascarado,
       exists (select 1 from public.admin_users a where a.user_id = o.user_id and a.is_active) as tambem_admin
  from public.operator_users o
  join auth.users u on u.id = o.user_id
 where o.user_id in ('84e44688-e71e-4818-b25d-f2a62864bffd', 'fbe0d5af-e6ff-48c0-a7cb-b75a0dc449c4')
 order by o.display_name;
