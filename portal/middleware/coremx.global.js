import { useMainStore } from '~/store';

// Central's authentication/keychain pages remain available; business pages do not.
export default defineNuxtRouteMiddleware((to) => {
  if (import.meta.client && to.path === '/mail' && !useMainStore().token) {
    try {
      if (localStorage.getItem('authtoken_encrypted')) return navigateTo('/admin/auth/pin');
    } catch { /* Ordinary sign-in remains available when storage is blocked. */ }
  }
  const allowed =
    to.path === '/mail' ||
    to.path === '/' ||
    to.path === '/coremx' ||
    to.path.startsWith('/coremx/') ||
    to.path === '/admin/auth' ||
    to.path.startsWith('/admin/auth/') ||
    ['/terms', '/privacy'].includes(to.path);
  if (!allowed) return navigateTo('/mail');
});
