/** Shared by the sidebar buttons and modal so intent can start the same import early. */
export async function loadSettingsDialog() {
  return { default: (await import('@/modules/settings')).Settings };
}

export function preloadSettingsDialog() {
  // A speculative failure should not prevent a later click from trying again.
  void loadSettingsDialog().catch(() => undefined);
}
