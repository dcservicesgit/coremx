import { reactive } from 'vue';
import { useMainStore } from '~/store';
import { createRecentMailCache } from '~/utils/recentMailCache.js';

export default defineNuxtPlugin({
  name: 'coremx-offline', dependsOn: ['central-api'],
  setup(app) {
    const store = useMainStore();
    const mail = createRecentMailCache({ store, request: app.$dcsajax,
      makeReactive: reactive, status: reactive({}), validateSession: app.$validateOfflineSession,
      context: () => ({ sessiontoken: localStorage.getItem('sessiontoken'),
        impersonate: store.thisdevice.user?.impersonate_eguid || null,
        company: ['null', 'undefined', null].includes(localStorage.getItem('sessionContext'))
          ? null : localStorage.getItem('sessionContext') }) });
    app.provide('recentMail', mail);
    app.hook('portal:offline:restore', async result => { result.restored = await mail.restore(); });
    app.hook('portal:session:clear', mail.clear);
    app.hook('portal:offline:shell', async additions => {
      await import('~/pages/mail/index.vue');
      additions.routes.push('/mail');
    });
  }
});
