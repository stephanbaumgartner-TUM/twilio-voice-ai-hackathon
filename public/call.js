// Browser side of /call: fetches a short-lived token, then places one call through the Voice JavaScript SDK.
// Loaded after /call/twilio.min.js, which defines the global `Twilio`.
/* global Twilio */
(() => {
  const callButton = document.getElementById("call");
  const hangupButton = document.getElementById("hangup");
  const status = document.getElementById("status");
  let device = null;
  let call = null;

  const show = (text, isError = false) => {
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
      const response = await fetch("/call/token", { method: "POST" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        show(body.error || "The line is busy. Try again later.", true);
        idle();
        return;
      }
      if (device) device.destroy();
      device = new Twilio.Device(body.token, { closeProtection: true });
      device.on("error", () => show("The connection failed. Try again in a moment.", true));
      call = await device.connect();
      hangupButton.disabled = false;
      call.on("accept", () => show("You are on the line."));
      call.on("disconnect", () => {
        show("Call ended.");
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
