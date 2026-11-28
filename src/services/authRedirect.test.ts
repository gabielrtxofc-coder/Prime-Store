import { describe, expect, it, vi } from 'vitest';
import { forwardAuthRedirectToAdmin } from './authRedirect';

function run(pathname: string, hash: string, search = '') {
  const replaceState = vi.fn();
  const moved = forwardAuthRedirectToAdmin({ pathname, hash, search }, { replaceState });
  return { moved, replaceState };
}

describe('forwardAuthRedirectToAdmin', () => {
  it('link de recuperação que caiu na raiz (site_url) vai para /admin com o fragmento intacto', () => {
    const { moved, replaceState } = run('/', '#access_token=a&refresh_token=b&type=recovery');
    expect(moved).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/admin#access_token=a&refresh_token=b&type=recovery');
  });

  it('link expirado na raiz também vai para /admin (para explicar e oferecer novo link)', () => {
    const { moved, replaceState } = run('/', '#error=access_denied&error_code=otp_expired&error_description=expired');
    expect(moved).toBe(true);
    expect(replaceState.mock.calls[0][2]).toBe('/admin#error=access_denied&error_code=otp_expired&error_description=expired');
  });

  it('já em /admin, ou sem fragmento de autenticação, não faz nada', () => {
    expect(run('/admin', '#access_token=a&type=recovery').moved).toBe(false);
    expect(run('/', '').moved).toBe(false);
    expect(run('/produto/x', '#detalhes').moved).toBe(false);
    expect(run('/', '#type=signup').moved).toBe(false);
  });
});
