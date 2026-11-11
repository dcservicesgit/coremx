<template>
  <v-app>
  <section class="coremx-security-page">
    <div id="secrets-header-actions" />
    <h1>Passkeys &amp; security</h1>
    <p>Create a passkey, then use it to sign in and open your mail.</p>
    <v-btn color="primary" :disabled="!manager" @click="manager?.openKeyManager()">Manage passkeys</v-btn>
    <NuxtLink to="/mail">Back to mail</NuxtLink>
    <E2EEUnlock v-if="mounted" ref="manager" />
  </section>
  </v-app>
</template>

<script setup>
import E2EEUnlock from '~/components/E2EEUnlock.vue';
definePageMeta({ layout: 'light' });
const manager = ref(null);
// The shared manager teleports into the header, which must already be in the DOM.
const mounted = ref(false);
onMounted(() => { mounted.value = true; });
useHead({ title: 'Passkeys & security · CoreMX' });
</script>

<style scoped>
.coremx-security-page { max-width: 42rem; margin: 3rem auto; padding: 1.5rem; }
.coremx-security-page p { margin: 1rem 0 1.5rem; }
.coremx-security-page a { display: inline-block; margin-left: 1rem; }
</style>
