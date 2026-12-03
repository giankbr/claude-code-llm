window.maestroStartFailed = function (message) {
  document.getElementById("starting").hidden = true;
  document.getElementById("why").textContent = String(message || "No reason was reported.");
  document.getElementById("failed").hidden = false;
};

window.maestroStillStarting = function () {
  var note = document.getElementById("slow");
  if (note) note.hidden = false;
};
