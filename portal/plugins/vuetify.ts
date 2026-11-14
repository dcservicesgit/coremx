import '@mdi/font/css/materialdesignicons.css';
import 'vuetify/styles';
import '~/assets/coremx-shell.css';
import { createVuetify } from 'vuetify';

export default defineNuxtPlugin((app) => {
  // Shared components consume the product's neutral house-theme tokens.
  useHead({ htmlAttrs: { 'data-house-theme': 'coremx' } });
  const media =
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  let appearance = 'system';
  try {
    const stored = localStorage.getItem('coremx.appearance');
    if (stored && ['light', 'dark', 'system'].includes(stored)) appearance = stored;
  } catch {
    /* Browser storage is optional. */
  }
  const resolved = () =>
    appearance === 'system' ? (media?.matches ? 'dark' : 'light') : appearance;
  const vuetify = createVuetify({
    defaults: {
      VBtn: { elevation: 0, rounded: 'sm', variant: 'text', size: 'small' },
      VCard: { elevation: 0, rounded: 'sm', variant: 'outlined' },
      VTextField: { variant: 'outlined', density: 'compact', hideDetails: 'auto' },
      VSelect: { variant: 'outlined', density: 'compact', hideDetails: 'auto' },
      VTextarea: { variant: 'outlined', density: 'compact', hideDetails: 'auto' }
    },
    theme: {
      defaultTheme: resolved(),
      themes: {
        light: {
          dark: false,
          colors: {
            background: '#fafafa',
            surface: '#ffffff',
            'surface-variant': '#deecf9',
            'on-background': '#242424',
            'on-surface': '#242424',
            'on-surface-variant': '#424242',
            primary: '#0078d4',
            'on-primary': '#ffffff',
            secondary: '#005a9e',
            error: '#a4262c',
            success: '#367453',
            warning: '#8a650c',
            info: '#0078d4'
          }
        },
        dark: {
          dark: true,
          colors: {
            background: '#1b1b1b',
            surface: '#242424',
            'surface-variant': '#153d5c',
            'on-background': '#f5f5f5',
            'on-surface': '#f5f5f5',
            'on-surface-variant': '#e0e0e0',
            primary: '#6cb8f6',
            'on-primary': '#10202c',
            secondary: '#75b6e7',
            error: '#ffb3ba',
            success: '#85cea4',
            warning: '#e9c06a',
            info: '#75b6e7'
          }
        }
      }
    }
  });
  app.vueApp.use(vuetify);
  const update = () => {
    vuetify.theme.change(resolved());
    if (typeof document !== 'undefined') {
      document.documentElement.style.colorScheme = resolved();
      document.documentElement.dataset.mailAppearance = resolved();
    }
  };
  const changed = (event: Event) => {
    const value = (event as CustomEvent).detail;
    if (['light', 'dark', 'system'].includes(value)) {
      appearance = value;
      update();
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('coremx-appearance', changed);
    media?.addEventListener('change', update);
    update();
    app.vueApp.onUnmount(() => {
      window.removeEventListener('coremx-appearance', changed);
      media?.removeEventListener('change', update);
    });
  }
});
