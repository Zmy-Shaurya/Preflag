// One-time microphone grant for the popup's voice input (see popup.js "voice input").
// Permission is per extension origin, so granting it here covers the popup too.
const state = document.getElementById('state');
const allow = document.getElementById('allow');

async function ask() {
  allow.disabled = true;
  state.className = '';
  state.textContent = 'waiting for Chrome’s prompt…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop()); // only needed the grant, not the audio
    state.className = 'ok';
    state.textContent = '✓ microphone allowed — open PREFLAG and tap the mic again';
    setTimeout(async () => {
      const tab = await chrome.tabs.getCurrent();
      if (tab) chrome.tabs.remove(tab.id);
    }, 1800);
  } catch (e) {
    allow.disabled = false;
    state.className = 'bad';
    state.textContent = e.name === 'NotAllowedError'
      ? 'blocked — click the mic icon in the address bar to allow it, then try again'
      : `no microphone available (${e.name})`;
  }
}

allow.addEventListener('click', ask);
