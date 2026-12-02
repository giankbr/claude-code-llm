// Called by the app shell when `maestro web` could not be started.
window.maestroStartFailed = function (message) {
  document.getElementById("starting").hidden = true;
  document.getElementById("why").textContent = String(message || "No reason was reported.");
  document.getElementById("failed").hidden = false;
};

// Called by the app shell when starting takes longer than usual.
window.maestroStillStarting = function () {
  var note = document.getElementById("slow");
  if (note) note.hidden = false;
};
