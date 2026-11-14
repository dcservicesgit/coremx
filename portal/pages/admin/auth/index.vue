<template>
  <CentralAuthShell>
    <AuthLogin v-if="stage === 'login'" v-model:stage="stage" title="Sign in" subtitle="Open your mail." />
    <AuthRegisterAuthenticator v-if="stage === '2fa-register'" v-model:stage="stage" />
    <AuthVerifyAuthenticator v-if="stage === '2fa-verify'" v-model:stage="stage" />
    <Email2FA v-if="stage === '2fa-email-verify'" v-model:stage="stage" />
  </CentralAuthShell>
</template>

<script setup>
import { useMainStore } from '~/store';
definePageMeta({ layout: 'light' });
useHead({ title: 'Sign in' });
const stage = ref('login');
const store = useMainStore();
onMounted(() => { store.enable_connection = true; });
</script>
