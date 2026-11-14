<template>
  <main class="mx-signin">
    <a class="mx-signin-skip" href="#mail-signin">Skip to sign in</a>
    <section id="mail-signin" class="mx-signin-panel" aria-label="Sign in" tabindex="-1">
      <slot />
    </section>
  </main>
</template>

<style scoped>
.mx-signin {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 32px 20px;
  background: rgb(var(--v-theme-background));
  color: rgb(var(--v-theme-on-background));
  font: 14px/1.5 'Segoe UI', system-ui, sans-serif;
}
.mx-signin-panel { width: 100%; max-width: 420px; padding: 32px; background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-theme-on-surface), .16); border-radius: 3px; }
.mx-signin :deep(*) { box-sizing: border-box; }
.mx-signin :deep(.auth-content), .mx-signin :deep(.auth-overlay) {
  position: static !important; inset: auto; transform: none !important;
  width: 100%; min-width: 0; max-width: none; min-height: 0; max-height: none;
  padding: 0; margin: 0; overflow: visible; background: transparent !important;
  color: inherit; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; animation: none;
}
.mx-signin :deep(.auth-emoji) { display: none; }
.mx-signin :deep(.auth-title) { font: 600 24px/1.3 'Segoe UI', system-ui, sans-serif; letter-spacing: -.3px; margin: 0 0 10px; color: inherit; text-shadow: none; }
.mx-signin :deep(.auth-subtitle) { margin: 0 0 24px; color: rgb(var(--v-theme-on-surface)); opacity: .75; font: inherit; }
.mx-signin :deep(.auth-field-label) { display: block; margin: 0 0 6px; font: 600 13px/1.5 'Segoe UI', system-ui, sans-serif; color: inherit; }
.mx-signin :deep(.auth-input) { display: block; width: 100%; min-width: 0; min-height: 40px; border: 1px solid rgba(var(--v-theme-on-surface), .45); border-radius: 2px; padding: 9px 10px; margin: 0 0 16px; font: inherit; background: rgb(var(--v-theme-surface)); color: inherit; box-shadow: none; }
.mx-signin :deep(.auth-input:focus) { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }
.mx-signin :deep(.auth-btn), .mx-signin :deep(.pin-btn) { min-height: 38px; padding: 8px 14px; border: 1px solid transparent; border-radius: 2px; font: 600 14px/1.5 'Segoe UI', system-ui, sans-serif; text-transform: none; box-shadow: none; transition: background-color .15s; }
.mx-signin :deep(.auth-btn.complete), .mx-signin :deep(.pin-btn) { background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); }
.mx-signin :deep(.auth-btn.cancel) { background: transparent; color: rgb(var(--v-theme-primary)); }
.mx-signin :deep(.auth-password-submit) { width: 100%; }
.mx-signin :deep(.auth-form), .mx-signin :deep(.pin-form) { width: 100%; margin: 0; }
.mx-signin :deep(.auth-divider) { margin: 20px 0; font: inherit; color: inherit; opacity: .7; }
.mx-signin :deep(.auth-secondary-actions) { margin-top: 14px; }
.mx-signin :deep(.auth-error) { padding: 10px; margin: 12px 0; border: 1px solid rgb(var(--v-theme-error)); border-radius: 2px; background: transparent; color: rgb(var(--v-theme-error)); font: inherit; }
.mx-signin :deep(.custom-keypad) { width: 100%; max-width: 280px; margin: 20px auto; }
.mx-signin :deep(.pin-confirm-text) { color: inherit !important; }
.mx-signin :deep(.highlight) { color: inherit; background: transparent; padding: 0; border-radius: 0; }
.mx-signin :deep(.pin-dot) { border-color: rgb(var(--v-theme-primary)); background: transparent; }
.mx-signin :deep(.pin-dot.filled) { background: rgb(var(--v-theme-primary)); }
.mx-signin :deep(.keypad-key) { min-height: 44px; border-radius: 2px; background: rgba(var(--v-theme-on-surface), .06); color: inherit; box-shadow: none; }
.mx-signin :deep(.keypad-key:is(:hover, :focus, :active)) { background: rgba(var(--v-theme-on-surface), .12); color: inherit; transform: none; }
.mx-signin :deep(.pin-btn) { animation: none; }
.mx-signin :deep(.pin-btn:is(:hover, :focus)) { background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); transform: none; box-shadow: none; }
.mx-signin :deep(.auth-qrcode) { max-width: 100%; height: auto; }
.mx-signin :deep(.auth-secret) { overflow-wrap: anywhere; user-select: text; }
.mx-signin :deep(.auth-overlay-content), .mx-signin :deep(.auth-info-scroll-container) { max-height: none; overflow: visible; width: 100%; padding: 0; background: transparent; box-shadow: none; color: inherit; }
.mx-signin :deep(:is(a, button):focus-visible) { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 3px; }
.mx-signin :deep(button:disabled) { opacity: .55; cursor: default; }
.mx-signin-skip { position: absolute; top: 8px; left: 12px; transform: translateY(-200%); padding: 8px; background: rgb(var(--v-theme-surface)); color: inherit; }
.mx-signin-skip:focus { transform: none; }
@media (max-width: 480px) { .mx-signin { padding: 16px; } .mx-signin-panel { padding: 24px 18px; } }
</style>
