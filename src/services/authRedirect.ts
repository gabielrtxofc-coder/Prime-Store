/**
 * Encaminha para `/admin` um retorno do link de recuperação de senha que caiu
 * em outra rota.
 *
 * O Supabase só usa o `redirectTo` (`<origem>/admin`) quando a URL está na
 * allowlist de redirecionamento do projeto; caso contrário, volta para o
 * `site_url` (raiz da loja). Sem este encaminhamento, o fragmento
 * `#access_token=…&type=recovery` (ou `#error_code=otp_expired…`) ficaria
 * parado na vitrine e o formulário de nova senha nunca apareceria.
 *
 * Roda antes do React (sem rede, sem efeitos além de `history.replaceState`).
 */
export function forwardAuthRedirectToAdmin(location: Pick<Location, 'pathname' | 'hash' | 'search'>, history: Pick<History, 'replaceState'>): boolean {
  if (location.pathname === '/admin' || location.pathname.startsWith('/admin/')) return false;
  const fragment = new URLSearchParams((location.hash ?? '').replace(/^#/, ''));
  const isRecovery = fragment.get('type') === 'recovery';
  const isAuthError = fragment.has('error_code') && fragment.has('error_description');
  if (!isRecovery && !isAuthError) return false;
  history.replaceState(null, '', `/admin${location.search ?? ''}${location.hash}`);
  return true;
}
