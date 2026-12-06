chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!sender.url || !message) return false;
  const url = new URL(sender.url);
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/\d+$/.test(url.origin + url.pathname)) {
    return false;
  }
  const {port, token, update} = message;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[a-f0-9]{64}$/.test(token)) {
    return false;
  }
  fetch(`http://127.0.0.1:${port}/logs`, {
    method: "POST",
    headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
    body: JSON.stringify(update),
    signal: AbortSignal.timeout(8000)
  }).then(
    response => reply(response.ok),
    () => reply(false)
  );
  return true;
});
