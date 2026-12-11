// Browser side of /call: fetches a short-lived token, then places one call through the Voice JavaScript SDK.
// Loaded after /call/twilio.min.js, which defines the global `Twilio`.
/* global Twilio */
(() => {
  const callButton = document.getElementById("call");
  const hangupButton = document.getElementById("hangup");
  const status = document.getElementById("status");
  let device = null;
  let call = null;
  let failed = false;
  // A token is valid for ten minutes and the server hands out only a few per day, so a retry reuses it.
  let token = null;
  let tokenExpires = 0;

  const show = (text, isError = false) => {
    failed = isError;
    status.textContent = text;
    status.className = isError ? "error" : "";
  };

  const idle = () => {
    call = null;
    callButton.disabled = false;
    hangupButton.disabled = true;
  };

  async function start() {
    callButton.disabled = true;
    show("Connecting…");
    try {
      if (!token || Date.now() > tokenExpires) {
        const response = await fetch("/call/token", { method: "POST" });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
          show(body.error || "The line is busy. Try again later.", true);
          idle();
          return;
        }
        token = body.token;
        // One minute of margin, so a call never starts on a token about to expire.
        tokenExpires = Date.now() + (body.ttlSeconds - 60) * 1000;
        if (device) device.destroy();
        device = new Twilio.Device(token, { closeProtection: true });
        device.on("error", () => {
          show("The connection failed. Try again in a moment.", true);
          idle();
        });
      }
      call = await device.connect();
      hangupButton.disabled = false;
      call.on("accept", () => show("You are on the line."));
      call.on("disconnect", () => {
        // After an error the error message stays: it says what to do.
        if (!failed) show("Call ended.");
        idle();
      });
      call.on("cancel", idle);
      call.on("reject", () => {
        show("The line is busy. Try again later.", true);
        idle();
      });
      call.on("error", (error) => {
        // 31401/31208: the microphone was not allowed.
        const microphone = error && (error.code === 31401 || error.code === 31208);
        show(microphone ? "The call needs your microphone. Allow it and try again." : "The call failed. Try again in a moment.", true);
        idle();
      });
    } catch {
      show("The call could not start. Check your microphone and try again.", true);
      idle();
    }
  }

  callButton.addEventListener("click", start);
  hangupButton.addEventListener("click", () => {
    if (call) call.disconnect();
    idle();
  });
})();
