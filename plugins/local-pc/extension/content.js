// Reads the signed-in mintcli JWT on the paired mintcli origin so the
// extension background worker can keep the local PC bridged even on the Chat tab.
// The manifest in the downloaded zip limits this script to that one site.
(() => {
  const sendSession = () => {
    const token = localStorage.getItem('auth-token');
    if (!token) return;
    chrome.runtime.sendMessage({
      type: 'mintcli_session',
      origin: location.origin,
      token,
      label: localStorage.getItem('mintcli-local-pc-device-label') || '',
    }).catch(() => {});
  };
  sendSession();
  window.addEventListener('storage', (ev) => {
    if (ev.key === 'auth-token' || ev.key === 'mintcli-local-pc-device-label') sendSession();
  });
})();
