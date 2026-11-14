<template>
  <v-app class="mx-auth-layout">
    <Alert />
    <div v-if="!store.websocketConnected" class="mx-connection-notice" role="status">Connecting…</div>
    <v-main>
      <section v-if="store.maintenance" class="mx-maintenance" role="alert">
        <h1>Mail is temporarily unavailable</h1>
        <p>Try again shortly.</p>
      </section>
      <NuxtPage v-else />
    </v-main>
  </v-app>
</template>
<script setup>
import { useMainStore } from '~/store';
const store = useMainStore();
const resize = () => { store.isMobile = window.innerWidth <= 900; };
onMounted(() => { resize(); window.addEventListener('resize', resize); });
onBeforeUnmount(() => { window.removeEventListener('resize', resize); });
</script>
<style>
.mx-connection-notice { position: fixed; top: 0; left: 0; right: 0; z-index: 3000; padding: 6px 16px; background: rgb(var(--v-theme-surface)); color: rgb(var(--v-theme-on-surface)); border-bottom: 1px solid rgba(var(--v-theme-on-surface), .15); font-size: 13px; }
.mx-maintenance { max-width: 32rem; margin: 20vh auto; padding: 24px; }
.mx-maintenance h1 { font-size: 22px; font-weight: 600; margin-bottom: 12px; }
</style>
