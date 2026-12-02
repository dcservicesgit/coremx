import { installNativeMobileBridge } from '~/utils/nativeMobileBridge.js';
import { useMainStore } from '~/store';
import { signOutPortal } from '~/utils/portalSignOut.js';

export default defineNuxtPlugin({
  name: 'coremx-mobile',
  setup(nuxtApp) {
    if (!window.CentralMobile || window.top !== window) return;
    const store = useMainStore();
    let registered;
    const dispose = installNativeMobileBridge({ window, origin: window.location.origin,
      request: async (operation, data) => {
        if (operation === 'signout') {
          await signOutPortal({ store, request: nuxtApp.$dcsajax, storage: localStorage,
            clearOfflineData: () => nuxtApp.callHook('portal:session:clear') });
          registered = null;
          await nuxtApp.$router.replace('/admin/auth');
          return { status: 100 };
        }
        if (operation === 'session') return nuxtApp.$dcsajax({
          Controller: 'coremx', handle: 'mobile.session', data: {}, networkOnly: true, suppressAlerts: true
        });
        const identity = JSON.stringify([store.token, data]);
        if (operation === 'register' && registered?.identity === identity && registered.until > Date.now())
          return { status: 100 };
        const response = await nuxtApp.$dcsajax({ Controller: 'coremx', handle: 'mobile.' + operation, data });
        registered = response?.status === 100 && operation === 'register'
          ? { identity, until: Date.now() + 86400000 } : null;
        return response;
      }
    });
    nuxtApp.vueApp.onUnmount(dispose);
  }
});
